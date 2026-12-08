//! Bounded database worker.
use crate::{Manifest, StoreError};
mod capture_pages;
mod local_cas;
mod resource_feed;
mod resource_overlay;
pub use capture_pages::{CaptureMetadata, CapturePages, OriginalAvailability};
pub use local_cas::{LocalOperationId, LocalReceipt, ReceiptCapacity};
#[path = "migrations.rs"]
mod migrations;
use rusqlite::Connection;
use std::{
    path::{Path, PathBuf},
    sync::mpsc::{SyncSender, sync_channel},
};

type Job = Box<dyn FnOnce(&mut Connection) + Send>;

fn open_connection(
    path: &Path,
    initialize: bool,
    registered: Option<[u8; 16]>,
) -> Result<Connection, StoreError> {
    use rusqlite::OpenFlags;
    let mut flags = OpenFlags::default() | OpenFlags::SQLITE_OPEN_NOFOLLOW;
    if !initialize {
        flags.remove(OpenFlags::SQLITE_OPEN_CREATE);
    }
    let mut db = Connection::open_with_flags(path, flags)?;
    if !initialize {
        let version: u32 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if !(1..=3).contains(&version) {
            return Err(StoreError::Unsupported);
        }
        db.prepare("SELECT capture,library,manifest,digest,receipt,state FROM captures LIMIT 0")?;
        db.prepare("SELECT library,revision,command,receipt FROM commands LIMIT 0")?;
    }
    migrations::open(&mut db, registered)?;
    Ok(db)
}

/// Handle to a native store's bounded database queue.
#[derive(Clone, Debug)]
pub struct Store {
    pub(crate) root: PathBuf,
    jobs: SyncSender<Job>,
    pub(crate) blob_directory: std::sync::Arc<crate::BlobDirectory>,
    registered: Option<[u8; 16]>,
}

impl Store {
    /// Opens an existing native data directory and applies migrations.
    ///
    /// # Errors
    /// Returns filesystem, migration or worker initialization failures.
    pub fn open(root: &Path) -> Result<Self, StoreError> {
        Self::open_database(root, true, None)
    }

    /// Opens a previously initialized Openpaper database without creating a replacement.
    ///
    /// # Errors
    /// Rejects missing files, uninitialized or foreign schemas, and ordinary store failures.
    pub fn open_existing(root: &Path) -> Result<Self, StoreError> {
        Self::open_database(root, false, None)
    }

    /// Opens the database bound to a receiver registration and pins its blob directory on Linux.
    ///
    /// # Errors
    /// Rejects unavailable descriptor paths and a different or missing stored identity.
    /// Registered blob operations require Linux descriptor-backed directory access.
    pub fn open_registered(root: &Path, identity: [u8; 16]) -> Result<Self, StoreError> {
        Self::open_database(root, false, Some(identity))
    }

    /// Returns the immutable identity from this handle's SQLite connection.
    ///
    /// # Errors
    /// Returns an error for a missing or malformed identity or a failed database query.
    pub fn identity(&self) -> Result<[u8; 16], StoreError> {
        self.query(|db| migrations::identity(db))
    }

    fn open_database(
        root: &Path,
        initialize: bool,
        registered: Option<[u8; 16]>,
    ) -> Result<Self, StoreError> {
        let root = root.canonicalize()?;
        let blob_directory =
            std::sync::Arc::new(crate::BlobDirectory::open(&root, registered.is_some())?);
        let db = root.join("openpaper.sqlite");
        let (jobs, queue) = sync_channel::<Job>(16);
        let (ready, initialized) = sync_channel(1);
        std::thread::Builder::new()
            .name("openpaper-db".into())
            .spawn(move || match open_connection(&db, initialize, registered) {
                Ok(mut db) => {
                    if ready.send(Ok(())).is_ok() {
                        for job in queue {
                            job(&mut db);
                        }
                    }
                }
                Err(error) => {
                    let _ = ready.send(Err(error));
                }
            })?;
        initialized.recv().map_err(|_| StoreError::Worker)??;
        blob_directory.verify_binding(&root)?;
        Ok(Self {
            root,
            jobs,
            blob_directory,
            registered,
        })
    }

