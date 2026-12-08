//! One registered local-library connection. Incomplete transfers replay from Begin.
use openpaper_core::{
    ids::{BlobId, CaptureId, ItemId, LibraryId},
    policy::ContractError,
    wire::{
        AttachmentDescriptor, AttachmentStatus, CaptureEnvelopeV1, CaptureMessageV1,
        CaptureReceiptV1, Destination, EncodedRequest, WireMessage, WirePayload,
    },
};
use openpaper_storage::{Store, StoreError};
use std::{
    collections::{HashMap, hash_map::Entry},
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
};

/// State observed by one registered capture connection.
#[derive(Debug)]
pub enum Reply {
    /// No active transfer or committed receipt.
    Unknown,
    /// More transfer data or a commit is required.
    Pending,
    /// Receipt for the exact Begin bytes in the registered local library.
    Committed(CaptureReceiptV1),
}

struct Transfer {
    manifest: CaptureEnvelopeV1,
    begin: EncodedRequest,
    files: HashMap<BlobId, File>,
}

impl Transfer {
    fn assets(&self) -> impl Iterator<Item = &AttachmentDescriptor> {
        std::iter::once(&self.manifest.payload)
            .chain(self.manifest.attachments.as_ref())
            .filter(|asset| asset.status != AttachmentStatus::Missing)
    }

    fn chunk(&mut self, blob: BlobId, index: u32, bytes: &[u8]) -> Result<(), StoreError> {
        let asset = self
            .assets()
            .find(|asset| asset.blob == blob)
            .ok_or(StoreError::InvalidBlob)?;
        let size = asset.chunk_size.get();
        let offset = index.checked_mul(size).ok_or(StoreError::InvalidBlob)?;
        let remaining = asset
            .length
            .checked_sub(offset)
            .ok_or(StoreError::InvalidBlob)?;
        if bytes.is_empty() || bytes.len() != remaining.min(size) as usize {
            return Err(StoreError::InvalidBlob);
        }
        let file = match self.files.entry(blob) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => entry.insert(tempfile::tempfile()?),
        };
        let offset = u64::from(offset);
        let current = file.metadata()?.len();
        if offset > current {
            return Err(StoreError::InvalidBlob);
        }
        file.seek(SeekFrom::Start(offset))?;
        if offset == current {
            if let Err(err) = file.write_all(bytes) {
                file.set_len(current)?;
                return Err(err.into());
            }
        } else {
            let mut saved = vec![0; bytes.len()];
            file.read_exact(&mut saved)?;
            if saved != bytes {
                return Err(StoreError::InvalidBlob);
            }
        }
        Ok(())
    }

    fn commit(&self, store: &Store, library: LibraryId) -> Result<CaptureReceiptV1, StoreError> {
        let mut staged = HashMap::new();
        for asset in self.assets() {
            if staged.contains_key(&asset.blob) {
                continue;
            }
            let verified = if asset.length == 0 {
                store.stage_blob(library, asset, std::io::empty())?
            } else {
                let mut source = self.files.get(&asset.blob).ok_or(StoreError::InvalidBlob)?;
                source.rewind()?;
                store.stage_blob(library, asset, source)?
            };
            staged.insert(asset.blob, verified);
        }
        let item: ItemId = format!("item:{}", uuid::Uuid::new_v4())
            .parse()
            .map_err(|_| ContractError::InvalidPayload)?;
        store.commit_capture(
            library,
            self.begin.clone(),
            &staged.into_values().collect::<Vec<_>>(),
            item,
            None,
        )
    }
}

/// One connection bound to the local library selected by the trusted registration.
pub struct Receiver<'store> {
    store: &'store Store,
    library: LibraryId,
    transfer: Option<Transfer>,
    rejected: Vec<CaptureId>,
}

impl std::fmt::Debug for Receiver<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Receiver")
            .field("library", &self.library)
            .finish_non_exhaustive()
    }
}

impl<'store> Receiver<'store> {
    /// Opens a connection after the launcher has authenticated the caller and library.
    #[must_use]
    pub const fn new(store: &'store Store, library: LibraryId) -> Self {
        Self {
            store,
            library,
            transfer: None,
            rejected: Vec::new(),
        }
    }

