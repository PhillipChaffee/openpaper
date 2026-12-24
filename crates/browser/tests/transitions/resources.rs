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

fn populate(page: &mut Value, first: u32, count: u32) -> Result {
    use openpaper_core::{ids::PayloadHash, library::LibraryCommand};
    let put = page["events"][0].clone();
    let add = page["events"][1].clone();
    let mut events = Vec::new();
    for index in first..first + count {
        let suffix = format!("550e8400-e29b-41d4-a716-{index:012}");
        let item = format!("item:{suffix}");
        let mut body = put.clone();
        body["position"] = json!(2 * index - 1);
        body["id"] = json!(item);
        body["body"]["id"] = json!(item);
        events.push(body);
        let mut typed = add.clone();
        typed["position"] = json!(2 * index);
        let record = &mut typed["record"];
        record["position"] = json!(index);
        let command = LibraryCommand::Add {
            item: item.parse()?,
        };
        record["effect"] = json!(command);
        record["outcome"]["operation"] = json!(format!("operation:{suffix}"));
        record["outcome"]["payload_hash"] = json!(PayloadHash::of(&serde_json::to_vec(&command)?));
        events.push(typed);
    }
    page["start"] = json!(2 * (first - 1));
    page["high_water"] = json!(2 * (first + count - 1));
    page["cursor"] = json!(format!("cursor-{first}"));
    page["events"] = json!(events);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn bounded_snapshots_advance_without_overwriting_confirmed_items() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    let prepare = |page: &Value| prepare_resources(&scope, "", &[], page.to_string().as_bytes());
    populate(&mut page, 1, 2)?;
    let mut duplicate = page.clone();
    duplicate["events"][3]["record"]["outcome"]["operation"] =
        page["events"][1]["record"]["outcome"]["operation"].clone();
    assert!(prepare(&duplicate).is_err());
    duplicate["events"][2]["id"] = page["events"][0]["id"].clone();
    duplicate["events"][2]["body"] = page["events"][0]["body"].clone();
    assert!(prepare(&duplicate).is_err());
    let mut pending = page.clone();
    pending["events"] = json!([page["events"][0]]);
    pending["high_water"] = json!(1);
    assert!(prepare(&pending).is_err());
    pending["cursor"] = json!("c".repeat(513));
    pending["high_water"] = json!(2);
    assert!(prepare(&pending).is_err());
    assert!(restore_resources(&" ".repeat(4097), "", &[]).is_err());
    assert!(restore_resources(&scope, "", &vec![0; 4_194_305]).is_err());
    populate(&mut page, 1, 129)?;
    assert!(prepare(&page).is_err());
    populate(&mut page, 1, 128)?;
    let first = prepare(&page)?;
    assert_eq!(first.items.len(), 128);
    populate(&mut page, 129, 128)?;
    let second = prepare_resources(
        &scope,
        &first.cursor,
        &first.state,
        &serde_json::to_vec(&page)?,
    )?;
    assert_eq!((second.position, second.typed_position), (512, 256));
    assert_eq!(second.items.len(), 256);
    assert_eq!(second.text(&first.items[0])?.as_deref(), Some(TEXT));
    populate(&mut page, 257, 1)?;
    assert!(
        prepare_resources(
            &scope,
            &second.cursor,
            &second.state,
            &serde_json::to_vec(&page)?
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn plaintext_poll_uses_only_the_verified_continuation() -> Result {
    use openpaper_browser::resource_poll;
    let (mut binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    let poll = |cursor: &str, image: &[u8]| -> Result<Value> {
        Ok(serde_json::from_slice(&resource_poll(
            &scope, cursor, image,
        )?)?)
    };
    let mut expected = json!({"epoch":binding["epoch"],"cursor":null,"limit":2});
    assert_eq!(poll("", &[])?, expected);
    assert!(poll("unbound", &[]).is_err());
    assert!(resource_poll("{}", "", &[]).is_err());

    let cursor = "opaque:next/+?=";
    page["cursor"] = json!(cursor);
    for count in 0..=2 {
        let mut part = page.clone();
        part["events"]
            .as_array_mut()
            .ok_or("events")?
            .truncate(count);
        if count == 0 {
            part["high_water"] = json!(0);
        }
        let checkpoint = prepare_resources(&scope, "", &[], &serde_json::to_vec(&part)?)?;
        expected["cursor"] = json!(cursor);
        assert_eq!(poll(cursor, &checkpoint.state)?, expected);
        assert!(poll("", &checkpoint.state).is_err());
        assert!(poll("stale", &checkpoint.state).is_err());
        let mut damaged = checkpoint.state;
        damaged[0] ^= 1;
        assert!(poll(cursor, &damaged).is_err());
    }

    let checkpoint = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    binding["epoch"] = json!(format!("incarnation:{OTHER}"));
    assert!(resource_poll(&binding.to_string(), cursor, &checkpoint.state).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn lists_only_confirmed_summaries_in_resource_order() -> Result {
    let (binding, mut page, _) = fixture()?;
    populate(&mut page, 1, 3)?;
    let title = "雪 😀 e\u{301}";
    let url = "https://example.invalid/粘土?q=🫖";
    page["events"][0]["body"]["title"] = json!(title);
    page["events"][0]["body"]["url"] = json!(url);
    page["events"][2]["body"]["title"] = json!(title);
    let scope = binding.to_string();
    let saved = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let reopened = restore_resources(&scope, &saved.cursor, &saved.state)?;
    let rows = reopened.summaries();
    assert_eq!(rows.len(), 3);
    for (n, row) in rows.iter().enumerate() {
        assert_eq!(row.id, page["events"][2 * n]["id"]);
    }
    assert_eq!(rows[0].title.as_deref(), Some(title));
    assert_eq!(rows[0].url.as_deref(), Some(url));
    assert_eq!(rows[1].title, rows[0].title);
    assert_ne!(rows[1].id, rows[0].id);
    assert_eq!(rows[1].url, None);
    assert_eq!(rows[2].title, None);
    assert_eq!(rows[2].url, None);
    Ok(())
}

fn legacy_image(binding: &Value, page: &Value) -> Result<Vec<u8>> {
    use openpaper_core::{resource_feed::ResourcePageV2, wire::ReplicaBinding};
    use sha2::{Digest as _, Sha256};
    let scope: ReplicaBinding = serde_json::from_value(binding.clone())?;
    let history: ResourcePageV2 = serde_json::from_value(page.clone())?;
    let data = serde_json::to_vec(&(scope, history))?;
    let mut image = Sha256::digest(&data).to_vec();
    image.extend_from_slice(&data);
    Ok(image)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn legacy_confirmed_metadata_preserves_all_saved_articles() -> Result {
    let (binding, mut page, _) = fixture()?;
    populate(&mut page, 1, 5)?;
    let title = "😀".repeat(1024);
    let url = "雪".repeat(8192);
    let fields = [
        (json!({}), json!(url), None, Some(url.as_str())),
        (json!(title), json!(false), Some(title.as_str()), None),
        (
            json!("😀".repeat(1025)),
            json!(url),
            None,
            Some(url.as_str()),
        ),
        (
            json!(title),
            json!("雪".repeat(8193)),
            Some(title.as_str()),
            None,
        ),
        (
            json!(title),
            json!(url),
            Some(title.as_str()),
            Some(url.as_str()),
        ),
    ];
    for (n, (title, url, _, _)) in fields.iter().enumerate() {
        page["events"][2 * n]["body"]["title"] = title.clone();
        page["events"][2 * n]["body"]["url"] = url.clone();
    }
    let scope = binding.to_string();
    let image = legacy_image(&binding, &page)?;
    let cursor = "cursor-1";
    let restored = restore_resources(&scope, cursor, &image)?;
    assert_eq!(restored.state, image);
    assert_eq!(restored.cursor, cursor);
    assert_eq!((restored.position, restored.typed_position), (10, 5));
    let rows = restored.summaries();
    assert_eq!(rows.len(), fields.len());
    for (n, (row, (_, _, title, url))) in rows.iter().zip(fields).enumerate() {
        assert_eq!(row.id, page["events"][2 * n]["id"]);
        assert_eq!(restored.text(&row.id)?.as_deref(), Some(TEXT));
        assert_eq!(row.title.as_deref(), title);
        assert_eq!(row.url.as_deref(), url);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn legacy_pending_metadata_survives_poll_and_matching_add() -> Result {
    use openpaper_browser::resource_poll;
    let (binding, mut page, item) = fixture()?;
    let scope = binding.to_string();
    let add = page["events"]
        .as_array_mut()
        .ok_or("events")?
        .pop()
        .ok_or("add")?;
    page["events"][0]["body"]["title"] = json!(1);
    let url = "https://example.invalid/雪?q=🫖";
    page["events"][0]["body"]["url"] = json!(url);
    let image = legacy_image(&binding, &page)?;
    let pending = restore_resources(&scope, "next", &image)?;
    assert_eq!(pending.state, image);
    assert_eq!((pending.position, pending.typed_position), (1, 0));
    assert!(pending.summaries().is_empty());
    assert_eq!(pending.text(&item)?, None);
    assert_eq!(pending.cursor, "next");
    let request: Value = serde_json::from_slice(&resource_poll(&scope, "next", &image)?)?;
    assert_eq!(
        request,
        json!({"epoch":binding["epoch"],"cursor":"next","limit":2})
    );
    let put = page["events"][0].clone();
    page["start"] = json!(1);
    page["cursor"] = json!("finished");
    page["events"] = json!([add]);
    let saved = prepare_resources(&scope, "next", &image, &serde_json::to_vec(&page)?)?;
    assert_eq!((saved.position, saved.typed_position), (2, 1));
    assert_eq!(saved.text(&item)?.as_deref(), Some(TEXT));
    let rows = saved.summaries();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, item);
    assert_eq!(rows[0].title, None);
    assert_eq!(rows[0].url.as_deref(), Some(url));
    page["events"] = json!([put, add]);
    page["start"] = json!(0);
    assert_eq!(saved.state, legacy_image(&binding, &page)?);
    Ok(())
}