    pub(crate) fn query<T: Send + 'static>(
        &self,
        job: impl FnOnce(&mut Connection) -> Result<T, StoreError> + Send + 'static,
    ) -> Result<T, StoreError> {
        let (reply, result) = sync_channel(1);
        self.jobs
            .send(Box::new(move |db| {
                let _ = reply.send(job(db));
            }))
            .map_err(|_| StoreError::Worker)?;
        result.recv().map_err(|_| StoreError::Worker)?
    }

    pub(crate) fn capture_query<T: Send + 'static>(
        &self,
        job: impl FnOnce(&Connection) -> Result<T, StoreError> + Send + 'static,
    ) -> Result<T, StoreError> {
        let registered = self.registered;
        self.query(move |db| {
            if registered.is_none() {
                return job(db);
            }
            let tx = db.transaction()?;
            migrations::verify_identity(&tx, registered)?;
            job(&tx)
        })
    }

    pub(crate) fn reader_write<T: Send + 'static>(
        &self,
        job: impl FnOnce(&Connection) -> Result<T, StoreError> + Send + 'static,
    ) -> Result<T, StoreError> {
        let registered = self.registered;
        self.query(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            migrations::verify_identity(&tx, registered)?;
            let result = job(&tx)?;
            tx.commit()?;
            Ok(result)
        })
    }

    /// Reads the active journal mode, synchronization level and foreign-key setting.
    ///
    /// # Errors
    /// Returns worker or database read failures.
    pub fn settings(&self) -> Result<(String, u32, bool), StoreError> {
        self.query(|db| {
            Ok((
                db.pragma_query_value(None, "journal_mode", |row| row.get(0))?,
                db.pragma_query_value(None, "synchronous", |row| row.get(0))?,
                db.pragma_query_value(None, "foreign_keys", |row| row.get(0))?,
            ))
        })
    }
}

use crate::{CaptureState, VerifiedBlob};
use openpaper_core::{
    ids::{CaptureId, ItemId, LibraryId},
    library::{CommandReceipt, ConfirmedProjection, LibraryCommand, LibraryState},
    policy::ContractError,
    wire::{
        AttachmentStatus, CaptureEnvelopeV1, CaptureReceiptV1, Destination, EncodedRequest,
        MutationIdentity, ReplicaBinding, WireMessage,
    },
};
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};

fn revision(db: &Connection, library: LibraryId) -> Result<i64, StoreError> {
    Ok(db.query_row(
        "SELECT coalesce((SELECT revision FROM optimistic WHERE library=?1),0)",
        [library.to_string()],
        |row| row.get(0),
    )?)
}

fn binding(
    db: &Connection,
    library: LibraryId,
) -> Result<Option<(u32, ReplicaBinding)>, StoreError> {
    let saved = db
        .query_row(
            "SELECT CASE WHEN length(mapping) <= ?2 THEN mapping END, sequence FROM bindings WHERE library=?1",
            params![library.to_string(), WireMessage::MAX_BYTES.cast_signed()],
            |row| <(Option<Vec<u8>>, u32)>::try_from(row),
        )
        .optional()?;
    saved
        .map(|(bytes, sequence)| {
            let mut mapping: ReplicaBinding =
                serde_json::from_slice(&bytes.ok_or(StoreError::Corrupt)?)?;
            let initial = mapping.last_sequence;
            if mapping.local != library || sequence < initial {
                return Err(StoreError::Corrupt);
            }
            mapping.last_sequence = sequence;
            Ok((initial, mapping))
        })
        .transpose()
}

struct Image {
    revision: i64,
    bytes: Vec<u8>,
}

fn read_image(db: &Connection, library: LibraryId) -> Result<Option<Image>, StoreError> {
    let saved = db
        .query_row(
            "SELECT revision,CASE WHEN length(image)<=67108864 THEN image END FROM optimistic WHERE library=?1",
            [library.to_string()],
            |row| <(i64, Option<Vec<u8>>)>::try_from(row),
        )
        .optional()?;
    saved
        .map(|(revision, bytes)| {
            Ok(Image {
                revision,
                bytes: bytes.ok_or(ContractError::TooLarge)?,
            })
        })
        .transpose()
}

