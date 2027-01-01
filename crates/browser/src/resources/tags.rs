//! Author explicit tag actions from a verified plaintext download.
use super::mutation::{self, Generations};
use crate::{PreparedEdit, error_text, members};
use openpaper_core::{
    ids::{OperationId, PayloadHash},
    library::LibraryCommand,
    wire::{MutationEnvelopeV1, ReplicaBinding, WireMessage},
};
use wasm_bindgen::prelude::*;

// Up to 4096 observed additions, each a 47-byte membership ID plus quotes and a comma.
const METADATA_LIMIT: usize = 4096;
const ADDITION_BYTES: usize = 50;

fn bounded(input: &str) -> Result<&str, String> {
    if input.len() > METADATA_LIMIT + 4096 * ADDITION_BYTES {
        return Err("Oversized tag action".into());
    }
    Ok(input)
}

// Serde also accepts positional arrays for structs. Require all object fields,
// including the six binding fields and the three remote destination fields.
fn check_command(raw: &str, command: &LibraryCommand, binding_fields: usize) -> Result<(), String> {
    command.validate_tag_choice().map_err(error_text)?;
    let (fields, additions) = match command {
        LibraryCommand::CreateTag { .. } => (2, 0),
        LibraryCommand::RemoveTag { observed, .. } => (4, observed.as_ref().len()),
        _ => (4, 0),
    };
    if raw.len() > METADATA_LIMIT + additions * ADDITION_BYTES {
        return Err("Oversized tag metadata".into());
    }
    if members(raw.as_bytes()) != binding_fields + fields {
        return Err("Expected named tag action fields".into());
    }
    Ok(())
}

fn intent(raw: &str) -> Result<(ReplicaBinding, MutationEnvelopeV1), String> {
    let (binding, command, operation, sequence): (
        ReplicaBinding,
        LibraryCommand,
        OperationId,
        u32,
    ) = serde_json::from_str(bounded(raw)?).map_err(error_text)?;
    check_command(raw, &command, 9)?;
    let identity = mutation::identity(&binding, operation, sequence)?;
    let envelope =
        MutationEnvelopeV1::new(&binding.remote, identity, &command).map_err(error_text)?;
    Ok((binding, envelope))
}

/// Check `[command, operationOrNull]` before accessing a session or local storage.
///
/// Supply the existing `CreateTag`, `AddTag` or `RemoveTag` command with typed IDs only.
/// Removal lists all live membership additions in ascending ID order.
///
/// # Errors
/// Rejects oversized or malformed tuples, other commands, invalid IDs and empty,
/// repeated or out-of-order observations. Reservation checks the confirmed state.
#[wasm_bindgen]
pub fn validate_tag_choice(choice_json: &str) -> Result<(), String> {
    let (command, _): (LibraryCommand, Option<OperationId>) =
        serde_json::from_str(bounded(choice_json)?).map_err(error_text)?;
    check_command(choice_json, &command, 0)
}

// The inner command receipt alone also exists for ordinary connected edits.
// Tag reservations prefix it with a local version and the 64-byte hex digest
// of the exact V2 POST. Keep the whole record within the core receipt limit.
const TAG_RECEIPT: &[u8] = b"OPT1";
const RECEIPT_LIMIT: usize = 3 << 20;

/// Reserve `[binding, command, operation, nextSequence]` against a complete V2 download.
///
/// Creation needs an absent tag. Membership edits require an existing tag and a
/// confirmed article outside Trash. Additions require a fresh ID and absent pair.
/// Removals must name every live addition to the pair. The caller checks for a
/// missing prior receipt and earlier outbox entries, then atomically commits the
/// write set against both checkpoints. Keep the opaque tag receipt with the
/// original POST for [`verify_tag_retry`]. Only the feed changes confirmed tags.
///
/// # Errors
/// Rejects invalid choices, unfinished or foreign checkpoints, observed operation reuse,
/// unsupported generations, inconsistent authoring state and sequence gaps.
#[wasm_bindgen]
pub fn reserve_tag_edit(
    intent_json: &str,
    cursor: &str,
    image: &[u8],
    revision: u64,
    state_image: &[u8],
) -> Result<PreparedEdit, String> {
    let (binding, envelope) = intent(intent_json)?;
    let identity = &envelope.identity;
    let (view, confirmed) = mutation::download(
        &binding,
        identity.operation,
        identity.sequence,
        cursor,
        image,
    )?;
    // A later page inside this snapshot can still spend an ID or add to the pair.
    if view.position != view.high_water {
        return Err("Finish downloading the snapshot before editing tags".into());
    }
    let mut generations = Generations::new();
    for item in envelope.command.target_items() {
        let generation = view
            .summaries
            .iter()
            .find(|s| s.id == *item)
            .ok_or("Article is not confirmed")?
            .generation;
        if generation != 1 {
            return Err("Unsupported article generation".into());
        }
        generations.insert(item.to_string(), generation);
    }
    let mut state = mutation::authoring_state(&binding, revision, state_image)?;
    let receipt = state
        .reserve_downloaded_tag(&envelope.command, identity.clone(), &confirmed)
        .map_err(error_text)?;
    let mut edit = mutation::prepared(&state, &receipt, &generations)?;
    let digest = edit.hash.as_deref().ok_or("Missing tag POST digest")?;
    if TAG_RECEIPT.len() + digest.len() + edit.receipt.len() > RECEIPT_LIMIT {
        return Err("Oversized tag receipt".into());
    }
    edit.receipt = [TAG_RECEIPT, digest.as_bytes(), &edit.receipt].concat();
    Ok(edit)
}

/// Verify a pending tag POST against its original receipt and current authoring state.
///
/// Supply `[currentBinding, originalCommand, operation, reservedSequence]`.
/// Supply the opaque receipt from [`reserve_tag_edit`], which binds its original
/// POST digest to the command receipt. Later downloads never expand the observed set.
///
/// # Errors
/// Rejects invalid actions, unreserved sequences, inconsistent state or receipts
/// and any change to the command, identity or frozen POST bytes.
#[wasm_bindgen]
pub fn verify_tag_retry(
    intent_json: &str,
    revision: u64,
    state_image: &[u8],
    receipt_revision: u64,
    receipt_image: &[u8],
    request: &[u8],
) -> Result<(), String> {
    let (binding, envelope) = intent(intent_json)?;
    if receipt_image.len() > RECEIPT_LIMIT || request.len() > WireMessage::MAX_BYTES {
        return Err("Oversized tag receipt or POST".into());
    }
    let digest = PayloadHash::of(request).to_string();
    let receipt_image = receipt_image
        .strip_prefix(TAG_RECEIPT)
        .and_then(|bytes| bytes.strip_prefix(digest.as_bytes()))
        .ok_or("Missing tag reservation or changed POST")?;
    mutation::verify_retry(
        &binding,
        &envelope,
        revision,
        state_image,
        receipt_revision,
        receipt_image,
        request,
    )
}

/// Check a terminal HTTP 200 reply for the original POST and the tuple used by
/// [`verify_tag_retry`].
///
/// Returns `Accepted` or `NoOp`, also `RejectedDeleted` for
/// membership edits or `RejectedInvalidState` for a conflicting addition.
///
/// # Errors
/// Rejects malformed or unreserved intents, changed request bytes, oversized or
/// mismatched outcomes and terminal results unsupported for the selected action.
#[wasm_bindgen]
pub fn validate_tag_outcome(
    intent_json: &str,
    request: &[u8],
    reply: &[u8],
) -> Result<String, String> {
    let (binding, envelope) = intent(intent_json)?;
    mutation::validate_outcome(&binding, envelope, request, reply)
}
