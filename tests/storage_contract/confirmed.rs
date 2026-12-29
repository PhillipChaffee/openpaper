//! Confirmed projection changes never allocate outbound local intents.
use super::support::{TestResult, batch, binding, id, mutation, page, rewrite};
use openpaper_core::{
    library::{ConfirmedProjection, LibraryCommand, LibraryState},
    wire::{Field, FieldTarget},
};
use serde_json::json;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn confirmed_batch_advances_only_to_materialized_position() -> TestResult {
    let identity = mutation()?;
    let binding = binding(&identity)?;
    let mut optimistic = LibraryState::new(binding.local);
    optimistic.bind(binding.clone())?;
    let mut raw = batch()?;
    let item = raw["changes"][0]["effect"]["item"]
        .as_str()
        .ok_or("missing item")?
        .parse()?;
    optimistic.apply(&LibraryCommand::Add { item }, Some(identity))?;
    let pending = optimistic.snapshot()?;
    raw["high_water"] = json!(9);
    raw["changes"][0]["versions"] = json!([{"target":{"Item":item},"field":"Lifecycle","revision":3},{"target":{"Library":binding.remote.library},"field":"ManualOrder","revision":1}]);
    let mut projection = ConfirmedProjection::new(binding.local, binding.clone())?;
    assert_eq!(projection.apply_changes(&binding.remote, &page(&raw)?)?, 1);
    assert_eq!(projection.position(), 1);
    assert_eq!(
        projection
            .state()
            .field_revision(&FieldTarget::Item(item), &Field::Lifecycle),
        Some(3)
    );
    assert_eq!(projection.state().order(), &[item]);
    assert_eq!(projection.state().binding(), Some(&binding));
    assert_eq!(optimistic.snapshot()?, pending);
    let image = projection.snapshot()?;
    assert!(LibraryState::restore(binding.local, &image).is_err());
    let mut reopened = ConfirmedProjection::restore_at(binding.local, 1, &binding, 1, &image)?;
    assert_eq!(reopened.snapshot()?, image);
    assert!(ConfirmedProjection::restore_at(binding.local, 1, &binding, 9, &image).is_err());
    assert!(ConfirmedProjection::restore_at(binding.local, 0, &binding, 1, &image).is_err());
    assert!(
        reopened
            .apply_changes(&binding.remote, &page(&raw)?)
            .is_err()
    );
    raw["changes"] = json!([]);
    assert_eq!(reopened.apply_changes(&binding.remote, &page(&raw)?)?, 1);
    assert_eq!(reopened.position(), 1);
    raw["high_water"] = json!(0);
    assert!(
        reopened
            .apply_changes(&binding.remote, &page(&raw)?)
            .is_err()
    );
    let bad = rewrite(&image, |v| {
        let duplicate = v["versions"][0].clone();
        if let Some(list) = v["versions"].as_array_mut() {
            list.push(duplicate);
        }
    })?;
    assert!(ConfirmedProjection::restore_at(binding.local, 1, &binding, 1, &bad).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn invalid_page_rolls_back_all_earlier_effects_and_versions() -> TestResult {
    let identity = mutation()?;
    let binding = binding(&identity)?;
    let mut projection = ConfirmedProjection::new(binding.local, binding.clone())?;
    let initial = projection.snapshot()?;
    let mut raw = batch()?;
    let item = raw["changes"][0]["effect"]["item"].clone();
    let mut second = raw["changes"][0].clone();
    second["position"] = json!(2);
    raw["high_water"] = json!(3);
    if let Some(list) = raw["changes"].as_array_mut() {
        list.push(second);
    }
    assert!(
        projection
            .apply_changes(&binding.remote, &page(&raw)?)
            .is_err()
    );
    assert_eq!(projection.snapshot()?, initial);
    raw["changes"][1]["effect"] = serde_json::Value::Null;
    raw["changes"][0]["versions"] =
        json!([{"target":{"Item":item},"field":"Lifecycle","revision":4}]);
    raw["changes"][1]["versions"] =
        json!([{"target":{"Item":item},"field":"Lifecycle","revision":3}]);
    assert!(
        projection
            .apply_changes(&binding.remote, &page(&raw)?)
            .is_err()
    );
    assert_eq!(projection.snapshot()?, initial);
    raw["changes"][1]["versions"] = json!([]);
    let version = raw["changes"][0]["versions"][0].clone();
    raw["changes"][0]["versions"] = json!([version, version]);
    assert!(
        projection
            .apply_changes(&binding.remote, &page(&raw)?)
            .is_err()
    );
    for target in [
        json!({"Tag":id::<openpaper_core::ids::TagId>("tag",2)?}),
        json!({"Folder":id::<openpaper_core::ids::FolderId>("folder",2)?}),
    ] {
        raw["changes"][0]["versions"] = json!([{"target":target,"field":"Tags","revision":1}]);
        assert!(
            projection
                .apply_changes(&binding.remote, &page(&raw)?)
                .is_err()
        );
    }
    let mut foreign = binding.remote.clone();
    foreign.account = id("account", 2)?;
    assert!(projection.apply_changes(&foreign, &page(&raw)?).is_err());
    raw["epoch"] = json!(id::<openpaper_core::ids::IncarnationId>("incarnation", 2)?);
    assert!(
        projection
            .apply_changes(&binding.remote, &page(&raw)?)
            .is_err()
    );
    assert_eq!(projection.snapshot()?, initial);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn relabeling_an_empty_bound_image_fails_integrity() -> TestResult {
    let binding = binding(&mutation()?)?;
    let mut local = LibraryState::new(binding.local);
    local.bind(binding.clone())?;
    let mut image = local.snapshot()?;
    image[..4].copy_from_slice(b"OPC1");
    assert_eq!(
        ConfirmedProjection::restore_at(binding.local, 0, &binding, 0, &image).err(),
        Some(openpaper_core::policy::ContractError::ChangedPayload)
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_unreachable_checkpoints_even_when_transaction_headers_match() -> TestResult {
    let binding = binding(&mutation()?)?;
    let image = ConfirmedProjection::new(binding.local, binding.clone())?.snapshot()?;
    for (revision, position) in [(1, 0), (0, 1), (3, 2), (u64::MAX, u32::MAX)] {
        let changed = rewrite(&image, |v| {
            v["revision"] = json!(revision);
            v["position"] = json!(position);
        })?;
        assert_eq!(
            ConfirmedProjection::restore_at(binding.local, revision, &binding, position, &changed)
                .err(),
            Some(openpaper_core::policy::ContractError::InvalidState)
        );
    }
    Ok(())
}
