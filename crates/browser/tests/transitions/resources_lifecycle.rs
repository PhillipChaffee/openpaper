//! Archive state in saved V2 checkpoints, independent of the immutable article body.
use super::{Result, TEXT, fixture};
use openpaper_browser::{prepare_resources, restore_resources};
use openpaper_core::{
    ids::PayloadHash,
    library::{LibraryCommand, Lifecycle},
};
use serde_json::{Value, json};

fn lifecycle_event(item: &str, sequence: u32, lifecycle: Lifecycle) -> Result<Value> {
    let command = LibraryCommand::SetLifecycle {
        items: vec![item.parse()?],
        lifecycle,
    };
    let hash = PayloadHash::of(&serde_json::to_vec(&command)?);
    let op = format!("operation:550e8400-e29b-41d4-a716-{sequence:012}");
    Ok(json!({"position":sequence + 1, "action":"typed","record":{
        "position":sequence,"effect":command,"versions":[],
        "outcome":{"operation":op,"payload_hash":hash,"result":"Accepted"}
    }}))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn archive_replays_after_a_saved_capture() -> Result {
    let (binding, mut page, item) = fixture()?;
    let scope = binding.to_string();
    let first = prepare_resources(&scope, "", &[], page.to_string().as_bytes())?;
    let portable = first.portable_article(&item)?;
    assert_eq!(first.summaries()[0].lifecycle, "Inbox");
    page["events"] = json!([lifecycle_event(&item, 2, Lifecycle::Archived)?]);
    page["start"] = json!(2);
    page["high_water"] = json!(3);
    page["cursor"] = json!("archive");
    let saved = prepare_resources(&scope, "next", &first.state, page.to_string().as_bytes())?;
    let restored = restore_resources(&scope, "archive", &saved.state)?;
    assert_eq!(restored.summaries()[0].lifecycle, "Archived");
    assert_eq!(restored.summaries()[0].generation, 1);
    assert_eq!(restored.text(&item)?.as_deref(), Some(TEXT));
    assert_eq!(restored.typed_position, 2);

    let mut events = Vec::new();
    for (sequence, outcome) in [
        (3, json!("NoOp")),
        (4, json!({"PermanentRejection":"Deleted"})),
        (5, json!({"PermanentRejection":"InvalidState"})),
    ] {
        let mut event = lifecycle_event(&item, sequence, Lifecycle::Archived)?;
        event["record"]["effect"] = Value::Null;
        event["record"]["outcome"]["result"] = outcome;
        events.push(event);
    }
    events.push(lifecycle_event(&item, 6, Lifecycle::Inbox)?);
    page["events"] = json!(events);
    page["start"] = json!(3);
    page["high_water"] = json!(7);
    page["cursor"] = json!("updated");
    let saved = prepare_resources(
        &scope,
        "archive",
        &restored.state,
        page.to_string().as_bytes(),
    )?;
    assert_eq!((saved.position, saved.typed_position), (7, 6));
    assert_eq!(saved.summaries()[0].lifecycle, "Inbox");
    assert_eq!(saved.portable_article(&item)?, portable);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn invalid_edits_never_advance_saved_capture() -> Result {
    let (binding, mut page, item) = fixture()?;
    let scope = binding.to_string();
    let first = prepare_resources(&scope, "", &[], page.to_string().as_bytes())?;
    let accepted = lifecycle_event(&item, 2, Lifecycle::Archived)?;
    let mut invalid = vec![
        lifecycle_event(&item, 2, Lifecycle::Inbox)?,
        lifecycle_event(&format!("item:{}", super::OTHER), 2, Lifecycle::Trashed)?,
        lifecycle_event(&format!("item:{}", super::OTHER), 2, Lifecycle::Archived)?,
    ];
    for (field, value) in [
        ("/record/position", json!(1)),
        (
            "/record/outcome/operation",
            page["events"][1]["record"]["outcome"]["operation"].clone(),
        ),
        ("/record/outcome/payload_hash", json!("0".repeat(64))),
        ("/record/outcome/result", json!("NoOp")),
        ("/record/effect", Value::Null),
    ] {
        let mut event = accepted.clone();
        *event.pointer_mut(field).ok_or("fixture field")? = value;
        invalid.push(event);
    }
    for outcome in [
        json!({"PermanentRejection":"ChangedPayload"}),
        json!({"PreservedConflict":"revision:550e8400-e29b-41d4-a716-446655440000"}),
    ] {
        let mut event = accepted.clone();
        event["record"]["outcome"]["result"] = outcome;
        event["record"]["effect"] = Value::Null;
        invalid.push(event);
    }
    page["start"] = json!(2);
    page["high_water"] = json!(3);
    page["cursor"] = json!("after");
    for event in invalid {
        page["events"] = json!([event]);
        assert!(
            prepare_resources(&scope, "next", &first.state, page.to_string().as_bytes()).is_err(),
            "{event}"
        );
    }
    assert_eq!(
        restore_resources(&scope, "next", &first.state)?.summaries()[0].lifecycle,
        "Inbox"
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn full_article_library_can_still_archive_after_restore() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    super::populate(&mut page, 1, 128)?;
    let first = prepare_resources(&scope, "", &[], page.to_string().as_bytes())?;
    super::populate(&mut page, 129, 128)?;
    let full = prepare_resources(
        &scope,
        &first.cursor,
        &first.state,
        page.to_string().as_bytes(),
    )?;
    let mut archive = lifecycle_event(&full.items[0], 257, Lifecycle::Archived)?;
    archive["position"] = json!(513);
    page["events"] = json!([archive]);
    page["start"] = json!(512);
    page["high_water"] = json!(513);
    page["cursor"] = json!("full-archive");
    let updated = prepare_resources(
        &scope,
        &full.cursor,
        &full.state,
        page.to_string().as_bytes(),
    )?;
    assert_eq!(updated.summaries()[0].lifecycle, "Archived");
    assert_eq!(updated.items, full.items);
    Ok(())
}
