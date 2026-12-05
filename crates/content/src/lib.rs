//! Deterministic processing of an acquired document.

mod document;
mod html;
mod mapping;
mod markdown;
mod sanitize;
pub use mapping::{Mapping, Origin};

pub use document::*;
use openpaper_core::{document::ReaderRevision, ids::RevisionId};

#[cfg(all(test, target_arch = "wasm32"))]
use wasm_bindgen_test as _;

/// Prepares an inert reader view while retaining unsupported or oversized originals.
#[must_use]
pub fn prepare(source: Source, policy: Policy) -> PreparedRevision {
    let mut flags = Vec::new();
    let (mut nodes, metadata) = extract(&source, policy, &mut flags);
    if let Some(reference) = &source.reference {
        match reference {
            Reference::Video(url) => {
                flags.push(Quality::RemoteVideo);
                nodes.push(Node::Video(url.clone()));
            }
            Reference::Thread(url) => {
                flags.push(Quality::PartialThread);
                nodes = vec![Node::Thread(url.clone(), nodes)];
            }
        }
    }
    let (text, source_map) = Mapping::canonicalize(&nodes);
    let reader = ReaderRevision::new(input_identity(&source, policy), text);
    PreparedRevision {
        original: source,
        reader,
        nodes,
        metadata,
        flags,
        source_map,
    }
}

fn input_identity(source: &Source, policy: Policy) -> RevisionId {
    let policy_bytes = policy.byte_limit.to_string();
    let mut digest = Vec::new();
    for part in [
        b"openpaper-content/1".as_slice(),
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

fn extract(source: &Source, policy: Policy, flags: &mut Vec<Quality>) -> (Vec<Node>, Metadata) {
    let mut nodes = Vec::new();
    let mut metadata = Metadata::default();
    if source.bytes.len() > policy.byte_limit {
        flags.push(Quality::SizeLimit);
    } else if let Ok(decoded) = std::str::from_utf8(&source.bytes) {
        let (mime, parameters) = source.mime.split_once(';').unwrap_or((&source.mime, ""));
        if parameters
            .split(';')
            .filter_map(|p| p.trim().split_once('='))
            .any(|(key, value)| {
                key.trim().eq_ignore_ascii_case("charset")
                    && !value.trim().trim_matches('"').eq_ignore_ascii_case("utf-8")
            })
        {
            flags.push(Quality::Encoding);
        } else {
            match mime.trim().to_ascii_lowercase().as_str() {
                "text/plain" => nodes.push(Node::Text(
                    decoded.to_owned(),
                    Origin::OriginalBytes(0..source.bytes.len()),
                )),
                "text/html" => {
                    (nodes, metadata) =
                        Metadata::extract(decoded, flags, source.observed_url.as_ref());
                }
                "text/markdown" => {
                    (nodes, metadata) = Metadata::extract(
                        &Source::markdown_markup(decoded),
                        flags,
                        source.observed_url.as_ref(),
                    );
                }
                _ => flags.push(Quality::Unsupported),
            }
        }
    } else {
        flags.push(Quality::Encoding);
    }
    (nodes, metadata)
}
