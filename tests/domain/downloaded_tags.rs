//! Download reservations check confirmed state before advancing the sequence.
use super::{Command, ContractError, LibraryState, ReplicaBinding, Result, identity, item, local};
use openpaper_core::{ids::PayloadHash, library::ConfirmedProjection, wire::ChangeBatchV1};
use serde_json::json;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn invalid_tag_actions_leave_the_original_sequence_and_both_images_intact() -> Result {
    let identity = identity()?;
    let binding = ReplicaBinding {
        local: local()?,
        remote: identity.destination.clone(),
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    };
    let mut state = LibraryState::new(binding.local);
    state.bind(binding.clone())?;
    let mut projection = ConfirmedProjection::new(binding.local, binding.clone())?;
    let item = item(1)?;
    let tag = "tag:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let membership = "membership:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let create = Command::CreateTag { tag };
    let add = Command::AddTag {
        item,
        tag,
        membership,
    };
    let mut changes = Vec::new();
    for (position, command) in (1..).zip([&Command::Add { item }, &create, &add]) {
        changes.push(json!({
            "position":position, "effect":command, "versions":[],
            "outcome":{
                "operation":format!("operation:550e8400-e29b-41d4-a716-{position:012}"),
                "payload_hash":PayloadHash::of(&serde_json::to_vec(command)?),
                "result":"Accepted"
            }
        }));
    }
    let batch: ChangeBatchV1 = serde_json::from_value(json!({
        "version":"v1","library":binding.remote.library,"epoch":binding.epoch,
        "cursor":"next","high_water":3,"changes":changes
    }))?;
    projection.apply_effective_changes(&binding.remote, &batch)?;
    let before = state.snapshot()?;
    let source = projection.snapshot()?;
    let remove = |observed| Command::RemoveTag {
        item,
        tag,
        observed,
    };
    for invalid in [
        Command::Add { item },
        create,
        add,
        remove(vec![].try_into()?),
        remove(vec![membership, membership].try_into()?),
    ] {
        assert!(
            state
                .reserve_downloaded_tag(&invalid, identity.clone(), &projection)
                .is_err()
        );
    }
    let valid = remove(vec![membership].try_into()?);
    let foreign = ConfirmedProjection::new(
        binding.remote.library,
        ReplicaBinding {
            local: binding.remote.library,
            ..binding
        },
    )?;
    assert_eq!(
        state.reserve_downloaded_tag(&valid, identity.clone(), &foreign),
        Err(ContractError::ForeignLibrary)
    );
    assert_eq!(state.snapshot()?, before);
    let receipt = state.reserve_downloaded_tag(&valid, identity, &projection)?;
    assert_eq!(receipt.revision, 1);
    assert_eq!(receipt.mutation().map(|m| &m.command), Some(&valid));
    assert_eq!(projection.snapshot()?, source);
    assert!(state.order().is_empty());
    Ok(())
}
