//! Bounded hashing for immutable user-selected browser files.
use sha2::{Digest, Sha256};
use wasm_bindgen::prelude::*;

/// Incremental digest for the primary or attachment descriptor in a capture Begin.
#[wasm_bindgen]
#[derive(Debug, Default)]
pub struct SourceDigest(Sha256);

#[wasm_bindgen]
impl SourceDigest {
    /// Begin hashing an empty stream.
    #[must_use]
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Append the next segment in source order.
    ///
    /// # Errors
    /// Rejects segments larger than the V1 capture chunk limit.
    pub fn update(&mut self, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > usize::from(u16::MAX) + 1 {
            return Err("Oversized capture segment".into());
        }
        self.0.update(bytes);
        Ok(())
    }

    /// Consume the digest and return a lowercase hexadecimal SHA-256 blob ID.
    #[must_use]
    pub fn finish(self) -> String {
        openpaper_core::ids::BlobId::from_digest(self.0.finalize().into()).to_string()
    }
}
