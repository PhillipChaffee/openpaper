//! Atomic local and connected edits.

use openpaper_core::{
    ids::{FolderId, ItemId, LibraryId, MembershipId, TagId},
    library::{LibraryCommand as Command, LibraryState, Lifecycle},
    policy::ContractError,
    wire::{MutationEnvelopeV1, MutationIdentity, ReplicaBinding, WireMessage, WirePayload},
};

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

fn item(n: u32) -> std::result::Result<ItemId, openpaper_core::ids::InvalidId> {
    format!("item:550e8400-e29b-41d4-a716-{n:012x}").parse()
}

fn local() -> std::result::Result<LibraryId, openpaper_core::ids::InvalidId> {
    "library:550e8400-e29b-41d4-a716-446655440001".parse()
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn folders_lifecycle_and_order() -> Result {
    let mut state = LibraryState::new(local()?);
    let first = item(1)?;
    let second = item(2)?;
    let folder: FolderId = "folder:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let move_items = Command::Move {
        items: vec![first, second],
        folder: Some(folder),
    };
    assert_eq!(
        state.apply(&move_items, None),
        Err(ContractError::UnknownEntity)
    );
    for id in [first, second] {
        state.apply(&Command::Add { item: id }, None)?;
    }
    assert_eq!(
        state.apply(&Command::Add { item: first }, None),
        Err(ContractError::Duplicate)
    );
    state.apply(&Command::CreateFolder { folder }, None)?;
    assert_eq!(
        state.apply(&Command::CreateFolder { folder }, None),
        Err(ContractError::Duplicate)
    );
    state.apply(&move_items, None)?;
    assert_eq!(state.folder(first), Some(folder));
    state.apply(
        &Command::Move {
            items: vec![first],
            folder: None,
        },
        None,
    )?;
    assert_eq!(state.folder(first), None);
    for lifecycle in [Lifecycle::Archived, Lifecycle::Trashed, Lifecycle::Inbox] {
        state.apply(
            &Command::SetLifecycle {
                items: vec![first, second],
                lifecycle,
            },
            None,
        )?;
        assert_eq!(state.lifecycle(first), Some(lifecycle));
    }
    for (targets, error) in [
        (vec![], ContractError::InvalidState),
        (vec![first], ContractError::InvalidState),
        (vec![first, first], ContractError::Duplicate),
        (vec![first; 4097], ContractError::TooLarge),
    ] {
        assert_eq!(
            state.apply(&Command::Reorder { items: targets }, None),
            Err(error)
        );
        assert_eq!(state.order(), &[first, second]);
    }
    state.apply(
        &Command::Reorder {
            items: vec![second, first],
        },
        None,
    )?;
    assert_eq!(state.order(), &[second, first]);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn removes_only_observed_tag_memberships() -> Result {
    let mut state = LibraryState::new(local()?);
    let item = item(1)?;
    let tag: TagId = "tag:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let old: MembershipId = "membership:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let concurrent: MembershipId = "membership:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let add = |membership| Command::AddTag {
        item,
        tag,
        membership,
    };
    let remove = |membership| -> std::result::Result<_, &'static str> {
        Ok(Command::RemoveTag {
            item,
            tag,
            observed: vec![membership].try_into()?,
        })
    };
    assert_eq!(
        state.apply(&add(old), None),
        Err(ContractError::UnknownEntity)
    );
    state.apply(&Command::CreateTag { tag }, None)?;
    assert_eq!(
        state.apply(&Command::CreateTag { tag }, None),
        Err(ContractError::Duplicate)
    );
    assert_eq!(
        state.apply(&add(old), None),
        Err(ContractError::UnknownEntity)
    );
    state.apply(&Command::Add { item }, None)?;
    state.apply(&add(old), None)?;
    assert_eq!(state.apply(&add(old), None), Err(ContractError::Duplicate));
    state.apply(&add(concurrent), None)?;
    state.apply(&remove(old)?, None)?;
    assert_eq!(state.apply(&add(old), None), Err(ContractError::Duplicate));
    state.apply(&remove(old)?, None)?;
    assert!(state.tagged(item, tag));
    state.apply(&remove(concurrent)?, None)?;
    assert!(!state.tagged(item, tag));
    Ok(())
}

