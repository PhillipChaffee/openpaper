//! Literal phrase coordinates for in-article navigation.
use crate::{CAPTURE_BODY_LIMIT, error_text};
use openpaper_core::ids::ScalarOffset;
use openpaper_search::literal_phrase_ranges;
use wasm_bindgen::prelude::*;

/// Return packed half-open Unicode scalar ranges in original text order.
///
/// Each pair is a start and end offset. All matching adjacent token sequences
/// are returned, including overlapping matches. Search punctuation has the
/// same tokenization as article text and does not introduce query operators.
///
/// # Errors
/// Rejects text above the capture body limit, phrases above 1024 UTF-8 bytes,
/// phrases outside the range of 1 to 32 tokens, or offsets that cannot fit in `u32`.
#[wasm_bindgen]
pub fn article_phrase_ranges(text: &str, raw: &str) -> Result<Vec<u32>, String> {
    if text.len() > CAPTURE_BODY_LIMIT {
        return Err("Article exceeds phrase search limit".into());
    }
    literal_phrase_ranges(text, raw)
        .map_err(error_text)?
        .into_iter()
        .flat_map(<[ScalarOffset; 2]>::from)
        .map(|offset| u32::try_from(offset.get()).map_err(error_text))
        .collect()
}
