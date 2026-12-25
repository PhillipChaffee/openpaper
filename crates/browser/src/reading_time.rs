//! Compact Unicode word coordinates for local reading estimates.
use crate::{CAPTURE_BODY_LIMIT, error_text};
use unicode_segmentation::UnicodeSegmentation;
use wasm_bindgen::prelude::*;

/// Return half-open scalar end offsets of Unicode words in the original text.
///
/// Offsets are increasing and remain valid across layout changes. Nonword
/// punctuation and symbols do not contribute to the estimate.
///
/// # Errors
/// Rejects input larger than the confirmed capture body limit or invalid offsets.
#[wasm_bindgen]
pub fn article_word_ends(text: &str) -> Result<Vec<u32>, String> {
    if text.len() > CAPTURE_BODY_LIMIT {
        return Err("Article exceeds reading estimate limit".into());
    }
    let mut previous = 0;
    let mut scalar = 0;
    let mut ends = Vec::new();
    for (start, word) in text.unicode_word_indices() {
        let end = start + word.len();
        let interval = text.get(previous..end).ok_or("Invalid word offsets")?;
        scalar += interval.chars().count();
        ends.push(u32::try_from(scalar).map_err(error_text)?);
        previous = end;
    }
    Ok(ends)
}