    fn committed(
        &mut self,
        capture: CaptureId,
        proposed: Option<&[u8]>,
    ) -> Result<Option<CaptureReceiptV1>, StoreError> {
        // Bound conflict tracking per port. At capacity the sender must reconnect.
        if self.rejected.len() >= 64 || self.rejected.contains(&capture) {
            return Err(ContractError::ChangedPayload.into());
        }
        let Some(saved) = self.store.capture(self.library, capture)? else {
            return Ok(None);
        };
        let active = self
            .transfer
            .take_if(|transfer| transfer.manifest.capture == capture);
        if saved.receipt.destination != Destination::Local(self.library) {
            return Err(ContractError::ForeignLibrary.into());
        }
        if active
            .as_ref()
            .is_some_and(|transfer| saved.original.bytes() != transfer.begin.bytes())
            || proposed.is_some_and(|bytes| saved.original.bytes() != bytes)
        {
            self.rejected.push(capture);
            return Err(ContractError::ChangedPayload.into());
        }
        Ok(Some(saved.receipt))
    }

    fn begin(&mut self, envelope: CaptureEnvelopeV1, bytes: &[u8]) -> Result<Reply, StoreError> {
        if envelope.destination != Destination::Local(self.library) {
            return Err(ContractError::ForeignLibrary.into());
        }
        if let Some(receipt) = self.committed(envelope.capture, Some(bytes))? {
            return Ok(Reply::Committed(receipt));
        }
        if let Some(active) = &self.transfer
            && active.manifest.capture != envelope.capture
        {
            self.committed(active.manifest.capture, None)?;
        }
        if let Some(active) = &self.transfer {
            active.begin.check_retry(bytes)?;
        } else {
            let transfer = Transfer {
                manifest: envelope,
                begin: EncodedRequest::new(bytes.to_vec()),
                files: HashMap::new(),
            };
            if transfer.manifest.payload.status == AttachmentStatus::Missing
                || transfer
                    .assets()
                    .any(|asset| asset.chunk_size.get().min(asset.length) > 65_536)
            {
                return Err(StoreError::InvalidBlob);
            }
            self.transfer = Some(transfer);
        }
        Ok(Reply::Pending)
    }

    fn finish(&mut self, capture: CaptureId, publish: bool) -> Result<Reply, StoreError> {
        if let Some(receipt) = self.committed(capture, None)? {
            return Ok(Reply::Committed(receipt));
        }
        let Some(active) = self
            .transfer
            .as_ref()
            .filter(|t| t.manifest.capture == capture)
        else {
            return Ok(Reply::Unknown);
        };
        if !publish {
            return Ok(Reply::Pending);
        }
        match active.commit(self.store, self.library) {
            Ok(receipt) => {
                self.transfer = None;
                Ok(Reply::Committed(receipt))
            }
            Err(error) => self
                .committed(capture, None)?
                .map_or(Err(error), |receipt| Ok(Reply::Committed(receipt))),
        }
    }

    /// Validates and applies one capture frame using the exact encoded body.
    ///
    /// # Errors
    /// Rejects malformed or misaddressed input, changed retries and failed storage operations.
    pub fn receive(&mut self, bytes: &[u8]) -> Result<Reply, StoreError> {
        let WirePayload::Capture(message) = WireMessage::decode(bytes)?.payload else {
            return Err(ContractError::InvalidPayload.into());
        };
        match message {
            CaptureMessageV1::Begin(envelope) => self.begin(envelope, bytes),
            CaptureMessageV1::Chunk {
                capture,
                blob,
                index,
                bytes,
            } => {
                let active = self
                    .transfer
                    .as_mut()
                    .filter(|transfer| transfer.manifest.capture == capture)
                    .ok_or(ContractError::InvalidState)?;
                active.chunk(blob, index, bytes.as_ref())?;
                Ok(Reply::Pending)
            }
            CaptureMessageV1::Commit(capture) => self.finish(capture, true),
            CaptureMessageV1::Status(capture) => self.finish(capture, false),
        }
    }
}
