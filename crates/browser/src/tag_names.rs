//! Owner-scoped request and reply verification for private tag names.
use crate::private_names::NameProtocol;
use openpaper_core::ids::TagId;
use wasm_bindgen::prelude::*;

const TAGS: NameProtocol = NameProtocol {
    singular: "tag",
    plural: "tags",
    invalid: "Invalid tag name selection or reply",
    parse_ids: |raw| {
        serde_json::from_str::<Vec<TagId>>(raw)
            .map(|ids| ids.into_iter().map(String::from).collect())
    },
};

/// Encode a lookup for ordered confirmed IDs, or a one-time name assignment for a single ID.
///
/// # Errors
/// Rejects malformed replica bindings, unsupported names, or invalid, duplicate or excessive tag IDs.
#[wasm_bindgen]
pub fn tag_names_request(
    binding_json: &str,
    tags_json: &str,
    assignment: Option<String>,
) -> Result<Vec<u8>, String> {
    TAGS.request(binding_json, tags_json, assignment)
}

/// Validate an HTTP 200 reply against the original selection and return ordered JSON name rows.
///
/// # Errors
/// Rejects ambiguous, oversized or mismatched replies. Lookup permits null for an anonymous tag.
#[wasm_bindgen]
pub fn verify_tag_names_reply(
    binding_json: &str,
    tags_json: &str,
    assignment: Option<String>,
    reply: &[u8],
) -> Result<String, String> {
    TAGS.verify(binding_json, tags_json, assignment, reply)
}
