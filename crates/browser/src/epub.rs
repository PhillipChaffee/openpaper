//! A bounded EPUB publication of a single portable article.
use crate::{CAPTURE_BODY_LIMIT, error_text, resources::article_display_title};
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

fn valid_utc_timestamp(value: &str) -> bool {
    // Accept only the browser clock's whole-second UTC representation. The
    // exact ASCII layout also makes this value safe as literal XML metadata.
    let [
        y1,
        y2,
        y3,
        y4,
        b'-',
        m1,
        m2,
        b'-',
        d1,
        d2,
        b'T',
        h1,
        h2,
        b':',
        n1,
        n2,
        b':',
        s1,
        s2,
        b'Z',
    ] = value.as_bytes()
    else {
        return false;
    };
    let digits = [y1, y2, y3, y4, m1, m2, d1, d2, h1, h2, n1, n2, s1, s2];
    if !digits.into_iter().all(u8::is_ascii_digit) {
        return false;
    }
    let pair = |first: &u8, second: &u8| u16::from(first - b'0') * 10 + u16::from(second - b'0');
    let year = pair(y1, y2) * 100 + pair(y3, y4);
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let month_days = match pair(m1, m2) {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    year != 0
        && (1..=month_days).contains(&pair(d1, d2))
        && pair(h1, h2) < 24
        && pair(n1, n2) < 60
        && pair(s1, s2) < 60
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
    if !valid_utc_timestamp(modified) {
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
