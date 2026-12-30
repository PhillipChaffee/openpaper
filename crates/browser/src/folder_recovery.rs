//! Verification for the browser's existing ordered V1 folder outbox.
use crate::error_text;
use openpaper_core::{
    ids::{OperationId, PayloadHash},
    library::{CommandReceipt, LibraryCommand, LibraryState},
    wire::{MutationOutcomeV1, ReplicaBinding, TerminalResult},
};
use wasm_bindgen::prelude::*;

/// The identity of a verified folder creation and the data needed to check its reply.
#[wasm_bindgen(getter_with_clone)]
#[derive(Debug)]
pub struct VerifiedFolder {
    /// Original sequence in this replica's shared outbox.
    #[wasm_bindgen(readonly)]
    pub sequence: u32,
    /// Folder ID from the verified command.
    #[wasm_bindgen(readonly)]
    pub folder: String,
    operation: OperationId,
    payload_hash: PayloadHash,
}

#[wasm_bindgen]
impl VerifiedFolder {
    /// Check the raw HTTP 200 response from POST /v1/mutations.
    /// Returns `Accepted` for a newly created folder or `NoOp` for an existing one.
    /// A repeated delivery may return the original terminal response.
    ///
    /// # Errors
    /// Rejects an oversized or malformed response, a different operation or command
    /// hash, and results the service cannot produce for a browser folder creation.
    pub fn outcome(&self, reply: &[u8]) -> Result<String, String> {
        if reply.len() > 4096 {
            return Err("Oversized folder outcome".into());
        }
        let outcome: MutationOutcomeV1 = serde_json::from_slice(reply).map_err(error_text)?;
        if outcome.operation != self.operation || outcome.payload_hash != self.payload_hash {
            return Err("Folder outcome does not match this operation".into());
        }
        match outcome.result {
            TerminalResult::Accepted => Ok("Accepted".into()),
            TerminalResult::NoOp => Ok("NoOp".into()),
            _ => Err("Unsupported folder outcome".into()),
        }
    }
}

/// Verify the original V1 request without allocating a sequence or applying another edit.
///
/// Supply the independently selected binding and operation key, the current optimistic
/// image, and the receipt from the matching library row. The caller must send these
/// exact request bytes in sequence order and recheck the durable selection before
/// acknowledging the operation. A later authoring revision may own a higher sequence.
///
/// # Errors
/// Rejects foreign or damaged images, an inconsistent revision or sequence, a
/// non-folder command, a different identity, and any difference in the request bytes.
#[wasm_bindgen]
pub fn verify_folder_retry(
    binding_json: &str,
    operation: &str,
    revision: u64,
    state_image: &[u8],
    receipt_revision: u64,
    receipt_image: &[u8],
    request: &[u8],
) -> Result<VerifiedFolder, String> {
    if binding_json.len() > 4096 {
        return Err("Oversized folder selection".into());
    }
    let binding: ReplicaBinding = serde_json::from_str(binding_json).map_err(error_text)?;
    let operation = operation.parse::<OperationId>().map_err(error_text)?;
    let mut state = LibraryState::restore_at(binding.local, revision, Some(&binding), state_image)
        .map_err(error_text)?;
    let prior = CommandReceipt::restore(binding.local, receipt_image).map_err(error_text)?;
    let mutation = prior.mutation().ok_or("Missing folder mutation")?;
    let LibraryCommand::CreateFolder { folder } = mutation.command else {
        return Err("Expected a folder creation".into());
    };
    let identity = &mutation.identity;
    if identity.operation != operation || !identity.base.as_ref().is_empty() {
        return Err("Folder identity does not match this browser operation".into());
    }
    let later = binding
        .last_sequence
        .checked_sub(identity.sequence)
        .ok_or("Folder sequence was not allocated")?;
    if prior.revision != receipt_revision
        || revision
            .checked_sub(receipt_revision)
            .is_none_or(|delta| delta < u64::from(later))
    {
        return Err("Folder receipt revision disagrees with the authoring image".into());
    }
    // The shared authoring check validates the binding and canonical inner frame.
    // A checked prior returns its original receipt without materializing another edit.
    let replay = state
        .apply_with_prior(&mutation.command, Some(identity.clone()), Some(&prior))
        .map_err(error_text)?;
    replay
        .encoded_request()
        .ok_or("Missing folder frame")?
        .check_retry(request)
        .map_err(error_text)?;
    Ok(VerifiedFolder {
        sequence: identity.sequence,
        folder: folder.to_string(),
        operation,
        payload_hash: mutation.payload_hash,
    })
}
