//! One frozen edit covers every selected confirmed article in the caller's order.
use super::{OTHER, Result, fixture, populate};
use openpaper_browser::{prepare_resources, reserve_article_edit, verify_article_retry};
use serde_json::{Value, json};

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn group_reserves_one_ordered_command_and_all_generation_witnesses() -> Result {
    let (binding, mut page, _) = fixture()?;
    populate(&mut page, 1, 2)?;
    let view = prepare_resources(&binding.to_string(), "", &[], &serde_json::to_vec(&page)?)?;
    let items = [&view.items[1], &view.items[0]];
    let op = format!("operation:{OTHER}");
    let metadata = |binding: &Value| json!([binding, items, "Archived", op, 1]).to_string();
    let edit = reserve_article_edit(&metadata(&binding), &view.cursor, &view.state, 0, &[])?;
    let request = edit.request.as_deref().ok_or("missing request")?;
    let body: Value = serde_json::from_slice(request)?;
    let frame: Value = serde_json::from_str(body["frame"].as_str().ok_or("missing frame")?)?;
    let command = &frame["payload"]["Mutation"]["command"];
    assert_eq!(
        command,
        &json!({"command":"SetLifecycle","items":items,"lifecycle":"Archived"})
    );
    assert_eq!(body["generations"], json!({(items[0]):1,(items[1]):1}));
    let advanced: Value = serde_json::from_str(&edit.binding)?;
    assert_eq!(advanced["last_sequence"], 1);
    assert_eq!(edit.revision, 1);
    verify_article_retry(
        &metadata(&advanced),
        1,
        &edit.state,
        1,
        &edit.receipt,
        request,
    )?;
    Ok(())
}
