//! Reserve a complete manual order from the same snapshot the reader displayed.
use super::mutation::{self, Generations, PostReceipt};
use crate::{PreparedEdit, error_text, members};
use openpaper_core::{
    ids::{ItemId, OperationId},
    library::{DownloadedSelection, LibraryCommand},
    policy::BoundedList,
    wire::{MutationEnvelopeV1, ReplicaBinding, WireMessage},
};
use std::collections::HashSet;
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

fn original(raw: &str) -> Result<DownloadedSelection, String> {
    let items = serde_json::from_str(bounded(raw)?).map_err(error_text)?;
    selection(raw, items)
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

/// Return the complete proposed ID array for a move on the filtered shelf.
///
/// Supply `[completeIDs, visibleIDs, sourceID, destinationID]` for the verified
/// downloaded plaintext shelf. Use the complete manual order, including hidden
/// items, and its visible subsequence in display order.
/// [`reserve_order_edit`] separately checks the proposal against durable state.
///
/// Before marshaling into Wasm, bound each list to 2–4096 distinct item IDs and
/// the entire tuple to 4096 UTF-8 bytes plus 44 per list entry across both lists
/// (364,544 bytes maximum). The two endpoints fit within the 4096-byte allowance.
///
/// # Errors
/// Rejects oversized input, malformed tuples, noncanonical item IDs, invalid
/// groups, out-of-order subsequences and endpoints that are hidden or equal.
#[wasm_bindgen]
pub fn move_visible_order(choice_json: &str) -> Result<String, String> {
    if choice_json.len() > METADATA_LIMIT + ITEM_BYTES * (2 * 4096) {
        return Err("Oversized visible order".into());
    }
    let (complete, visible, source, destination): (Items, Items, ItemId, ItemId) =
        serde_json::from_str(choice_json).map_err(error_text)?;
    let entries = complete.as_ref().len() + visible.as_ref().len();
    if choice_json.len() > METADATA_LIMIT + ITEM_BYTES * entries {
        return Err("Oversized order metadata".into());
    }
    let complete = DownloadedSelection::group(complete.into()).map_err(error_text)?;
    let visible = DownloadedSelection::group(visible.into()).map_err(error_text)?;
    let proposed = complete
        .move_visible(&visible, source, destination)
        .map_err(error_text)?;
    serde_json::to_string(proposed.items()).map_err(error_text)
}

/// Check `[items, operationOrNull]` before accessing storage or a session.
///
/// Wasm copies arguments before Rust runs. Before calling, limit the choice
/// to 4096 UTF-8 bytes plus 44 per item, at most 184,320 bytes.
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
/// Store the displayed order separately in the trusted operation marker in
/// this same transaction. Recovery compares that original with the receipt.
///
/// Before Wasm copies arguments, limit each JSON string to 4096 UTF-8 bytes
/// plus 44 per item, at most 184,320 bytes. A browser download holds at most
/// 256 articles. Require 1–512 printable non-space ASCII bytes for the cursor,
/// at most 4 MiB for the download and 64 MiB for the authoring image.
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
    if !super::token(cursor) {
        return Err("Invalid order checkpoint cursor".into());
    }
    let (binding, envelope) = intent(intent_json)?;
    let expected = original(expected_order_json)?;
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
    PostReceipt::Order(expected.items()).bind(mutation::prepared(&state, &receipt, &generations)?)
}

/// Verify the original order POST after later edits or downloads.
///
/// Supply `[currentBinding, proposedItems, operation, reservedSequence]` and
/// the opaque receipt returned by [`reserve_order_edit`]. Read `expected_order_json`
/// independently from the trusted marker committed with this reservation.
/// It must contain the displayed order before the edit. Never derive it from
/// the receipt, the POST or a newer download. These local consistency checks
/// cannot authenticate a completely replaced database.
///
/// Before Wasm copies arguments, limit each JSON string to 4096 UTF-8 bytes
/// plus 44 per item, at most 184,320 bytes. Limit the authoring image to 64 MiB,
/// the receipt to 3 MiB and the POST to 1 MiB.
///
/// # Errors
/// Rejects invalid bindings, malformed orders, unreserved sequences, stale state
/// or receipts and changes to the original identity, order or POST bytes.
#[wasm_bindgen]
pub fn verify_order_retry(
    intent_json: &str,
    expected_order_json: &str,
    revision: u64,
    state_image: &[u8],
    receipt_revision: u64,
    receipt_image: &[u8],
    request: &[u8],
) -> Result<(), String> {
    let (binding, envelope) = intent(intent_json)?;
    let expected = original(expected_order_json)?;
    let before = expected.items();
    let after = envelope.command.target_items();
    // Both lists already contain distinct IDs. No current feed is needed.
    let original_ids: HashSet<_> = before.iter().copied().collect();
    if before == after
        || before.len() != after.len()
        || after.iter().any(|id| !original_ids.contains(id))
    {
        return Err("Expected a changed permutation of the original order".into());
    }
    let receipt = PostReceipt::Order(before).inner(receipt_image, request)?;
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
/// Use the trusted current binding and the verified pending operation. The
/// service response cannot establish local library identity or prove reservation.
/// Before Wasm copies arguments, limit the intent to 4096 UTF-8 bytes plus
/// 44 per item, at most 184,320 bytes. Limit the POST to 1 MiB and the reply
/// to 4096 bytes.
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
