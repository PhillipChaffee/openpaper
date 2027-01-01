//! Validates browser-captured source bytes without fetching the source address.
use openpaper_core::{
    ids::{ItemId, PayloadHash},
    policy::SchemaVersion,
    wire::{
        AttachmentStatus, CaptureEnvelopeV1, CaptureMessageV1, CaptureReceiptV1, Destination,
        WireMessage, WirePayload,
    },
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const MAX_READ: u32 = 64 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ArchiveAcknowledgement {
    filing: String,
    receipt: WireMessage,
}

#[derive(Debug)]
struct BlobRead {
    hash: Sha256,
    length: u32,
    remaining: u32,
    chunk: u32,
}
use wasm_bindgen::prelude::*;

/// Verified capture manifest with the original request digest and complete blob set.
#[wasm_bindgen]
#[derive(Debug)]
pub struct CapturePlan {
    manifest: CaptureEnvelopeV1,
    hash: PayloadHash,
    missing: HashMap<String, (u32, u32)>,
    reading: Option<BlobRead>,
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
            .map(|asset| {
                (
                    asset.blob.to_string(),
                    (asset.length, asset.chunk_size.get()),
                )
            })
            .collect();
        Ok(Self {
            manifest,
            hash: PayloadHash::of(begin),
            missing,
            reading: None,
        })
    }

    /// Frozen Begin digest, distinct from the primary blob digest.
    #[must_use]
    pub fn hash(&self) -> String {
        self.hash.to_string()
    }

    /// Validate a named receiver acknowledgement against the original frozen request.
    ///
    /// # Errors
    /// Rejects malformed frames, other message kinds and mismatched receipt identities.
    pub fn verify_receipt(&self, bytes: &[u8]) -> Result<(), String> {
        self.receipt_item(bytes).map(|_| ())
    }

    /// Return the committed item from a connected `archive` filing acknowledgement.
    ///
    /// # Errors
    /// Rejects local plans, oversized bodies, malformed wrappers and receipts for
    /// a different capture, destination or frozen Begin frame.
    pub fn verify_archive_receipt(&self, bytes: &[u8]) -> Result<String, String> {
        if !matches!(self.manifest.destination, Destination::Connected(_)) {
            return Err("Archive filing requires a connected destination".into());
        }
        if bytes.len() > WireMessage::MAX_BYTES {
            return Err("Archive acknowledgement exceeds the wire limit".into());
        }
        // Decode the original bytes so duplicate fields reach the typed decoder.
        let ack: ArchiveAcknowledgement =
            serde_json::from_slice(bytes).map_err(crate::error_text)?;
        if ack.filing != "archive" {
            return Err("Expected archive filing".into());
        }
        let item = self.verified_receipt_item(&ack.receipt)?;
        // Serde also accepts positional arrays for structs. Require the JSON object
        // representation throughout, while allowing whitespace and field reordering.
        let supplied: serde_json::Value =
            serde_json::from_slice(bytes).map_err(crate::error_text)?;
        if serde_json::to_value(ack).map_err(crate::error_text)? != supplied {
            return Err("Invalid archive acknowledgement shape".into());
        }
        Ok(item.to_string())
    }

    /// Check a local retry against the item committed with the capture.
    ///
    /// # Errors
    /// Rejects invalid acknowledgements, connected destinations and substituted items.
    pub fn verify_local_receipt(&self, bytes: &[u8], item: &str) -> Result<(), String> {
        if !matches!(self.manifest.destination, Destination::Local(_))
            || self.receipt_item(bytes)? != item.parse::<ItemId>().map_err(|_| "Invalid item")?
        {
            return Err("Local receipt does not match the committed item".into());
        }
        Ok(())
    }

    fn receipt_item(&self, bytes: &[u8]) -> Result<ItemId, String> {
        self.verified_receipt_item(&WireMessage::decode(bytes).map_err(crate::error_text)?)
    }

    fn verified_receipt_item(&self, frame: &WireMessage) -> Result<ItemId, String> {
        let WirePayload::Receipt(receipt) = &frame.payload else {
            return Err("Expected capture receipt".into());
        };
        if receipt.capture != self.manifest.capture
            || receipt.destination != self.manifest.destination
            || receipt.payload_hash != self.hash
        {
            return Err("Desktop receipt does not match the frozen capture".into());
        }
        Ok(receipt.item)
    }

    /// The scoped capture key for durable retry lookup.
    #[must_use]
    pub fn capture(&self) -> String {
        self.manifest.capture.to_string()
    }

    /// Distinct blob IDs still requiring verification, excluding missing attachments.
    #[must_use]
    pub fn pending_blobs(&self) -> Vec<String> {
        self.missing.keys().cloned().collect()
    }

    /// Start an immutable blob of a declared length and return the maximum read size.
    ///
    /// # Errors
    /// Rejects sizes absent from the remaining manifest before any bytes are read.
    pub fn start_blob(&mut self, size: u64) -> Result<u32, String> {
        let length = u32::try_from(size).map_err(|_| "Unexpected capture length")?;
        let chunk = self
            .missing
            .values()
            .filter_map(|&(len, limit)| (len == length).then_some(limit))
            .min()
            .ok_or("Unexpected capture length")?
            .min(MAX_READ);
        self.reading = Some(BlobRead {
            hash: Sha256::new(),
            length,
            remaining: length,
            chunk,
        });
        Ok(chunk)
    }

    /// Hash the next bounded segment in source order.
    ///
    /// # Errors
    /// Rejects missing, truncated or oversized segments.
    pub fn update_blob(&mut self, bytes: &[u8]) -> Result<(), String> {
        let read = self.reading.as_mut().ok_or("No capture blob in progress")?;
        let expected = read.remaining.min(read.chunk);
        if expected == 0 || bytes.len() as u64 != u64::from(expected) {
            return Err("Unexpected capture segment length".into());
        }
        read.hash.update(bytes);
        read.remaining -= expected;
        Ok(())
    }

    /// Match a complete streamed blob against the outstanding descriptors.
    ///
    /// # Errors
    /// Rejects incomplete, foreign, mismatched and repeated blobs.
    pub fn finish_blob(&mut self) -> Result<String, String> {
        let read = self.reading.take().ok_or("No capture blob in progress")?;
        if read.remaining != 0 {
            return Err("Capture blob incomplete".into());
        }
        let digest =
            openpaper_core::ids::BlobId::from_digest(read.hash.finalize().into()).to_string();
        let descriptor = self.missing.get(&digest).ok_or("Unexpected capture blob")?;
        if descriptor.0 != read.length {
            return Err("Mismatched capture blob".into());
        }
        self.missing.remove(&digest);
        Ok(digest)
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
