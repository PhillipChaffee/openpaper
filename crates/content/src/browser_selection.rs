//! Browser bridge for an immutable acquired HTML snapshot.
use crate::{DomPoint, Policy, Source, Utf16Offset, map_dom_range, prepare};
use openpaper_core::annotation::QuoteAnchor;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Endpoint<'a> {
    path: Vec<usize>,
    #[serde(borrow)]
    text: std::borrow::Cow<'a, str>,
    offset: u32,
}

impl Endpoint<'_> {
    fn point(&self, root: &[usize]) -> Result<DomPoint<'_>, String> {
        Ok(DomPoint {
            path: self
                .path
                .strip_prefix(root)
                .ok_or("Selection outside captured parser root")?,
            text: &self.text,
            offset: Utf16Offset(self.offset),
        })
    }
}

/// Captures a selector against HTML bytes already acquired by the caller using the default preparation policy.
///
/// The two endpoints must refer to the corresponding captured parser root. Reusing this
/// result requires the same acquisition description and immutable reader revision.
/// The result is a JSON selector containing its original revision, position, quote and context.
///
/// # Errors
/// Rejects unsupported sizes, invalid JSON, stale or ambiguous paths, split surrogate pairs
/// and empty selections. Calling this function acquires no remote content.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn capture_dom_selection(
    html: &[u8],
    provenance: &str,
    endpoints: &str,
) -> Result<String, String> {
    let policy = Policy::default();
    if html.len() > policy.byte_limit {
        return Err("Capture exceeds preparation limit".into());
    }
    let [start, end]: [Endpoint<'_>; 2] =
        serde_json::from_str(endpoints).map_err(|e| e.to_string())?;
    let prepared = prepare(Source::new("text/html", html.to_vec(), provenance), policy);
    let root = prepared
        .root_path
        .as_deref()
        .ok_or("Missing captured root")?;
    let range = map_dom_range(&prepared, start.point(root)?, end.point(root)?)
        .map_err(|_| "Unresolved source range")?;
    let anchor = QuoteAnchor::capture(prepared.reader(), range).ok_or("Empty source range")?;
    serde_json::to_string(&anchor).map_err(|e| e.to_string())
}
