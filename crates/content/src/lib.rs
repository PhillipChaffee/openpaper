//! Deterministic processing of an acquired document.

mod acquisition;
pub use acquisition::{AcquisitionBudget, PinnedDestination, pin_destination};
mod anchors;
mod browser_selection;
pub use browser_selection::prepare_browser_revision;
mod offsets;
pub use anchors::{AnchorResolution, resolve_anchor};
pub use offsets::{
    DomPoint, MappingError, Utf8Offset, Utf16Offset, map_dom_range, map_observed_range,
};
mod document;
mod html;
mod mapping;
mod markdown;
mod plain;
mod prepared;
mod sanitize;
pub use mapping::{Mapping, Origin};
pub use prepared::{PreparedRevision, Publication, image_requests, prepare, publish};

pub use document::*;
use openpaper_core::ids::RevisionId;

#[cfg(all(test, target_arch = "wasm32"))]
use wasm_bindgen_test as _;

fn input_identity(source: &Source, policy: Policy) -> RevisionId {
    let policy_bytes = policy.byte_limit.to_string();
    let mut digest = Vec::new();
    for part in [
        b"openpaper-content/2".as_slice(),
        source.mime.as_bytes(),
        source.provenance.as_bytes(),
        policy_bytes.as_bytes(),
        &source.bytes,
    ] {
        digest.extend_from_slice(&(part.len() as u64).to_be_bytes());
        digest.extend_from_slice(part);
    }
    if let Some(reference) = &source.reference {
        let (kind, url) = match reference {
            Reference::Thread(url) => (b't', url),
            Reference::Video(url) => (b'v', url),
        };
        digest.push(kind);
        digest.extend_from_slice(&(url.as_str().len() as u64).to_be_bytes());
        digest.extend_from_slice(url.as_str().as_bytes());
    }
    if let Some(base) = &source.observed_url {
        digest.push(b'u');
        digest.extend_from_slice(&(base.as_str().len() as u64).to_be_bytes());
        digest.extend_from_slice(base.as_str().as_bytes());
    }
    RevisionId::of(&digest)
}

fn extract(
    source: &Source,
    policy: Policy,
    flags: &mut Vec<Quality>,
    root_path: &mut Option<Vec<usize>>,
) -> (Vec<Node>, Metadata) {
    let (mime, parameters) = source.mime.split_once(';').unwrap_or((&source.mime, ""));
    let mime = mime.trim().to_ascii_lowercase();
    let limitation = if source.bytes.len() > policy.byte_limit {
        Some(Quality::SizeLimit)
    } else if !matches!(mime.as_str(), "text/html" | "text/plain" | "text/markdown") {
        Some(Quality::Unsupported)
    } else {
        None
    };
    if let Some(reason) = limitation {
        flags.push(reason);
        return (Vec::new(), Metadata::default());
    }
    let invalid_charset =
        parameters
            .split(';')
            .filter_map(|p| p.split_once('='))
            .any(|(key, value)| {
                key.trim().eq_ignore_ascii_case("charset")
                    && !value.trim().trim_matches('"').eq_ignore_ascii_case("utf-8")
            });
    if let Ok(text) = std::str::from_utf8(&source.bytes)
        && !invalid_charset
    {
        let base = source.observed_url.as_ref();
        match mime.as_str() {
            "text/html" => Metadata::extract(text, flags, base, root_path),
            "text/markdown" => {
                Metadata::extract(&Source::markdown_markup(text), flags, base, &mut None)
            }
            _ => (vec![Node::plain(text)], Metadata::default()),
        }
    } else {
        flags.push(Quality::Encoding);
        (Vec::new(), Metadata::default())
    }
}
