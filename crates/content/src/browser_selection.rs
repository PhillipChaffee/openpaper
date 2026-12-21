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
    #[serde(default)]
    ancestors: Vec<(String, bool, Option<String>)>,
}

impl Endpoint<'_> {
    fn excluded(&self) -> bool {
        self.ancestors
            .iter()
            .any(|(tag, hidden, role)| crate::Node::excludes_element(tag, *hidden, role.as_deref()))
    }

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

// A node may be omitted only if the live and original DOM both exclude it.
// Parse the immutable HTML only on selections that contain excluded text.
fn visible_interior<'a>(
    revision: &PreparedRevision,
    root: &[usize],
    interior: &'a [Endpoint<'_>],
) -> Result<Vec<DomPoint<'a>>, String> {
    if !interior.iter().any(Endpoint::excluded) {
        return interior.iter().map(|point| point.point(root)).collect();
    }
    let raw =
        std::str::from_utf8(&revision.original().bytes).map_err(|_| "Invalid captured HTML")?;
    let document = dom_query::Document::from(raw);
    let html = document.select("html");
    let element = *html.nodes().first().ok_or("No document element")?;
    let mut visible = Vec::new();
    for endpoint in interior {
        let point = endpoint.point(root)?;
        if !endpoint.excluded() {
            visible.push(point);
            continue;
        }
        let mut node = element;
        for &index in &endpoint.path {
            node = node
                .children_it(false)
                .nth(index)
                .ok_or("Unknown excluded path")?;
        }
        if !node.is_text()
            || node.text().as_ref() != point.text
            || point.offset != Utf16Offset(0)
            || !node
                .ancestors_it(None)
                .any(crate::Node::excluded_from_projection)
        {
            return Err("Unverified selection exclusion".into());
        }
    }
    Ok(visible)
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
    /// Each live ancestor supplies its tag, hidden attribute presence and optional role.
    /// Missing ancestor evidence never authorizes skipping text.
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
        if start.excluded()
            || end.excluded()
            || (!interior.is_empty() && !points.windows(2).all(|pair| pair[0].path < pair[1].path))
        {
            return Err("Hidden or unordered selection boundaries".into());
        }
        let observed = visible_interior(self, root, interior)?;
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
