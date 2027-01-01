//! Identity, exact shape and byte limit fixtures.
use super::{
    FIRST, Result, TEXT, article_annotations_request, assigned, binding, deletion, reference,
    request, set, verify, verify_article_annotations_reply,
};
use serde_json::{Value, json};

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn scope_is_checked_independently_and_content_replacement_fails() -> Result {
    let operation = set(0, 2, 4, "");
    let raw = operation.to_string();
    let binding = binding()?;
    let selected = binding.to_string();
    let reference = reference(TEXT);
    let article = reference.to_string();
    let reply = assigned(TEXT, &operation, 1)?;
    for (path, kind) in [
        ("/destination/server", "server"),
        ("/destination/account", "account"),
        ("/destination/library", "library"),
        ("/epoch", "incarnation"),
        ("/item", "item"),
    ] {
        let mut wrong = reply.clone();
        *wrong.pointer_mut(path).ok_or("scope field")? =
            json!(format!("{kind}:550e8400-e29b-41d4-a716-446655440100"));
        assert!(verify(TEXT, &operation, &wrong).is_err());
    }
    for (field, value) in [
        ("generation", json!(3)),
        ("digest", json!("0".repeat(64))),
        ("device", binding["device"].clone()),
    ] {
        let mut wrong = reply.clone();
        wrong[field] = value;
        assert!(verify(TEXT, &operation, &wrong).is_err());
    }
    assert!(article_annotations_request("{}", &article, TEXT, &raw).is_err());
    assert!(article_annotations_request(&selected, &article, "different", &raw).is_err());
    assert!(
        verify_article_annotations_reply(
            &selected,
            &article,
            "different",
            &raw,
            reply.to_string().as_bytes()
        )
        .is_err()
    );
    for (field, value) in [
        ("generation", json!(0)),
        ("generation", json!(4_294_967_296_u64)),
        ("item", json!("item:00000000-0000-0000-0000-000000000000")),
        ("digest", json!("A".repeat(64))),
        ("extra", json!(true)),
    ] {
        let mut wrong = reference.clone();
        wrong[field] = value;
        assert!(article_annotations_request(&selected, &wrong.to_string(), TEXT, &raw).is_err());
    }
    let mut rebound = binding;
    rebound["last_sequence"] = json!(u32::MAX);
    assert_eq!(
        verify_article_annotations_reply(
            &rebound.to_string(),
            &article,
            TEXT,
            &raw,
            reply.to_string().as_bytes()
        )?,
        reply.to_string()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn malformed_canonical_keys_and_scalar_selections_are_rejected() -> Result {
    let text = "  é\u{301}a";
    for operation in [
        json!({}),
        json!({"after":-1}),
        json!({"after":0.0}),
        json!({"after":4_294_967_296_u64}),
        json!({"after":0,"note":null}),
        deletion(0),
        set(0, 0, 2, ""),
        set(0, 2, 2, ""),
        set(0, 3, 2, ""),
        set(0, 2, 6, ""),
        set(0, 2, u32::MAX, ""),
    ] {
        assert!(request(text, &operation).is_err());
    }
    let operation = set(1, 2, 4, "");
    for (field, replacement) in [
        (
            "id",
            json!("annotation:00000000-0000-0000-0000-000000000000"),
        ),
        ("id", json!(FIRST.to_uppercase())),
        ("expected_revision", json!(1.5)),
        ("start", Value::Null),
        ("end", Value::Null),
        ("note", Value::Null),
        ("start", json!("2")),
        ("note", json!(42)),
        ("extra", json!(true)),
    ] {
        let mut wrong = operation.clone();
        wrong[field] = replacement;
        assert!(request(text, &wrong).is_err());
    }
    for field in ["start", "end", "note"] {
        let mut mixed = assigned(text, &operation, 2)?;
        mixed["entry"][field] = Value::Null;
        assert!(verify(text, &operation, &mixed).is_err());
        let mut wrong = deletion(1);
        wrong.as_object_mut().ok_or("operation")?.remove(field);
        wrong["extra"] = Value::Null;
        assert!(request(text, &wrong).is_err());
        let mut wrong = assigned(text, &deletion(1), 2)?;
        wrong["entry"].as_object_mut().ok_or("entry")?.remove(field);
        wrong["entry"]["extra"] = Value::Null;
        assert!(verify(text, &deletion(1), &wrong).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn raw_shape_rejects_duplicate_aliases_noncanonical_numbers_and_private_errors() -> Result {
    let binding = binding()?.to_string();
    let reference = reference(TEXT).to_string();
    let operation = set(0, 2, 4, "").to_string();
    let raw = assigned(TEXT, &set(0, 2, 4, ""), 1)?.to_string();
    for (binding, reference, operation) in [
        (
            binding.replace("\"device\":", "\"device\":0,\"\\u0064evice\":"),
            reference.clone(),
            operation.clone(),
        ),
        (
            binding.replace("\"last_sequence\":0", "\"last_sequence\":-0"),
            reference.clone(),
            operation.clone(),
        ),
        (
            binding.clone(),
            reference.replace("\"generation\":", "\"generation\":0,\"generation\":"),
            operation.clone(),
        ),
        (
            binding.clone(),
            reference.replace("\"generation\":2", "\"generation\":2.0"),
            operation.clone(),
        ),
        (binding.clone(), operation.clone(), reference.clone()),
        (
            binding.clone(),
            reference.clone(),
            operation.replace("\"start\":", "\"start\":0,\"start\":"),
        ),
        (
            binding.clone(),
            reference.clone(),
            operation.replace("\"expected_revision\":0", "\"expected_revision\":-0"),
        ),
        (
            binding.clone(),
            reference.clone(),
            operation.replace("\"start\":2", "\"start\":2e0"),
        ),
    ] {
        assert!(article_annotations_request(&binding, &reference, TEXT, &operation).is_err());
    }
    for (field, replacement) in [
        ("\"server\":", "\"server\":0,\"server\":"),
        ("\"entry\":", "\"entry\":0,\"entry\":"),
        ("\"note\":", "\"note\":0,\"\\u006eote\":"),
        ("\"revision\":1", "\"revision\":1.0"),
        ("\"revision\":1", "\"revision\":4294967296"),
    ] {
        let wrong = raw.replace(field, replacement);
        assert!(
            verify_article_annotations_reply(
                &binding,
                &reference,
                TEXT,
                &operation,
                wrong.as_bytes()
            )
            .is_err()
        );
    }
    assert!(
        verify_article_annotations_reply(&binding, &reference, TEXT, &operation, &[255]).is_err()
    );
    let secret = "synthetic-private-value";
    let err =
        verify_article_annotations_reply(&binding, &reference, TEXT, &operation, secret.as_bytes())
            .err()
            .ok_or("accepted")?;
    assert!(!err.contains(secret));
    Ok(())
}

fn pad(raw: &str, bytes: usize) -> String {
    format!("{raw}{}", " ".repeat(bytes - raw.len()))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn raw_byte_caps_and_escaped_utf8_field_limits_hold() -> Result {
    let text = "é".repeat(128 * 1024);
    let note = "\u{0}".repeat(16 * 1024);
    let operation = set(0, 0, 8192, &note);
    let reply = assigned(&text, &operation, 1)?;
    assert_eq!(request(&text, &operation)?["note"], note);
    assert_eq!(verify(&text, &operation, &reply)?, reply);
    let unicode = "🦉".repeat(4096);
    assert_eq!(request(&text, &set(0, 0, 1, &unicode))?["note"], unicode);
    assert!(request(&text, &set(0, 0, 1, &(unicode.clone() + "a"))).is_err());
    assert!(request(&text, &set(0, 0, 8193, "")).is_err());
    assert!(request(&text, &set(0, 0, 1, &(note + "a"))).is_err());
    assert!(request("", &json!({"after":0})).is_err());
    assert!(request(&(text.clone() + "a"), &json!({"after":0})).is_err());
    let binding = binding()?.to_string();
    let reference = reference(&text).to_string();
    let raw = set(0, 0, 1, &unicode).to_string();
    let reply = assigned(&text, &set(0, 0, 1, &unicode), 1)?;
    assert!(article_annotations_request(&binding, &reference, &text, &pad(&raw, 131_072)).is_ok());
    assert!(article_annotations_request(&binding, &reference, &text, &pad(&raw, 131_073)).is_err());
    let reply = reply.to_string();
    assert!(
        verify_article_annotations_reply(
            &binding,
            &reference,
            &text,
            &raw,
            pad(&reply, 262_144).as_bytes()
        )
        .is_ok()
    );
    assert!(
        verify_article_annotations_reply(
            &binding,
            &reference,
            &text,
            &raw,
            pad(&reply, 262_145).as_bytes()
        )
        .is_err()
    );
    Ok(())
}
