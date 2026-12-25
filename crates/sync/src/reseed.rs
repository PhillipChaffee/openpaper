//! Recovery preview after a stale client replaces its confirmed projection.
use openpaper_core::{
    library::ConfirmedProjection,
    policy::ContractError,
    wire::{EncodedRequest, WireMessage, WirePayload},
};

/// Why an outbox entry needs review before authoring a new operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryReason {
    /// The server restored or replaced the epoch the author observed.
    PreviousEpoch,
    /// A newly enrolled device or replica cannot reuse the old sequence counter.
    PreviousReplica,
    /// The binding still matches, but a reseed alone cannot establish receipt status.
    CheckReceipt,
}

/// Original wire intent retained for recovery, including its original retry digest.
#[derive(Debug)]
pub struct QuarantinedIntent<'a> {
    /// Exact authored bytes; recovery does not rewrite an identity or sequence.
    pub request: &'a EncodedRequest,
    /// Evidence to consult before deciding how to resolve this entry.
    pub reason: RecoveryReason,
}

/// The replacement confirmed state and the pending intents kept outside it.
#[derive(Debug)]
pub struct RecoveryPlan<'a> {
    /// Confirmed projection as received from the selected remote.
    pub snapshot: &'a ConfirmedProjection,
    /// Pending edits in input order, ready for inspection rather than automatic replay.
    pub pending: Vec<QuarantinedIntent<'a>>,
}

/// Previews a reseed without altering the snapshot, outbox, or receipt state.
///
/// # Errors
/// Rejects malformed mutation frames and intents originating from a different
/// server, account, or library. The caller retains all inputs on any error.
pub fn reconcile<'a>(
    snapshot: &'a ConfirmedProjection,
    quarantined_pending: &'a [EncodedRequest],
) -> Result<RecoveryPlan<'a>, ContractError> {
    let binding = snapshot
        .state()
        .binding()
        .ok_or(ContractError::InvalidState)?;
    let mut pending = Vec::with_capacity(quarantined_pending.len());
    for request in quarantined_pending {
        let WirePayload::Mutation(mutation) = WireMessage::decode(request.bytes())?.payload else {
            return Err(ContractError::InvalidPayload);
        };
        let identity = &mutation.identity;
        if identity.destination != binding.remote {
            return Err(ContractError::ForeignLibrary);
        }
        let reason = if identity.epoch != binding.epoch {
            RecoveryReason::PreviousEpoch
        } else if identity.device != binding.device || identity.incarnation != binding.incarnation {
            RecoveryReason::PreviousReplica
        } else {
            RecoveryReason::CheckReceipt
        };
        pending.push(QuarantinedIntent { request, reason });
    }
    Ok(RecoveryPlan { snapshot, pending })
}