fn restore(
    library: LibraryId,
    image: Option<Image>,
    owner: Option<&ReplicaBinding>,
) -> Result<LibraryState, StoreError> {
    match image {
        Some(saved) => Ok(LibraryState::restore_at(
            library,
            saved.revision.try_into().map_err(|_| StoreError::Corrupt)?,
            owner,
            &saved.bytes,
        )?),
        None if owner.is_none() => Ok(LibraryState::new(library)),
        None => Err(StoreError::Corrupt),
    }
}

fn write_image(
    db: &Connection,
    library: LibraryId,
    revision: i64,
    bytes: &[u8],
) -> Result<(), StoreError> {
    db.execute(
        "INSERT INTO optimistic VALUES(?1,?2,?3)
        ON CONFLICT(library) DO UPDATE SET revision=excluded.revision,image=excluded.image",
        params![library.to_string(), revision, bytes],
    )?;
    Ok(())
}

type LedgerRow = (i64, String, Vec<u8>, Vec<u8>, String);

fn restore_ledger_row(
    library: LibraryId,
    row: LedgerRow,
) -> Result<(CommandReceipt, EncodedRequest), StoreError> {
    let (revision, operation, receipt, bytes, hash) = row;
    let restored = CommandReceipt::restore(library, &receipt)?;
    let request = EncodedRequest::restore(bytes, hash.parse().map_err(|_| StoreError::Corrupt)?)?;
    let mutation = restored.mutation().ok_or(StoreError::Corrupt)?;
    if i64::try_from(restored.revision).ok() != Some(revision)
        || mutation.identity.operation.to_string() != operation
        || restored.encoded_request() != Some(&request)
    {
        return Err(StoreError::Corrupt);
    }
    Ok((restored, request))
}

struct Prepared {
    library: LibraryId,
    base: i64,
    bound: bool,
    command: Vec<u8>,
    receipt: CommandReceipt,
    receipt_image: Vec<u8>,
    snapshot: Vec<u8>,
}

impl Prepared {
    fn new(
        db: &mut Connection,
        library: LibraryId,
        command: &LibraryCommand,
        identity: Option<MutationIdentity>,
    ) -> Result<Self, StoreError> {
        let read = db.transaction()?;
        let image = read_image(&read, library)?;
        let owner = binding(&read, library)?.map(|(_, mapping)| mapping);
        let previous = if let Some(id) = &identity {
            read.query_row(
                "SELECT revision,operation,receipt,request,digest FROM commands WHERE library=?1 AND operation=?2",
                params![library.to_string(), id.operation.to_string()],
                |row| LedgerRow::try_from(row),
            )
            .optional()?
        } else {
            None
        };
        read.commit()?;
        Self::from_inputs(library, command, identity, image, owner.as_ref(), previous)
    }

    fn from_inputs(
        library: LibraryId,
        command: &LibraryCommand,
        identity: Option<MutationIdentity>,
        image: Option<Image>,
        owner: Option<&ReplicaBinding>,
        previous: Option<LedgerRow>,
    ) -> Result<Self, StoreError> {
        let prior = previous
            .map(|row| restore_ledger_row(library, row).map(|(receipt, _)| receipt))
            .transpose()?;
        let base = image.as_ref().map_or(0, |saved| saved.revision);
        let mut state = restore(library, image, owner)?;
        let receipt = state.apply_with_prior(command, identity, prior.as_ref())?;
        let receipt_image = receipt.snapshot()?;
        let snapshot = state.snapshot()?;
        Ok(Self {
            library,
            base,
            bound: owner.is_some(),
            command: serde_json::to_vec(command)?,
            receipt,
            receipt_image,
            snapshot,
        })
    }

    fn save(&self, tx: &Transaction<'_>) -> Result<(), StoreError> {
        let local = self.library.to_string();
        if self.base != revision(tx, self.library)?
            || self.bound != binding(tx, self.library)?.is_some()
        {
            return Err(StoreError::Concurrent);
        }
        let stored_revision =
            i64::try_from(self.receipt.revision).map_err(|_| ContractError::Exhausted)?;
        if stored_revision <= self.base {
            return Ok(());
        }
        let mutation = self.receipt.mutation();
        let request = self.receipt.encoded_request();
        tx.execute(
            "INSERT INTO commands(library,revision,command,receipt,operation,request,digest,pending,command_hash)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![local,stored_revision,self.command,self.receipt_image,
                mutation.map(|m|m.identity.operation.to_string()), request.map(EncodedRequest::bytes),
                request.map(|r|r.hash().to_string()),request.is_some(),mutation.map(|m|m.payload_hash.to_string())]
        )?;
        if let Some(mutation) = mutation {
            tx.execute(
                "UPDATE bindings SET sequence=?2 WHERE library=?1",
                params![local, mutation.identity.sequence],
            )?;
        }
        write_image(tx, self.library, stored_revision, &self.snapshot)
    }
}

