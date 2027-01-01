//! Restores checked storage images and prepares atomic edit write sets.
use openpaper_core::{
    ids::LibraryId,
    library::{CommandReceipt, LibraryCommand, LibraryState},
    wire::{EncodedRequest, MutationIdentity, ReplicaBinding},
};
use wasm_bindgen::prelude::*;

/// Byte images and independent metadata for one proposed browser edit.
#[wasm_bindgen(getter_with_clone)]
#[derive(Debug)]
pub struct PreparedEdit {
    /// Authoring image after the edit. Download reservations advance only its revision and sequence.
    pub state: Vec<u8>,
    /// Receipt image for the scoped operation lookup.
    pub receipt: Vec<u8>,
    /// Frozen request for the original destination, absent for local edits.
    pub request: Option<Vec<u8>>,
    /// Original request digest for verified retry.
    pub hash: Option<String>,
    /// Store revision of the operation, including for retries.
    pub revision: u64,
    /// Updated binding including its allocated sequence.
    pub binding: String,
    /// Whether the operation already had a durable receipt.
    pub replay: bool,
}

/// Prepare an edit against the independently selected checkpoint and prior receipt.
///
/// The caller looks up the operation under its library and compares the same database
/// generation at commit. Empty images identify missing rows, whose revision must be zero.
///
/// # Errors
/// Rejects malformed command metadata, invalid images, altered retries and foreign scope.
#[wasm_bindgen]
pub fn prepare_edit(
    metadata: &str,
    revision: u64,
    state_image: &[u8],
    prior_revision: u64,
    receipt_image: &[u8],
) -> Result<PreparedEdit, String> {
    type Edit = (
        LibraryId,
        Option<ReplicaBinding>,
        LibraryCommand,
        Option<MutationIdentity>,
    );
    let (library, binding, command, identity): Edit =
        serde_json::from_str(metadata).map_err(crate::error_text)?;
    let mut state = PreparedEdit::restore_state(library, binding.as_ref(), revision, state_image)?;
    let prior = if prior_revision == 0 && receipt_image.is_empty() {
        None
    } else {
        Some(
            CommandReceipt::restore_at(library, prior_revision, identity.as_ref(), receipt_image)
                .map_err(crate::error_text)?,
        )
    };
    let receipt = state
        .apply_with_prior(&command, identity, prior.as_ref())
        .map_err(crate::error_text)?;
    PreparedEdit::from_receipt(&state, &receipt, receipt.encoded_request(), prior.is_some())
}

impl PreparedEdit {
    /// Restore the caller-selected optimistic checkpoint or initialize an empty one.
    pub(crate) fn restore_state(
        library: LibraryId,
        binding: Option<&ReplicaBinding>,
        revision: u64,
        state_image: &[u8],
    ) -> Result<LibraryState, String> {
        Ok(if revision == 0 && state_image.is_empty() {
            let mut empty = LibraryState::new(library);
            if let Some(scope) = binding {
                empty.bind(scope.clone()).map_err(crate::error_text)?;
            }
            empty
        } else {
            LibraryState::restore_at(library, revision, binding, state_image)
                .map_err(crate::error_text)?
        })
    }

    /// Package the original receipt and transport bytes with the updated library state.
    pub(crate) fn from_receipt(
        state: &LibraryState,
        receipt: &CommandReceipt,
        request: Option<&EncodedRequest>,
        replay: bool,
    ) -> Result<Self, String> {
        Ok(Self {
            state: state.snapshot().map_err(crate::error_text)?,
            receipt: receipt.snapshot().map_err(crate::error_text)?,
            request: request.map(|r| r.bytes().to_vec()),
            hash: request.map(|r| r.hash().to_string()),
            revision: receipt.revision,
            binding: serde_json::to_string(&state.binding()).map_err(crate::error_text)?,
            replay,
        })
    }
}

/// Confirmed server projection stored atomically with its next opaque cursor.
#[wasm_bindgen(getter_with_clone)]
#[derive(Debug)]
pub struct PreparedPage {
    /// Cursor carried by the validated change batch.
    pub cursor: String,
    /// Confirmed state image, independent of the optimistic edit view.
    pub state: Vec<u8>,
    /// Last materialized position.
    pub position: u32,
    /// Inclusive boundary to retain until all changes in this snapshot arrive.
    pub high_water: u32,
    /// Confirmed projection revision.
    pub revision: u64,
}

/// Apply a checked changes frame to its independently selected replica.
///
/// # Errors
/// Rejects mismatched source, epoch, malformed or skipped changes and stale checkpoints.
#[wasm_bindgen]
pub fn prepare_page(
    binding_json: &str,
    revision: u64,
    position: u32,
    image: &[u8],
    frame: &[u8],
) -> Result<PreparedPage, String> {
    use openpaper_core::{
        library::ConfirmedProjection,
        wire::{WireMessage, WirePayload},
    };
    let mut binding: ReplicaBinding =
        serde_json::from_str(binding_json).map_err(crate::error_text)?;
    // Confirmed pages never allocate the optimistic outbox sequence.
    binding.last_sequence = 0;
    let WirePayload::Changes(page) = WireMessage::decode(frame)
        .map_err(crate::error_text)?
        .payload
    else {
        return Err("Expected changes page".into());
    };
    let records = page.changes.as_ref();
    if records.is_empty() && position != page.high_water {
        return Err("Empty page before the snapshot boundary".into());
    }
    let mut previous = position;
    for record in records {
        if previous.checked_add(1) != Some(record.position.get()) {
            return Err("Noncontiguous change page".into());
        }
        previous = record.position.get();
    }
    let mut projection = if revision == 0 && position == 0 && image.is_empty() {
        ConfirmedProjection::new(binding.local, binding.clone())
    } else {
        ConfirmedProjection::restore_at(binding.local, revision, &binding, position, image)
    }
    .map_err(crate::error_text)?;
    projection
        .apply_changes(&binding.remote, &page)
        .map_err(crate::error_text)?;
    Ok(PreparedPage {
        cursor: page.cursor.as_ref().to_owned(),
        high_water: page.high_water,
        position: projection.position(),
        revision: projection.state().revision(),
        state: projection.snapshot().map_err(crate::error_text)?,
    })
}
