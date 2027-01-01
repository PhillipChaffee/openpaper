//! Read a committed browser snapshot using its original local receipt.
mod note;
mod reader;

use super::{CapturePlan, MAX_READ};
use openpaper_core::{
    policy::SchemaVersion,
    wire::{AcquisitionKind, AttachmentStatus},
};
use reader::LocalPageReader;
use serde::Serialize;
use wasm_bindgen::prelude::*;

#[derive(Serialize)]
struct PageDetails<'a> {
    title: Option<&'a str>,
    url: &'a str,
    selection: Option<PageRange>,
}

#[derive(Serialize)]
struct PageRange {
    start: usize,
    end: usize,
}

impl CapturePlan {
    fn local_page_url(&self, receipt: &[u8], item: &str) -> Result<&str, String> {
        self.verify_local_receipt(receipt, item)
            .map_err(|_| "Invalid local page receipt")?;
        let page = &self.manifest;
        if page.version != SchemaVersion::V1
            || page.kind != AcquisitionKind::BrowserSnapshot
            || page.payload.status != AttachmentStatus::Required
            || page.payload.mime.as_ref() != "text/plain"
            || !page.attachments.as_ref().is_empty()
            || page.claimed_canonical.is_some()
            || page.selections.as_ref().len() > 1
            || page.payload.length == 0
        {
            return Err("Expected a local plaintext page".into());
        }
        page.observed_url
            .as_ref()
            .map(AsRef::as_ref)
            .filter(|url: &&str| !url.is_empty())
            .ok_or_else(|| "Missing observed page URL".into())
    }
}

#[wasm_bindgen]
impl CapturePlan {
    /// Return the primary blob ID for a committed local plaintext page.
    ///
    /// # Errors
    /// Rejects mismatched receipts or items and ineligible capture manifests.
    pub fn local_page_blob(&self, receipt: &[u8], item: &str) -> Result<String, String> {
        self.local_page_url(receipt, item)?;
        Ok(self.manifest.payload.blob.to_string())
    }

    /// Start verifying the committed page in complete UTF-8 blocks.
    ///
    /// # Errors
    /// Rejects mismatched receipts or items and ineligible capture manifests.
    pub fn local_page_reader(&self, receipt: &[u8], item: &str) -> Result<LocalPageReader, String> {
        let url = self.local_page_url(receipt, item)?;
        Ok(LocalPageReader::new(&self.manifest, url))
    }

    /// Return JSON with nullable title, observed URL and nullable UTF-16 selection.
    /// Selection endpoints bound a half-open interval in the exact decoded source.
    /// An exact whitespace-only selection returns null.
    ///
    /// # Errors
    /// Rejects ineligible pages, mismatched receipts, substituted or invalid source
    /// bytes and selections that do not match the text at the recorded offsets.
    pub fn local_page_details(
        &self,
        receipt: &[u8],
        item: &str,
        source: &[u8],
    ) -> Result<String, String> {
        let url = self.local_page_url(receipt, item)?;
        if source.len() != self.manifest.payload.length as usize {
            return Err("Page source does not match the manifest".into());
        }
        let mut reader = LocalPageReader::new(&self.manifest, url);
        let mut text = std::str::from_utf8(source).map_err(|_| "Invalid page text")?;
        while !text.is_empty() {
            let (block, rest) = text.split_at(text.floor_char_boundary(MAX_READ as usize));
            reader.update(block.as_bytes())?;
            text = rest;
        }
        reader.finish()
    }
}
