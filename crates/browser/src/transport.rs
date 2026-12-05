//! Validates browser-captured source bytes without fetching the source address.
use openpaper_core::{
    ids::{BlobId, ItemId, PayloadHash},
    policy::SchemaVersion,
    wire::{
        AttachmentStatus, CaptureEnvelopeV1, CaptureMessageV1, CaptureReceiptV1, Destination,
        WireMessage, WirePayload,
    },
};
use std::collections::HashMap;
use wasm_bindgen::prelude::*;

/// Verified capture manifest with the original request digest and complete blob set.
#[wasm_bindgen]
#[derive(Debug)]
pub struct CapturePlan {
    manifest: CaptureEnvelopeV1,
    hash: PayloadHash,
    missing: HashMap<BlobId, u32>,
}

#[wasm_bindgen]
impl CapturePlan {
    /// Select a Begin frame for the independently addressed destination.
    ///
    /// # Errors
    /// Rejects another frame kind, missing primary bytes and redirected destinations.
    #[wasm_bindgen(constructor)]
    pub fn new(begin: &[u8], destination_json: &str) -> Result<Self, String> {
        let destination: Destination =
            serde_json::from_str(destination_json).map_err(crate::error_text)?;
        let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) = WireMessage::decode(begin)
            .map_err(crate::error_text)?
            .payload
        else {
            return Err("Expected capture Begin".into());
        };
        if manifest.destination != destination
            || manifest.payload.status == AttachmentStatus::Missing
        {
            return Err("Invalid capture destination or primary status".into());
        }
        let missing = std::iter::once(&manifest.payload)
            .chain(manifest.attachments.as_ref())
            .filter(|asset| asset.status != AttachmentStatus::Missing)
            .map(|asset| (asset.blob, asset.length))
            .collect();
        Ok(Self {
            manifest,
            hash: PayloadHash::of(begin),
            missing,
        })
    }

    /// Frozen Begin digest, distinct from the primary blob digest.
    #[must_use]
    pub fn hash(&self) -> String {
        self.hash.to_string()
    }

    /// The scoped capture key for durable retry lookup.
    #[must_use]
    pub fn capture(&self) -> String {
        self.manifest.capture.to_string()
    }

    /// Verify one immutable attachment and return its content address.
    ///
    /// # Errors
    /// Rejects unlisted, mismatched and repeated blobs.
    pub fn verify(&mut self, bytes: &[u8]) -> Result<String, String> {
        let digest = BlobId::of(bytes);
        let length = self.missing.get(&digest).ok_or("Unexpected capture blob")?;
        if bytes.len() as u64 != u64::from(*length) {
            return Err("Mismatched capture blob".into());
        }
        self.missing.remove(&digest);
        Ok(digest.to_string())
    }

    /// Build a local intake receipt, or return no receipt for a queued remote capture.
    ///
    /// # Errors
    /// Rejects incomplete captures and invalid item identities.
    pub fn finish(&self, item: &str) -> Result<Option<Vec<u8>>, String> {
        let item: ItemId = item.parse().map_err(|_| "Invalid item")?;
        if !self.missing.is_empty() {
            return Err("Capture incomplete".into());
        }
        if matches!(self.manifest.destination, Destination::Connected(_)) {
            return Ok(None);
        }
        let receipt = CaptureReceiptV1 {
            version: SchemaVersion::V1,
            capture: self.manifest.capture,
            payload_hash: self.hash,
            item,
            destination: self.manifest.destination.clone(),
        };
        WireMessage {
            version: SchemaVersion::V1,
            payload: WirePayload::Receipt(receipt),
        }
        .encode()
        .map(|request| Some(request.bytes().to_vec()))
        .map_err(crate::error_text)
    }
}
