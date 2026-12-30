//! Author and recover one archive mutation using the same local revision and sequence as other edits.
use super::Intent;
use crate::{PreparedEdit, error_text};
use openpaper_core::{
    library::{CommandReceipt, LibraryState},
    wire::{EncodedRequest, ReplicaBinding},
};
use wasm_bindgen::prelude::*;

fn selection(metadata: &str) -> Result<(ReplicaBinding, Intent), String> {
    if metadata.len() > 4096 {
        return Err("Oversized archive selection".into());
    }
    let (binding, item, target, operation, sequence): (ReplicaBinding, &str, &str, &str, u32) =
        serde_json::from_str(metadata).map_err(error_text)?;
    Ok((binding, Intent::new(item, target, operation, sequence)?))
}

fn reserve(
    state: &mut LibraryState,
    binding: &ReplicaBinding,
    intent: &Intent,
    prior: Option<&CommandReceipt>,
) -> Result<CommandReceipt, String> {
    state
        .reserve_downloaded_lifecycle(
            intent.item,
            intent.lifecycle,
            intent.identity(binding)?,
            prior,
        )
        .map_err(error_text)
}

fn body(intent: &Intent, receipt: &CommandReceipt, generation: u32) -> Result<Vec<u8>, String> {
    let inner = receipt
        .encoded_request()
        .ok_or("Missing archive mutation frame")?;
    intent.wrap(inner.bytes(), generation)
}

/// Prepare one atomic library write set from a verified download checkpoint.
///
/// The metadata tuple is `[current binding, item, target, operation, next sequence]`.
/// The caller compares the library and download generations, verifies that the
/// operation receipt and earlier outbox entries are absent, then commits all rows
/// together. The receipt retains the inner frame; request and hash cover the V2 POST.
///
/// # Errors
/// Rejects a mismatched local image, missing sequence history, unconfirmed items,
/// stale allocation, foreign checkpoints, or unsupported targets.
#[wasm_bindgen]
pub fn reserve_article_edit(
    intent_json: &str,
    cursor: &str,
    image: &[u8],
    revision: u64,
    state_image: &[u8],
) -> Result<PreparedEdit, String> {
    let (binding, intent) = selection(intent_json)?;
    let generation = intent.confirmed_generation(&binding, cursor, image)?;
    if state_image.is_empty() && binding.last_sequence != 0 {
        return Err("Missing existing authoring state".into());
    }
    let mut state =
        PreparedEdit::restore_state(binding.local, Some(&binding), revision, state_image)?;
    let receipt = reserve(&mut state, &binding, &intent, None)?;
    let request = EncodedRequest::new(body(&intent, &receipt, generation)?);
    PreparedEdit::from_receipt(&state, &receipt, Some(&request), false)
}

/// Verify stored V2 bytes before sending a recovered archive or restore.
///
/// Supply the current library binding and original item, target, operation and
/// reserved sequence. Later edits may have increased the library revision and
/// device sequence. Only the original stored request is eligible for transmission.
///
/// # Errors
/// Rejects inconsistent library or receipt headers, an unreserved sequence,
/// a changed intent or a byte difference from the receipted request wrapper.
#[wasm_bindgen]
pub fn verify_article_retry(
    intent_json: &str,
    revision: u64,
    state_image: &[u8],
    receipt_revision: u64,
    receipt_image: &[u8],
    request: &[u8],
) -> Result<(), String> {
    let (binding, intent) = selection(intent_json)?;
    let mut state = LibraryState::restore_at(binding.local, revision, Some(&binding), state_image)
        .map_err(error_text)?;
    let subsequent = binding
        .last_sequence
        .checked_sub(intent.sequence)
        .ok_or("Unreserved archive sequence")?;
    if revision
        .checked_sub(receipt_revision)
        .is_none_or(|elapsed| elapsed < u64::from(subsequent))
    {
        return Err("Receipt revision disagrees with device sequence".into());
    }
    let prior = CommandReceipt::restore_at(
        binding.local,
        receipt_revision,
        Some(&intent.identity(&binding)?),
        receipt_image,
    )
    .map_err(error_text)?;
    let receipt = reserve(&mut state, &binding, &intent, Some(&prior))?;
    // The receiver only confirms immutable first-generation plaintext.
    if body(&intent, &receipt, 1)? != request {
        return Err("Pending bytes disagree with archive receipt".into());
    }
    Ok(())
}
