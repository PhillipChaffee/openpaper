//! Local capture processing with one bounded, credential-free transport session.
use crate::{AcquisitionStatus, Asset, PublicationFiles, Store, StoreError, VerifiedBlob};
use openpaper_content::{
    AcquisitionBudget, NetworkRef, PinnedDestination, Policy, Source, pin_destination, prepare,
    publish,
};
use openpaper_core::{
    document::ReaderRevision,
    ids::{BlobId, CaptureId, LibraryId},
    policy::ContractError,
    wire::{AcquisitionKind, AttachmentDescriptor, AttachmentStatus},
};
use std::{
    collections::HashMap,
    io::{Cursor, Read},
    net::IpAddr,
    time::{Duration, Instant},
};
use url::Url;
mod http;

pub(crate) fn local_snapshot(
    manifest: &openpaper_core::wire::CaptureEnvelopeV1,
    owner: LibraryId,
) -> bool {
    manifest.destination == openpaper_core::wire::Destination::Local(owner)
        && manifest.kind == AcquisitionKind::BrowserSnapshot
        && manifest.payload.mime.as_ref() == "text/plain"
}

struct Response {
    status: u16,
    header_bytes: u64,
    peer: IpAddr,
    authenticated_host: Option<String>,
    location: Option<String>,
    mime: String,
    encoding: String,
    body: Vec<u8>,
}

trait Transport {
    fn resolve(
        &mut self,
        reference: &NetworkRef,
        timeout: Duration,
    ) -> Result<Vec<IpAddr>, StoreError>;
    fn request(
        &mut self,
        target: &PinnedDestination,
        timeout: Duration,
        bytes: u64,
    ) -> Result<Response, StoreError>;
}

const MAXIMUM: AcquisitionBudget = AcquisitionBudget {
    wire_bytes: 32 * 1024 * 1024,
    decoded_bytes: 64 * 1024 * 1024,
    pixels: 16_000_000,
    milliseconds: 60_000,
    redirects: 8,
};

fn invalid() -> StoreError {
    ContractError::InvalidPayload.into()
}
fn rejected<E>(_: E) -> StoreError {
    invalid()
}
fn oversized<E>(_: E) -> StoreError {
    large()
}
fn large() -> StoreError {
    ContractError::TooLarge.into()
}

struct Session<'a> {
    transport: &'a mut dyn Transport,
    remaining: AcquisitionBudget,
    deadline: Instant,
}

impl Session<'_> {
    fn time_left(&self) -> Result<Duration, StoreError> {
        self.deadline
            .checked_duration_since(Instant::now())
            .filter(|time| !time.is_zero())
            .ok_or_else(large)
    }

    fn fetch(&mut self, start: &NetworkRef) -> Result<Source, StoreError> {
        let mut url = start.clone();
        loop {
            let timeout = self.time_left()?;
            let addresses = self.transport.resolve(&url, timeout)?;
            let pin = pin_destination(&url, &addresses).ok_or_else(invalid)?;
            let timeout = self.time_left()?;
            let wire = self.remaining.wire_bytes;
            // A failed transfer may already have consumed every byte it was permitted.
            self.remaining.wire_bytes = 0;
            let reply = self.transport.request(&pin, timeout, wire)?;
            self.remaining.wire_bytes = wire
                .checked_sub(reply.header_bytes)
                .and_then(|available| available.checked_sub(reply.body.len() as u64))
                .ok_or_else(large)?;
            if !pin.accepts_peer(reply.peer, reply.authenticated_host.as_deref()) {
                return Err(invalid());
            }
            self.time_left()?;
            match reply.status {
                301 | 302 | 303 | 307 | 308 => {
                    self.remaining.redirects =
                        self.remaining.redirects.checked_sub(1).ok_or_else(large)?;
                    let target = Url::parse(url.as_str())
                        .map_err(rejected)?
                        .join(reply.location.as_deref().ok_or_else(invalid)?)
                        .map_err(rejected)?;
                    url = NetworkRef::parse(target.as_str()).ok_or_else(invalid)?;
                }
                401 | 403 => return Err(StoreError::LoginRequired),
                200 => {
                    let limit = self.remaining.decoded_bytes;
                    self.remaining.decoded_bytes = 0;
                    let body = decode(reply.body, &reply.encoding, limit, self.deadline)?;
                    self.remaining.decoded_bytes = limit - body.len() as u64;
                    self.time_left()?;
                    let mut source = Source::new(&reply.mime, body, "local HTTP acquisition");
                    source.observed_url = Some(url);
                    return Ok(source);
                }
                _ => return Err(invalid()),
            }
        }
    }

    fn preserve(
        &mut self,
        store: &Store,
        owner: LibraryId,
        url: &NetworkRef,
        image: bool,
    ) -> Result<VerifiedBlob, StoreError> {
        let source = self.fetch(url)?;
        if image {
            if !source
                .mime
                .split(';')
                .next()
                .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("image/png"))
            {
                return Err(invalid());
            }
            self.check_png(&source.bytes)?;
        } else if !source.mime.starts_with("video/") {
            return Err(invalid());
        }
        self.time_left()?;
        let mut proof = stage(store, owner, &source)?;
        proof.acquired_from = Some(url.clone());
        Ok(proof)
    }

    fn check_png(&mut self, body: &[u8]) -> Result<(), StoreError> {
        let memory = usize::try_from(self.remaining.decoded_bytes).map_err(oversized)?;
        let mut decoder = png::Decoder::new(Cursor::new(body));
        decoder.set_limits(png::Limits { bytes: memory });
        decoder.set_ignore_text_chunk(true);
        decoder.set_ignore_iccp_chunk(true);
        let mut reader = decoder.read_info().map_err(rejected)?;
        let info = reader.info();
        if info.animation_control.is_some() {
            return Err(invalid());
        }
        let pixels = u64::from(info.width) * u64::from(info.height);
        self.remaining.pixels = self
            .remaining
            .pixels
            .checked_sub(pixels)
            .ok_or_else(large)?;
        let size = reader
            .output_buffer_size()
            .filter(|&size| size <= memory)
            .ok_or_else(large)?;
        self.remaining.decoded_bytes -= size as u64;
        while reader.next_row().map_err(rejected)?.is_some() {
            self.time_left()?;
        }
        reader.finish().map_err(rejected)?;
        Ok(())
    }
}

