//! EPUB publication tests shared by the native and browser runners.
use super::Result;
use openpaper_browser::article_epub;
use serde_json::{Value, json};

const MODIFIED: &str = "2026-12-24T18:00:00Z";
const MAX_PORTABLE: usize = 256 * 1024 + 36;

fn article() -> Value {
    json!({
        "version": 1,
        "id": "item:550e8400-e29b-41d4-a716-446655440099",
        "title": "  \r\t\u{feff}",
        "url": null,
        "text": "雪 😀 e\u{301}\n<literal>&\r\n"
    })
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn literal_xml_and_blank_title() -> Result {
    let publication = article_epub(&article().to_string(), MODIFIED)?;
    let stored = String::from_utf8_lossy(&publication);
    assert!(stored.contains("<dc:title>Untitled article</dc:title>"));
    assert!(stored.contains("雪 😀 e\u{301}\n&lt;literal&gt;&amp;&#13;\n"));
    assert!(!stored.contains("<p>"));

    let mut titled = article();
    titled["title"] = json!("<A & B>");
    titled["url"] = json!("https://example.invalid/?a=x&b=y");
    let publication = article_epub(&titled.to_string(), MODIFIED)?;
    let stored = String::from_utf8_lossy(&publication);
    assert!(stored.contains("<dc:title>&lt;A &amp; B&gt;</dc:title>"));
    assert!(stored.contains("<p>https://example.invalid/?a=x&amp;b=y</p>"));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn unsupported_or_unrepresentable_articles_fail() {
    for (field, value) in [
        ("version", json!(2)),
        ("id", json!("bad")),
        ("id", Value::Null),
        ("title", json!("\u{b}")),
        ("url", json!("\u{fffe}")),
        ("text", json!("\0")),
        ("text", json!("\u{ffff}")),
        ("title", json!("x".repeat(1025))),
        ("url", json!("x".repeat(8193))),
        ("text", json!("x".repeat(MAX_PORTABLE))),
        ("text", Value::Null),
        ("title", json!(3)),
    ] {
        let mut bad = article();
        bad[field] = value;
        assert!(article_epub(&bad.to_string(), MODIFIED).is_err(), "{field}");
    }
    assert!(article_epub("not JSON", MODIFIED).is_err());
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn utc_metadata_validates_exact_browser_format_and_calendar() -> Result {
    let portable = article().to_string();
    for modified in [
        "2026-2-24T18:00:00Z",
        "2026-12-24T18:00:00+00:00",
        "2026-02-30T18:00:00Z",
        "20X6-12-24T18:00:00Z",
        "0000-01-01T00:00:00Z",
        "2026-00-24T18:00:00Z",
        "2026-13-24T18:00:00Z",
        "2026-12-00T18:00:00Z",
        "2026-04-31T18:00:00Z",
        "1900-02-29T18:00:00Z",
        "2026-12-24T24:00:00Z",
        "2026-12-24T18:60:00Z",
        "2026-12-24T18:00:60Z",
    ] {
        assert!(article_epub(&portable, modified).is_err(), "{modified}");
    }
    for modified in [
        MODIFIED,
        "2000-02-29T23:59:59Z",
        "2024-02-29T00:00:00Z",
        "2026-02-28T12:34:56Z",
        "2026-04-30T01:23:45Z",
    ] {
        let publication = article_epub(&portable, modified)?;
        assert!(String::from_utf8_lossy(&publication).contains(&format!(
            r#"<meta property="dcterms:modified">{modified}</meta>"#
        )));
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn maximum_input_and_escaping_are_bounded() -> Result {
    let mut article = article();
    let overhead = article.to_string().len() - article["text"].to_string().len() + 2;
    article["text"] = json!("&".repeat(MAX_PORTABLE - overhead));
    let portable = article.to_string();
    assert_eq!(portable.len(), MAX_PORTABLE);
    assert!(article_epub(&portable, MODIFIED)?.len() < 6 * MAX_PORTABLE);
    Ok(())
}
