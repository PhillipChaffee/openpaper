//! Trashing keeps the confirmed generation, plaintext, membership and frozen retries.
use super::{
    OTHER, Result, TEXT, fixture,
    folders::{event, extend},
};
use openpaper_browser::{
    PreparedResources, prepare_article_request, prepare_resources, reserve_article_edit,
    restore_resources, validate_article_outcome, verify_article_retry,
};
use openpaper_core::library::{LibraryCommand, Lifecycle};
use serde_json::{Value, json};

const FOLDER: &str = "folder:550e8400-e29b-41d4-a716-446655440099";

fn filed_article() -> Result<(Value, Value, String, PreparedResources)> {
    let (binding, mut page, key) = fixture()?;
    let item = key.parse()?;
    let folder = FOLDER.parse()?;
    let events = page["events"].as_array_mut().ok_or("events")?;
    events.push(event(&LibraryCommand::CreateFolder { folder }, 2, 3)?);
    events.push(event(
        &LibraryCommand::Move {
            items: vec![item],
            folder: Some(folder),
        },
        3,
        4,
    )?);
    page["high_water"] = json!(4);
    let view = prepare_resources(&binding.to_string(), "", &[], &serde_json::to_vec(&page)?)?;
    Ok((binding, page, key, view))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn trash_keeps_content_folder_and_generation_through_restore() -> Result {
    let (binding, mut page, key, filed) = filed_article()?;
    let scope = binding.to_string();
    let portable = filed.portable_article(&key)?;
    let item = key.parse()?;
    let edit = |lifecycle| LibraryCommand::SetLifecycle {
        items: vec![item],
        lifecycle,
    };
    let trash = event(&edit(Lifecycle::Trashed), 4, 5)?;
    let saved = extend(&scope, &mut page, &filed, &[trash], "trashed")?;
    let trashed = restore_resources(&scope, &saved.cursor, &saved.state)?;
    let hits =
        openpaper_browser::search_resources(&scope, &trashed.cursor, &trashed.state, "clay")?
            .ok_or("query")?;
    assert_eq!(hits.matches, vec![key.clone()]);
    assert_eq!(hits.summaries[0].lifecycle, "Trashed");
    assert_eq!(hits.summaries[0].folder.as_deref(), Some(FOLDER));
    assert_eq!(hits.folders, trashed.folders);
    let restored = extend(
        &scope,
        &mut page,
        &trashed,
        &[event(&edit(Lifecycle::Inbox), 5, 6)?],
        "restored",
    )?;
    for (view, expected) in [(&trashed, "Trashed"), (&restored, "Inbox")] {
        let summary = &view.summaries()[0];
        assert_eq!(summary.lifecycle, expected);
        assert_eq!(summary.generation, 1);
        assert_eq!(summary.folder.as_deref(), Some(FOLDER));
        assert_eq!(view.items, filed.items);
        assert_eq!(view.text(&key)?.as_deref(), Some(TEXT));
        assert_eq!(view.portable_article(&key)?, portable);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn trash_gates_new_intents_but_keeps_old_receipts_replayable() -> Result {
    let (binding, mut page, key, filed) = filed_article()?;
    let scope = binding.to_string();
    let op = format!("operation:{OTHER}");
    let trash = LibraryCommand::SetLifecycle {
        items: vec![key.parse()?],
        lifecycle: Lifecycle::Trashed,
    };
    let trashed = extend(
        &scope,
        &mut page,
        &filed,
        &[event(&trash, 4, 5)?],
        "trashed",
    )?;
    let metadata = |binding: &Value, target: &str| json!([binding, key, target, op, 1]).to_string();
    for target in ["Archived", FOLDER, "Root", "Trashed", "Inbox"] {
        let reserve = |view: &PreparedResources| {
            reserve_article_edit(
                &metadata(&binding, target),
                &view.cursor,
                &view.state,
                0,
                &[],
            )
        };
        let reserved = reserve(&filed)?;
        let raw = reserved.request.as_deref().ok_or("request")?;
        assert_eq!(
            raw,
            prepare_article_request(&scope, &filed.cursor, &filed.state, &key, target, &op, 1)?
        );
        let wrapper: Value = serde_json::from_slice(raw)?;
        assert_eq!(wrapper["generations"], json!({(key.clone()):1}));
        let frame: Value = serde_json::from_str(wrapper["frame"].as_str().ok_or("frame")?)?;
        let mutation = &frame["payload"]["Mutation"];
        if target == "Trashed" {
            assert_eq!(mutation["command"], json!(trash));
        }
        let current = serde_json::from_str(&reserved.binding)?;
        let retry = |bytes: &[u8]| {
            verify_article_retry(
                &metadata(&current, target),
                reserved.revision,
                &reserved.state,
                reserved.revision,
                &reserved.receipt,
                bytes,
            )
        };
        retry(raw)?;
        assert!(retry(&[raw, b" "].concat()).is_err());
        let reply =
            json!({"operation":op,"payload_hash":mutation["payload_hash"],"result":"Accepted"});
        assert_eq!(
            validate_article_outcome(
                &reserved.binding,
                &key,
                target,
                &op,
                1,
                raw,
                &serde_json::to_vec(&reply)?
            )?,
            "Accepted"
        );
        let new_request = prepare_article_request(
            &scope,
            &trashed.cursor,
            &trashed.state,
            &key,
            target,
            &op,
            1,
        );
        if matches!(target, "Trashed" | "Inbox") {
            assert_eq!(reserve(&trashed)?.request.as_deref(), Some(raw));
            assert_eq!(new_request?, raw);
        } else {
            assert!(reserve(&trashed).is_err());
            assert!(new_request.is_err());
        }
    }
    Ok(())
}
