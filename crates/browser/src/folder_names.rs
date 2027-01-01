//! Owner-scoped request and reply verification for private folder names.
use crate::private_names::NameProtocol;
use openpaper_core::ids::FolderId;
use wasm_bindgen::prelude::*;

const FOLDERS: NameProtocol = NameProtocol {
    singular: "folder",
    plural: "folders",
    invalid: "Invalid folder name selection or reply",
    parse_ids: |raw| {
        serde_json::from_str::<Vec<FolderId>>(raw)
            .map(|ids| ids.into_iter().map(String::from).collect())
    },
};

/// Encode a lookup for ordered confirmed IDs, or a one-time name assignment for a single ID.
///
/// # Errors
/// Rejects malformed replica bindings, unsupported names, or invalid, duplicate or excessive folder IDs.
#[wasm_bindgen]
pub fn folder_names_request(
    binding_json: &str,
    folders_json: &str,
    assignment: Option<String>,
) -> Result<Vec<u8>, String> {
    FOLDERS.request(binding_json, folders_json, assignment)
}

/// Validate an HTTP 200 reply against the original selection and return ordered JSON name rows.
///
/// # Errors
/// Rejects ambiguous, oversized or mismatched replies. Lookup permits null for an anonymous folder.
#[wasm_bindgen]
pub fn verify_folder_names_reply(
    binding_json: &str,
    folders_json: &str,
    assignment: Option<String>,
    reply: &[u8],
) -> Result<String, String> {
    FOLDERS.verify(binding_json, folders_json, assignment, reply)
}
