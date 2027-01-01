//! The proposed order must be a new permutation of the exact confirmed list.
use super::{
    Command, ContractError, ItemId, LibraryState, ReplicaBinding, Result, identity, item, local,
};
use openpaper_core::{
    ids::PayloadHash,
    library::{ConfirmedProjection, DownloadedSelection},
    wire::{ChangeBatchV1, Field, FieldRevision, FieldTarget},
};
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
fn rejected_order_reservations_leave_sequence_one_available_for_retry() -> Result {
    let binding = replica()?;
    let original = [item(1)?, item(2)?];
    let projection = confirmed(&binding, &original)?;
    let one_item = confirmed(&binding, &original[..1])?;
    let foreign = confirmed(
        &ReplicaBinding {
            local: "library:550e8400-e29b-41d4-a716-446655440003".parse()?,
            ..binding.clone()
        },
        &original,
    )?;
    let valid = Command::Reorder {
        items: vec![original[1], original[0]],
    };
    let singleton = Command::Reorder {
        items: vec![original[1]],
    };
    let empty = Command::Reorder { items: vec![] };
    let id = identity()?;
    let mut with_base = id.clone();
    with_base.base = vec![FieldRevision {
        target: FieldTarget::Library(binding.remote.library),
        field: Field::ManualOrder,
        revision: 1,
    }]
    .try_into()?;
    for (source, command, candidate, error) in [
        (&foreign, &valid, &id, ContractError::ForeignLibrary),
        (&projection, &valid, &with_base, ContractError::InvalidState),
        (&projection, &singleton, &id, ContractError::InvalidState),
        (&projection, &empty, &id, ContractError::InvalidState),
        (&one_item, &singleton, &id, ContractError::InvalidState),
    ] {
        let mut state = LibraryState::new(binding.local);
        state.bind(binding.clone())?;
        let before = state.snapshot()?;
        let source_before = source.snapshot()?;
        assert_eq!(
            state.reserve_downloaded_order(
                command,
                source.state().order(),
                candidate.clone(),
                source
            ),
            Err(error)
        );
        assert_eq!(state.snapshot()?, before);
        assert_eq!(source.snapshot()?, source_before);
        let receipt = state.reserve_downloaded_order(&valid, &original, id.clone(), &projection)?;
        assert_eq!(
            receipt
                .mutation()
                .map(|m| (&m.command, m.identity.sequence)),
            Some((&valid, 1))
        );
        assert_eq!(state.binding().map(|b| b.last_sequence), Some(1));
    }
    Ok(())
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

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn visible_moves_preserve_hidden_slots_and_are_reversible() -> Result {
    let ids = [item(5)?, item(1)?, item(6)?, item(3)?, item(2)?, item(4)?];
    let complete = DownloadedSelection::group(ids.to_vec())?;
    let visible_masks = (0_u32..1 << ids.len()).filter(|mask| mask.count_ones() >= 2);
    for mask in visible_masks {
        let slots: Vec<_> = (0..ids.len()).filter(|&i| mask & (1 << i) != 0).collect();
        let before: Vec<_> = slots.iter().map(|&i| ids[i]).collect();
        let visible = DownloadedSelection::group(before.clone())?;
        for (from, &source) in before.iter().enumerate() {
            for (to, &destination) in before.iter().enumerate() {
                if from == to {
                    continue;
                }
                let proposal = complete.move_visible(&visible, source, destination)?;
                let mut after = before.clone();
                after.remove(from);
                after.insert(to, source);
                let mut expected = ids;
                for (&slot, &id) in slots.iter().zip(&after) {
                    expected[slot] = id;
                }
                assert_eq!(proposal.items(), expected);
                let original_slot = after[from];
                let moved = DownloadedSelection::group(after)?;
                let restored = proposal.move_visible(&moved, source, original_slot)?;
                assert_eq!(restored, complete);
            }
        }
        assert_eq!(visible.items(), before);
        assert_eq!(complete.items(), ids);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn visible_moves_reject_hidden_items_and_inexact_subsequences() -> Result {
    let [a, hidden, b, c, other] = [item(1)?, item(2)?, item(3)?, item(4)?, item(5)?];
    let complete = DownloadedSelection::group(vec![a, hidden, b, c])?;
    let visible = DownloadedSelection::group(vec![a, b, c])?;
    for (source, destination) in [(a, a), (hidden, b), (b, hidden), (other, b), (b, other)] {
        let proposal = complete.move_visible(&visible, source, destination);
        assert!(proposal.is_err());
    }
    for bad in [vec![c, a, b], vec![a, c, b], vec![a, b, other]] {
        let invalid = DownloadedSelection::group(bad)?;
        assert!(complete.move_visible(&invalid, a, b).is_err());
    }
    let single = DownloadedSelection::single(a);
    assert!(complete.move_visible(&single, a, b).is_err());
    assert!(single.move_visible(&visible, a, b).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn visible_move_at_the_group_limit_shifts_the_whole_shelf() -> Result {
    let mut ids = (1..=4096)
        .map(item)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let complete = DownloadedSelection::group(ids.clone())?;
    let proposed = complete.move_visible(&complete, ids[0], ids[4095])?;
    ids.rotate_left(1);
    assert_eq!(proposed.items(), ids);
    Ok(())
}
