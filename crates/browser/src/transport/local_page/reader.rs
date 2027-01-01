//! Verification state for blocks of one committed local page.
use super::{MAX_READ, PageDetails, PageRange};
use openpaper_core::{
    ids::BlobId,
    wire::{CaptureEnvelopeV1, Selection},
};
use sha2::{Digest, Sha256};
use std::ops::Range;
use wasm_bindgen::prelude::*;

const BAD_SELECTION: &str = "Invalid page selection";

struct SelectedQuote {
    scalars: Range<u64>,
    quote: String,
    matched_bytes: Option<usize>,
    utf16: Option<PageRange>,
}

impl SelectedQuote {
    fn new(selection: &Selection) -> Self {
        let [start, end] = selection.range.into();
        Self {
            scalars: start.get()..end.get(),
            quote: selection.quote.as_ref().to_owned(),
            matched_bytes: Some(0),
            utf16: None,
        }
    }

    fn observe(&mut self, scalar: u64, units: usize, ch: char) {
        if self.scalars.contains(&scalar) {
            let range = self.utf16.get_or_insert(PageRange {
                start: units,
                end: units,
            });
            range.end = units + ch.len_utf16();
            self.matched_bytes = self.matched_bytes.and_then(|offset| {
                self.quote[offset..]
                    .starts_with(ch)
                    .then_some(offset + ch.len_utf8())
            });
        }
    }

    fn finish(self, scalars: u64) -> Result<Option<PageRange>, &'static str> {
        if self.scalars.end > scalars
            || self.matched_bytes != Some(self.quote.len())
            || self.quote.is_empty()
        {
            return Err(BAD_SELECTION);
        }
        let range = self.utf16.ok_or(BAD_SELECTION)?;
        Ok((!self.quote.trim().is_empty()).then_some(range))
    }
}

/// Incrementally verifies a committed local plaintext page without retaining source blocks.
#[wasm_bindgen]
pub struct LocalPageReader {
    blob: BlobId,
    hash: Sha256,
    remaining: Option<u32>,
    scalars: u64,
    units: usize,
    has_text: bool,
    title: Option<String>,
    url: String,
    selected: Option<SelectedQuote>,
}

impl std::fmt::Debug for LocalPageReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalPageReader").finish_non_exhaustive()
    }
}

impl LocalPageReader {
    pub(super) fn new(page: &CaptureEnvelopeV1, url: &str) -> Self {
        Self {
            blob: page.payload.blob,
            hash: Sha256::new(),
            remaining: Some(page.payload.length),
            scalars: 0,
            units: 0,
            has_text: false,
            title: page.title.as_ref().map(|s| s.as_ref().to_owned()),
            url: url.to_owned(),
            selected: page.selections.as_ref().first().map(SelectedQuote::new),
        }
    }

    pub(super) fn into_details(self) -> Result<PageDetails, String> {
        if self.remaining != Some(0)
            || BlobId::from_digest(self.hash.finalize().into()) != self.blob
        {
            return Err("Page source does not match the manifest".into());
        }
        if !self.has_text {
            return Err("Empty page text".into());
        }
        let selection = self
            .selected
            .map(|s| s.finish(self.scalars))
            .transpose()?
            .flatten();
        Ok(PageDetails {
            title: self.title,
            url: self.url,
            selection,
        })
    }
}

#[wasm_bindgen]
impl LocalPageReader {
    /// Consume 1 to 65,536 bytes of complete UTF-8 scalars in source order.
    /// Returns the cumulative UTF-16 length, counting a leading byte-order mark.
    ///
    /// # Errors
    /// An invalid block or excess bytes invalidate the reader for all further calls.
    pub fn update(&mut self, block: &[u8]) -> Result<u32, String> {
        let remaining = self.remaining.take().ok_or("Invalid page reader")?;
        let len = u32::try_from(block.len()).map_err(|_| "Invalid page block length")?;
        if !(1..=MAX_READ).contains(&len) {
            return Err("Invalid page block length".into());
        }
        let left = remaining.checked_sub(len).ok_or("Excess page bytes")?;
        let text = std::str::from_utf8(block).map_err(|_| "Invalid page text")?;
        for ch in text.chars() {
            if let Some(selected) = &mut self.selected {
                selected.observe(self.scalars, self.units, ch);
            }
            self.units += ch.len_utf16();
            self.scalars += 1;
        }
        self.has_text = self.has_text || !text.trim().is_empty();
        self.hash.update(block);
        let units = u32::try_from(self.units).map_err(|_| "Excess page length")?;
        self.remaining = Some(left);
        Ok(units)
    }

    /// Consume the reader and return JSON with nullable title, observed URL and
    /// nullable half-open UTF-16 selection in the verified source. An exact
    /// whitespace-only selection returns null.
    ///
    /// # Errors
    /// Rejects incomplete, invalid, substituted or whitespace-only bodies, and
    /// selections whose exact scalar range does not contain the recorded quote.
    pub fn finish(self) -> Result<String, String> {
        serde_json::to_string(&self.into_details()?).map_err(crate::error_text)
    }
}
