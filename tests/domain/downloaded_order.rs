//! The proposed order must be a new permutation of the exact confirmed list.
use super::{Command, ItemId, LibraryState, ReplicaBinding, Result, identity, item, local};
use openpaper_core::{ids::PayloadHash, library::ConfirmedProjection, wire::ChangeBatchV1};
use serde_json::json;

fn confirmed(
    binding: &ReplicaBinding,
    items: &[ItemId],
) -> std::result::Result<ConfirmedProjection, Box<dyn std::error::Error>> {
    let mut projection = ConfirmedProjection::new(binding.local, binding.clone())?;
    let mut changes = Vec::new();
    for (position, &item) in (1..).zip(items) {
        let command = Command::Add { item };
        changes.push(json!({
            "position":position, "effect":command, "versions":[],
            "outcome":{
                "operation":format!("operation:550e8400-e29b-41d4-a716-{position:012}"),
                "payload_hash":PayloadHash::of(&serde_json::to_vec(&command)?),
                "result":"Accepted"
            }
        }));
    }
    let batch: ChangeBatchV1 = serde_json::from_value(json!({
        "version":"v1","library":binding.remote.library,"epoch":binding.epoch,
        "cursor":"next","high_water":items.len(),"changes":changes
    }))?;
    projection.apply_effective_changes(&binding.remote, &batch)?;
    Ok(projection)
}

fn replica() -> std::result::Result<ReplicaBinding, Box<dyn std::error::Error>> {
    let id = identity()?;
    Ok(ReplicaBinding {
        local: local()?,
        remote: id.destination,
        epoch: id.epoch,
        device: id.device,
        incarnation: id.incarnation,
        last_sequence: 0,
    })
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn invalid_order_does_not_spend_a_sequence_or_change_either_projection() -> Result {
    let binding = replica()?;
    let id = identity()?;
    let [a, b, c] = [item(1)?, item(2)?, item(3)?];
    let original = [a, b, c];
    let projection = confirmed(&binding, &original)?;
    let source = projection.snapshot()?;
    let mut state = LibraryState::new(binding.local);
    state.bind(binding.clone())?;
    let before = state.snapshot()?;
    let reorder = |items| Command::Reorder { items };
    let valid = reorder(vec![b, c, a]);
    for invalid in [
        Command::Add { item: a },
        Command::Move {
            items: vec![b, c, a],
            folder: None,
        },
        reorder(vec![a, b, c]),
        reorder(vec![b, a]),
        reorder(vec![b, b, a]),
        reorder(vec![b, item(4)?, a]),
        reorder(vec![a; 4097]),
    ] {
        assert!(
            state
                .reserve_downloaded_order(&invalid, &original, id.clone(), &projection)
                .is_err()
        );
    }
    let mut foreign = binding;
    foreign.device = "device:550e8400-e29b-41d4-a716-446655440003".parse()?;
    assert!(
        state
            .reserve_downloaded_order(
                &valid,
                &original,
                id.clone(),
                &confirmed(&foreign, &original)?
            )
            .is_err()
    );
    assert!(
        state
            .reserve_downloaded_order(&valid, &[a, c, b], id.clone(), &projection)
            .is_err()
    );
    assert_eq!(state.snapshot()?, before);
    let receipt = state.reserve_downloaded_order(&valid, &original, id.clone(), &projection)?;
    assert_eq!(receipt.mutation().map(|m| &m.command), Some(&valid));
    assert!(
        state
            .reserve_downloaded_order(&valid, &original, id, &projection)
            .is_err()
    );
    assert_eq!(state.revision(), 1);
    assert_eq!(state.binding().map(|b| b.last_sequence), Some(1));
    assert!(state.order().is_empty());
    assert_eq!(projection.snapshot()?, source);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn complete_order_at_the_core_wire_limit_uses_one_command() -> Result {
    let binding = replica()?;
    let original = (1..=4096)
        .map(item)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let projection = confirmed(&binding, &original)?;
    let mut state = LibraryState::new(binding.local);
    state.bind(binding)?;
    let command = Command::Reorder {
        items: original.iter().rev().copied().collect(),
    };
    let receipt = state.reserve_downloaded_order(&command, &original, identity()?, &projection)?;
    assert_eq!(receipt.revision, 1);
    assert_eq!(receipt.mutation().map(|m| &m.command), Some(&command));
    Ok(())
}