impl Store {
    /// Records a reconciled replica mapping against the exact current local revision.
    ///
    /// # Errors
    /// Duplicate bindings, concurrent local edits, lock timeouts and failed commits are reported.
    pub fn bind(&self, mapping: &ReplicaBinding) -> Result<(), StoreError> {
        let mapping = mapping.clone();
        let bytes = serde_json::to_vec(&mapping)?;
        self.query(move |db| {
            let image = read_image(db, mapping.local)?;
            let base = image.as_ref().map_or(0, |saved| saved.revision);
            let mut state = restore(mapping.local, image, None)?;
            state.bind(mapping.clone())?;
            let snapshot = state.snapshot()?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if revision(&tx, mapping.local)? != base {
                return Err(StoreError::Concurrent);
            }
            tx.execute(
                "INSERT INTO bindings VALUES(?1,?2,?3)",
                params![mapping.local.to_string(), bytes, mapping.last_sequence],
            )?;
            write_image(&tx, mapping.local, base, &snapshot)?;
            tx.commit()?;
            Ok(())
        })
    }

    /// Commits the local edit and its frozen connected intent together.
    ///
    /// # Errors
    /// Invalid edits, conflicting retries and concurrent writes leave the proposal uncommitted.
    pub fn commit_intent(
        &self,
        library: LibraryId,
        command: LibraryCommand,
        identity: Option<MutationIdentity>,
    ) -> Result<CommandReceipt, StoreError> {
        self.query(move |db| {
            let edit = Prepared::new(db, library, &command, identity)?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            edit.save(&tx)?;
            tx.commit()?;
            Ok(edit.receipt)
        })
    }
}

fn decode_receipt(
    envelope: &CaptureEnvelopeV1,
    raw: &EncodedRequest,
    saved: &[u8],
) -> Result<CaptureReceiptV1, StoreError> {
    let receipt: CaptureReceiptV1 = serde_json::from_slice(saved)?;
    if receipt.capture != envelope.capture
        || receipt.version != envelope.version
        || receipt.destination != envelope.destination
        || receipt.payload_hash != raw.hash()
    {
        return Err(StoreError::Corrupt);
    }
    Ok(receipt)
}

fn capture_destination(library: LibraryId, identity: Option<&MutationIdentity>) -> Destination {
    identity.map_or(Destination::Local(library), |id| {
        Destination::Connected(id.destination.clone())
    })
}

fn previous_capture(
    db: &Connection,
    envelope: &CaptureEnvelopeV1,
    library: LibraryId,
    raw: &EncodedRequest,
    expected: Option<&[u8]>,
) -> Result<Option<CaptureReceiptV1>, StoreError> {
    db.query_row(
        "SELECT library,manifest,digest,receipt,local_bindings FROM captures WHERE capture=?1",
        [envelope.capture.to_string()],
        |row| <(String, Vec<u8>, String, Vec<u8>, Option<Vec<u8>>)>::try_from(row),
    )
    .optional()?
    .map(|(owner, bytes, hash, saved, local)| {
        if owner != library.to_string() {
            return Err(ContractError::ForeignLibrary.into());
        }
        let original =
            EncodedRequest::restore(bytes, hash.parse().map_err(|_| StoreError::Corrupt)?)?;
        original.check_retry(raw.bytes())?;
        Manifest::restore(&original, local.as_deref())?;
        if expected.is_some_and(|names| names != local.as_deref().unwrap_or_default()) {
            return Err(ContractError::ChangedPayload.into());
        }
        decode_receipt(envelope, raw, &saved)
    })
    .transpose()
}

impl Store {
    /// Atomically publishes the original manifest, inbox edit, optional outbox and receipt.
    /// The frozen input is the exact original capture Begin frame.
    ///
    /// # Errors
    /// Rejects an unexpected destination, missing staged object, conflicting retry or failed commit.
    pub fn commit_capture(
        &self,
        library: LibraryId,
        raw: EncodedRequest,
        staged: &[VerifiedBlob],
        item: ItemId,
        identity: Option<MutationIdentity>,
    ) -> Result<CaptureReceiptV1, StoreError> {
        self.commit_bound_capture(library, (raw, &[]), staged, item, identity)
    }

