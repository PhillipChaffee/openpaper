//! Revision-bound article selections exercised by native and browser runners.
use super::Result;
use openpaper_browser::article_highlights;
use openpaper_core::ids::BlobId;
use serde_json::{Value, json};

#[path = "highlights/export.rs"]
mod export;

#[path = "highlights/journal.rs"]
mod journal;

#[path = "highlights/search.rs"]
mod search;

#[path = "highlights/validation.rs"]
mod validation;

const FIRST: &str = "annotation:550e8400-e29b-41d4-a716-446655440001";
const SECOND: &str = "annotation:550e8400-e29b-41d4-a716-446655440002";
const THIRD: &str = "annotation:550e8400-e29b-41d4-a716-446655440003";
const ITEM: &str = "item:550e8400-e29b-41d4-a716-446655440099";
const SHOW: &str = r#"{"op":"show"}"#;
const INVALID: &str = "Invalid article highlights";

fn binding() -> Value {
    json!({
        "local":"library:550e8400-e29b-41d4-a716-446655440011",
        "remote":{
            "server":"server:550e8400-e29b-41d4-a716-446655440012",
            "account":"account:550e8400-e29b-41d4-a716-446655440013",
            "library":"library:550e8400-e29b-41d4-a716-446655440014"
        },
        "epoch":"incarnation:550e8400-e29b-41d4-a716-446655440015",
        "device":"device:550e8400-e29b-41d4-a716-446655440016",
        "incarnation":"incarnation:550e8400-e29b-41d4-a716-446655440017",
        "last_sequence":0
    })
}

fn reference(text: &str) -> Value {
    json!({"item":ITEM,"generation":2,"digest":BlobId::of(text.as_bytes())})
}

fn image(result: &Value) -> Result<&str> {
    result["image"]
        .as_str()
        .ok_or_else(|| "Missing image".into())
}

fn add(id: &str, start: u32, end: u32, note: &str) -> Value {
    json!({"op":"add","id":id,"start":start,"end":end,"note":note})
}

fn edit(id: &str, revision: u32, note: &str) -> Value {
    json!({"op":"edit","id":id,"revision":revision,"note":note})
}

fn remove(id: &str, revision: u32) -> Value {
    json!({"op":"remove","id":id,"revision":revision})
}

fn step(text: &str, saved: &str, action: &Value) -> Result<Value> {
    Ok(serde_json::from_str(&run(
        text,
        saved,
        &action.to_string(),
    )?)?)
}

