//! The optional journal uses the same verified image and scalar coordinates as local highlights.
use super::{FIRST, Result, add, binding, edit, image, reference, remove, step};
use openpaper_browser::article_annotation_local;
use serde_json::{Value, json};

const TEXT: &str = "🦉e\u{301} passage";
const TOKEN: &str = "550e8400-e29b-41d4-a716-446655440081";

fn local(saved: &str, journal: &str, action: &Value) -> Result<Value> {
    Ok(serde_json::from_str(&article_annotation_local(
        &binding().to_string(),
        &reference(TEXT).to_string(),
        TEXT,
        saved,
        journal,
        &action.to_string(),
    )?)?)
}

fn journal(result: &Value) -> Result<&str> {
    result["journal"]
        .as_str()
        .ok_or_else(|| "Missing journal".into())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn never_enrolled_round_trips_the_original_image_and_view() -> Result {
    let mut saved = String::new();
    for action in [
        json!({"op":"show"}),
        add(FIRST, 0, 3, "🌱"),
        edit(FIRST, 1, ""),
        remove(FIRST, 2),
    ] {
        let actual = local(&saved, "", &action)?;
        let original = step(TEXT, &saved, &action)?;
        assert_eq!(
            actual,
            json!({"image":original["image"],"highlights":original["highlights"],"journal":"","token":null})
        );
        image(&actual)?.clone_into(&mut saved);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn enrollment_preserves_private_notes_without_tracking_them() -> Result {
    let selected = local("", "", &add(FIRST, 0, 3, "private draft"))?;
    let enrolled = local(image(&selected)?, "", &json!({"op":"enable","token":TOKEN}))?;
    let meta: Value = serde_json::from_str(journal(&enrolled)?)?;
    assert_eq!(enrolled["token"], TOKEN);
    assert_eq!(meta["tracked"], json!([]));
    assert_eq!(enrolled["image"], selected["image"]);
    assert!(!journal(&enrolled)?.contains("private draft"));
    Ok(())
}

const NEXT_TOKEN: &str = "aaaaaa00-e29b-49d4-8716-446655440081";

fn enrollment() -> Result<Value> {
    let selected = local("", "", &add(FIRST, 0, 3, "private draft"))?;
    local(image(&selected)?, "", &json!({"op":"enable","token":TOKEN}))
}

fn next(previous: &Value, action: &Value) -> Result<Value> {
    local(image(previous)?, journal(previous)?, action)
}

fn metadata(result: &Value) -> Result<Value> {
    Ok(serde_json::from_str(journal(result)?)?)
}

fn consent(op: &str, token: &str) -> Value {
    json!({"op":op,"token":token})
}

fn row(base: Value, sent: Value) -> Value {
    let mut tracked = json!({"id":FIRST,"start":0,"end":3,"removed":false});
    tracked["base"] = base;
    tracked["sent"] = sent;
    tracked
}

fn base(revision: u32) -> Value {
    json!({"revision":revision,"hash":openpaper_core::ids::BlobId::of(b"")})
}

fn sent(expected: u32) -> Value {
    json!({"expected_revision":expected,"hash":openpaper_core::ids::BlobId::of("🌱".as_bytes())})
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn consent_rejects_stale_tokens_and_requires_fresh_confirmation_to_resume() -> Result {
    assert!(local("", "", &consent("pause", TOKEN)).is_err());
    let enabled = enrollment()?;
    for action in [
        consent("enable", TOKEN),
        consent("enable", NEXT_TOKEN),
        consent("pause", NEXT_TOKEN),
    ] {
        assert!(next(&enabled, &action).is_err());
    }
    let paused = next(&enabled, &consent("pause", TOKEN))?;
    assert_eq!(paused["token"], Value::Null);
    assert_eq!(metadata(&paused)?["token"], TOKEN);
    assert_eq!(metadata(&paused)?["enabled"], false);
    assert_eq!(paused["image"], enabled["image"]);
    assert!(next(&paused, &consent("pause", TOKEN)).is_err());
    assert!(next(&paused, &consent("enable", TOKEN)).is_err());
    let resumed = next(&paused, &consent("enable", NEXT_TOKEN))?;
    assert_eq!(resumed["token"], NEXT_TOKEN);
    assert!(next(&resumed, &consent("pause", TOKEN)).is_err());
    assert_eq!(resumed, next(&resumed, &json!({"op":"show"}))?);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn only_canonical_explicit_consent_is_accepted() -> Result {
    for token in [
        TOKEN.to_uppercase(),
        TOKEN.replace('-', ""),
        TOKEN.replace("-41", "-71"),
        TOKEN.replace("-a7", "-c7"),
        TOKEN.replace("-a7", "-07"),
        "00000000-0000-0000-0000-000000000000".to_owned(),
        String::new(),
    ] {
        assert!(local("", "", &consent("enable", &token)).is_err());
    }
    assert!(local("", "", &json!({"op":"enable","token":true})).is_err());
    let enabled = enrollment()?;
    for raw in [
        format!(r#"{{"op":"pause","token":"{TOKEN}","\u0074oken":"{TOKEN}"}}"#),
        format!(r#"{{"op":"enable","op":"pause","token":"{TOKEN}"}}"#),
        format!(r#"{{"op":"pause","token":"{TOKEN}","id":null}}"#),
        r#"{"op":"show","token":null}"#.to_owned(),
        r#"{"enable":true,"token":null}"#.to_owned(),
    ] {
        assert!(
            article_annotation_local(
                &binding().to_string(),
                &reference(TEXT).to_string(),
                TEXT,
                image(&enabled)?,
                journal(&enabled)?,
                &raw
            )
            .is_err()
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn offline_edits_and_removals_preserve_acknowledged_and_uncertain_assignments() -> Result {
    let enrolled = enrollment()?;
    for tracked in [
        row(base(7), Value::Null),
        row(base(7), sent(7)),
        row(Value::Null, sent(0)),
    ] {
        let mut journal = metadata(&enrolled)?;
        journal["tracked"] = json!([tracked]);
        let paused = local(
            image(&enrolled)?,
            &journal.to_string(),
            &consent("pause", TOKEN),
        )?;
        let edited = next(&paused, &edit(FIRST, 1, "later note"))?;
        assert_eq!(metadata(&edited)?["tracked"], json!([tracked]));
        assert!(next(&edited, &remove(FIRST, 1)).is_err());
        let removed = next(&edited, &remove(FIRST, 2))?;
        let mut expected = tracked;
        expected["removed"] = json!(true);
        assert_eq!(metadata(&removed)?["tracked"], json!([expected]));
        assert_eq!(removed["token"], Value::Null);
        assert!(next(&removed, &add(FIRST, 4, 5, "different span")).is_err());
        let replacement = next(&removed, &add(super::SECOND, 0, 3, "replacement"))?;
        assert_eq!(replacement["highlights"][0]["id"], super::SECOND);
        let resumed = next(&replacement, &consent("enable", NEXT_TOKEN))?;
        assert_eq!(metadata(&resumed)?["tracked"], json!([expected]));
        let clean = next(&resumed, &remove(super::SECOND, 1))?;
        assert_eq!(metadata(&clean)?["tracked"], json!([expected]));
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn image_remains_compatible_with_local_search_and_export() -> Result {
    let saved = enrollment()?;
    let binding = binding().to_string();
    let reference = reference(TEXT).to_string();
    let image = image(&saved)?;
    let matches = openpaper_browser::prepare_highlight_search("private")
        .ok_or("Query")?
        .select(&binding, &reference, TEXT, image)?;
    assert_eq!(
        serde_json::from_str::<Value>(&matches)?,
        saved["highlights"]
    );
    let export = openpaper_browser::article_highlight_export(
        &binding, &reference, TEXT, image, "Title", "text",
    )?;
    assert!(export.contains("private draft"));
    assert!(export.contains("🦉e\u{301}"));
    Ok(())
}

#[path = "journal/validation.rs"]
mod validation;