fn identity() -> std::result::Result<MutationIdentity, Box<dyn std::error::Error>> {
    for line in include_str!("../fixtures/wire/valid.ndjson").lines() {
        if let WirePayload::Mutation(envelope) = WireMessage::decode(line.as_bytes())?.payload {
            return Ok(envelope.identity.clone());
        }
    }
    Err("missing mutation fixture".into())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn reconciled_bindings_enforce_sequence_and_namespace() -> Result {
    let identity = identity()?;
    let mut state = LibraryState::new(local()?);
    let command = Command::Add { item: item(1)? };
    let binding = ReplicaBinding {
        local: local()?,
        remote: identity.destination.clone(),
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    };
    assert_eq!(
        state.apply(&command, Some(identity.clone())),
        Err(ContractError::InvalidState)
    );
    assert_eq!(
        state.bind(ReplicaBinding {
            local: identity.destination.library,
            ..binding.clone()
        }),
        Err(ContractError::ForeignLibrary)
    );
    state.bind(binding.clone())?;
    assert_eq!(state.bind(binding), Err(ContractError::InvalidState));
    assert_eq!(
        state.apply(&command, None),
        Err(ContractError::InvalidState)
    );
    let mut other = identity.destination.clone();
    other.library = local()?;
    let foreign = MutationIdentity {
        destination: other.clone(),
        ..identity.clone()
    };
    assert_eq!(
        state.apply(&command, Some(foreign)),
        Err(ContractError::ForeignLibrary)
    );
    assert_eq!(
        MutationEnvelopeV1::new(&other, identity.clone(), &command),
        Err(ContractError::ForeignLibrary)
    );
    let mut foreign_server = identity.clone();
    foreign_server.destination.server = "server:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let mut foreign_account = identity.clone();
    foreign_account.destination.account = "account:550e8400-e29b-41d4-a716-446655440001".parse()?;
    for other in [foreign_server, foreign_account] {
        assert_eq!(
            state.apply(&command, Some(other)),
            Err(ContractError::ForeignLibrary)
        );
    }
    let zero = MutationIdentity {
        sequence: 0,
        ..identity.clone()
    };
    assert_eq!(
        MutationEnvelopeV1::new(&identity.destination, zero, &command),
        Err(ContractError::InvalidState)
    );
    let skipped = MutationIdentity {
        sequence: 2,
        ..identity.clone()
    };
    assert_eq!(
        state.apply(&command, Some(skipped)),
        Err(ContractError::InvalidState)
    );
    let receipt = state.apply(&command, Some(identity.clone()))?;
    let bytes = receipt
        .encoded_request()
        .ok_or("missing frozen connected request")?
        .bytes();
    let WirePayload::Mutation(replayed) = WireMessage::decode(bytes)?.payload else {
        return Err("wrong outbox frame".into());
    };
    assert_eq!(Some(&replayed), receipt.mutation());
    let repeated = MutationIdentity {
        sequence: 2,
        ..identity.clone()
    };
    let changed = Command::Add { item: item(2)? };
    assert_eq!(
        state.apply(&changed, Some(repeated)),
        Err(ContractError::ChangedPayload)
    );
    assert_eq!(receipt.revision, 1);
    assert_eq!(
        receipt.mutation().cloned(),
        Some(MutationEnvelopeV1::new(
            &identity.destination,
            identity.clone(),
            &command
        )?)
    );
    assert_eq!(state.apply(&command, Some(identity)), Ok(receipt));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn hard_deletion_removes_only_confirmed_items_and_rejects_bound_edits() -> Result {
    let first = item(1)?;
    let second = item(2)?;
    let mut state = LibraryState::new(local()?);
    for id in [first, second] {
        let command = Command::Add { item: id };
        assert_eq!(command.target_items(), &[id]);
        state.apply_confirmed_command(&command)?;
    }
    state.remove_confirmed_item(first)?;
    let after = state.snapshot()?;
    assert_eq!(state.order(), &[second]);
    assert!(state.lifecycle(first).is_none());
    state.remove_confirmed_item(first)?;
    assert_eq!(state.snapshot()?, after);
    let command = Command::Reorder {
        items: vec![second],
    };
    assert_eq!(command.target_items(), &[second]);
    let identity = identity()?;
    state.bind(ReplicaBinding {
        local: local()?,
        remote: identity.destination,
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    })?;
    assert_eq!(
        state.remove_confirmed_item(second),
        Err(ContractError::InvalidState)
    );
    assert_eq!(state.order(), &[second]);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn authored_generation_distinguishes_missing_live_and_deleted() {
    use openpaper_core::resource_feed::generation_matches;
    for (observed, actual, live, add, recreate, expected) in [
        (0, 0, false, true, false, true),
        (0, 0, false, false, false, false),
        (0, 0, false, true, true, false),
        (1, 1, true, true, false, true),
        (1, 1, true, false, false, true),
        (1, 1, true, true, true, false),
        (1, 1, false, true, false, false),
        (1, 1, false, true, true, true),
        (1, 1, false, false, true, false),
        (1, 2, true, true, false, false),
        (1, 2, false, true, true, false),
    ] {
        assert_eq!(
            generation_matches(observed, actual, live, add, recreate),
            expected
        );
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn authoring_refresh_preserves_binding_and_revision_checks() -> Result {
    let identity = identity()?;
    let binding = ReplicaBinding {
        local: local()?,
        remote: identity.destination,
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    };
    let mut working = LibraryState::new(local()?);
    let mut remote = LibraryState::new(local()?);
    assert!(working.adopt_resource_projection(remote.clone()).is_err());
    working.bind(binding.clone())?;
    assert!(!working.adopt_resource_projection(remote.clone())?);
    let first = item(1)?;
    remote.apply_confirmed_command(&Command::Add { item: first })?;
    assert!(working.adopt_resource_projection(remote.clone())?);
    assert_eq!(working.revision(), 1);
    assert!(!working.adopt_resource_projection(remote.clone())?);
    assert_eq!(working.order(), &[first]);
    assert_eq!(working.binding(), Some(&binding));
    assert!(
        working
            .adopt_resource_projection(LibraryState::new(
                "library:550e8400-e29b-41d4-a716-446655440099".parse()?
            ))
            .is_err()
    );
    remote.bind(binding)?;
    assert!(working.adopt_resource_projection(remote).is_err());
    assert_eq!(working.revision(), 1);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn authoring_refresh_tracks_remote_folders_tags_and_complete_order() -> Result {
    let identity = identity()?;
    let binding = ReplicaBinding {
        local: local()?,
        remote: identity.destination,
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    };
    let mut local_state = LibraryState::new(local()?);
    local_state.bind(binding)?;
    let mut confirmed = LibraryState::new(local()?);
    let folder = "folder:550e8400-e29b-41d4-a716-446655440010".parse()?;
    let tag = "tag:550e8400-e29b-41d4-a716-446655440011".parse()?;
    for command in [
        Command::CreateFolder { folder },
        Command::CreateTag { tag },
        Command::Add { item: item(1)? },
        Command::Add { item: item(2)? },
        Command::Reorder {
            items: vec![item(2)?, item(1)?],
        },
    ] {
        confirmed.apply_confirmed_command(&command)?;
        assert!(local_state.adopt_resource_projection(confirmed.clone())?);
        assert!(!local_state.adopt_resource_projection(confirmed.clone())?);
    }
    assert_eq!(local_state.revision(), 5);
    assert_eq!(local_state.order(), &[item(2)?, item(1)?]);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn refresh_remembers_tag_additions_removed_between_pulls() -> Result {
    let library = local()?;
    let item = item(1)?;
    let tag = "tag:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let membership = "membership:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let add = Command::AddTag {
        item,
        tag,
        membership,
    };
    let mut confirmed = LibraryState::new(library);
    confirmed.apply_confirmed_command(&Command::Add { item })?;
    confirmed.apply_confirmed_command(&Command::CreateTag { tag })?;

    let author = identity()?;
    let mut working = LibraryState::new(library);
    working.bind(ReplicaBinding {
        local: library,
        remote: author.destination.clone(),
        epoch: author.epoch,
        device: author.device,
        incarnation: author.incarnation,
        last_sequence: 0,
    })?;
    assert!(working.adopt_resource_projection(confirmed.clone())?);

    confirmed.apply_confirmed_command(&add)?;
    confirmed.apply_confirmed_command(&Command::RemoveTag {
        item,
        tag,
        observed: vec![membership].try_into()?,
    })?;
    assert!(!working.tagged(item, tag));
    assert!(!confirmed.tagged(item, tag));
    assert!(working.adopt_resource_projection(confirmed.clone())?);
    assert!(!working.adopt_resource_projection(confirmed)?);

    let after_pull = working.snapshot()?;
    let mut reopened = LibraryState::restore(library, &after_pull)?;
    assert_eq!(
        reopened.apply_with_prior(&add, Some(author), None),
        Err(ContractError::Duplicate)
    );
    assert_eq!(reopened.snapshot()?, after_pull);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn downloaded_lifecycle_reserves_the_shared_sequence_without_editing_items() -> Result {
    let id = identity()?;
    let library = local()?;
    let target = item(1)?;
    let folder = "folder:550e8400-e29b-41d4-a716-446655440010".parse()?;
    for present in [false, true] {
        let mut state = LibraryState::new(library);
        if present {
            state.apply(&Command::Add { item: target }, None)?;
        }
        state.bind(ReplicaBinding {
            local: library,
            remote: id.destination.clone(),
            epoch: id.epoch,
            device: id.device,
            incarnation: id.incarnation,
            last_sequence: 0,
        })?;
        let initial = state.revision();
        let trash = state.clone().reserve_downloaded_lifecycle(
            target,
            Lifecycle::Trashed,
            id.clone(),
            None,
        )?;
        assert_eq!(
            trash.mutation().ok_or("missing trash receipt")?.command,
            Command::SetLifecycle {
                items: vec![target],
                lifecycle: Lifecycle::Trashed
            }
        );
        let receipt =
            state.reserve_downloaded_lifecycle(target, Lifecycle::Archived, id.clone(), None)?;
        assert_eq!(receipt.revision, initial + 1);
        assert_eq!(state.lifecycle(target), present.then_some(Lifecycle::Inbox));
        assert_eq!(
            receipt.mutation().ok_or("missing mutation")?.command,
            Command::SetLifecycle {
                items: vec![target],
                lifecycle: Lifecycle::Archived
            }
        );
        let binding = state.binding().ok_or("missing binding")?;
        assert_eq!(binding.last_sequence, 1);
        let mut reopened =
            LibraryState::restore_at(library, receipt.revision, Some(binding), &state.snapshot()?)?;
        let next = MutationIdentity {
            operation: "operation:550e8400-e29b-41d4-a716-446655440099".parse()?,
            ..id.clone()
        };
        let create = Command::CreateFolder { folder };
        assert_eq!(
            reopened.apply_with_prior(&create, Some(next.clone()), None),
            Err(ContractError::InvalidState)
        );
        reopened.apply_with_prior(
            &create,
            Some(MutationIdentity {
                sequence: 2,
                ..next
            }),
            None,
        )?;
        let saved = reopened.snapshot()?;
        assert_eq!(
            reopened.reserve_downloaded_lifecycle(
                target,
                Lifecycle::Inbox,
                id.clone(),
                Some(&receipt)
            ),
            Err(ContractError::ChangedPayload)
        );
        assert_eq!(
            reopened.reserve_downloaded_lifecycle(
                target,
                Lifecycle::Archived,
                id.clone(),
                Some(&receipt)
            )?,
            receipt
        );
        assert_eq!(reopened.snapshot()?, saved);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn downloaded_moves_leave_optimistic_folder_membership_unchanged() -> Result {
    use openpaper_core::library::DownloadedTarget;
    let identity = identity()?;
    let folder: FolderId = "folder:550e8400-e29b-41d4-a716-446655440010".parse()?;
    let item = item(1)?;
    let mut state = LibraryState::new(local()?);
    state.apply(&Command::Add { item }, None)?;
    state.bind(ReplicaBinding {
        local: local()?,
        remote: identity.destination.clone(),
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    })?;
    let target = DownloadedTarget::Folder(Some(folder));
    let receipt = state.reserve_downloaded_article(item, target, identity.clone(), None)?;
    assert_eq!(state.folder(item), None);
    let snapshot = state.snapshot()?;
    assert_eq!(
        state.reserve_downloaded_article(
            item,
            DownloadedTarget::Folder(None),
            identity.clone(),
            Some(&receipt)
        ),
        Err(ContractError::ChangedPayload)
    );
    assert_eq!(
        state.reserve_downloaded_article(item, target, identity, Some(&receipt))?,
        receipt
    );
    assert_eq!(state.snapshot()?, snapshot);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn downloaded_group_preserves_the_projection_order_and_wire_bound() -> Result {
    use openpaper_core::library::{DownloadedSelection, DownloadedTarget};
    let items = (0..4096)
        .rev()
        .map(item)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for (invalid, error) in [
        (vec![], ContractError::InvalidState),
        (vec![items[0]], ContractError::InvalidState),
        (vec![items[0], items[1], items[0]], ContractError::Duplicate),
        (vec![items[0]; 4097], ContractError::TooLarge),
    ] {
        assert_eq!(DownloadedSelection::group(invalid), Err(error));
    }
    let identity = identity()?;
    let mut state = LibraryState::new(local()?);
    let present = items[0];
    state.apply(&Command::Add { item: present }, None)?;
    state.bind(ReplicaBinding {
        local: local()?,
        remote: identity.destination.clone(),
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    })?;
    let selection = DownloadedSelection::group(items.clone())?;
    let target = DownloadedTarget::Trashed;
    let receipt = state.reserve_downloaded_selection(&selection, target, identity.clone(), None)?;
    assert_eq!(receipt.revision, 2);
    assert_eq!(
        receipt.mutation().ok_or("mutation")?.command,
        Command::SetLifecycle {
            items,
            lifecycle: Lifecycle::Trashed
        }
    );
    assert_eq!(state.order(), &[present]);
    assert_eq!(state.lifecycle(present), Some(Lifecycle::Inbox));
    let before = state.snapshot()?;
    let collision = MutationIdentity {
        operation: "operation:550e8400-e29b-41d4-a716-446655440099".parse()?,
        ..identity.clone()
    };
    assert_eq!(
        state.reserve_downloaded_selection(&selection, target, collision, None),
        Err(ContractError::InvalidState)
    );
    assert_eq!(
        state.reserve_downloaded_selection(
            &selection,
            DownloadedTarget::Archived,
            identity.clone(),
            Some(&receipt)
        ),
        Err(ContractError::ChangedPayload)
    );
    assert_eq!(
        state.reserve_downloaded_selection(&selection, target, identity, Some(&receipt))?,
        receipt
    );
    assert_eq!(before, state.snapshot()?);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn strict_projection_rolls_back_a_late_ineffective_order() -> Result {
    use openpaper_core::{ids::PayloadHash, library::ConfirmedProjection, wire::ChangeBatchV1};
    use serde_json::json;

    let identity = identity()?;
    let binding = ReplicaBinding {
        local: local()?,
        remote: identity.destination.clone(),
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    };
    let first = item(1)?;
    let mut changes = Vec::new();
    for (position, command) in [
        (1, Command::Add { item: first }),
        (2, Command::Reorder { items: vec![first] }),
    ] {
        changes.push(json!({
            "position": position, "effect": command, "versions": [],
            "outcome": {
                "operation": format!("operation:550e8400-e29b-41d4-a716-{position:012}"),
                "payload_hash": PayloadHash::of(&serde_json::to_vec(&command)?),
                "result": "Accepted"
            }
        }));
    }
    let page: ChangeBatchV1 = serde_json::from_value(json!({
        "version": "v1", "library": binding.remote.library, "epoch": binding.epoch,
        "cursor": "next", "high_water": 2, "changes": changes
    }))?;
    let mut confirmed = ConfirmedProjection::new(binding.local, binding.clone())?;
    let before = confirmed.snapshot()?;
    assert_eq!(
        confirmed.apply_effective_changes(&binding.remote, &page),
        Err(ContractError::InvalidState)
    );
    assert_eq!(confirmed.position(), 0);
    assert_eq!(confirmed.snapshot()?, before);
    assert_eq!(confirmed.apply_changes(&binding.remote, &page)?, 1);
    assert_eq!(confirmed.position(), 2);
    assert_eq!(confirmed.state().order(), &[first]);
    Ok(())
}

#[path = "downloaded_tags.rs"]
mod downloaded_tags;

#[path = "downloaded_order.rs"]
mod downloaded_order;
