//! Pure decisions for an ordered library operation.
mod reseed;
pub use reseed::{QuarantinedIntent, RecoveryPlan, RecoveryReason, reconcile};

use openpaper_core::{
    ids::{OperationId, PayloadHash},
    library::{LibraryCommand, LibraryState},
    policy::ContractError,
    wire::{ChangeRecord, MutationEnvelopeV1, MutationOutcomeV1, Rejection, TerminalResult},
};
use std::num::NonZeroU32;

/// Proposed state and the immutable change containing its terminal outcome.
#[derive(Debug)]
pub struct AppliedOperation {
    /// Confirmed state after applying the authored command.
    pub state: LibraryState,
    /// Ordered outcome, optional effect and resulting field revisions.
    pub change: ChangeRecord,
}

/// Applies one checked replica mutation to its confirmed library.
///
/// # Errors
/// Returns an error for a foreign library or exhausted revision.
pub fn apply_operation(
    state: LibraryState,
    mutation: &MutationEnvelopeV1,
    position: NonZeroU32,
) -> Result<AppliedOperation, ContractError> {
    if state.library_id() != mutation.identity.destination.library {
        return Err(ContractError::ForeignLibrary);
    }
    apply_command(
        state,
        &mutation.command,
        mutation.identity.operation,
        mutation.payload_hash,
        position,
    )
}

/// Applies an already identified command from a replica or direct resource write.
///
/// # Errors
/// Returns an error on revision exhaustion. Invalid entity operations produce
/// a terminal rejection with no effect and preserve the input state.
pub fn apply_command(
    mut state: LibraryState,
    command: &LibraryCommand,
    operation: OperationId,
    payload_hash: PayloadHash,
    position: NonZeroU32,
) -> Result<AppliedOperation, ContractError> {
    let result = match state.apply_confirmed_command(command) {
        Ok(true) => TerminalResult::Accepted,
        Ok(false) => TerminalResult::NoOp,
        Err(ContractError::Exhausted) => return Err(ContractError::Exhausted),
        Err(_) => TerminalResult::PermanentRejection(Rejection::InvalidState),
    };
    assemble(state, command, operation, payload_hash, position, result)
}

/// Records an authored operation against a directly deleted item.
///
/// # Errors
/// Returns an error if a change cannot be represented using the frozen wire contract.
pub fn reject_deleted(
    state: LibraryState,
    mutation: &MutationEnvelopeV1,
    position: NonZeroU32,
) -> Result<AppliedOperation, ContractError> {
    assemble(
        state,
        &mutation.command,
        mutation.identity.operation,
        mutation.payload_hash,
        position,
        TerminalResult::PermanentRejection(Rejection::Deleted),
    )
}

fn assemble(
    state: LibraryState,
    command: &LibraryCommand,
    operation: OperationId,
    payload_hash: PayloadHash,
    position: NonZeroU32,
    result: TerminalResult,
) -> Result<AppliedOperation, ContractError> {
    let effect = matches!(result, TerminalResult::Accepted).then(|| command.clone());
    let change = ChangeRecord {
        position,
        effect,
        outcome: MutationOutcomeV1 {
            operation,
            payload_hash,
            result,
        },
        versions: Vec::new()
            .try_into()
            .map_err(|_| ContractError::InvalidState)?,
    };
    Ok(AppliedOperation { state, change })
}

#[cfg(test)]
mod tests {
    use super::*;
    use openpaper_core::wire::{WireMessage, WirePayload};
    #[test]
    fn decisions_carry_the_authored_identity_and_only_effective_changes()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut mutations = include_str!("../../../tests/fixtures/wire/valid.ndjson")
            .lines()
            .filter_map(|line| {
                let message = WireMessage::decode(line.as_bytes()).ok()?;
                if let WirePayload::Mutation(m) = message.payload {
                    Some(m)
                } else {
                    None
                }
            });
        let m = mutations.next().ok_or("missing authored mutation")?;
        let position = NonZeroU32::MIN;
        let foreign = LibraryState::new("library:550e8400-e29b-41d4-a716-000000000099".parse()?);
        assert!(matches!(
            apply_operation(foreign, &m, position),
            Err(ContractError::ForeignLibrary)
        ));
        let empty = LibraryState::new(m.identity.destination.library);
        let proposed = apply_operation(empty.clone(), &m, position)?;
        assert_eq!(empty.revision(), 0);
        assert_eq!(proposed.state.revision(), 1);
        assert_eq!(proposed.change.position, position);
        assert_eq!(proposed.change.outcome.operation, m.identity.operation);
        assert_eq!(proposed.change.outcome.payload_hash, m.payload_hash);
        assert_eq!(proposed.change.effect.as_ref(), Some(&m.command));
        let repeated = apply_operation(proposed.state, &m, position)?;
        assert_eq!(repeated.change.outcome.result, TerminalResult::NoOp);
        assert!(repeated.change.effect.is_none());
        let deleted = reject_deleted(repeated.state, &m, position)?;
        assert_eq!(
            deleted.change.outcome.result,
            TerminalResult::PermanentRejection(Rejection::Deleted)
        );
        assert!(deleted.change.effect.is_none());
        Ok(())
    }
}
