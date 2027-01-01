//! Counts negotiated from a verified prefix preserve the last available offline slots.
use super::{Result, TEXT, fixture, legacy_image, populate, registered_library};
use openpaper_browser::{prepare_resources, resource_poll, restore_resources};
use serde_json::{Value, json};

fn poll(binding: &Value, page: &Value) -> Result<Value> {
    Ok(serde_json::from_slice(&resource_poll(
        &binding.to_string(),
        page["cursor"].as_str().ok_or("cursor")?,
        &legacy_image(binding, page)?,
    )?)?)
}

fn noop(template: &Value, position: u32, sequence: u32) -> Value {
    let mut event = template.clone();
    event["position"] = json!(position);
    event["record"]["position"] = json!(sequence);
    event["record"]["effect"] = Value::Null;
    event["record"]["outcome"]["result"] = json!("NoOp");
    event["record"]["outcome"]["operation"] =
        json!(format!("operation:550e8400-e29b-41d4-b716-{sequence:012}"));
    event
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn pending_final_capture_stays_hidden_until_its_add_after_an_interleaved_edit() -> Result {
    let (binding, mut page, _) = fixture()?;
    populate(&mut page, 1, 256)?;
    let add = page["events"][511].clone();
    let edit = noop(&add, 511, 256);
    let put = &mut page["events"][510];
    put["position"] = json!(512);
    let events = page["events"].as_array_mut().ok_or("events")?;
    events.truncate(511);
    events.insert(510, edit);
    page["high_water"] = json!(515);
    let request = poll(&binding, &page)?;
    assert_eq!(request["limit"], 2);
    assert_eq!(request["bounded_limit"], 64);
    let item = add["record"]["effect"]["item"]
        .as_str()
        .ok_or("item")?
        .to_owned();
    let mut add = add;
    add["position"] = json!(513);
    add["record"]["position"] = json!(257);
    let image = legacy_image(&binding, &page)?;
    assert_eq!(
        restore_resources(&binding.to_string(), "cursor-1", &image)?.text(&item)?,
        None
    );
    page["events"] = json!([add]);
    page["start"] = json!(512);
    page["cursor"] = json!("confirmed");
    let saved = prepare_resources(
        &binding.to_string(),
        "cursor-1",
        &image,
        &serde_json::to_vec(&page)?,
    )?;
    assert_eq!(saved.items.len(), 256);
    assert_eq!(saved.text(&item)?.as_deref(), Some(TEXT));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn history_capacity_counts_changes_after_the_initial_library() -> Result {
    let (binding, mut page, _) = fixture()?;
    let mut events = vec![registered_library(&page)];
    let template = page["events"][1].clone();
    events.extend((1..4096).map(|sequence| noop(&template, sequence + 1, sequence)));
    page["events"] = json!(events);
    page["high_water"] = json!(4098);
    let request = poll(&binding, &page)?;
    assert_eq!(request["limit"], 2);
    assert_eq!(request["bounded_limit"], 1);
    let image = legacy_image(&binding, &page)?;
    page["start"] = json!(4096);
    page["cursor"] = json!("last");
    page["events"] = json!([noop(&template, 4097, 4096)]);
    let saved = prepare_resources(
        &binding.to_string(),
        "next",
        &image,
        &serde_json::to_vec(&page)?,
    )?;
    assert_eq!(saved.typed_position, 4096);
    page["events"] = json!([noop(&template, 4098, 4097)]);
    page["start"] = json!(4097);
    page["cursor"] = json!("excess");
    assert!(
        prepare_resources(
            &binding.to_string(),
            "last",
            &saved.state,
            &serde_json::to_vec(&page)?
        )
        .is_err()
    );
    Ok(())
}
