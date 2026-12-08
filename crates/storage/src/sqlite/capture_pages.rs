//! Scope-bound snapshots of accepted capture metadata.
use super::{Store, binding, decode_receipt};
use crate::{CaptureState, Manifest, StoreError};
use openpaper_core::{
    ids::{CaptureId, LibraryId},
    policy::BoundedText,
    wire::{
        CaptureEnvelopeV1, CaptureReceiptV1, ConnectedDestination, Destination, EncodedRequest,
        WireMessage,
    },
};
use rusqlite::{Connection, OpenFlags, Row, params};
use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::{SyncSender, sync_channel},
    },
    time::{Duration, Instant},
};

const PAGE_SIZE: usize = 16;
const LIFETIME: Duration = Duration::from_secs(60);
static READERS: AtomicUsize = AtomicUsize::new(0);

/// Metadata enumeration does not verify the original's files for any reader revision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OriginalAvailability {
    /// Verification requires a separate asset read.
    Unknown,
}

/// One accepted capture, or an independently damaged record within the scope.
#[derive(Debug, PartialEq, Eq)]
pub enum CaptureMetadata {
    /// The immutable Begin digest, capture, item and destination are in the receipt.
    Committed {
        /// Validated receipt from the same database snapshot.
        receipt: CaptureReceiptV1,
        /// Eligible for the local plain-text snapshot reader.
        local_text_snapshot: bool,
        /// Original title, preserving absent and blank values.
        title: Option<BoundedText<1024>>,
        /// Durable worker state at snapshot creation.
        state: CaptureState,
        /// Availability of the original for offline reading.
        availability: OriginalAvailability,
    },
    /// Metadata failed validation. A malformed database key has no typed capture ID.
    Damaged {
        /// Capture key if it can be decoded.
        capture: Option<CaptureId>,
    },
}

type Reply = SyncSender<Result<Vec<CaptureMetadata>, StoreError>>;

/// Opaque, single-pass native cursor over one pre-authorized library.
/// Rows are ordered by SQLite row ID within the pinned snapshot.
#[derive(Debug)]
pub struct CapturePages {
    requests: SyncSender<Reply>,
    exhausted: bool,
    deadline: Instant,
}

impl CapturePages {
    /// Reads up to 16 entries. An empty page marks exhaustion.
    ///
    /// # Errors
    /// After 60 seconds, restart with a fresh snapshot. Database errors terminate the traversal.
    pub fn next_page(&mut self) -> Result<Vec<CaptureMetadata>, StoreError> {
        if Instant::now() >= self.deadline {
            return Err(StoreError::SnapshotExpired);
        }
        if self.exhausted {
            return Ok(Vec::new());
        }
        let (reply, response) = sync_channel(1);
        self.requests
            .send(reply)
            .map_err(|_| StoreError::SnapshotExpired)?;
        let rows = response.recv().map_err(|_| StoreError::Worker)??;
        self.exhausted = rows.len() < PAGE_SIZE;
        Ok(rows)
    }
}

struct Slot;
impl Slot {
    fn acquire() -> Result<Self, StoreError> {
        READERS
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |active| {
                (active < 16).then_some(active + 1)
            })
            .map_err(|_| StoreError::SnapshotLimit)?;
        Ok(Self)
    }
}
impl Drop for Slot {
    fn drop(&mut self) {
        READERS.fetch_sub(1, Ordering::Relaxed);
    }
}

impl Store {
    /// Pins a read-only WAL snapshot for an already resolved and authorized local scope.
    /// At most 16 live native snapshots share this process. A cursor releases its
    /// snapshot when dropped, exhausted or expired, including while idle.
    ///
    /// # Errors
    /// Returns open, binding, resource-limit or snapshot initialization failures.
    pub fn capture_pages(&self, library: LibraryId) -> Result<CapturePages, StoreError> {
        self.open_capture_pages(library, LIFETIME)
    }

