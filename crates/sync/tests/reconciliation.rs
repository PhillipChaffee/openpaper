//! Confirms stale replica recovery keeps authored intent outside restored state.
use openpaper_core::{
    library::ConfirmedProjection,
    policy::ContractError,
    wire::{EncodedRequest, ReplicaBinding, WireMessage, WirePayload},
};
use openpaper_sync::{RecoveryReason, reconcile};

fn expired_replica() -> Result<(ReplicaBinding, EncodedRequest), Box<dyn std::error::Error>> {
    let (frame, mutation) = include_str!("../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find_map(
            |line| match WireMessage::decode(line.as_bytes()).ok()?.payload {
                WirePayload::Mutation(mutation) => Some((line, mutation)),
                _ => None,
            },
        )
        .ok_or("missing mutation fixture")?;
    let identity = &mutation.identity;
    let binding = ReplicaBinding {
        local: identity.destination.library,
        remote: identity.destination.clone(),
        epoch: "incarnation:550e8400-e29b-41d4-a716-000000000099".parse()?,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    };
    // Retain legal noncanonical whitespace to catch accidental request re-encoding.
    Ok((
        binding,
        EncodedRequest::new(format!("{frame}\n").into_bytes()),
    ))
}

#[test]
fn restored_epoch_preserves_exact_intent_without_resurrecting_an_item()
-> Result<(), Box<dyn std::error::Error>> {
    let (binding, request) = expired_replica()?;
    let snapshot = ConfirmedProjection::new(binding.local, binding)?;
    let before = snapshot.snapshot()?;
    let pending = [request];
    let plan = reconcile(&snapshot, &pending)?;
    assert_eq!(plan.snapshot.snapshot()?, before);
    assert_eq!(plan.pending.len(), 1);
    assert_eq!(plan.pending[0].reason, RecoveryReason::PreviousEpoch);
    assert_eq!(plan.pending[0].request.bytes(), pending[0].bytes());
    Ok(())
}

#[test]
fn recovery_rejects_identical_library_ids_under_a_different_account()
-> Result<(), Box<dyn std::error::Error>> {
    let (mut binding, request) = expired_replica()?;
    binding.remote.account = "account:550e8400-e29b-41d4-a716-000000000099".parse()?;
    let snapshot = ConfirmedProjection::new(binding.local, binding)?;
    assert!(matches!(
        reconcile(&snapshot, &[request]),
        Err(ContractError::ForeignLibrary)
    ));
    Ok(())
}

#[test]
fn a_replacement_incarnation_cannot_inherit_a_sequence_and_matching_identity_needs_a_receipt()
-> Result<(), Box<dyn std::error::Error>> {
    let (mut binding, request) = expired_replica()?;
    let WirePayload::Mutation(mutation) = WireMessage::decode(request.bytes())?.payload else {
        return Err("expected a mutation".into());
    };
    binding.epoch = mutation.identity.epoch;
    let pending = [request];
    for (device, incarnation, expected) in [
        (
            binding.device,
            binding.incarnation,
            RecoveryReason::CheckReceipt,
        ),
        (
            binding.device,
            "incarnation:550e8400-e29b-41d4-a716-000000000010".parse()?,
            RecoveryReason::PreviousReplica,
        ),
        (
            "device:550e8400-e29b-41d4-a716-000000000010".parse()?,
            binding.incarnation,
            RecoveryReason::PreviousReplica,
        ),
    ] {
        let next = ReplicaBinding {
            device,
            incarnation,
            ..binding.clone()
        };
        let snapshot = ConfirmedProjection::new(next.local, next)?;
        let plan = reconcile(&snapshot, &pending)?;
        assert_eq!(plan.pending[0].reason, expected);
        assert_eq!(plan.pending[0].request.bytes(), pending[0].bytes());
    }
    Ok(())
}

#[test]
fn invalid_pending_batch_leaves_the_valid_entry_and_snapshot_available()
-> Result<(), Box<dyn std::error::Error>> {
    let (binding, request) = expired_replica()?;
    let snapshot = ConfirmedProjection::new(binding.local, binding)?;
    let before = snapshot.snapshot()?;
    let pending = [request, EncodedRequest::new(b"invalid".to_vec())];
    assert!(matches!(
        reconcile(&snapshot, &pending),
        Err(ContractError::InvalidPayload)
    ));
    assert_eq!(snapshot.snapshot()?, before);
    assert_eq!(reconcile(&snapshot, &pending[..1])?.pending.len(), 1);
    Ok(())
}