fn decode(
    raw: Vec<u8>,
    encoding: &str,
    limit: u64,
    deadline: Instant,
) -> Result<Vec<u8>, StoreError> {
    match encoding.trim().to_ascii_lowercase().as_str() {
        "" | "identity" if raw.len() as u64 <= limit => Ok(raw),
        "" | "identity" => Err(large()),
        "gzip" => {
            let mut inflater = flate2::read::MultiGzDecoder::new(raw.as_slice());
            let mut decoded = Vec::new();
            let mut buffer = [0; 8192];
            loop {
                if Instant::now() >= deadline {
                    return Err(large());
                }
                let n = inflater.read(&mut buffer)?;
                if n == 0 {
                    return Ok(decoded);
                }
                if decoded.len() as u64 + n as u64 > limit {
                    return Err(large());
                }
                decoded.extend_from_slice(&buffer[..n]);
            }
        }
        _ => Err(invalid()),
    }
}

fn bounded_read(input: impl Read, limit: u64) -> Result<Vec<u8>, StoreError> {
    let mut bytes = Vec::new();
    input
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(large());
    }
    Ok(bytes)
}

fn stage(store: &Store, owner: LibraryId, source: &Source) -> Result<VerifiedBlob, StoreError> {
    let descriptor = AttachmentDescriptor {
        blob: BlobId::of(&source.bytes),
        mime: source.mime.clone().try_into().map_err(rejected)?,
        length: u32::try_from(source.bytes.len()).map_err(oversized)?,
        chunk_size: std::num::NonZeroU32::MIN,
        status: AttachmentStatus::Required,
    };
    store.stage_blob(owner, &descriptor, source.bytes.as_slice())
}

impl Store {
    /// Opens an accepted browser text snapshot using its durable item identity.
    /// Previously published revisions reopen with their annotations. First open
    /// publishes only the verified retained text and performs no network I/O.
    ///
    /// # Errors
    /// Rejects unknown or mismatched items, non-snapshot sources and damaged bytes.
    pub fn open_captured_snapshot(
        &self,
        owner: LibraryId,
        capture: CaptureId,
        item: openpaper_core::ids::ItemId,
    ) -> Result<crate::OfflineReader, StoreError> {
        use rusqlite::OptionalExtension as _;
        let (record, manifest) = self
            .capture_record(owner, capture)?
            .ok_or(ContractError::UnknownEntity)?;
        if record.receipt.item != item {
            return Err(ContractError::UnknownEntity.into());
        }
        if !local_snapshot(&manifest, owner) {
            return Err(ContractError::InvalidPayload.into());
        }
        let prior: Option<String> = self.query(move |db| {
            Ok(db.query_row("SELECT revision FROM reader_revisions WHERE capture=?1 ORDER BY rowid DESC LIMIT 1", [capture.to_string()], |r|r.get(0)).optional()?)
        })?;
        let revision = if let Some(prior) = prior {
            prior.parse().map_err(|_| StoreError::Corrupt)?
        } else {
            let retained = self.open_blob(owner, capture, manifest.payload.blob)?;
            let bytes = bounded_read(retained, MAXIMUM.decoded_bytes)?;
            let mut source = Source::new("text/plain", bytes, "retained capture");
            source.observed_url = manifest
                .observed_url
                .as_ref()
                .and_then(|url| NetworkRef::parse(url.as_ref()));
            let file = stage(self, owner, &source)?;
            PublicationFiles {
                store: self,
                owner,
                capture,
                source: &file,
                resources: &[],
            }
            .commit_bound(&prepare(source, Policy::default()), Some(&record.receipt))?
            .identity()
        };
        self.reopen_bound(owner, capture, revision, Some(record.receipt))
    }

