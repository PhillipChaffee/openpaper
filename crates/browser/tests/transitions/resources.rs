//! Combined resource order and typed order advance independently.
use super::{Result, frame};
use openpaper_browser::{prepare_resources, restore_resources};
use serde_json::{Value, json};

const TEXT: &str = "Clay kiln\n雪 😀";
const OTHER: &str = "550e8400-e29b-41d4-a716-446655440001";

fn fixture() -> Result<(Value, Value, String)> {
    let (_, op) = frame("/payload/Mutation")?;
    let id = &op["identity"];
    let binding = json!({"local":id["destination"]["library"],"remote":id["destination"],
        "epoch":id["epoch"],"device":format!("device:{OTHER}"),"incarnation":id["incarnation"],"last_sequence":0});
    let (_, record) = frame("/payload/Changes/changes/0")?;
    let item = record["effect"]["item"].as_str().ok_or("item")?.to_owned();
    let page = json!({"version":2,"destination":binding["remote"],"epoch":binding["epoch"],
        "stream":"stream-a","cursor":"next","start":0,"high_water":2,"events":[
            {"position":1,"action":"put","kind":"items","id":item,"generation":1,
             "body":{"id":item,"text":TEXT,"title":null,"url":null}},
            {"position":2,"action":"typed","record":record}]});
    Ok((binding, page, item))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn split_capture_survives_restore_and_waits_for_add() -> Result {
    let (binding, mut page, item) = fixture()?;
    let scope = binding.to_string();
    let add = page["events"]
        .as_array_mut()
        .ok_or("events")?
        .pop()
        .ok_or("add")?;
    let first = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    assert_eq!((first.position, first.typed_position), (1, 0));
    assert_eq!(first.text(&item)?, None);
    let reopened = restore_resources(&scope, "next", &first.state)?;
    assert_eq!(reopened.text(&item)?, None);
    page["start"] = json!(1);
    page["events"] = json!([add]);
    page["cursor"] = json!("finished");
    let advance = |page: &Value| {
        prepare_resources(&scope, "next", &reopened.state, page.to_string().as_bytes())
    };
    for (field, value) in [
        ("cursor", json!("next")),
        ("stream", json!("other")),
        ("start", json!(0)),
        ("high_water", json!(3)),
        ("events", json!([])),
    ] {
        let mut bad = page.clone();
        bad[field] = value;
        assert!(advance(&bad).is_err(), "{field}");
    }
    let saved = advance(&page)?;
    assert_eq!((saved.position, saved.typed_position), (2, 1));
    assert_eq!(saved.text(&item)?.as_deref(), Some(TEXT));
    let restored = restore_resources(&scope, &saved.cursor, &saved.state)?;
    assert_eq!(restored.text(&item)?.as_deref(), Some(TEXT));
    assert_eq!(restored.text(&format!("item:{OTHER}"))?, None);
    assert!(restored.text("bad").is_err());
    page["start"] = json!(2);
    page["events"] = json!([]);
    let empty = prepare_resources(
        &scope,
        "finished",
        &saved.state,
        &serde_json::to_vec(&page)?,
    )?;
    assert_eq!(empty.state, saved.state);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn malformed_scope_or_event_never_produces_a_checkpoint() -> Result {
    let (binding, page, _) = fixture()?;
    let scope = binding.to_string();
    let prepare = |page: &Value| prepare_resources(&scope, "", &[], page.to_string().as_bytes());
    for (field, value) in [
        ("/version", json!(1)),
        ("/destination/server", json!(format!("server:{OTHER}"))),
        ("/destination/account", json!(format!("account:{OTHER}"))),
        ("/destination/library", json!(format!("library:{OTHER}"))),
        ("/epoch", json!(format!("incarnation:{OTHER}"))),
        ("/stream", json!("")),
        ("/cursor", json!(" ")),
        ("/start", json!(1)),
        ("/high_water", json!(1)),
        ("/events", json!([])),
        ("/events/0/position", json!(2)),
        ("/events/1/position", json!(3)),
        ("/events/0/kind", json!("blobs")),
        ("/events/0/generation", json!(2)),
        ("/events/0/body/id", json!(format!("item:{OTHER}"))),
        ("/events/0/body/text", json!(null)),
        ("/events/0/body/text", json!("x".repeat(262_145))),
        ("/events/1/record/position", json!(2)),
        (
            "/events/1/record/effect/item",
            json!(format!("item:{OTHER}")),
        ),
        ("/events/1/record/effect", Value::Null),
        (
            "/events/1/record/outcome/result",
            json!({"PermanentRejection":"Deleted"}),
        ),
        (
            "/events/1/record/outcome/payload_hash",
            json!("0".repeat(64)),
        ),
        (
            "/events/1",
            json!({"action":"delete","position":2,"kind":"items","id":"a","generation":1}),
        ),
    ] {
        let mut bad = page.clone();
        *bad.pointer_mut(field).ok_or("path")? = value;
        assert!(prepare(&bad).is_err(), "{field}");
    }
    let saved = prepare(&page)?;
    let mut foreign = binding;
    foreign["device"] = json!("device:550e8400-e29b-41d4-a716-446655440000");
    assert!(restore_resources(&foreign.to_string(), "next", &saved.state).is_err());
    assert!(restore_resources(&scope, "wrong", &saved.state).is_err());
    let mut corrupted = saved.state;
    corrupted[0] ^= 1;
    assert!(restore_resources(&scope, "next", &corrupted).is_err());
    assert!(restore_resources(&scope, "", &[]).is_err());
    assert!(prepare_resources(&scope, "old", &[], b"{}").is_err());
    assert!(prepare_resources(&scope, "", &[], b"{}").is_err());
    assert!(prepare_resources(&scope, "", &[], &vec![0; 1_048_577]).is_err());
    Ok(())
}
