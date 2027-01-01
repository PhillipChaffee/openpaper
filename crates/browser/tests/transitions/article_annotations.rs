//! Annotation protocol fixtures shared by native and browser runners.
use super::{Result, frame};
use openpaper_browser::{
    article_annotations_request, supports_article_annotations, verify_article_annotations_reply,
};
use openpaper_core::ids::BlobId;
use serde_json::{Value, json};

#[path = "article_annotations/pages.rs"]
mod pages;
#[path = "article_annotations/validation.rs"]
mod validation;

const TEXT: &str = "😀 e\u{301} repeat repeat 🦉 end";
const FIRST: &str = "annotation:550e8400-e29b-41d4-a716-446655440001";
const SECOND: &str = "annotation:550e8400-e29b-41d4-a716-446655440002";
const ITEM: &str = "item:550e8400-e29b-41d4-a716-446655440099";

fn binding() -> Result<Value> {
    let (_, operation) = frame("/payload/Mutation")?;
    let id = &operation["identity"];
    Ok(
        json!({"local":id["destination"]["library"],"remote":id["destination"],
        "epoch":id["epoch"],"device":id["device"],"incarnation":id["incarnation"],"last_sequence":0}),
    )
}

fn reference(text: &str) -> Value {
    json!({"item":ITEM,"generation":2,"digest":BlobId::of(text.as_bytes())})
}

fn scope(binding: &Value, reference: &Value) -> Value {
    json!({"destination":binding["remote"],"epoch":binding["epoch"],"item":reference["item"],
        "generation":reference["generation"],"digest":reference["digest"]})
}

fn set(expected: u32, start: u32, end: u32, note: &str) -> Value {
    json!({"id":FIRST,"expected_revision":expected,"start":start,"end":end,"note":note})
}

fn deletion(expected: u32) -> Value {
    json!({"id":FIRST,"expected_revision":expected,"start":null,"end":null,"note":null})
}

fn entry(operation: &Value, revision: u32) -> Result<Value> {
    let mut result = operation.clone();
    result
        .as_object_mut()
        .ok_or("operation")?
        .remove("expected_revision");
    result["revision"] = json!(revision);
    Ok(result)
}

fn request(text: &str, operation: &Value) -> Result<Value> {
    Ok(serde_json::from_slice(&article_annotations_request(
        &binding()?.to_string(),
        &reference(text).to_string(),
        text,
        &operation.to_string(),
    )?)?)
}

fn verify(text: &str, operation: &Value, reply: &Value) -> Result<Value> {
    Ok(serde_json::from_str(&verify_article_annotations_reply(
        &binding()?.to_string(),
        &reference(text).to_string(),
        text,
        &operation.to_string(),
        reply.to_string().as_bytes(),
    )?)?)
}

