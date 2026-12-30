//! Invalid request and saved-image boundaries.
use super::{
    FIRST, INVALID, Result, SHOW, add, article_highlights, binding, image, reference, run, step,
};
use serde_json::{Value, json};

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn identity_inputs_reject_unknown_duplicate_and_mistyped_fields() {
    let text = "body";
    let binding = binding();
    let reference = reference(text);
    let check = |binding: &str, reference: &str| {
        assert_eq!(
            article_highlights(binding, reference, text, "", SHOW),
            Err(INVALID.into())
        );
    };
    let binding_raw = binding.to_string();
    let reference_raw = reference.to_string();
    for raw in [
        "{}",
        "[]",
        "null",
        "{",
        &binding_raw.replace(
            "\"last_sequence\":0",
            "\"last_sequence\":0,\"last_sequence\":0",
        ),
        &binding_raw.replace("\"account\":", "\"unrecognized\":true,\"account\":"),
        &" ".repeat(4097),
    ] {
        check(raw, &reference_raw);
    }
    let mut invalid_binding = binding.clone();
    invalid_binding["remote"] = json!([binding["remote"]]);
    check(&invalid_binding.to_string(), &reference_raw);
    for (field, value) in [
        ("last_sequence", json!(-1)),
        ("local", json!("mismatch")),
        ("epoch", json!(false)),
    ] {
        let mut invalid_binding = binding.clone();
        invalid_binding[field] = value;
        check(&invalid_binding.to_string(), &reference_raw);
    }
    for raw in [
        "{}",
        "[]",
        "null",
        &reference_raw.replace("\"generation\":2", "\"generation\":2,\"generation\":2"),
        &" ".repeat(4097),
    ] {
        check(&binding_raw, raw);
    }
    for (field, value) in [
        ("item", json!(null)),
        ("item", json!("invalid")),
        ("digest", json!(false)),
        ("digest", json!("A".repeat(64))),
        ("generation", json!(0)),
        ("generation", json!(2.0)),
        ("generation", json!(4_294_967_296_u64)),
    ] {
        let mut invalid_reference = reference.clone();
        invalid_reference[field] = value;
        check(&binding_raw, &invalid_reference.to_string());
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn malformed_and_oversize_images_cannot_be_recovered_as_empty() -> Result {
    let text = "body";
    let value = step(text, "", &add(FIRST, 0, 1, ""))?;
    let raw = image(&value)?;
    let valid: Value = serde_json::from_str(raw)?;
    for damaged in [
        raw.replace("\"version\":1", "\"version\":2"),
        raw.replace("\"version\":1", "\"version\":1.0"),
        raw.replace("\"version\":1", "\"version\":1,\"version\":1"),
        raw.replace("\"version\":1", "\"unknown\":1"),
    ] {
        assert_eq!(run(text, &damaged, SHOW), Err(INVALID.into()));
    }
    let mut corrupt = valid.clone();
    corrupt["records"] = json!(vec![valid["records"][0].clone(); 513]);
    assert!(run(text, &corrupt.to_string(), SHOW).is_err());
    corrupt = valid;
    corrupt["records"][0]["note"] = json!("é".repeat(8193));
    assert!(run(text, &corrupt.to_string(), SHOW).is_err());
    assert!(run(text, &" ".repeat(7 * 1024 * 1024), SHOW).is_err());
    assert!(run(text, "", &" ".repeat(104 * 1024)).is_err());
    assert_eq!(
        step("", "", &json!({"op":"show"}))?["highlights"],
        json!([])
    );
    assert!(step("", "", &add(FIRST, 0, 1, "")).is_err());
    Ok(())
}
