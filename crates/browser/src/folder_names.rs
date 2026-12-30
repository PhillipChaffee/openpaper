//! Owner-scoped request and reply verification for private folder names.
use crate::error_text;
use openpaper_core::{ids::FolderId, wire::ReplicaBinding};
use serde_json::{Value, json};
use std::collections::HashSet;
use wasm_bindgen::prelude::*;

const INVALID: &str = "Invalid folder name selection or reply";
const MAX_FOLDERS: usize = 64;

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.trim() == name
        && !name.chars().any(char::is_control)
}

struct Selection {
    binding: ReplicaBinding,
    folders: Vec<FolderId>,
    assignment: Option<String>,
}

impl Selection {
    fn parse(binding: &str, ids: &str, assignment: Option<String>) -> Result<Self, String> {
        if binding.len() > 4096 || ids.len() > 32 * 1024 {
            return Err(INVALID.into());
        }
        let binding = serde_json::from_str(binding).map_err(error_text)?;
        let folders: Vec<FolderId> = serde_json::from_str(ids).map_err(error_text)?;
        if !(1..=MAX_FOLDERS).contains(&folders.len())
            || folders.iter().collect::<HashSet<_>>().len() != folders.len()
            || assignment
                .as_ref()
                .is_some_and(|name| folders.len() != 1 || !valid_name(name))
        {
            return Err(INVALID.into());
        }
        Ok(Self {
            binding,
            folders,
            assignment,
        })
    }

    fn request(&self) -> Value {
        let mut result = json!({"destination":self.binding.remote,"epoch":self.binding.epoch});
        if let Some(name) = &self.assignment {
            result["folder"] = json!(self.folders[0]);
            result["name"] = json!(name);
        } else {
            result["folders"] = json!(self.folders);
        }
        result
    }

    fn rows(&self, mut reply: Value) -> Result<Value, String> {
        let rows = if self.assignment.is_some() {
            if reply != self.request() {
                return Err(INVALID.into());
            }
            json!([{"folder":reply["folder"],"name":reply["name"]}])
        } else {
            if reply["destination"] != json!(self.binding.remote)
                || reply["epoch"] != json!(self.binding.epoch)
            {
                return Err(INVALID.into());
            }
            let rows = reply["names"]
                .as_array()
                .filter(|r| r.len() == self.folders.len())
                .ok_or(INVALID)?;
            for (row, id) in rows.iter().zip(&self.folders) {
                if row["folder"] != json!(id)
                    || !row
                        .get("name")
                        .is_some_and(|v| v.is_null() || v.as_str().is_some_and(valid_name))
                {
                    return Err(INVALID.into());
                }
            }
            reply["names"].take()
        };
        Ok(rows)
    }
}

// After JSON decoding, count object members in the original valid input.
// Value collapses duplicate keys; exact cardinality rejects those as well as
// extra fields when all required keys and their values have been verified.
fn members(bytes: &[u8]) -> usize {
    let (mut quoted, mut escaped, mut count) = (false, false, 0);
    for byte in bytes {
        if escaped {
            escaped = false;
        } else {
            match *byte {
                b'\\' if quoted => escaped = true,
                b'"' => quoted = !quoted,
                b':' if !quoted => count += 1,
                _ => {}
            }
        }
    }
    count
}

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
    serde_json::to_vec(&Selection::parse(binding_json, folders_json, assignment)?.request())
        .map_err(error_text)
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
    if reply.len() > 128 * 1024 {
        return Err(INVALID.into());
    }
    let selection = Selection::parse(binding_json, folders_json, assignment)?;
    let value = serde_json::from_slice(reply).map_err(error_text)?;
    let expected = if selection.assignment.is_some() {
        7
    } else {
        6 + 2 * selection.folders.len()
    };
    if members(reply) != expected {
        return Err(INVALID.into());
    }
    Ok(selection.rows(value)?.to_string())
}