fn assigned(text: &str, operation: &Value, revision: u32) -> Result<Value> {
    let mut response = scope(&binding()?, &reference(text));
    response["entry"] = entry(operation, revision)?;
    Ok(response)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn selected_capability_is_optional_and_strict() -> Result {
    let binding = binding()?;
    let selected = binding.to_string();
    let mut capability = json!({"version":"v1","server":binding["remote"]["server"],
        "library":binding["remote"]["library"],"epoch":binding["epoch"],
        "features":["article_annotations_v1"],"future":[{"value":true}]});
    let raw = capability.to_string();
    assert!(supports_article_annotations(&selected, raw.as_bytes())?);
    assert!(supports_article_annotations(
        &selected,
        format!("{raw:<32768}").as_bytes()
    )?);
    assert!(supports_article_annotations(&selected, format!("{raw:<32769}").as_bytes()).is_err());
    assert!(supports_article_annotations("null", raw.as_bytes()).is_err());
    assert!(
        supports_article_annotations(
            &selected,
            raw.replace("\"value\":", "\"value\":0,\"\\u0076alue\":")
                .as_bytes()
        )
        .is_err()
    );
    capability["features"] = json!(["reading_positions_v1", "article_annotations_v10"]);
    assert!(!supports_article_annotations(
        &selected,
        capability.to_string().as_bytes()
    )?);
    for field in ["version", "server", "library", "epoch", "features"] {
        let mut wrong = capability.clone();
        wrong[field] = json!(true);
        assert!(supports_article_annotations(&selected, wrong.to_string().as_bytes()).is_err());
    }
    capability["features"] = json!(["article_annotations_v1", 0]);
    assert!(supports_article_annotations(&selected, capability.to_string().as_bytes()).is_err());
    assert!(supports_article_annotations(&selected, &[255]).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn exact_request_and_reply_preserve_wire_without_quote() -> Result {
    let operation = set(0, 2, 4, "note\n\"<&>\\\u{0}😀");
    let mut expected = scope(&binding()?, &reference(TEXT));
    expected
        .as_object_mut()
        .ok_or("scope")?
        .extend(operation.as_object().ok_or("operation")?.clone());
    assert_eq!(request(TEXT, &operation)?, expected);
    let mut lookup = scope(&binding()?, &reference(TEXT));
    lookup["after"] = json!(8);
    assert_eq!(request(TEXT, &json!({"after":8}))?, lookup);
    let response = assigned(TEXT, &operation, 5)?;
    assert_eq!(verify(TEXT, &operation, &response)?, response);
    assert!(!response.to_string().contains("repeat"));
    assert!(!response.to_string().contains("quote"));
    let replay = set(5, 2, 4, "note\n\"<&>\\\u{0}😀");
    assert_eq!(verify(TEXT, &replay, &response)?, response);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn assignment_accepts_authoritative_newer_states_and_rejects_false_noops() -> Result {
    let operation = set(7, 2, 4, "edit");
    let exact = assigned(TEXT, &operation, 7)?;
    assert_eq!(verify(TEXT, &operation, &exact)?, exact);
    for authoritative in [
        set(7, 2, 4, "competing"),
        deletion(7),
        set(7, 5, 9, "first"),
    ] {
        let newer = assigned(TEXT, &authoritative, 9)?;
        assert_eq!(verify(TEXT, &operation, &newer)?, newer);
        assert!(verify(TEXT, &operation, &assigned(TEXT, &authoritative, 7)?).is_err());
    }
    assert!(verify(TEXT, &operation, &assigned(TEXT, &operation, 6)?).is_err());
    assert!(verify(TEXT, &operation, &assigned(TEXT, &operation, 0)?).is_err());
    let deleted = deletion(7);
    assert_eq!(request(TEXT, &deleted)?["note"], Value::Null);
    let tombstone = assigned(TEXT, &deleted, 9)?;
    assert_eq!(verify(TEXT, &deleted, &tombstone)?, tombstone);
    assert_eq!(verify(TEXT, &deletion(9), &tombstone)?, tombstone);
    assert_eq!(verify(TEXT, &set(0, 2, 4, ""), &tombstone)?, tombstone);
    let competing = assigned(TEXT, &set(0, 5, 9, "other"), 1)?;
    assert_eq!(verify(TEXT, &set(0, 2, 4, ""), &competing)?, competing);
    assert!(verify(TEXT, &deleted, &exact).is_err());
    assert!(verify(TEXT, &set(10, 2, 4, "edit"), &tombstone).is_err());
    let mut foreign = exact;
    foreign["entry"]["id"] = json!(SECOND);
    assert!(verify(TEXT, &operation, &foreign).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn assignment_rejects_first_revision_tombstone_but_allows_later_authority() -> Result {
    let delete = deletion(1);
    let request = request(TEXT, &delete)?;
    assert_eq!(request["expected_revision"], 1);
    for field in ["start", "end", "note"] {
        assert_eq!(request[field], Value::Null);
    }
    let impossible = assigned(TEXT, &delete, 1)?;
    let tombstone = assigned(TEXT, &delete, 2)?;
    for operation in [delete, set(0, 2, 4, "")] {
        assert!(verify(TEXT, &operation, &impossible).is_err());
        assert_eq!(verify(TEXT, &operation, &tombstone)?, tombstone);
    }
    Ok(())
}
