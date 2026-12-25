//! A bounded EPUB publication of a single portable article.
use crate::{CAPTURE_BODY_LIMIT, error_text, resources::article_display_title};
use chrono::NaiveDateTime;
use openpaper_core::ids::ItemId;
use serde_json::Value;
use wasm_bindgen::prelude::*;

mod stored_zip;

// The portable document retains the source ID and text, adds its version, and
// fills omitted title and URL fields with null. Existing metadata and excluded
// fields can only reduce this maximum serialized growth.
const MAX_PORTABLE: usize = CAPTURE_BODY_LIMIT + r#","version":1,"title":null,"url":null"#.len();
const XML: &str = r#"<?xml version="1.0" encoding="UTF-8"?>"#;
const CONTAINER: &str = r#"<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;

fn xml_text(value: &str) -> Result<String, String> {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '\r' => escaped.push_str("&#13;"),
            '\t'
            | '\n'
            | '\u{20}'..='\u{d7ff}'
            | '\u{e000}'..='\u{fffd}'
            | '\u{10000}'..='\u{10ffff}' => escaped.push(character),
            _ => return Err("Article contains characters unsupported by XML".into()),
        }
    }
    Ok(escaped)
}

fn metadata<'a>(article: &'a Value, field: &str, limit: usize) -> Result<Option<&'a str>, String> {
    match article.get(field) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.chars().count() <= limit => Ok(Some(value)),
        _ => Err("Invalid portable article metadata".into()),
    }
}

/// Generate EPUB 3 bytes from the checked version 1 portable article document.
///
/// Supply the current UTC publication modification time as YYYY-MM-DDThh:mm:ssZ.
/// This operation is independent of article opening and never fetches assets.
///
/// # Errors
/// Rejects excessive input, unsupported format versions, malformed articles or
/// timestamps, and any text that XML 1.0 cannot represent without data loss.
#[wasm_bindgen]
pub fn article_epub(portable: &str, modified: &str) -> Result<Vec<u8>, String> {
    if portable.len() > MAX_PORTABLE {
        return Err("Oversized portable article".into());
    }
    let timestamp =
        NaiveDateTime::parse_from_str(modified, "%Y-%m-%dT%H:%M:%SZ").map_err(error_text)?;
    if modified.len() != 20 || timestamp.format("%Y-%m-%dT%H:%M:%SZ").to_string() != modified {
        return Err("Invalid UTC modification time".into());
    }
    let article: Value = serde_json::from_str(portable).map_err(error_text)?;
    if article["version"].as_u64() != Some(1) {
        return Err("Unsupported portable article version".into());
    }
    let id = article["id"]
        .as_str()
        .ok_or("Missing portable article ID")?;
    let item: ItemId = id.parse().map_err(error_text)?;
    let identity = item.to_string();
    let uuid = identity.strip_prefix("item:").ok_or("Invalid article ID")?;
    let raw_title = metadata(&article, "title", 1024)?.unwrap_or_default();
    xml_text(raw_title)?; // Reject invalid XML even when the display fallback applies.
    let title = xml_text(&article_display_title(raw_title))?;
    let url = metadata(&article, "url", 8192)?.map(xml_text).transpose()?;
    let source = url.map_or_else(String::new, |url| format!("<p>{url}</p>"));
    let body = xml_text(article["text"].as_str().ok_or("Missing article text")?)?;
    let package = format!(
        r#"{XML}<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="publication"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="publication">urn:uuid:{uuid}</dc:identifier><dc:title>{title}</dc:title><dc:language>und</dc:language><meta property="dcterms:modified">{modified}</meta></metadata><manifest><item id="navigation" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="article" href="article.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="article"/></spine></package>"#
    );
    let navigation = format!(
        r#"{XML}<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="und" lang="und"><head><title>Contents</title></head><body><nav epub:type="toc"><h1>Contents</h1><ol><li><a href="article.xhtml">{title}</a></li></ol></nav></body></html>"#
    );
    let content = format!(
        r#"{XML}<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="und" lang="und"><head><title>{title}</title><style>h1, p, .text {{ white-space: pre-wrap; overflow-wrap: anywhere; }}</style></head><body><h1>{title}</h1>{source}<div class="text">{body}</div></body></html>"#
    );
    stored_zip::publication([
        ("mimetype", "application/epub+zip"),
        ("META-INF/container.xml", CONTAINER),
        ("EPUB/package.opf", &package),
        ("EPUB/nav.xhtml", &navigation),
        ("EPUB/article.xhtml", &content),
    ])
}

#[cfg(test)]
mod tests {
    use super::{MAX_PORTABLE, article_epub, xml_text};
    use serde_json::{Value, json};

    const MODIFIED: &str = "2026-12-24T18:00:00Z";

    fn article() -> Value {
        json!({
            "version": 1,
            "id": "item:550e8400-e29b-41d4-a716-446655440099",
            "title": "  \r\t\u{feff}",
            "url": null,
            "text": "雪 😀 e\u{301}\n<literal>&\r\n"
        })
    }

    #[test]
    fn literal_xml_and_blank_title() -> Result<(), String> {
        assert_eq!(
            xml_text("雪 😀 e\u{301}\n<literal>&\r\n")?,
            "雪 😀 e\u{301}\n&lt;literal&gt;&amp;&#13;\n"
        );
        let publication = article_epub(&article().to_string(), MODIFIED)?;
        assert!(
            publication
                .windows(b"<dc:title>Untitled article</dc:title>".len())
                .any(|part| part == b"<dc:title>Untitled article</dc:title>")
        );
        Ok(())
    }

    #[test]
    fn unsupported_or_unrepresentable_articles_fail() {
        for (field, value) in [
            ("version", json!(2)),
            ("id", json!("bad")),
            ("title", json!("\u{b}")),
            ("url", json!("\u{fffe}")),
            ("text", json!("\0")),
            ("text", json!("\u{ffff}")),
            ("title", json!("x".repeat(1025))),
            ("url", json!("x".repeat(8193))),
            ("text", json!("x".repeat(MAX_PORTABLE))),
            ("text", json!(null)),
            ("title", json!(3)),
        ] {
            let mut bad = article();
            bad[field] = value;
            assert!(article_epub(&bad.to_string(), MODIFIED).is_err(), "{field}");
        }
        for modified in [
            "2026-2-24T18:00:00Z",
            "2026-02-30T18:00:00Z",
            "2026-12-24T18:00:00+00:00",
        ] {
            assert!(article_epub(&article().to_string(), modified).is_err());
        }
        assert!(article_epub("not JSON", MODIFIED).is_err());
    }

    #[test]
    fn maximum_input_and_escaping_are_bounded() -> Result<(), String> {
        let mut article = article();
        let overhead = article.to_string().len() - article["text"].to_string().len() + 2;
        article["text"] = json!("&".repeat(MAX_PORTABLE - overhead));
        let portable = article.to_string();
        assert_eq!(portable.len(), MAX_PORTABLE);
        assert!(article_epub(&portable, MODIFIED)?.len() < 6 * MAX_PORTABLE);
        Ok(())
    }
}
