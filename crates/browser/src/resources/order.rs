//! Reserve a complete manual order from the same snapshot the reader displayed.
use super::mutation::{self, Generations, PostReceipt};
use crate::{PreparedEdit, error_text, members};
use openpaper_core::{
    ids::{ItemId, OperationId},
    library::{DownloadedSelection, LibraryCommand},
    policy::BoundedList,
    wire::{MutationEnvelopeV1, ReplicaBinding, WireMessage},
};
use wasm_bindgen::prelude::*;

type Items = BoundedList<ItemId, 4096>;
// A canonical item ID takes 41 bytes plus two quotes and a comma.
const ITEM_BYTES: usize = 44;
const METADATA_LIMIT: usize = 4096;

fn bounded(raw: &str) -> Result<&str, String> {
    if raw.len() > METADATA_LIMIT + ITEM_BYTES * 4096 {
        return Err("Oversized manual order".into());
    }
    Ok(raw)
}

fn selection(raw: &str, items: Items) -> Result<DownloadedSelection, String> {
    if raw.len() > METADATA_LIMIT + ITEM_BYTES * items.as_ref().len() {
        return Err("Oversized order metadata".into());
    }
    DownloadedSelection::group(items.into()).map_err(error_text)
}

fn intent(raw: &str) -> Result<(ReplicaBinding, MutationEnvelopeV1), String> {
    let (binding, items, operation, sequence): (ReplicaBinding, Items, OperationId, u32) =
        serde_json::from_str(bounded(raw)?).map_err(error_text)?;
    // Serde accepts positional structs. Require all six binding and three destination keys.
    if members(raw.as_bytes()) != 9 {
        return Err("Expected named replica fields".into());
    }
    let command = LibraryCommand::Reorder {
        items: selection(raw, items)?.items().to_vec(),
    };
    let identity = mutation::identity(&binding, operation, sequence)?;
    let envelope =
        MutationEnvelopeV1::new(&binding.remote, identity, &command).map_err(error_text)?;
    Ok((binding, envelope))
}

/// Check `[items, operationOrNull]` before accessing storage or a session.
///
/// # Errors
/// Rejects malformed or oversized tuples, invalid identifiers and lists outside
/// the command limit of 2 to 4096 distinct articles. Reservation checks membership.
#[wasm_bindgen]
pub fn validate_order_choice(choice_json: &str) -> Result<(), String> {
    let (items, _): (Items, Option<OperationId>) =
        serde_json::from_str(bounded(choice_json)?).map_err(error_text)?;
    selection(choice_json, items)?;
    Ok(())
}

/// Reserve `[binding, items, operation, nextSequence]` against the displayed order.
///
/// Supply the original complete ID array as `expected_order_json`. Include all
/// articles, even archived and trashed ones, in both lists. The caller checks for
/// prior receipts and earlier outbox entries and commits the write set against
/// both checkpoints atomically. Only a confirmed feed effect changes the order.
///
/// # Errors
/// Rejects stale or incomplete snapshots, unchanged orders, changes to the set
/// of articles, unsupported generations, confirmed operation reuse, mismatched
/// replicas, malformed choices and gaps in the shared authoring sequence.
#[wasm_bindgen]
pub fn reserve_order_edit(
    intent_json: &str,
    expected_order_json: &str,
    cursor: &str,
    image: &[u8],
    revision: u64,
    state_image: &[u8],
) -> Result<PreparedEdit, String> {
    let (binding, envelope) = intent(intent_json)?;
    let expected: Items =
        serde_json::from_str(bounded(expected_order_json)?).map_err(error_text)?;
    let expected = selection(expected_order_json, expected)?;
    let identity = &envelope.identity;
    let (view, confirmed) = mutation::download(
        &binding,
        identity.operation,
        identity.sequence,
        cursor,
        image,
    )?;
    if view.position != view.high_water {
        return Err("Finish downloading the snapshot before reordering".into());
    }
    // Every confirmed summary participates, independent of feed or display order.
    let mut generations = Generations::new();
    for article in &view.summaries {
        if article.generation != 1 {
            return Err("Unsupported article generation".into());
        }
        generations.insert(article.id.to_string(), article.generation);
    }
    let mut state = mutation::authoring_state(&binding, revision, state_image)?;
    let receipt = state
        .reserve_downloaded_order(
            &envelope.command,
            expected.items(),
            identity.clone(),
            &confirmed,
        )
        .map_err(error_text)?;
    PostReceipt::Order.bind(mutation::prepared(&state, &receipt, &generations)?)
}

/// Verify the original order POST after later edits or downloads.
///
/// Supply `[currentBinding, originalItems, operation, reservedSequence]` and
/// the opaque receipt returned by [`reserve_order_edit`].
///
/// # Errors
/// Rejects invalid bindings, malformed orders, unreserved sequences, stale state
/// or receipts and changes to the original identity, order or POST bytes.
#[wasm_bindgen]
pub fn verify_order_retry(
    intent_json: &str,
    revision: u64,
    state_image: &[u8],
    receipt_revision: u64,
    receipt_image: &[u8],
    request: &[u8],
) -> Result<(), String> {
    let (binding, envelope) = intent(intent_json)?;
    let receipt = PostReceipt::Order.inner(receipt_image, request)?;
    mutation::verify_retry(
        &binding,
        &envelope,
        revision,
        state_image,
        receipt_revision,
        receipt,
        request,
    )
}

/// Check a terminal HTTP 200 reply against the tuple used by [`verify_order_retry`]
/// and the original POST.
///
/// Returns `Accepted`, `NoOp`, `RejectedInvalidState` for
/// an incomplete permutation or `RejectedDeleted` for a lost generation.
///
/// # Errors
/// Rejects malformed or unreserved intents, changed requests and oversized,
/// mismatched or unsupported outcomes.
#[wasm_bindgen]
pub fn validate_order_outcome(
    intent_json: &str,
    request: &[u8],
    reply: &[u8],
) -> Result<String, String> {
    if request.len() > WireMessage::MAX_BYTES {
        return Err("Oversized order POST".into());
    }
    let (binding, envelope) = intent(intent_json)?;
    mutation::validate_outcome(&binding, envelope, request, reply)
}
