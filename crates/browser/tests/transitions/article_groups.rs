//! One frozen edit covers every selected confirmed article in the caller's order.
use super::{
    OTHER, Result, fixture,
    folders::{event, extend},
    populate,
};
use openpaper_browser::{
    PreparedResources, prepare_edit, prepare_resources, reserve_article_edit,
    validate_article_choice, validate_article_group_outcome, verify_article_retry,
};
use openpaper_core::{
    ids::PayloadHash,
    library::{LibraryCommand, Lifecycle},
};
use serde_json::{Value, json};

const FOLDER: &str = "folder:550e8400-e29b-41d4-a716-446655440099";

fn initial(count: u32) -> Result<(Value, Value, PreparedResources)> {
    let (binding, mut page, _) = fixture()?;
    populate(&mut page, 1, count)?;
    let view = prepare_resources(&binding.to_string(), "", &[], &serde_json::to_vec(&page)?)?;
    Ok((binding, page, view))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn group_reserves_one_ordered_command_and_all_generation_witnesses() -> Result {
    let (binding, _, view) = initial(2)?;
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

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn largest_group_fits_one_deterministic_request() -> Result {
    let (binding, mut page, first) = initial(128)?;
    populate(&mut page, 129, 128)?;
    let view = prepare_resources(
        &binding.to_string(),
        &first.cursor,
        &first.state,
        &serde_json::to_vec(&page)?,
    )?;
    let items: Vec<_> = view.items.iter().rev().collect();
    let metadata = json!([binding, items, "Root", format!("operation:{OTHER}"), 1]).to_string();
    let reserve = || reserve_article_edit(&metadata, &view.cursor, &view.state, 0, &[]);
    let edit = reserve()?;
    let again = reserve()?;
    assert_eq!(
        (&again.request, &again.receipt, &again.state),
        (&edit.request, &edit.receipt, &edit.state)
    );
    let request = edit.request.ok_or("missing request")?;
    assert_eq!(edit.hash, Some(PayloadHash::of(&request).to_string()));
    let body: Value = serde_json::from_slice(&request)?;
    let frame: Value = serde_json::from_str(body["frame"].as_str().ok_or("frame")?)?;
    let mutation = &frame["payload"]["Mutation"];
    assert_eq!(
        mutation["command"],
        json!({"command":"Move","items":items,"folder":null})
    );
    let generations = body["generations"].as_object().ok_or("generations")?;
    assert_eq!(generations.len(), 256);
    assert!(
        items
            .iter()
            .all(|id| generations.get(*id) == Some(&json!(1)))
    );
    let current: Value = serde_json::from_str(&edit.binding)?;
    let op = format!("operation:{OTHER}");
    let reply = json!({"operation":op,"payload_hash":mutation["payload_hash"],"result":"NoOp"});
    assert_eq!(
        validate_article_group_outcome(
            &json!([current, items, "Root", op, 1]).to_string(),
            &request,
            &serde_json::to_vec(&reply)?
        )?,
        "NoOp"
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn mixed_placement_and_trash_validate_every_selected_article() -> Result {
    let (binding, mut page, original) = initial(2)?;
    let scope = binding.to_string();
    let first = original.items[0].parse()?;
    let items = &original.items;
    let op = format!("operation:{OTHER}");
    let folder = FOLDER.parse()?;
    let events = [
        event(&LibraryCommand::CreateFolder { folder }, 3, 5)?,
        event(
            &LibraryCommand::Move {
                items: vec![first],
                folder: Some(folder),
            },
            4,
            6,
        )?,
        event(
            &LibraryCommand::SetLifecycle {
                items: vec![first],
                lifecycle: Lifecycle::Archived,
            },
            5,
            7,
        )?,
    ];
    let mixed = extend(&scope, &mut page, &original, &events, "mixed")?;
    let reserve = |target: &str, view: &PreparedResources| {
        reserve_article_edit(
            &json!([binding, items, target, op, 1]).to_string(),
            &view.cursor,
            &view.state,
            0,
            &[],
        )
    };
    for target in [FOLDER, "Root", "Inbox", "Archived", "Trashed"] {
        let edit = reserve(target, &mixed)?;
        assert_eq!(edit.revision, 1);
        let body: Value = serde_json::from_slice(edit.request.as_deref().ok_or("request")?)?;
        let frame: Value = serde_json::from_str(body["frame"].as_str().ok_or("frame")?)?;
        let command = &frame["payload"]["Mutation"]["command"];
        assert_eq!(command["items"], json!(items));
        match target {
            FOLDER => assert_eq!(command["folder"], FOLDER),
            "Root" => assert_eq!(command["folder"], Value::Null),
            _ => assert_eq!(command["lifecycle"], target),
        }
    }
    let trash = LibraryCommand::SetLifecycle {
        items: vec![original.items[1].parse()?],
        lifecycle: Lifecycle::Trashed,
    };
    let trashed = extend(
        &scope,
        &mut page,
        &mixed,
        &[event(&trash, 6, 8)?],
        "trashed",
    )?;
    for target in [FOLDER, "Root", "Archived"] {
        assert!(reserve(target, &trashed).is_err(), "{target}");
    }
    for target in ["Inbox", "Trashed"] {
        assert_eq!(reserve(target, &trashed)?.revision, 1);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn invalid_group_input_does_not_allocate_a_sequence() -> Result {
    let (binding, page, view) = initial(2)?;
    let op = format!("operation:{OTHER}");
    let ids = &view.items;
    let intent = json!([binding, ids, "Archived", op, 1]);
    let reserve =
        |value: &Value| reserve_article_edit(&value.to_string(), &view.cursor, &view.state, 0, &[]);
    for bad in [
        json!([]),
        json!([ids[0]]),
        json!([ids[0], ids[0]]),
        json!([ids[0], "bad"]),
        json!([ids[0], format!("item:{OTHER}")]),
        json!([ids[0], null]),
        json!(vec![&ids[0]; 257]),
    ] {
        let mut changed = intent.clone();
        changed[1] = bad;
        assert!(reserve(&changed).is_err());
    }
    for (field, value) in [
        ("/2", json!(FOLDER)),
        ("/2", json!("archive")),
        (
            "/3",
            page["events"][1]["record"]["outcome"]["operation"].clone(),
        ),
        ("/4", json!(2)),
        ("/0/local", json!(format!("library:{OTHER}"))),
    ] {
        let mut changed = intent.clone();
        *changed.pointer_mut(field).ok_or("field")? = value;
        assert!(reserve(&changed).is_err(), "{field}");
    }
    let edit = reserve(&intent)?;
    assert_eq!(edit.revision, 1);
    let mut allocated = intent;
    allocated[0] = serde_json::from_str(&edit.binding)?;
    assert!(
        reserve_article_edit(
            &allocated.to_string(),
            &view.cursor,
            &view.state,
            1,
            &edit.state
        )
        .is_err()
    );
    allocated[4] = json!(2);
    assert!(
        reserve_article_edit(
            &allocated.to_string(),
            "stale cursor",
            &view.state,
            1,
            &edit.state
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn pending_capture_or_invalid_generation_cannot_supply_a_group_witness() -> Result {
    let (binding, mut page, ready) = initial(2)?;
    let scope = binding.to_string();
    let metadata = json!([
        binding,
        ready.items,
        "Inbox",
        format!("operation:{OTHER}"),
        1
    ])
    .to_string();
    let reserve = |raw: &str, checkpoint: &PreparedResources| {
        reserve_article_edit(raw, &checkpoint.cursor, &checkpoint.state, 0, &[])
    };
    page["events"][2]["generation"] = json!(2);
    assert!(prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?).is_err());
    page["events"][2]["generation"] = json!(1);
    page["events"].as_array_mut().ok_or("events")?.pop();
    let pending = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    assert_eq!(pending.items.len(), 1);
    assert!(reserve(&metadata, &pending).is_err());
    let single = json!([
        binding,
        ready.items[0],
        "Inbox",
        format!("operation:{OTHER}"),
        1
    ])
    .to_string();
    assert!(reserve(&format!("{}{single}", " ".repeat(4096)), &ready).is_err());
    assert!(reserve(&format!("{}{metadata}", " ".repeat(16 * 1024)), &ready).is_err());
    assert!(reserve(&metadata, &ready).is_ok());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn recovered_group_rejects_changed_witnesses_intent_and_outcome() -> Result {
    let (binding, _, view) = initial(2)?;
    let op = format!("operation:{OTHER}");
    let mut intent = json!([binding, view.items, "Archived", op, 1]);
    let edit = reserve_article_edit(&intent.to_string(), &view.cursor, &view.state, 0, &[])?;
    let request = edit.request.as_deref().ok_or("request")?;
    intent[0] = serde_json::from_str(&edit.binding)?;
    let identity = json!({"destination":binding["remote"],"device":binding["device"],"epoch":binding["epoch"],
        "incarnation":binding["incarnation"],"sequence":2,"operation":"operation:550e8400-e29b-41d4-a716-446655440009","base":[]});
    let folder = json!({"command":"CreateFolder","folder":FOLDER});
    let normal = json!([binding["local"], intent[0], folder, identity]).to_string();
    let later = prepare_edit(&normal, 1, &edit.state, 0, &[])?;
    intent[0] = serde_json::from_str(&later.binding)?;
    let retry = |intent: &Value, bytes: &[u8]| {
        verify_article_retry(
            &intent.to_string(),
            later.revision,
            &later.state,
            edit.revision,
            &edit.receipt,
            bytes,
        )
    };
    retry(&intent, request)?;
    let body: Value = serde_json::from_slice(request)?;
    let frame: Value = serde_json::from_str(body["frame"].as_str().ok_or("frame")?)?;
    let mutation = &frame["payload"]["Mutation"];
    let mut reply =
        json!({"operation":op,"payload_hash":mutation["payload_hash"],"result":"Accepted"});
    let outcome = |intent: &Value, bytes: &[u8], reply: &Value| {
        validate_article_group_outcome(&intent.to_string(), bytes, reply.to_string().as_bytes())
    };
    for (field, value) in [
        ("/1", json!([view.items[1], view.items[0]])),
        ("/1", json!(view.items[0])),
        ("/2", json!("Inbox")),
        ("/3", identity["operation"].clone()),
        ("/4", json!(2)),
        ("/0/last_sequence", json!(0)),
        ("/0/epoch", json!(format!("incarnation:{OTHER}"))),
    ] {
        let mut changed = intent.clone();
        *changed.pointer_mut(field).ok_or("field")? = value;
        assert!(retry(&changed, request).is_err(), "{field}");
        assert!(outcome(&changed, request, &reply).is_err(), "{field}");
    }
    let mut wrong_local = intent.clone();
    wrong_local[0]["local"] = json!(format!("library:{OTHER}"));
    assert!(retry(&wrong_local, request).is_err());
    for generations in [
        json!({(&view.items[0]):1}),
        json!({(&view.items[0]):1,(&view.items[1]):2}),
    ] {
        let mut changed = body.clone();
        changed["generations"] = generations;
        let bytes = serde_json::to_vec(&changed)?;
        assert!(retry(&intent, &bytes).is_err());
        assert!(outcome(&intent, &bytes, &reply).is_err());
    }
    for (result, expected) in [
        (json!("Accepted"), "Accepted"),
        (json!("NoOp"), "NoOp"),
        (
            json!({"PermanentRejection":"InvalidState"}),
            "RejectedInvalidState",
        ),
        (json!({"PermanentRejection":"Deleted"}), "RejectedDeleted"),
    ] {
        reply["result"] = result;
        assert_eq!(outcome(&intent, request, &reply)?, expected);
    }
    for (field, value) in [
        ("operation", identity["operation"].clone()),
        ("payload_hash", json!("f".repeat(64))),
        ("result", json!({"PermanentRejection":"ChangedPayload"})),
    ] {
        let mut changed = reply.clone();
        changed[field] = value;
        assert!(outcome(&intent, request, &changed).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn preflight_checks_single_group_folder_and_retry_ids_without_a_checkpoint() -> Result {
    let first = "item:550e8400-e29b-41d4-a716-446655440001";
    let second = "item:550e8400-e29b-41d4-a716-446655440002";
    let operation = format!("operation:{OTHER}");
    for choice in [
        json!([first, "Inbox", null]),
        json!([[second, first], FOLDER, operation]),
    ] {
        validate_article_choice(&choice.to_string())?;
    }
    for invalid in [
        json!(["bad", "Trashed", null]),
        json!([[first, "bad"], "Inbox", null]),
        json!([[first, first], "Root", null]),
        json!([[first], "Archived", null]),
        json!([[second, first], "folder:", null]),
        json!([[second, first], "Root", "bad"]),
        json!([first, "Root", 1]),
    ] {
        assert!(
            validate_article_choice(&invalid.to_string()).is_err(),
            "{invalid}"
        );
    }
    assert!(validate_article_choice(&" ".repeat(20_000)).is_err());
    Ok(())
}