    fn open_capture_pages(
        &self,
        library: LibraryId,
        lifetime: Duration,
    ) -> Result<CapturePages, StoreError> {
        let slot = Slot::acquire()?;
        let db = Connection::open_with_flags(
            self.root.join("openpaper.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        db.execute_batch("BEGIN")?;
        super::migrations::verify_identity(&db, self.registered)?;
        let remote = binding(&db, library)?.map(|(_, owner)| owner.remote);
        let deadline = Instant::now() + lifetime;
        let (requests, receiver) = sync_channel::<Reply>(0);
        std::thread::Builder::new()
            .name("capture-pages".into())
            .spawn(move || {
                let _slot = slot;
                let mut start = Some(i64::MIN);
                while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
                    let Ok(reply) = receiver.recv_timeout(remaining) else {
                        break;
                    };
                    let result = read_page(&db, library, remote.as_ref(), &mut start);
                    let done = !result.as_ref().is_ok_and(|rows| rows.len() == PAGE_SIZE);
                    if reply.send(result).is_err() || done {
                        break;
                    }
                }
            })?;
        Ok(CapturePages {
            requests,
            exhausted: false,
            deadline,
        })
    }
}

// Length checks exclude oversized corruption before any allocation in Rust.
// The library index's implicit rowid suffix provides both seek and order.
const SELECT_PAGE: &str = "SELECT rowid,
    CASE WHEN octet_length(capture) <= 64 THEN capture END,
    CASE WHEN length(manifest) <= ?3 THEN manifest END,
    CASE WHEN octet_length(digest) = 64 THEN digest END,
    CASE WHEN length(receipt) <= 4096 THEN receipt END,
    CASE WHEN octet_length(state) <= 10 THEN state END,
    local_bindings IS NOT NULL
    FROM captures WHERE library=?1 AND rowid>=?2 ORDER BY rowid LIMIT ?4";

fn read_page(
    db: &Connection,
    library: LibraryId,
    remote: Option<&ConnectedDestination>,
    start: &mut Option<i64>,
) -> Result<Vec<CaptureMetadata>, StoreError> {
    let mut page = Vec::with_capacity(PAGE_SIZE);
    if let Some(first) = *start {
        let mut stmt = db.prepare_cached(SELECT_PAGE)?;
        let mut rows = stmt.query(params![
            library.to_string(),
            first,
            WireMessage::MAX_BYTES.cast_signed(),
            PAGE_SIZE.cast_signed()
        ])?;
        while let Some(row) = rows.next()? {
            page.push(metadata(row, library, remote));
            *start = row.get::<_, i64>(0)?.checked_add(1);
        }
    }
    Ok(page)
}

fn metadata(
    row: &Row<'_>,
    library: LibraryId,
    remote: Option<&ConnectedDestination>,
) -> CaptureMetadata {
    let capture = row.get::<_, String>(1).ok().and_then(|s| s.parse().ok());
    let committed = (|| {
        let bytes = row.get::<_, Vec<u8>>(2).ok()?;
        let digest = row.get::<_, String>(3).ok()?;
        let receipt = row.get::<_, Vec<u8>>(4).ok()?;
        let state = row.get::<_, String>(5).ok()?;
        let has_bindings: bool = row.get(6).ok()?;
        let original = EncodedRequest::restore(bytes, digest.parse().ok()?).ok()?;
        // Local resource associations are verified separately from metadata. Only the
        // original native extension could have used an extended Begin without a sidecar.
        let manifest = Manifest::decode(original.bytes())
            .or_else(|error| {
                if has_bindings {
                    return Err(error);
                }
                Manifest::historical(&original).map(|manifest| manifest.envelope)
            })
            .ok()?;
        validate(
            &manifest, &original, &receipt, &state, capture, library, remote,
        )
    })();
    committed.unwrap_or(CaptureMetadata::Damaged { capture })
}

fn validate(
    manifest: &CaptureEnvelopeV1,
    original: &EncodedRequest,
    saved: &[u8],
    state: &str,
    capture: Option<CaptureId>,
    library: LibraryId,
    remote: Option<&ConnectedDestination>,
) -> Option<CaptureMetadata> {
    let expected = match &manifest.destination {
        Destination::Local(owner) => *owner == library,
        Destination::Connected(owner) => Some(owner) == remote,
    };
    if !expected
        || Some(manifest.capture) != capture
        || manifest.payload.status == super::AttachmentStatus::Missing
    {
        return None;
    }
    let receipt = decode_receipt(manifest, original, saved).ok()?;
    let state = CaptureState::from_name(state)?;
    Some(CaptureMetadata::Committed {
        receipt,
        local_text_snapshot: crate::acquisition::local_snapshot(manifest, library),
        title: manifest.title.clone(),
        state,
        availability: OriginalAvailability::Unknown,
    })
}

#[cfg(test)]
#[path = "tests/capture_page_limits.rs"]
mod tests;
