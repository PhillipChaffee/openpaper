//! One sequence, receipt format and generation-bound POST for downloaded edits.
use super::{PreparedResources, decode, project_with_state};
use crate::{PreparedEdit, error_text};
use openpaper_core::{
    ids::OperationId,
    library::{CommandReceipt, ConfirmedProjection, LibraryCommand, LibraryState},
    policy::SchemaVersion,
    resource_feed::ResourceChange,
    wire::{
        EncodedRequest, MutationEnvelopeV1, MutationIdentity, MutationOutcomeV1, Rejection,
        ReplicaBinding, TerminalResult, WireMessage, WirePayload,
    },
};
use std::collections::BTreeMap;

pub(super) type Generations = BTreeMap<String, u32>;

pub(super) fn identity(
    binding: &ReplicaBinding,
    operation: OperationId,
    sequence: u32,
) -> Result<MutationIdentity, String> {
    Ok(MutationIdentity {
        destination: binding.remote.clone(),
        device: binding.device,
        epoch: binding.epoch,
        incarnation: binding.incarnation,
        sequence,
        operation,
        base: Vec::new().try_into().map_err(error_text)?,
    })
}

pub(super) fn download(
    binding: &ReplicaBinding,
    operation: OperationId,
    sequence: u32,
    cursor: &str,
    image: &[u8],
) -> Result<(PreparedResources, ConfirmedProjection), String> {
    if binding.last_sequence.checked_add(1) != Some(sequence) {
        return Err("Expected next shared device sequence".into());
    }
    let mut scope = binding.clone();
    scope.last_sequence = 0;
    let page = decode(&scope, cursor, image)?;
    if page.events.iter().any(|event| {
        matches!(&event.change, ResourceChange::Typed { record } if record.outcome.operation == operation)
    }) {
        return Err("Operation already present in the confirmed feed".into());
    }
    project_with_state(scope, page)
}

pub(super) fn authoring_state(
    binding: &ReplicaBinding,
    revision: u64,
    state_image: &[u8],
) -> Result<LibraryState, String> {
    if state_image.is_empty() && binding.last_sequence != 0 {
        return Err("Missing existing authoring state".into());
    }
    PreparedEdit::restore_state(binding.local, Some(binding), revision, state_image)
}

pub(super) fn prepared(
    state: &LibraryState,
    receipt: &CommandReceipt,
    generations: &Generations,
) -> Result<PreparedEdit, String> {
    let inner = receipt.encoded_request().ok_or("Missing mutation frame")?;
    let request = EncodedRequest::new(wrap(inner.bytes(), generations)?);
    PreparedEdit::from_receipt(state, receipt, Some(&request), false)
}

fn wrap(frame: &[u8], generations: &Generations) -> Result<Vec<u8>, String> {
    let frame = std::str::from_utf8(frame).map_err(error_text)?;
    serde_json::to_vec(&serde_json::json!({"frame":frame,"generations":generations}))
        .map_err(error_text)
}

pub(super) fn encode(
    envelope: MutationEnvelopeV1,
    generations: &Generations,
) -> Result<Vec<u8>, String> {
    let frame = WireMessage {
        version: SchemaVersion::V1,
        payload: WirePayload::Mutation(envelope),
    }
    .encode()
    .map_err(error_text)?;
    wrap(frame.bytes(), generations)
}

// Only immutable generation-one Put/Add captures can pass plaintext replay at reservation.
// A retry must keep these generations even if a later feed replaces the article.
fn original_generations(command: &LibraryCommand) -> Generations {
    command
        .target_items()
        .iter()
        .map(|id| (id.to_string(), 1))
        .collect()
}

pub(super) fn verify_retry(
    binding: &ReplicaBinding,
    envelope: &MutationEnvelopeV1,
    revision: u64,
    state_image: &[u8],
    receipt_revision: u64,
    receipt_image: &[u8],
    request: &[u8],
) -> Result<(), String> {
    let mut state = LibraryState::restore_at(binding.local, revision, Some(binding), state_image)
        .map_err(error_text)?;
    let subsequent = binding
        .last_sequence
        .checked_sub(envelope.identity.sequence)
        .ok_or("Unreserved sequence")?;
    if revision
        .checked_sub(receipt_revision)
        .is_none_or(|elapsed| elapsed < u64::from(subsequent))
    {
        return Err("Receipt revision disagrees with device sequence".into());
    }
    let prior = CommandReceipt::restore_at(
        binding.local,
        receipt_revision,
        Some(&envelope.identity),
        receipt_image,
    )
    .map_err(error_text)?;
    // With a checked receipt, the shared authoring path verifies the original
    // frame and returns before applying an edit or advancing the sequence.
    let replay = state
        .apply_with_prior(
            &envelope.command,
            Some(envelope.identity.clone()),
            Some(&prior),
        )
        .map_err(error_text)?;
    let inner = replay.encoded_request().ok_or("Missing mutation frame")?;
    let generations = original_generations(&envelope.command);
    if wrap(inner.bytes(), &generations)? != request {
        return Err("Pending bytes disagree with receipt or intent".into());
    }
    Ok(())
}

pub(super) fn validate_outcome(
    binding: &ReplicaBinding,
    envelope: MutationEnvelopeV1,
    request: &[u8],
    reply: &[u8],
) -> Result<String, String> {
    if envelope.identity.sequence > binding.last_sequence || reply.len() > 4096 {
        return Err("Unreserved sequence or oversized mutation outcome".into());
    }
    let outcome: MutationOutcomeV1 = serde_json::from_slice(reply).map_err(error_text)?;
    if outcome.operation != envelope.identity.operation
        || outcome.payload_hash != envelope.payload_hash
    {
        return Err("Mutation outcome belongs to another request".into());
    }
    // The service sends an object with three fields and, for rejections, a
    // one-field result object. Serde also accepts positional or null variants.
    if matches!(
        envelope.command,
        LibraryCommand::CreateTag { .. }
            | LibraryCommand::AddTag { .. }
            | LibraryCommand::RemoveTag { .. }
    ) && crate::members(reply)
        != crate::members(&serde_json::to_vec(&outcome).map_err(error_text)?)
    {
        return Err("Invalid tag outcome fields".into());
    }
    // Tag creation has no item generation to lose. Once both entities are
    // confirmed, removal can be redundant but cannot spend a duplicate ID.
    let generations = original_generations(&envelope.command);
    let result = match outcome.result {
        TerminalResult::Accepted => "Accepted",
        TerminalResult::NoOp => "NoOp",
        TerminalResult::PermanentRejection(Rejection::InvalidState)
            if !matches!(
                envelope.command,
                LibraryCommand::CreateTag { .. } | LibraryCommand::RemoveTag { .. }
            ) =>
        {
            "RejectedInvalidState"
        }
        TerminalResult::PermanentRejection(Rejection::Deleted) if !generations.is_empty() => {
            "RejectedDeleted"
        }
        _ => return Err("Unsupported mutation outcome".into()),
    };
    if request != encode(envelope, &generations)? {
        return Err("Saved request differs from the selected intent".into());
    }
    Ok(result.into())
}
