//! Authenticated optional service capabilities.
use crate::{error_text, members};
use openpaper_core::wire::ReplicaBinding;
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

const INVALID: &str = "Invalid server capabilities";

/// Check the capabilities document against the selected replica.
///
/// # Errors
/// Rejects malformed, ambiguous, oversized, foreign or unsupported-version
/// documents. Returns false for a well-formed service without `favorites_v1`.
#[wasm_bindgen]
pub fn supports_favorites(binding_json: &str, bytes: &[u8]) -> Result<bool, String> {
    if binding_json.len() > 4096 || bytes.len() > 32768 {
        return Err(INVALID.into());
    }
    let binding: ReplicaBinding = serde_json::from_str(binding_json).map_err(error_text)?;
    supports_feature(&binding, bytes, "favorites_v1")
}

pub(crate) fn supports_feature(
    binding: &ReplicaBinding,
    bytes: &[u8],
    feature_name: &str,
) -> Result<bool, String> {
    let value: Value = serde_json::from_slice(bytes).map_err(error_text)?;
    // Unknown capability members are forward compatible, but a duplicate key
    // collapses during decoding and reduces the total number of members.
    let normalized = serde_json::to_vec(&value).map_err(error_text)?;
    if members(bytes) != members(&normalized)
        || value.get("version") != Some(&json!("v1"))
        || value.get("server") != Some(&json!(binding.remote.server))
        || value.get("library") != Some(&json!(binding.remote.library))
        || value.get("epoch") != Some(&json!(binding.epoch))
    {
        return Err(INVALID.into());
    }
    let features = value
        .get("features")
        .and_then(Value::as_array)
        .ok_or(INVALID)?;
    if features.iter().any(|feature| !feature.is_string()) {
        return Err(INVALID.into());
    }
    Ok(features
        .iter()
        .any(|feature| feature.as_str() == Some(feature_name)))
}

#[cfg(test)]
#[path = "favorite_capabilities_tests.rs"]
mod tests;