    /// Atomically commits a strict V1 Begin and native-only attachment source URLs.
    /// URLs, when supplied, correspond to attachment positions in the original frame.
    /// A plain V1 retry uses its original bytes and leaves the local bindings intact.
    ///
    /// # Errors
    /// Rejects invalid, conflicting or changed bindings and ordinary intake errors.
    pub fn commit_bound_capture(
        &self,
        library: LibraryId,
        input: (EncodedRequest, &[Option<&str>]),
        staged: &[VerifiedBlob],
        item: ItemId,
        identity: Option<MutationIdentity>,
    ) -> Result<CaptureReceiptV1, StoreError> {
        let (raw, names) = input;
        let (manifest, historical) = Manifest::proposed(&raw, names)?;
        let explicit = !names.is_empty();
        let local = if historical {
            None
        } else {
            manifest.encoded(&raw)?
        };
        let envelope = manifest.envelope;
        let destination = capture_destination(library, identity.as_ref());
        if envelope.payload.status == AttachmentStatus::Missing {
            return Err(StoreError::InvalidBlob);
        }
        if envelope.destination != destination {
            return Err(ContractError::ForeignLibrary.into());
        }
        let existing = self.capture_query({
            let envelope = envelope.clone();
            let raw = raw.clone();
            let incoming = identity.clone();
            let local = local.clone();
            move |db| {
                if let Some(id) = incoming {
                    let owner = ReplicaBinding {
                        local: library,
                        remote: id.destination,
                        epoch: id.epoch,
                        device: id.device,
                        incarnation: id.incarnation,
                        last_sequence: 0,
                    };
                    require_owner(db, &owner)?;
                }
                previous_capture(
                    db,
                    &envelope,
                    library,
                    &raw,
                    explicit.then_some(local.as_deref().unwrap_or_default()),
                )
            }
        })?;
        if historical && existing.is_none() {
            return Err(ContractError::InvalidPayload.into());
        }
        let proofs = existing.is_none().then_some(staged);
        let objects = self.verify_manifest(library, &envelope, proofs)?;
        if let Some(saved) = existing {
            return Ok(saved);
        }
        let receipt = CaptureReceiptV1 {
            version: envelope.version,
            capture: envelope.capture,
            payload_hash: raw.hash(),
            item,
            destination,
        };
        let receipt_json = serde_json::to_vec(&receipt)?;
        let registered = self.registered;
        self.query(move |db| {
            let edit = Prepared::new(db, library, &LibraryCommand::Add { item }, identity);
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            migrations::verify_identity(&tx, registered)?;
            if let Some(saved) = previous_capture(
                &tx,
                &envelope,
                library,
                &raw,
                explicit.then_some(local.as_deref().unwrap_or_default()),
            )? {
                return Ok(saved);
            }
            let edit = edit?;
            if i64::try_from(edit.receipt.revision).is_ok_and(|revision| revision <= edit.base) {
                return Err(ContractError::Duplicate.into());
            }
            edit.save(&tx)?;
            tx.execute(
                "INSERT INTO captures(capture,library,manifest,digest,receipt,state,local_bindings)
                 VALUES(?1,?2,?3,?4,?5,'queued',?6)",
                params![
                    envelope.capture.to_string(),
                    library.to_string(),
                    raw.bytes(),
                    raw.hash().to_string(),
                    receipt_json,
                    local
                ],
            )?;
            for (blob, length) in objects {
                tx.execute(
                    "INSERT INTO capture_blobs VALUES(?1,?2,?3)",
                    params![envelope.capture.to_string(), blob.to_string(), length],
                )?;
            }
            tx.commit()?;
            Ok(receipt)
        })
    }

    /// Persists processing status without replacing original files or the intake receipt.
    ///
    /// # Errors
    /// Reports unknown captures and database failures.
    pub fn set_capture_state(
        &self,
        library: LibraryId,
        capture: CaptureId,
        state: CaptureState,
    ) -> Result<(), StoreError> {
        self.query(move |db| {
            if db.execute(
                "UPDATE captures SET state=?3 WHERE library=?1 AND capture=?2",
                params![library.to_string(), capture.to_string(), state.name()],
            )? != 1
            {
                return Err(ContractError::UnknownEntity.into());
            }
            Ok(())
        })
    }
}

