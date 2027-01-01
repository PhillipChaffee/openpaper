//! Author and recover one article mutation using the same local revision and sequence as other edits.
use super::{mutation, selection};
use crate::{PreparedEdit, error_text};
use wasm_bindgen::prelude::*;

/// Prepare one atomic library write set from a verified download checkpoint.
///
/// The metadata tuple is `[current binding, item or ordered items, target, operation, next sequence]`.
/// Supply an item string or an array of 2–256 distinct item strings.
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
    let generations = intent.confirmed_generations(&binding, cursor, image)?;
    let mut state = mutation::authoring_state(&binding, revision, state_image)?;
    let receipt = state
        .reserve_downloaded_selection(
            &intent.selection,
            intent.target,
            mutation::identity(&binding, intent.operation, intent.sequence)?,
            None,
        )
        .map_err(error_text)?;
    mutation::prepared(&state, &receipt, &generations)
}

/// Verify stored V2 bytes before sending a recovered article edit.
///
/// Supply the current library binding and original item or ordered group, target, operation and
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
    mutation::verify_retry(
        &binding,
        &intent.envelope(&binding)?,
        revision,
        state_image,
        receipt_revision,
        receipt_image,
        request,
    )
}
