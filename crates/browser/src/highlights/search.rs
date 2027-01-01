//! Reusable literal queries against verified local highlights.
use super::{record::Record, restore};
use openpaper_search::{Field, Query, matches_plaintext};
use serde_json::Value;
use std::fmt;
use wasm_bindgen::prelude::*;

/// An opaque compiled query for selected excerpts and their notes.
#[wasm_bindgen]
pub struct HighlightSearch {
    query: Option<Query>,
}

impl fmt::Debug for HighlightSearch {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("HighlightSearch")
            .finish_non_exhaustive()
    }
}

#[wasm_bindgen]
impl HighlightSearch {
    /// Select matching highlights from the current verified plaintext and saved image.
    ///
    /// Returns a JSON array in source order with the same record fields as
    /// [`super::article_highlights`]. Each annotation is matched independently;
    /// literal phrases stay within its quote or note. An empty image or no matches
    /// returns an empty array. The image is never changed.
    ///
    /// # Errors
    /// Rejects invalid input, mismatched scope or an invalid highlights image.
    pub fn select(
        &self,
        binding_json: &str,
        reference_json: &str,
        text: &str,
        image_json: &str,
    ) -> Result<String, String> {
        let (_, _, state) = restore(binding_json, reference_json, text, image_json)?;
        let matches = state
            .records()
            .iter()
            .filter(|record| {
                self.query
                    .as_ref()
                    .is_none_or(|query| matches_plaintext(record.quote, &record.note, query))
            })
            .map(Record::view)
            .collect();
        Ok(Value::Array(matches).to_string())
    }
}

/// Compile a bounded literal query for repeated highlight selections.
///
/// Blank input selects all highlights, including those without notes. Nonblank
/// input supports words and double-quoted phrases, with up to 32 tokens.
/// Malformed queries and input exceeding 1024 UTF-8 bytes return no value.
#[must_use]
#[wasm_bindgen]
pub fn prepare_highlight_search(raw: &str) -> Option<HighlightSearch> {
    if raw.len() > 1024 {
        return None;
    }
    let query = if raw.trim().is_empty() {
        None
    } else {
        Some(Query::parse(raw, Field::Any, None).ok()?)
    };
    Some(HighlightSearch { query })
}
