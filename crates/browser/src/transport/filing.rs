use super::CapturePlan;
use openpaper_core::{
    ids::{FolderId, TagId},
    policy::BoundedList,
    wire::{Destination, WireMessage},
};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

type Tags = BoundedList<TagId, 64>;

enum Filing {
    Archive,
    Folder(FolderId),
    TaggedInbox(Tags),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct FilingAcknowledgement {
    filing: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    folder: Option<FolderId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tags: Option<Tags>,
    receipt: WireMessage,
}

#[wasm_bindgen]
impl CapturePlan {
    /// Return the committed item from a connected `archive` filing acknowledgement.
    ///
    /// # Errors
    /// Rejects local plans, oversized bodies, malformed wrappers and receipts for
    /// a different capture, destination or frozen Begin frame.
    pub fn verify_archive_receipt(&self, bytes: &[u8]) -> Result<String, String> {
        self.verify_filing(Filing::Archive, bytes)
    }

    /// Return the committed item for the selected canonical folder ID.
    ///
    /// # Errors
    /// Rejects invalid folder IDs, local plans, oversized or malformed replies,
    /// and acknowledgements for another filing target or frozen capture.
    pub fn verify_folder_receipt(&self, folder: &str, bytes: &[u8]) -> Result<String, String> {
        self.verify_filing(
            Filing::Folder(folder.parse().map_err(|_| "Invalid folder ID")?),
            bytes,
        )
    }

    /// Return the committed item for an `inbox` acknowledgement with the exact tags.
    /// Supply a JSON array of 1 to 64 canonical tag IDs in strictly increasing order.
    ///
    /// # Errors
    /// Rejects tag input over 4 KiB, invalid IDs or ordering, local plans, oversized
    /// or malformed replies, and mismatched tags or capture receipts.
    pub fn verify_tagged_receipt(&self, tags: &str, bytes: &[u8]) -> Result<String, String> {
        if tags.len() > 4 * 1024 {
            return Err("Expected tag array exceeds 4 KiB".into());
        }
        let tags: Tags = serde_json::from_str(tags).map_err(crate::error_text)?;
        // Canonical tag strings share a prefix and encode UUID bytes in lowercase hex.
        if tags.as_ref().is_empty() || !tags.as_ref().is_sorted_by(|a, b| a < b) {
            return Err("Expected nonempty, strictly increasing tag IDs".into());
        }
        self.verify_filing(Filing::TaggedInbox(tags), bytes)
    }
}

impl CapturePlan {
    fn verify_filing(&self, expected: Filing, bytes: &[u8]) -> Result<String, String> {
        let (filing, label, folder, tags) = match expected {
            Filing::Archive => ("archive", "Archive", None, None),
            Filing::Folder(id) => ("folder", "Folder", Some(id), None),
            Filing::TaggedInbox(ids) => ("inbox", "Tagged Inbox", None, Some(ids)),
        };
        if !matches!(self.manifest.destination, Destination::Connected(_)) {
            return Err(format!("{label} filing requires a connected destination"));
        }
        if bytes.len() > WireMessage::MAX_BYTES {
            return Err(format!("{label} acknowledgement exceeds the wire limit"));
        }
        // Decode the original bytes so duplicate fields reach the typed decoder.
        let ack: FilingAcknowledgement =
            serde_json::from_slice(bytes).map_err(crate::error_text)?;
        if ack.filing != filing || ack.folder != folder || ack.tags != tags {
            return Err(format!("Expected {filing} filing"));
        }
        let item = self.verified_receipt_item(&ack.receipt)?;
        // Serde also accepts positional arrays for structs. Require the JSON object
        // representation throughout, while allowing whitespace and field reordering.
        let supplied: serde_json::Value =
            serde_json::from_slice(bytes).map_err(crate::error_text)?;
        if serde_json::to_value(ack).map_err(crate::error_text)? != supplied {
            return Err(format!("Invalid {filing} acknowledgement shape"));
        }
        Ok(item.to_string())
    }
}