    /// Acquires and publishes an accepted local capture. Deferred URLs use a fresh
    /// credential-free curl process per validated peer. Captured source bytes are authoritative.
    /// Supported remote image preservation currently decodes static PNG; other images remain missing.
    ///
    /// # Errors
    /// Reports an unknown capture, a transport or budget failure, or a persistence error.
    /// HTTP authentication failures are recorded as awaiting login for deferred URL captures.
    pub fn acquire_local(
        &self,
        owner: LibraryId,
        capture: CaptureId,
        limits: AcquisitionBudget,
    ) -> Result<ReaderRevision, StoreError> {
        self.acquire_using(owner, capture, limits, &mut http::Curl)
    }

    fn acquire_using(
        &self,
        owner: LibraryId,
        capture: CaptureId,
        limits: AcquisitionBudget,
        transport: &mut dyn Transport,
    ) -> Result<ReaderRevision, StoreError> {
        if !MAXIMUM.permits(limits) {
            return Err(large());
        }
        let (_, manifest) = self
            .capture_record(owner, capture)?
            .ok_or(ContractError::UnknownEntity)?;
        let mut session = Session {
            transport,
            remaining: limits,
            deadline: Instant::now() + Duration::from_millis(limits.milliseconds),
        };
        let result = self.process_capture(owner, &manifest, &mut session);
        if let Err(error) = &result
            && manifest.kind == AcquisitionKind::UrlRequest
        {
            let status = if matches!(error, StoreError::LoginRequired) {
                AcquisitionStatus::AwaitingLogin
            } else {
                AcquisitionStatus::Retry
            };
            self.defer_acquisition(owner, capture, status)?;
        }
        result
    }

    fn process_capture(
        &self,
        owner: LibraryId,
        manifest: &crate::Manifest,
        session: &mut Session<'_>,
    ) -> Result<ReaderRevision, StoreError> {
        let entries = manifest.entries()?;
        let source_limit = if manifest.kind == AcquisitionKind::UrlRequest {
            8192
        } else {
            session.remaining.decoded_bytes
        };
        if u64::from(manifest.payload.length) > source_limit {
            return Err(large());
        }
        let retained = self.open_blob(owner, manifest.capture, manifest.payload.blob)?;
        let source = if manifest.kind == AcquisitionKind::UrlRequest {
            let bytes = bounded_read(retained, 8192)?;
            let url = NetworkRef::parse(std::str::from_utf8(&bytes).map_err(rejected)?)
                .ok_or_else(invalid)?;
            session.fetch(&url)?
        } else {
            let bytes = bounded_read(retained, session.remaining.decoded_bytes)?;
            session.remaining.decoded_bytes -= bytes.len() as u64;
            let mut original =
                Source::new(manifest.payload.mime.as_ref(), bytes, "retained capture");
            original.observed_url = manifest
                .observed_url
                .as_ref()
                .and_then(|url| NetworkRef::parse(url.as_ref()));
            original
        };
        let source_file = stage(self, owner, &source)?;
        let prepared = prepare(source, Policy::default());
        let refs = prepared.preservation_requests();
        if refs.len() > 256 {
            return Err(large());
        }
        let images = prepared.asset_requests();
        let mut files = HashMap::new();
        for reference in &refs {
            let captured = entries.clone().any(|(name, _)| name == Some(*reference));
            if !captured && !files.contains_key(reference.as_str()) {
                let proof = session
                    .preserve(self, owner, reference, images.contains(reference))
                    .ok();
                files.insert(reference.as_str(), proof);
            }
        }
        let resources = refs
            .into_iter()
            .map(|url| Asset {
                url: url.as_str(),
                file: files.get(url.as_str()).and_then(Option::as_ref),
            })
            .collect::<Vec<_>>();
        publish(
            &prepared,
            PublicationFiles {
                store: self,
                owner,
                capture: manifest.capture,
                source: &source_file,
                resources: &resources,
            },
        )
    }
}

#[cfg(test)]
mod tests;
