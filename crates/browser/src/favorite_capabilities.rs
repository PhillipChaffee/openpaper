//! Authenticated optional service capabilities.
use crate::{error_text, supports_feature};
use openpaper_core::wire::ReplicaBinding;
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

#[cfg(test)]
#[path = "favorite_capabilities_tests.rs"]
mod tests;
