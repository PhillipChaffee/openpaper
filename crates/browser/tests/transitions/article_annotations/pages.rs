//! Bounded change pages and independent per-article constraints.
use super::{FIRST, Result, SECOND, TEXT, binding, deletion, entry, reference, scope, set, verify};
use serde_json::{Value, json};

fn page(text: &str, after: u32, entries: &[Value], more: bool) -> Result<Value> {
    let mut value = scope(&binding()?, &reference(text));
    value["after"] = json!(after);
    value["entries"] = json!(entries);
    value["more"] = json!(more);
    Ok(value)
}

fn annotation(number: u32) -> String {
    format!("annotation:550e8400-e29b-41d4-a716-{number:012}")
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn gaps_and_tails_preserve_cursor_and_allow_partial_overlap() -> Result {
    let operation = json!({"after":2});
    let first = entry(&set(0, 2, 4, ""), 6)?;
    let mut second = entry(&set(0, 3, 5, ""), 9)?;
    second["id"] = json!(SECOND);
    let response = page(TEXT, 2, &[first, second], true)?;
    assert_eq!(verify(TEXT, &operation, &response)?, response);
    let next = page(TEXT, 9, &[entry(&set(0, 2, 4, "later"), 12)?], false)?;
    assert_eq!(verify(TEXT, &json!({"after":9}), &next)?, next);
    let tail = page(TEXT, 9, &[], false)?;
    assert_eq!(verify(TEXT, &json!({"after":9}), &tail)?, tail);
    assert!(verify(TEXT, &json!({"after":1}), &response).is_err());
    let last = entry(&set(0, 2, 4, ""), u32::MAX)?;
    let final_page = page(TEXT, 2, std::slice::from_ref(&last), false)?;
    assert_eq!(verify(TEXT, &operation, &final_page)?, final_page);
    assert!(verify(TEXT, &operation, &page(TEXT, 2, &[last], true)?).is_err());
    let final_tail = page(TEXT, u32::MAX, &[], false)?;
    assert_eq!(
        verify(TEXT, &json!({"after":u32::MAX}), &final_tail)?,
        final_tail
    );
    assert!(verify(TEXT, &json!({"after":9}), &page(TEXT, 9, &[], true)?).is_err());
    let mut wrong = response.clone();
    wrong["more"] = json!("true");
    assert!(verify(TEXT, &operation, &wrong).is_err());
    let mut wrong = response;
    wrong["entries"] = json!(null);
    assert!(verify(TEXT, &operation, &wrong).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn pages_reject_duplicate_ids_revisions_spans_and_nested_keys() -> Result {
    let operation = json!({"after":2});
    let first = entry(&set(0, 2, 4, ""), 6)?;
    let mut second = entry(&set(0, 3, 5, ""), 9)?;
    second["id"] = json!(SECOND);
    for (field, value) in [
        ("id", json!(FIRST)),
        ("revision", json!(2)),
        ("revision", json!(6)),
        ("revision", json!(5)),
        ("revision", json!(0)),
        ("revision", json!(4_294_967_296_u64)),
    ] {
        let mut wrong = second.clone();
        wrong[field] = value;
        assert!(
            verify(
                TEXT,
                &operation,
                &page(TEXT, 2, &[first.clone(), wrong], false)?
            )
            .is_err()
        );
    }
    second["start"] = json!(2);
    second["end"] = json!(4);
    assert!(
        verify(
            TEXT,
            &operation,
            &page(TEXT, 2, &[first.clone(), second.clone()], false)?
        )
        .is_err()
    );
    second["start"] = Value::Null;
    second["end"] = Value::Null;
    second["note"] = Value::Null;
    let valid = page(TEXT, 2, &[first, second], false)?;
    assert_eq!(verify(TEXT, &operation, &valid)?, valid);
    let raw = valid.to_string();
    assert!(
        super::verify_article_annotations_reply(
            &binding()?.to_string(),
            &reference(TEXT).to_string(),
            TEXT,
            &operation.to_string(),
            raw.replace("\"revision\":9", "\"revision\":0,\"\\u0072evision\":9")
                .as_bytes()
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn page_count_and_combined_derived_bytes_are_bounded() -> Result {
    let text = "x".repeat(16 * 1024);
    let operation = json!({"after":0});
    let entries: Vec<_> = (1..=65_u32).map(|revision| {
        json!({"id":annotation(revision),"revision":revision,"start":revision,"end":revision+1,"note":""})
    }).collect();
    let full = page(&text, 0, &entries[..64], true)?;
    assert_eq!(verify(&text, &operation, &full)?, full);
    assert!(verify(&text, &operation, &page(&text, 0, &entries, false)?).is_err());
    let entries: Vec<_> = (1..=64_u32)
        .map(|revision| {
            json!({"id":annotation(revision),"revision":revision,"start":0,"end":16384-revision,
            "note":"\u{0}".repeat(32)})
        })
        .collect();
    let bounded = page(&text, 0, &entries, false)?;
    assert_eq!(verify(&text, &operation, &bounded)?, bounded);
    let mut over = entries;
    over[0]["note"] = json!("\u{0}".repeat(65));
    assert!(verify(&text, &operation, &page(&text, 0, &over, false)?).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn pages_reject_first_revision_tombstone_but_allow_first_live_entry() -> Result {
    let operation = json!({"after":0});
    let created = entry(&set(0, 2, 4, ""), 1)?;
    let live = page(TEXT, 0, &[created], false)?;
    assert_eq!(verify(TEXT, &operation, &live)?, live);
    let impossible = page(TEXT, 0, &[entry(&deletion(1), 1)?], false)?;
    assert!(verify(TEXT, &operation, &impossible).is_err());
    let deleted = entry(&deletion(1), 2)?;
    let latest = page(TEXT, 0, std::slice::from_ref(&deleted), false)?;
    assert_eq!(verify(TEXT, &operation, &latest)?, latest);
    let next = page(TEXT, 1, &[deleted], false)?;
    assert_eq!(verify(TEXT, &json!({"after":1}), &next)?, next);
    Ok(())
}
