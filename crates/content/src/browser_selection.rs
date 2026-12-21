//! Browser bridge for an immutable acquired HTML snapshot.
use crate::{
    DomPoint, NetworkRef, Policy, PreparedRevision, Reference, Source, Utf16Offset,
    offsets::map_observed_range, prepare, resolve_anchor,
};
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Acquisition {
    mime: String,
    provenance: String,
    observed_url: Option<String>,
    reference: Option<AcquiredReference>,
    byte_limit: usize,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    content = "url",
    rename_all = "snake_case",
    deny_unknown_fields
)]
enum AcquiredReference {
    Thread(String),
    Video(String),
}

fn network_ref(url: &str) -> Result<NetworkRef, String> {
    NetworkRef::parse(url).ok_or_else(|| "Invalid acquisition URL".into())
}

fn json_result<T>(result: serde_json::Result<T>) -> Result<T, String> {
    result.map_err(|error| error.to_string())
}

/// Prepares the immutable reader revision used for browser selection capture.
///
/// Acquisition JSON contains `mime`, `provenance`, and `byte_limit`, along with optional
/// `observed_url` and `reference`. A reference contains `kind` (`thread` or `video`) and `url`.
/// Addresses use the same validation as native preparation. This function performs no acquisition.
///
/// # Errors
/// Rejects malformed acquisition descriptions and invalid network addresses.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn prepare_browser_revision(
    bytes: Vec<u8>,
    acquisition: &str,
) -> Result<PreparedRevision, String> {
    let acquisition: Acquisition = json_result(serde_json::from_str(acquisition))?;
    let mut source = Source::new(&acquisition.mime, bytes, &acquisition.provenance);
    source.observed_url = acquisition
        .observed_url
        .as_deref()
        .map(network_ref)
        .transpose()?;
    source.reference = match acquisition.reference {
        None => None,
        Some(AcquiredReference::Thread(url)) => Some(Reference::Thread(network_ref(&url)?)),
        Some(AcquiredReference::Video(url)) => Some(Reference::Video(network_ref(&url)?)),
    };
    Ok(prepare(
        source,
        Policy {
            byte_limit: acquisition.byte_limit,
        },
    ))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
impl PreparedRevision {
    /// Captures a selector against this immutable reader revision and its source map.
    ///
    /// The result is a JSON selector containing the original revision, position, quote and
    /// context. The array includes both endpoints and each intervening nonempty text node
    /// in DOM order, with its decoded text, document path and offset zero for interior nodes.
    ///
    /// # Errors
    /// Rejects invalid JSON, absent source maps, stale or ambiguous paths, split surrogate
    /// pairs and empty selections.
    pub fn capture_dom_selection(&self, endpoints: &str) -> Result<String, String> {
        let points: Vec<Endpoint<'_>> = json_result(serde_json::from_str(endpoints))?;
        let [start, interior @ .., end] = points.as_slice() else {
            return Err("Missing selection boundaries".into());
        };
        let root = self.root_path.as_deref().ok_or("Missing captured root")?;
        let observed = interior
            .iter()
            .map(|point| point.point(root))
            .collect::<Result<Vec<_>, _>>()?;
        let range = map_observed_range(self, start.point(root)?, &observed, end.point(root)?)
            .map_err(|_| "Unresolved source range")?;
        let anchor = QuoteAnchor::capture(self.reader(), range).ok_or("Empty source range")?;
        json_result(serde_json::to_string(&anchor))
    }

    /// Checks a JSON selector against its original revision and resolves it on this revision.
    ///
    /// Returns JSON containing an `Exact` or `Projected` range, or the string `Unresolved`.
    ///
    /// # Errors
    /// Rejects malformed selectors and selectors that disagree with their original revision.
    pub fn resolve_dom_selection(&self, original: &Self, selector: &str) -> Result<String, String> {
        let anchor = QuoteAnchor::restore(original.reader(), selector.as_bytes())?;
        let resolution = resolve_anchor(&anchor, self.reader());
        json_result(serde_json::to_string(&resolution))
    }
}