use openpaper_core::wire::{ChangeBatchV1, MutationOutcomeV1};

fn require_owner(
    db: &Connection,
    expected: &ReplicaBinding,
) -> Result<(u32, ReplicaBinding), StoreError> {
    let (initial, owner) = binding(db, expected.local)?.ok_or(ContractError::ForeignLibrary)?;
    if (&owner.remote, owner.epoch, owner.device, owner.incarnation)
        != (
            &expected.remote,
            expected.epoch,
            expected.device,
            expected.incarnation,
        )
    {
        return Err(ContractError::ForeignLibrary.into());
    }
    Ok((initial, owner))
}

/// Confirmed server state and the opaque cursor saved with it.
#[derive(Debug)]
pub struct ConfirmedCheckpoint {
    /// Confirmed effects through the last materialized record.
    pub projection: ConfirmedProjection,
    /// Cursor to resume from, or `None` before the first page commits.
    pub cursor: Option<String>,
}

struct Checkpoint {
    cursor: String,
    position: u32,
    high_water: u32,
    revision: i64,
    image: Vec<u8>,
}

fn checkpoint(db: &Connection, library: LibraryId) -> Result<Option<Checkpoint>, StoreError> {
    let saved = db
        .query_row(
            "SELECT cursor,position,high_water,revision,image FROM cursors WHERE library=?1",
            [library.to_string()],
            |row| <(String, u32, u32, i64, Vec<u8>)>::try_from(row),
        )
        .optional()?;
    Ok(saved.map(
        |(cursor, position, high_water, revision, image)| Checkpoint {
            cursor,
            position,
            high_water,
            revision,
            image,
        },
    ))
}

fn confirmed(
    mut mapping: ReplicaBinding,
    initial: u32,
    prior: Option<&Checkpoint>,
) -> Result<ConfirmedProjection, StoreError> {
    mapping.last_sequence = initial;
    if let Some(p) = prior {
        Ok(ConfirmedProjection::restore_at(
            mapping.local,
            p.revision.try_into().map_err(|_| StoreError::Corrupt)?,
            &mapping,
            p.position,
            &p.image,
        )?)
    } else {
        Ok(ConfirmedProjection::new(mapping.local, mapping)?)
    }
}

impl Store {
    /// Reads the checked optimistic materialization, including locally authored edits.
    ///
    /// # Errors
    /// Reports corrupt materializations and failed database reads.
    pub fn library_state(&self, library: LibraryId) -> Result<LibraryState, StoreError> {
        self.query(move |db| {
            let read = db.transaction()?;
            let image = read_image(&read, library)?;
            let owner = binding(&read, library)?.map(|(_, mapping)| mapping);
            read.commit()?;
            restore(library, image, owner.as_ref())
        })
    }

    /// Reads confirmed server effects independently of local optimistic intents.
    ///
    /// # Errors
    /// Rejects foreign owners and corrupt projection checkpoints.
    pub fn confirmed_state(
        &self,
        owner: ReplicaBinding,
    ) -> Result<ConfirmedProjection, StoreError> {
        Ok(self.confirmed_checkpoint(owner)?.projection)
    }

    /// Reads the confirmed projection and its resume cursor from one database snapshot.
    ///
    /// A bound replica with no committed page has an empty projection and no cursor.
    /// An empty page can advance the cursor without changing the projection's position.
    ///
    /// # Errors
    /// Rejects foreign or unbound owners, corrupt checkpoints and failed database reads.
    pub fn confirmed_checkpoint(
        &self,
        owner: ReplicaBinding,
    ) -> Result<ConfirmedCheckpoint, StoreError> {
        self.query(move |db| {
            let read = db.transaction()?;
            let (initial, mapping) = require_owner(&read, &owner)?;
            let saved = checkpoint(&read, owner.local)?;
            let projection = confirmed(mapping, initial, saved.as_ref())?;
            read.commit()?;
            Ok(ConfirmedCheckpoint {
                projection,
                cursor: saved.map(|checkpoint| checkpoint.cursor),
            })
        })
    }

