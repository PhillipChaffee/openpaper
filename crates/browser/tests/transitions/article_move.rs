//! Reserve one generation-bound Move and validate only its frozen request and outcome.
use super::{OTHER, Result, fixture, folders::event};
use openpaper_browser::{
    prepare_article_request, prepare_resources, reserve_article_edit, validate_article_outcome,
    verify_article_retry,
};
use openpaper_core::library::LibraryCommand;
use serde_json::{Value, json};

const FOLDER: &str = "folder:550e8400-e29b-41d4-a716-446655440099";

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn move_requires_a_confirmed_folder_and_preserves_original_scope_through_receipt() -> Result {
    let (binding, mut page, item) = fixture()?;
    let scope = binding.to_string();
    let operation = format!("operation:{OTHER}");
    let initial = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let metadata =
        |binding: &Value, target: &str| json!([binding, item, target, operation, 1]).to_string();
    assert!(
        reserve_article_edit(
            &metadata(&binding, FOLDER),
            &initial.cursor,
            &initial.state,
            0,
            &[]
        )
        .is_err()
    );
    page["high_water"] = json!(3);
    let create = LibraryCommand::CreateFolder {
        folder: FOLDER.parse()?,
    };
    page["events"]
        .as_array_mut()
        .ok_or("events")?
        .push(event(&create, 2, 3)?);
    let view = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    for invalid in [
        "root",
        "Trash",
        "folder:",
        "folder:550E8400-E29B-41D4-A716-446655440099",
    ] {
        assert!(
            reserve_article_edit(
                &metadata(&binding, invalid),
                &view.cursor,
                &view.state,
                0,
                &[]
            )
            .is_err()
        );
    }
    for (target, folder, other) in [(FOLDER, Some(FOLDER), "Root"), ("Root", None, FOLDER)] {
        let reserved = reserve_article_edit(
            &metadata(&binding, target),
            &view.cursor,
            &view.state,
            0,
            &[],
        )?;
        let current = serde_json::from_str(&reserved.binding)?;
        let raw = reserved.request.as_deref().ok_or("missing request")?;
        assert_eq!(
            prepare_article_request(
                &scope,
                &view.cursor,
                &view.state,
                &item,
                target,
                &operation,
                1
            )?,
            raw
        );
        let body: Value = serde_json::from_slice(raw)?;
        let frame: Value = serde_json::from_str(body["frame"].as_str().ok_or("inner frame")?)?;
        assert_eq!(body["generations"], json!({(item.clone()):1}));
        let mutation = &frame["payload"]["Mutation"];
        assert_eq!(
            mutation["command"],
            json!({"command":"Move","items":[item],"folder":folder})
        );
        let verify = |target, raw: &[u8]| {
            verify_article_retry(
                &metadata(&current, target),
                reserved.revision,
                &reserved.state,
                reserved.revision,
                &reserved.receipt,
                raw,
            )
        };
        verify(target, raw)?;
        assert!(verify(other, raw).is_err());
        let mut changed = body;
        changed["generations"][&item] = json!(2);
        assert!(verify(target, &serde_json::to_vec(&changed)?).is_err());
        let check = |target: &str, reply: &[u8]| {
            validate_article_outcome(&reserved.binding, &item, target, &operation, 1, raw, reply)
        };
        for terminal in ["Accepted", "NoOp"] {
            let reply = json!({"operation":operation,"payload_hash":mutation["payload_hash"],"result":terminal});
            let bytes = serde_json::to_vec(&reply)?;
            assert_eq!(check(target, &bytes)?, terminal);
            assert!(check(other, &bytes).is_err());
        }
    }
    Ok(())
}
