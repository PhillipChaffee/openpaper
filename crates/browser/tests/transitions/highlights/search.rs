//! Read-only annotation searches over verified, scalar-indexed excerpts.
use super::{
    FIRST, INVALID, Result, SECOND, THIRD, add, annotation, binding, edit, image, reference, step,
};
use openpaper_browser::{HighlightSearch, article_highlight_export, prepare_highlight_search};
use serde_json::{Value, json};

fn prepare(raw: &str) -> Result<HighlightSearch> {
    prepare_highlight_search(raw).ok_or_else(|| "Invalid query".into())
}

fn select(query: &HighlightSearch, text: &str, saved: &str) -> Result<Value> {
    Ok(serde_json::from_str(&query.select(
        &binding().to_string(),
        &reference(text).to_string(),
        text,
        saved,
    )?)?)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn search_query_bounds_and_grammar() -> Result {
    let whitespace = "\u{2002}".repeat(341) + " ";
    let token = "é".repeat(512);
    let words = "a ".repeat(32);
    for raw in ["", " \t\n", &whitespace, &token, &words, "a", r#""a b""#] {
        assert!(prepare_highlight_search(raw).is_some());
    }
    for raw in [
        &(whitespace + " "),
        &(token + "a"),
        &(words + "a"),
        "!?",
        "a\"",
        r#""""#,
        r#"word " ! ""#,
        "\u{200b}",
    ] {
        assert!(prepare_highlight_search(raw).is_none());
    }
    let query = "a ".repeat(32);
    let value = step("a", "", &add(FIRST, 0, 1, ""))?;
    assert_eq!(
        select(&prepare(&query)?, "a", image(&value)?)?,
        value["highlights"]
    );
    assert!(!format!("{:?}", prepare("note phrase")?).contains("note"));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn search_selects_each_annotation_in_source_order() -> Result {
    let text = "😀 Cafe\u{301} alpha beta alpha gamma untouched";
    let later = step(text, "", &add(SECOND, 14, 24, "gamma"))?;
    let middle = step(text, image(&later)?, &add(FIRST, 8, 13, "beta written"))?;
    let all = step(text, image(&middle)?, &add(THIRD, 0, 7, ""))?;
    let saved = image(&all)?;
    let rows = all["highlights"].as_array().ok_or("Missing highlights")?;
    let whitespace = "\u{2002}".repeat(341) + " ";
    for raw in ["", "\n\t ", &whitespace] {
        assert_eq!(select(&prepare(raw)?, text, saved)?, all["highlights"]);
    }
    for (raw, expected) in [
        ("CAFÉ", json!([rows[0]])),
        ("alpha", json!([rows[1], rows[2]])),
        ("beta alpha", json!([rows[1], rows[2]])),
        (r#""beta alpha""#, json!([rows[2]])),
        (r#""beta written""#, json!([rows[1]])),
        ("alpha gamma", json!([rows[2]])),
        ("written", json!([rows[1]])),
        (r#""alpha beta""#, json!([])),
        (r#""alpha gamma""#, json!([])),
        ("CAFÉ gamma", json!([])),
        ("gamma untouched", json!([])),
    ] {
        assert_eq!(select(&prepare(raw)?, text, saved)?, expected, "{raw}");
    }
    assert_eq!(rows[0]["quote"], "😀 Cafe\u{301}");
    assert_eq!(rows[0]["note"], "");
    let query = prepare("alpha gamma")?;
    assert_eq!(select(&query, text, "")?, json!([]));
    assert_eq!(select(&query, text, saved)?, json!([rows[2]]));
    let before = article_highlight_export(
        &binding().to_string(),
        &reference(text).to_string(),
        text,
        saved,
        "Title",
        "json",
    )?;
    assert_eq!(step(text, saved, &json!({"op":"show"}))?, all);
    assert_eq!(select(&query, text, saved)?, json!([rows[2]]));
    assert_eq!(
        article_highlight_export(
            &binding().to_string(),
            &reference(text).to_string(),
            text,
            saved,
            "Title",
            "json"
        )?,
        before
    );
    let changed = step(text, saved, &edit(SECOND, 1, "different note"))?;
    assert_eq!(select(&query, text, image(&changed)?)?, json!([]));
    assert_eq!(
        select(&prepare("different")?, text, image(&changed)?)?,
        json!([changed["highlights"][2]])
    );
    assert_eq!(changed["highlights"][2]["revision"], 2);
    assert!(step(text, image(&changed)?, &edit(SECOND, 1, "stale edit")).is_err());
    assert_eq!(select(&query, text, saved)?, json!([rows[2]]));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn search_validates_scope_and_image_even_without_matches() -> Result {
    let text = "alpha beta";
    let added = step(text, "", &add(FIRST, 0, 5, ""))?;
    let saved = image(&added)?;
    let nonmatch = prepare("missing")?;
    let show_all = prepare("")?;
    let binding_raw = binding().to_string();
    let reference_raw = reference(text).to_string();
    let mut stale = reference(text);
    stale["generation"] = json!(3);
    let mut foreign = binding();
    foreign["device"] = json!("device:550e8400-e29b-41d4-a716-446655440100");
    let mut advanced = binding();
    advanced["last_sequence"] = json!(10);
    let mut corrupt: Value = serde_json::from_str(saved)?;
    corrupt["records"][0]["quote"] = json!("missing");
    for query in [&nonmatch, &show_all] {
        for raw in [
            "{}",
            " ",
            &corrupt.to_string(),
            &saved.replace("\"revision\":1", "\"revision\":0"),
        ] {
            assert_eq!(
                query.select(&binding_raw, &reference_raw, text, raw),
                Err(INVALID.into())
            );
        }
        for raw in ["", saved] {
            assert_eq!(
                query.select("{}", &reference_raw, text, raw),
                Err(INVALID.into())
            );
            assert_eq!(
                query.select(&binding_raw, "{}", text, raw),
                Err(INVALID.into())
            );
            assert_eq!(
                query.select(&binding_raw, &reference_raw, "different", raw),
                Err(INVALID.into())
            );
        }
        assert_eq!(
            query.select(&binding_raw, &stale.to_string(), text, saved),
            Err(INVALID.into())
        );
        assert_eq!(
            query.select(&foreign.to_string(), &reference_raw, text, saved),
            Err(INVALID.into())
        );
        let advanced = query.select(&advanced.to_string(), &reference_raw, text, saved)?;
        assert_eq!(
            serde_json::from_str::<Value>(&advanced)?,
            select(query, text, saved)?
        );
        let too_large = "x".repeat(256 * 1024 + 1);
        assert_eq!(
            query.select(
                &binding_raw,
                &reference(&too_large).to_string(),
                &too_large,
                ""
            ),
            Err(INVALID.into())
        );
    }
    assert_eq!(select(&nonmatch, text, saved)?, json!([]));
    assert_eq!(select(&show_all, text, "")?, json!([]));
    assert_eq!(
        select(&show_all, text, saved)?,
        step(text, saved, &json!({"op":"show"}))?["highlights"]
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn search_preserves_restoration_limits() -> Result {
    let text = "x".repeat(16 * 1024 + 1);
    let query = prepare("missing")?;
    let empty = step(&text, "", &json!({"op":"show"}))?;
    let mut saved: Value = serde_json::from_str(image(&empty)?)?;
    let records: Vec<_> = (1..=512_u32).map(|index|
        json!({"id":annotation(index),"revision":1,"start":index,"end":index+1,"note":""})
    ).collect();
    saved["records"] = json!(records);
    assert_eq!(select(&query, &text, &saved.to_string())?, json!([]));
    saved["records"]
        .as_array_mut()
        .ok_or("Records")?
        .push(json!({"id":annotation(513),"revision":1,"start":513,"end":514,"note":""}));
    assert!(select(&query, &text, &saved.to_string()).is_err());
    let note = "n".repeat(16 * 1024);
    saved["records"] = json!((1..=32_u32).map(|index|
        json!({"id":annotation(index),"revision":1,"start":0,"end":16384-index,"note":note})
    ).rev().collect::<Vec<_>>());
    assert_eq!(select(&query, &text, &saved.to_string())?, json!([]));
    saved["records"]
        .as_array_mut()
        .ok_or("Records")?
        .push(json!({"id":annotation(33),"revision":1,"start":0,"end":16384,"note":""}));
    assert!(select(&query, &text, &saved.to_string()).is_err());
    for record in [
        json!({"id":FIRST,"revision":1,"start":0,"end":16385,"note":""}),
        json!({"id":FIRST,"revision":1,"start":0,"end":1,"note":note+"n"}),
    ] {
        saved["records"] = json!([record]);
        assert!(select(&query, &text, &saved.to_string()).is_err());
    }
    assert!(
        select(
            &query,
            &text,
            &" ".repeat(6 * 1024 * 1024 + 160 * 512 + 4097)
        )
        .is_err()
    );
    Ok(())
}