    /// Commits a contiguous page of confirmed effects, field versions and its successor cursor.
    ///
    /// # Errors
    /// Rejects another replica, divergent or stale cursors, unsequenced positions and failed commits.
    pub fn apply_changes_and_cursor(
        &self,
        owner: ReplicaBinding,
        previous: Option<String>,
        page: ChangeBatchV1,
    ) -> Result<(), StoreError> {
        let records = page
            .changes
            .as_ref()
            .iter()
            .map(|change| Ok((change.position.get(), serde_json::to_vec(change)?)))
            .collect::<Result<Vec<_>, StoreError>>()?;
        self.query(move |db|{
            let local=owner.local.to_string();
            let prior=checkpoint(db,owner.local)?;
            let start=prior.as_ref().map_or(0,|p|p.position);
            if previous.as_ref()!=prior.as_ref().map(|p|&p.cursor)
                || prior.as_ref().is_some_and(|p|page.high_water<p.high_water || (p.position<p.high_water && p.high_water!=page.high_water))
                || (records.is_empty() && start<page.high_water) {
                return Err(ContractError::InvalidState.into());
            }
            let mut position = start;
            for (next,_) in &records{
                if position.checked_add(1)!=Some(*next){return Err(ContractError::InvalidState.into());}
                position = *next;
            }
            let (initial, mapping) = require_owner(db, &owner)?;
            let mut projection=confirmed(mapping,initial,prior.as_ref())?;
            let revision=i64::try_from(projection.apply_changes(&owner.remote,&page)?).map_err(|_|ContractError::Exhausted)?;
            let image=projection.snapshot()?;
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let current=tx.query_row("SELECT cursor,position FROM cursors WHERE library=?1",[&local],
                |row| <(String,u32)>::try_from(row)).optional()?;
            if current!=previous.map(|cursor|(cursor,start)){return Err(StoreError::Concurrent);}
            for (next,bytes) in records{
                tx.execute("INSERT INTO confirmed_changes VALUES(?1,?2,?3)",params![local,next,bytes])?;
            }
            tx.execute("INSERT INTO cursors VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(library) DO UPDATE SET
                    cursor=excluded.cursor,position=excluded.position,high_water=excluded.high_water,
                    revision=excluded.revision,image=excluded.image",
                params![local,page.cursor.as_ref(),position,page.high_water,revision,image])?;
            tx.commit()?;
            Ok(())
        })
    }

    /// Commits terminal receipts and refreshes the active resource authoring image.
    /// Accepted edits stay visible until their feed outcomes arrive.
    ///
    /// # Errors
    /// Rejects an unknown owner, unknown operation, mismatched hash or conflicting terminal receipt.
    pub fn apply_receipts(
        &self,
        owner: ReplicaBinding,
        outcomes: &[MutationOutcomeV1],
    ) -> Result<(), StoreError> {
        if outcomes.len() > 4096 {
            return Err(ContractError::TooLarge.into());
        }
        let outcomes = outcomes
            .iter()
            .map(|outcome| {
                Ok((
                    outcome.operation.to_string(),
                    outcome.payload_hash.to_string(),
                    serde_json::to_vec(outcome)?,
                ))
            })
            .collect::<Result<Vec<_>, StoreError>>()?;
        self.query(move |db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            require_owner(&tx,&owner)?;
            for (operation,hash,bytes) in &outcomes{
                let count=tx.execute(
                    "UPDATE commands SET outcome=?4,pending=0
                     WHERE library=?1 AND operation=?2 AND command_hash=?3 AND (outcome IS NULL OR outcome=?4)",
                    params![owner.local.to_string(),operation,hash,bytes],
                )?;
                if count!=1 {return Err(ContractError::InvalidState.into());}
            }
            if !outcomes.is_empty() {
                resource_overlay::refresh_active(&tx, owner.local)?;
            }
            tx.commit()?;
            Ok(())
        })
    }
}

/// Immutable intake and its current processing status.
#[derive(Debug)]
pub struct CaptureRecord {
    /// Exact original capture Begin frame.
    pub original: EncodedRequest,
    /// Original durable acknowledgement.
    pub receipt: CaptureReceiptV1,
    /// Current processing state.
    pub state: CaptureState,
}