fn run(text: &str, saved: &str, action: &str) -> std::result::Result<String, String> {
    article_highlights(
        &binding().to_string(),
        &reference(text).to_string(),
        text,
        saved,
        action,
    )
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn exact_scalars_sort_and_survive_reload() -> Result {
    let text = "😀 e\u{301} repeat repeat 🦉 untouched";
    let note = "line\n🌱 \"<&>\\\u{0}\u{301}";
    let empty = step(text, "", &json!({"op":"show"}))?;
    assert_eq!(empty["highlights"], json!([]));
    let second = step(text, image(&empty)?, &add(SECOND, 12, 18, note))?;
    let first = step(text, image(&second)?, &add(FIRST, 5, 11, ""))?;
    let overlap = step(text, image(&first)?, &add(THIRD, 0, 6, ""))?;
    assert_eq!(
        overlap["highlights"],
        json!([
            {"id":THIRD,"revision":1,"start":0,"end":6,"quote":"😀 e\u{301} r","note":""},
            {"id":FIRST,"revision":1,"start":5,"end":11,"quote":"repeat","note":""},
            {"id":SECOND,"revision":1,"start":12,"end":18,"quote":"repeat","note":note}
        ])
    );
    let saved = image(&overlap)?;
    assert!(!saved.contains("untouched"));
    assert!(!saved.contains("repeat"));
    assert_eq!(step(text, saved, &json!({"op":"show"}))?, overlap);
    assert!(step(text, saved, &add(FIRST, 2, 3, "duplicate id")).is_err());
    assert!(
        step(
            text,
            saved,
            &add(
                "annotation:550e8400-e29b-41d4-a716-446655440004",
                5,
                11,
                "duplicate span"
            )
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn changes_use_the_exact_expected_revision() -> Result {
    let text = "a b";
    let started = step(text, "", &add(FIRST, 0, 1, ""))?;
    let saved = image(&started)?;
    assert_eq!(step(text, saved, &edit(FIRST, 1, ""))?, started);
    let changed = step(text, saved, &edit(FIRST, 1, "a note"))?;
    assert_eq!(changed["highlights"][0]["revision"], 2);
    assert_eq!(changed["highlights"][0]["quote"], "a");
    let current = image(&changed)?;
    for action in [
        edit(FIRST, 1, ""),
        remove(FIRST, 1),
        edit(SECOND, 1, ""),
        remove(SECOND, 1),
    ] {
        assert!(step(text, current, &action).is_err());
    }
    assert_eq!(step(text, current, &edit(FIRST, 2, "a note"))?, changed);
    let cleared = step(text, current, &edit(FIRST, 2, ""))?;
    assert_eq!(cleared["highlights"][0]["revision"], 3);
    assert_eq!(cleared["highlights"][0]["note"], "");
    let deleted = step(text, image(&cleared)?, &remove(FIRST, 3))?;
    assert_eq!(deleted["highlights"], json!([]));
    let mut maximum: Value = serde_json::from_str(current)?;
    maximum["records"][0]["revision"] = json!(u32::MAX);
    let maximum = maximum.to_string();
    assert!(step(text, &maximum, &edit(FIRST, u32::MAX, "new")).is_err());
    assert!(step(text, &maximum, &edit(FIRST, u32::MAX, "a note")).is_ok());
    assert!(step(text, &maximum, &remove(FIRST, u32::MAX)).is_ok());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn images_are_isolated_by_every_identity_dimension() -> Result {
    let text = "body";
    let saved = step(text, "", &add(FIRST, 0, 4, "note"))?;
    let saved = image(&saved)?;
    let mut newer = binding();
    newer["last_sequence"] = json!(u32::MAX);
    assert_eq!(
        article_highlights(
            &newer.to_string(),
            &reference(text).to_string(),
            text,
            saved,
            SHOW
        )?,
        run(text, saved, SHOW)?
    );
    for (path, kind) in [
        ("/local", "library"),
        ("/remote/server", "server"),
        ("/remote/account", "account"),
        ("/remote/library", "library"),
        ("/epoch", "incarnation"),
        ("/device", "device"),
        ("/incarnation", "incarnation"),
    ] {
        let mut foreign = binding();
        *foreign.pointer_mut(path).ok_or("Missing dimension")? =
            json!(format!("{kind}:550e8400-e29b-41d4-a716-446655440100"));
        assert_eq!(
            article_highlights(
                &foreign.to_string(),
                &reference(text).to_string(),
                text,
                saved,
                SHOW
            ),
            Err(INVALID.into())
        );
    }
    for replacement in [
        json!({"item":"item:550e8400-e29b-41d4-a716-446655440090","generation":2,"digest":BlobId::of(text.as_bytes())}),
        json!({"item":ITEM,"generation":3,"digest":BlobId::of(text.as_bytes())}),
        reference("different"),
    ] {
        assert!(
            article_highlights(
                &binding().to_string(),
                &replacement.to_string(),
                text,
                saved,
                SHOW
            )
            .is_err()
        );
    }
    assert!(
        article_highlights(
            &binding().to_string(),
            &reference(text).to_string(),
            "changed",
            saved,
            SHOW
        )
        .is_err()
    );
    assert!(
        article_highlights(
            &binding().to_string(),
            &reference("changed").to_string(),
            "changed",
            saved,
            SHOW
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn requests_and_recovered_records_are_strict() -> Result {
    let text = "  ab";
    for raw in [
        "",
        "null",
        "[]",
        "{}",
        r#"{"op":"show","op":"show"}"#,
        r#"{"op":"show","extra":1}"#,
        r#"{"op":"unknown"}"#,
        r#"{"op":"add","id":"annotation:550e8400-e29b-41d4-a716-446655440001","start":2,"end":3,"note":"\uD800"}"#,
    ] {
        assert_eq!(run(text, "", raw), Err(INVALID.into()));
    }
    for hostile in [
        add(FIRST, 0, 2, ""),
        add(FIRST, 2, 2, ""),
        add(FIRST, 4, 3, ""),
        add(FIRST, 2, 5, ""),
        add("annotation:00000000-0000-0000-0000-000000000000", 2, 3, ""),
        add("annotation:ffffffff-ffff-ffff-ffff-ffffffffffff", 2, 3, ""),
        add("annotation:550E8400-e29b-41d4-a716-446655440001", 2, 3, ""),
        json!({"op":"add","id":FIRST,"start":"2","end":3,"note":""}),
        json!({"op":"add","id":FIRST,"start":2,"end":3}),
        edit(FIRST, 0, ""),
        json!({"op":"remove","id":FIRST,"revision":4_294_967_296_u64}),
    ] {
        assert!(step(text, "", &hostile).is_err());
    }
    let first = step(text, "", &add(FIRST, 2, 3, ""))?;
    let both = step(text, image(&first)?, &add(SECOND, 3, 4, ""))?;
    let raw = image(&both)?;
    let valid: Value = serde_json::from_str(raw)?;
    for corrupt in [
        "null",
        "{}",
        "[]",
        " ",
        "{",
        &raw.replace("\"revision\":1", "\"revision\":1,\"revision\":1"),
    ] {
        assert_eq!(run(text, corrupt, SHOW), Err(INVALID.into()));
    }
    let mut wrong_order = valid.clone();
    wrong_order["records"]
        .as_array_mut()
        .ok_or("Records")?
        .swap(0, 1);
    assert!(run(text, &wrong_order.to_string(), SHOW).is_err());
    for (field, value) in [
        ("id", json!(FIRST)),
        ("start", json!(0)),
        ("end", json!(999)),
        ("revision", json!(0)),
        ("quote", json!("b")),
        ("note", json!(null)),
    ] {
        let mut corrupt = valid.clone();
        corrupt["records"][1][field] = value;
        assert!(run(text, &corrupt.to_string(), SHOW).is_err());
        assert!(run(text, &corrupt.to_string(), &remove(SECOND, 1).to_string()).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn escaped_notes_and_selection_size_are_measured_in_utf8() -> Result {
    let text = "é".repeat(128 * 1024);
    let exact = "\u{0}".repeat(16 * 1024);
    let value = step(&text, "", &add(FIRST, 0, 8192, &exact))?;
    assert_eq!(value["highlights"][0]["note"], exact);
    assert_eq!(
        value["highlights"][0]["quote"].as_str().map(str::len),
        Some(16 * 1024)
    );
    assert_eq!(step(&text, image(&value)?, &json!({"op":"show"}))?, value);
    assert!(step(&text, "", &add(FIRST, 0, 8193, "")).is_err());
    assert!(step(&text, "", &add(FIRST, 0, 1, &(exact + "a"))).is_err());
    assert!(run(&(text + "a"), "", SHOW).is_err());
    Ok(())
}

fn annotation(number: u32) -> String {
    format!("annotation:550e8400-e29b-41d4-a716-{number:012}")
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn count_and_combined_size_limits_hold_after_restore() -> Result {
    let text = "x".repeat(16 * 1024);
    let empty = step(&text, "", &json!({"op":"show"}))?;
    let mut saved: Value = serde_json::from_str(image(&empty)?)?;
    let records: Vec<_> = (1..=512_u32).map(|index|
        json!({"id":annotation(index),"revision":1,"start":index,"end":index+1,"note":""})
    ).collect();
    saved["records"] = json!(records);
    let full = step(&text, &saved.to_string(), &json!({"op":"show"}))?;
    assert_eq!(full["highlights"].as_array().map(Vec::len), Some(512));
    assert_eq!(
        run(
            &text,
            image(&full)?,
            &add(&annotation(513), 0, 1, "").to_string()
        ),
        Err("Highlight count limit".into())
    );
    for duplicate in [
        add(&annotation(1), 0, 1, ""),
        add(&annotation(513), 1, 2, ""),
    ] {
        assert_eq!(
            run(&text, image(&full)?, &duplicate.to_string()),
            Err(INVALID.into())
        );
    }
    let smaller = step(&text, image(&full)?, &remove(&annotation(512), 1))?;
    assert!(step(&text, image(&smaller)?, &add(&annotation(513), 0, 1, "")).is_ok());
    let note = "n".repeat(16 * 1024);
    saved["records"] = json!((1..=32_u32).map(|index|
        json!({"id":annotation(index),"revision":1,"start":0,"end":16384-index,"note":note})
    ).rev().collect::<Vec<_>>());
    let near_limit = step(&text, &saved.to_string(), &json!({"op":"show"}))?;
    assert_eq!(
        run(
            &text,
            image(&near_limit)?,
            &add(&annotation(33), 0, 16384, "").to_string()
        ),
        Err("Highlight byte limit".into())
    );
    let almost = step(
        &text,
        image(&near_limit)?,
        &add(&annotation(33), 0, 528, ""),
    )?;
    assert_eq!(
        run(
            &text,
            image(&almost)?,
            &edit(&annotation(33), 1, "a").to_string()
        ),
        Err("Highlight byte limit".into())
    );
    assert_eq!(
        run(
            &text,
            image(&almost)?,
            &edit(&annotation(33), 2, "a").to_string()
        ),
        Err(INVALID.into())
    );
    saved["records"]
        .as_array_mut()
        .ok_or("records")?
        .push(json!({"id":annotation(33),"revision":1,"start":0,"end":16384,"note":""}));
    assert_eq!(run(&text, &saved.to_string(), SHOW), Err(INVALID.into()));
    Ok(())
}
