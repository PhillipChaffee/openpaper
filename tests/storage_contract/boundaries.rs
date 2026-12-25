//! Independent trusted headers, record bounds and exact capture digests.
use super::support::{TestResult, batch, binding, id, mutation, page, rewrite};
use openpaper_core::{
    ids::PayloadHash,
    library::{CommandReceipt, ConfirmedProjection, LibraryCommand, LibraryState},
    policy::ContractError,
    wire::{CaptureMessageV1, WireMessage, WirePayload},
};
use serde_json::json;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn frame_integrity_and_version_bounds_are_independent() -> TestResult {
    let library = id("library", 1)?;
    let state = LibraryState::new(library);
    let image = state.snapshot()?;
    assert_eq!(
        LibraryState::restore(library, &image)?.library_id(),
        library
    );
    assert!(LibraryState::restore(library, &image[..16]).is_err());
    let mut older = image.clone();
    older[3] = b'0';
    assert!(LibraryState::restore(library, &older).is_err());
    let mut corrupt = image.clone();
    corrupt[68] ^= 1;
    assert_eq!(
        LibraryState::restore(library, &corrupt).err(),
        Some(ContractError::ChangedPayload)
    );
    let maximum = vec![0; 64 * (1 << 20) + 1];
    assert_eq!(
        LibraryState::restore(library, &maximum).err(),
        Some(ContractError::TooLarge)
    );
    let identity = mutation()?;
    let binding = binding(&identity)?;
    let mut bound = LibraryState::new(library);
    bound.bind(binding)?;
    let command = LibraryCommand::Add {
        item: id("item", 1)?,
    };
    let mut receipt = bound.apply(&command, Some(identity.clone()))?;
    let saved = receipt.snapshot()?;
    assert!(CommandReceipt::restore(library, &image).is_err());
    let mut other = identity.clone();
    other.destination.account = id("account", 4)?;
    assert!(CommandReceipt::restore_at(library, 1, Some(&other), &saved).is_err());
    let header = bound.binding().ok_or("missing binding")?;
    let mut wrong = header.clone();
    wrong.epoch = id("incarnation", 3)?;
    assert!(LibraryState::restore_at(library, 1, Some(&wrong), &bound.snapshot()?).is_err());
    let wrong_local = rewrite(&bound.snapshot()?, |v| {
        v["binding"]["local"] = json!(identity.destination.library);
    })?;
    assert!(LibraryState::restore(library, &wrong_local).is_err());
    receipt.revision = 0;
    assert!(receipt.snapshot().is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn stale_prior_receipts_and_exhausted_revisions_preserve_state() -> TestResult {
    let identity = mutation()?;
    let binding = binding(&identity)?;
    let mut original = LibraryState::new(binding.local);
    original.bind(binding.clone())?;
    let command = LibraryCommand::Add {
        item: id("item", 1)?,
    };
    let receipt = original.apply(&command, Some(identity.clone()))?;
    let mut future = receipt.clone();
    future.revision += 1;
    let bytes = original.snapshot()?;
    let mut restored = LibraryState::restore(binding.local, &bytes)?;
    assert!(
        restored
            .apply_with_prior(&command, Some(identity.clone()), Some(&future))
            .is_err()
    );
    let mut foreign = LibraryState::new(id("library", 2)?);
    let foreign_receipt = foreign.apply(&command, None)?;
    assert!(
        restored
            .apply_with_prior(&command, Some(identity.clone()), Some(&foreign_receipt))
            .is_err()
    );
    let stale_sequence = rewrite(&bytes, |v| v["binding"]["last_sequence"] = json!(0))?;
    let mut stale = LibraryState::restore(binding.local, &stale_sequence)?;
    assert!(
        stale
            .apply_with_prior(&command, Some(identity.clone()), Some(&receipt))
            .is_err()
    );
    let exhausted = rewrite(&bytes, |v| v["revision"] = json!(u64::MAX))?;
    let mut full = LibraryState::restore(binding.local, &exhausted)?;
    assert_eq!(
        full.apply_with_prior(&command, Some(identity), Some(&receipt))?,
        receipt
    );
    let mut local = LibraryState::new(binding.local);
    local.apply(&command, None)?;
    let full = rewrite(&local.snapshot()?, |v| v["revision"] = json!(u64::MAX))?;
    let mut reopened = LibraryState::restore(binding.local, &full)?;
    assert_eq!(
        reopened.apply(&command, None),
        Err(ContractError::Exhausted)
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn confirmed_checkpoint_rejects_foreign_scope_and_restores_empty_pages() -> TestResult {
    let identity = mutation()?;
    let binding = binding(&identity)?;
    let mut projection = ConfirmedProjection::new(binding.local, binding.clone())?;
    let mut page_data = batch()?;
    page_data["library"] = json!(id::<openpaper_core::ids::LibraryId>("library", 6)?);
    assert!(
        projection
            .apply_changes(&binding.remote, &page(&page_data)?)
            .is_err()
    );
    let empty = projection.snapshot()?;
    let mut foreign = binding.clone();
    foreign.device = id("device", 2)?;
    assert!(ConfirmedProjection::restore_at(binding.local, 0, &foreign, 0, &empty).is_err());
    assert!(ConfirmedProjection::restore_at(binding.local, 0, &binding, 0, &empty).is_ok());
    let mut data = batch()?;
    data["changes"][0]["effect"] = json!(null);
    projection.apply_changes(&binding.remote, &page(&data)?)?;
    assert_eq!(projection.position(), 1);
    let mut second = batch()?;
    second["high_water"] = json!(3);
    second["changes"][0]["position"] = json!(2);
    projection.apply_changes(&binding.remote, &page(&second)?)?;
    assert_eq!(projection.position(), 2);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn capture_receipts_identify_the_complete_begin_frame() -> TestResult {
    let mut begins = Vec::new();
    let mut receipts = Vec::new();
    for raw in include_str!("../fixtures/wire/valid.ndjson").lines() {
        match WireMessage::decode(raw.as_bytes())?.payload {
            WirePayload::Capture(CaptureMessageV1::Begin(manifest)) => {
                begins.push((manifest, PayloadHash::of(raw.as_bytes())));
            }
            WirePayload::Receipt(receipt) => receipts.push(receipt),
            _ => {}
        }
    }
    assert_eq!(receipts.len(), 2);
    for receipt in receipts {
        assert!(
            begins
                .iter()
                .any(|(manifest, digest)| manifest.capture == receipt.capture
                    && manifest.destination == receipt.destination
                    && *digest == receipt.payload_hash
                    && manifest.payload.blob.to_string() != digest.to_string())
        );
    }
    Ok(())
}