impl Store {
    /// Opens an integrity-checked source file referenced by the named capture.
    ///
    /// # Errors
    /// Rejects foreign, missing or damaged files before exposing their bytes.
    pub fn open_blob(
        &self,
        library: LibraryId,
        capture: CaptureId,
        blob: openpaper_core::ids::BlobId,
    ) -> Result<std::fs::File, StoreError> {
        let length = self.capture_query(move |db| {
            Ok(db
                .query_row(
                    "SELECT b.length FROM capture_blobs b JOIN captures c ON c.capture=b.capture
                   WHERE c.library=?1 AND c.capture=?2 AND b.digest=?3",
                    params![library.to_string(), capture.to_string(), blob.to_string()],
                    |row| row.get::<_, u32>(0),
                )
                .optional()?
                .ok_or(ContractError::UnknownEntity)?)
        })?;
        VerifiedBlob {
            acquired_from: None,
            root: self.root.clone(),
            owner: library,
            blob,
            length,
        }
        .open(self)
    }

    /// Reads the next durable outbox frames in local authoring order for this replica.
    ///
    /// # Errors
    /// Rejects foreign owners, corrupt requests and limits above 16 frames.
    pub fn pending_requests(
        &self,
        owner: ReplicaBinding,
        limit: u16,
    ) -> Result<Vec<EncodedRequest>, StoreError> {
        if limit > 16 {
            return Err(ContractError::TooLarge.into());
        }
        self.query(move |db| {
            require_owner(db, &owner)?;
            let records = {
                let mut query = db.prepare(
                    "SELECT revision,operation,receipt,request,digest FROM commands
                     WHERE library=?1 AND pending=1 ORDER BY revision LIMIT ?2",
                )?;
                query
                    .query_map(params![owner.local.to_string(), limit], |row| {
                        LedgerRow::try_from(row)
                    })?
                    .collect::<Result<Vec<_>, _>>()?
            };
            records
                .into_iter()
                .map(|row| {
                    let (receipt, bytes) = restore_ledger_row(owner.local, row)?;
                    let id = &receipt.mutation().ok_or(StoreError::Corrupt)?.identity;
                    if (&id.destination, id.epoch, id.device, id.incarnation)
                        != (&owner.remote, owner.epoch, owner.device, owner.incarnation)
                    {
                        return Err(StoreError::Corrupt);
                    }
                    Ok(bytes)
                })
                .collect()
        })
    }

    /// Retrieves the retained original and status for the specified local owner.
    ///
    /// # Errors
    /// Reports corrupt records and database read failures.
    pub fn capture(
        &self,
        library: LibraryId,
        capture: CaptureId,
    ) -> Result<Option<CaptureRecord>, StoreError> {
        self.capture_record(library, capture)?
            .map(|(record, manifest)| {
                self.verify_manifest(library, &manifest, None)?;
                Ok(record)
            })
            .transpose()
    }

    pub(crate) fn capture_record(
        &self,
        library: LibraryId,
        capture: CaptureId,
    ) -> Result<Option<(CaptureRecord, Manifest)>, StoreError> {
        self.capture_query(move |db| Self::capture_record_on(db, library, capture))
    }

    pub(crate) fn capture_record_on(
        db: &Connection,
        library: LibraryId,
        capture: CaptureId,
    ) -> Result<Option<(CaptureRecord, Manifest)>, StoreError> {
        let saved = db.query_row(
                "SELECT manifest,digest,receipt,state,local_bindings FROM captures WHERE library=?1 AND capture=?2",
                params![library.to_string(),capture.to_string()],
                |row| <(Vec<u8>,String,Vec<u8>,String,Option<Vec<u8>>)>::try_from(row)
            ).optional()?;
        saved
            .map(|(bytes, hash, record, status, local)| {
                let state = CaptureState::from_name(&status).ok_or(StoreError::Corrupt)?;
                let original =
                    EncodedRequest::restore(bytes, hash.parse().map_err(|_| StoreError::Corrupt)?)?;
                let manifest = Manifest::restore(&original, local.as_deref())?;
                if manifest.capture != capture {
                    return Err(StoreError::Corrupt);
                }
                let receipt = decode_receipt(&manifest, &original, &record)?;
                Ok((
                    CaptureRecord {
                        original,
                        receipt,
                        state,
                    },
                    manifest,
                ))
            })
            .transpose()
    }
}

#[cfg(test)]
mod tests;
