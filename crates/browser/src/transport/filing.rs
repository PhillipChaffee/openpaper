use super::CapturePlan;
use openpaper_core::{
    ids::FolderId,
    wire::{Destination, WireMessage},
};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct FilingAcknowledgement {
    filing: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    folder: Option<FolderId>,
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
        self.verify_filing(None, bytes)
    }

    /// Return the committed item for the selected canonical folder ID.
    ///
    /// # Errors
    /// Rejects invalid folder IDs, local plans, oversized or malformed replies,
    /// and acknowledgements for another filing target or frozen capture.
    pub fn verify_folder_receipt(&self, folder: &str, bytes: &[u8]) -> Result<String, String> {
        self.verify_filing(
            Some(folder.parse().map_err(|_| "Invalid folder ID")?),
            bytes,
        )
    }
}

impl CapturePlan {
    fn verify_filing(&self, folder: Option<FolderId>, bytes: &[u8]) -> Result<String, String> {
        let (filing, label) = if folder.is_some() {
            ("folder", "Folder")
        } else {
            ("archive", "Archive")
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
        if ack.filing != filing || ack.folder != folder {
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
