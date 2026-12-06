//! Optimistic snapshots, external operation receipts and corrupt images.
use super::support::{TestResult, binding, id, mutation, rewrite};
use openpaper_core::{
    ids::{ItemId, MembershipId, TagId},
    library::{CommandReceipt, LibraryCommand as Command, LibraryState},
    policy::ContractError,
    wire::MutationIdentity,
};
use serde_json::json;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn reopened_connected_state_requires_keyed_receipts() -> TestResult {
    let identity = mutation()?;
    let binding = binding(&identity)?;
    let mut state = LibraryState::new(binding.local);
    state.bind(binding.clone())?;
    let command = Command::Add {
        item: id("item", 1)?,
    };
    let receipt = state.apply(&command, Some(identity.clone()))?;
    let image = state.snapshot()?;
    let saved_receipt = receipt.snapshot()?;
    assert!(!std::str::from_utf8(&image)?.contains(&identity.operation.to_string()));
    let mut state = LibraryState::restore_at(binding.local, 1, state.binding(), &image)?;
    assert_eq!(
        state.apply(&command, Some(identity.clone())),
        Err(ContractError::ReceiptLookupRequired)
    );
    let prior = CommandReceipt::restore_at(binding.local, 1, Some(&identity), &saved_receipt)?;
    assert_eq!(prior.library_id(), binding.local);
    assert_eq!(
        state.apply_with_prior(&command, Some(identity.clone()), Some(&prior))?,
        receipt
    );
    let changed = Command::Add {
        item: id("item", 2)?,
    };
    assert_eq!(
        state.apply_with_prior(&changed, Some(identity.clone()), Some(&prior)),
        Err(ContractError::ChangedPayload)
    );
    assert!(
        state
            .apply_with_prior(&command, None, Some(&prior))
            .is_err()
    );
    assert!(CommandReceipt::restore_at(binding.local, 2, Some(&identity), &saved_receipt).is_err());
    assert!(CommandReceipt::restore_at(binding.local, 1, None, &saved_receipt).is_err());
    assert!(LibraryState::restore_at(binding.local, 1, Some(&binding), &image).is_err());
    let next = MutationIdentity {
        operation: id("operation", 2)?,
        sequence: 2,
        ..identity
    };
    assert_eq!(
        state.apply_with_prior(&changed, Some(next), None)?.revision,
        2
    );
    assert_eq!(state.order().len(), 2);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn membership_and_references_survive_reopening() -> TestResult {
    let library = id("library", 1)?;
    let mut state = LibraryState::new(library);
    let item: ItemId = id("item", 1)?;
    let tag: TagId = id("tag", 1)?;
    let folder = id("folder", 1)?;
    let spent: MembershipId = id("membership", 1)?;
    let current: MembershipId = id("membership", 2)?;
    for command in [
        Command::Add { item },
        Command::CreateTag { tag },
        Command::CreateFolder { folder },
        Command::Move {
            items: vec![item],
            folder: Some(folder),
        },
        Command::AddTag {
            item,
            tag,
            membership: spent,
        },
        Command::RemoveTag {
            item,
            tag,
            observed: vec![spent].try_into()?,
        },
        Command::AddTag {
            item,
            tag,
            membership: current,
        },
    ] {
        state.apply(&command, None)?;
    }
    let image = state.snapshot()?;
    let mut reopened = LibraryState::restore(library, &image)?;
    assert_eq!(reopened.folder(item), Some(folder));
    assert!(reopened.tagged(item, tag));
    assert_eq!(
        reopened.apply(
            &Command::AddTag {
                item,
                tag,
                membership: spent
            },
            None
        ),
        Err(ContractError::Duplicate)
    );
    for key in ["folders", "tags", "spent"] {
        let bad = rewrite(&image, |v| v[key] = json!([]))?;
        assert!(LibraryState::restore(library, &bad).is_err());
    }
    for key in ["items", "tags", "spent"] {
        let bad = rewrite(&image, |v| {
            let duplicate = v[key][0].clone();
            if let Some(list) = v[key].as_array_mut() {
                list.push(duplicate);
            }
        })?;
        assert!(LibraryState::restore(library, &bad).is_err());
    }
    let bad = rewrite(&image, |v| {
        let dup = v["items"][0]["memberships"][0].clone();
        if let Some(list) = v["items"][0]["memberships"].as_array_mut() {
            list.push(dup);
        }
    })?;
    assert!(LibraryState::restore(library, &bad).is_err());
    for bad in [
        rewrite(&image, |v| v["position"] = json!(3))?,
        rewrite(&image, |v| v["revision"] = json!(0))?,
    ] {
        assert!(LibraryState::restore(library, &bad).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn corrupted_receipts_never_reconstruct_an_outbox() -> TestResult {
    let identity = mutation()?;
    let binding = binding(&identity)?;
    let mut state = LibraryState::new(binding.local);
    state.bind(binding.clone())?;
    let command = Command::Add {
        item: id("item", 1)?,
    };
    let receipt = state.apply(&command, Some(identity))?;
    let image = receipt.snapshot()?;
    let bad = rewrite(&image, |v| v["outbox"]["hash"] = json!("0".repeat(64)))?;
    assert!(CommandReceipt::restore(binding.local, &bad).is_err());
    let bad = rewrite(&image, |v| v["revision"] = json!(0))?;
    assert!(CommandReceipt::restore(binding.local, &bad).is_err());
    let status = include_str!("../fixtures/wire/valid.ndjson")
        .lines()
        .nth(3)
        .ok_or("missing status")?;
    let bad = rewrite(&image, |v| {
        v["outbox"]["bytes"] = json!(status);
        v["outbox"]["hash"] = json!(openpaper_core::ids::PayloadHash::of(status.as_bytes()));
    })?;
    assert!(CommandReceipt::restore(binding.local, &bad).is_err());
    let mut mismatched = image.clone();
    mismatched[4] ^= 1;
    assert_eq!(
        CommandReceipt::restore(binding.local, &mismatched),
        Err(ContractError::ChangedPayload)
    );
    assert!(CommandReceipt::restore(binding.local, &image[..12]).is_err());
    let too_large = vec![0; 3 * (1 << 20) + 1];
    assert_eq!(
        CommandReceipt::restore(binding.local, &too_large),
        Err(ContractError::TooLarge)
    );
    Ok(())
}
