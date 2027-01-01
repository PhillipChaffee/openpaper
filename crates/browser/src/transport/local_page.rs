//! Read a committed browser snapshot using its original local receipt.
use super::CapturePlan;
use crate::CAPTURE_BODY_LIMIT;
use openpaper_core::{
    highlight::SelectionIndex,
    ids::BlobId,
    policy::SchemaVersion,
    wire::{AcquisitionKind, AttachmentStatus, Selection},
};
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
            || !(1..=CAPTURE_BODY_LIMIT).contains(&(page.payload.length as usize))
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

    /// Return JSON with nullable title, observed URL and nullable UTF-16 selection.
    /// Selection endpoints bound a half-open interval in the exact decoded source.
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
        let page = &self.manifest;
        if source.len() != page.payload.length as usize || BlobId::of(source) != page.payload.blob {
            return Err("Page source does not match the manifest".into());
        }
        let text = std::str::from_utf8(source).map_err(|_| "Invalid page text")?;
        if text.trim().is_empty() {
            return Err("Empty page text".into());
        }
        let selection = page
            .selections
            .as_ref()
            .first()
            .map(|selected| exact_range(text, selected))
            .transpose()?;
        serde_json::to_string(&PageDetails {
            title: page.title.as_ref().map(AsRef::as_ref),
            url,
            selection,
        })
        .map_err(crate::error_text)
    }
}

fn exact_range(text: &str, selected: &Selection) -> Result<PageRange, &'static str> {
    let quote = SelectionIndex::new(text)
        .quote(selected.range)
        .filter(|&quote| quote == selected.quote.as_ref())
        .ok_or("Invalid page selection")?;
    let [first, _] = selected.range.into();
    let scalars = usize::try_from(first.get()).map_err(|_| "Invalid page selection")?;
    let start = text.chars().take(scalars).map(char::len_utf16).sum();
    Ok(PageRange {
        start,
        end: start + quote.encode_utf16().count(),
    })
}
