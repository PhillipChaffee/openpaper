//! Unicode word coordinates for local reading estimates and paced reading.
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

#[derive(Debug)]
struct PacedWord {
    start: u32,
    end: u32,
    display: std::ops::Range<usize>,
}

/// A bounded cursor over the original article's Unicode words.
///
/// Word boundaries match the reading estimate. Adjacent nonword characters
/// can accompany a displayed word without contributing to its count or anchor.
#[wasm_bindgen]
#[derive(Debug)]
pub struct PacedArticle {
    text: String,
    words: Vec<PacedWord>,
    index: usize,
}

/// Find the non-whitespace portions of the gap adjacent to surrounding words.
/// A grapheme containing whitespace acts as a separator in its entirety.
fn adjacent_edges(gap: &str) -> (usize, usize) {
    let mut prefix_end = gap.len();
    let mut suffix_start = 0;
    for (offset, grapheme) in gap.grapheme_indices(true) {
        if grapheme.chars().any(char::is_whitespace) {
            prefix_end = prefix_end.min(offset);
            suffix_start = offset + grapheme.len();
        }
    }
    (prefix_end, suffix_start)
}

fn paced_words(text: &str) -> Result<Vec<PacedWord>, String> {
    let boundaries: Vec<_> = text
        .grapheme_indices(true)
        .map(|(offset, _)| offset)
        .chain(std::iter::once(text.len()))
        .collect();
    let mut words: Vec<PacedWord> = Vec::new();
    let mut previous = 0;
    let mut scalar = 0;
    for (offset, word) in text.unicode_word_indices() {
        let gap = text.get(previous..offset).ok_or("Invalid word offsets")?;
        scalar += gap.chars().count();
        let start = u32::try_from(scalar).map_err(error_text)?;
        scalar += word.chars().count();
        previous = offset + word.len();
        let first = boundaries.partition_point(|&boundary| boundary <= offset) - 1;
        let last = boundaries.partition_point(|&boundary| boundary < previous);
        let mut display_start = boundaries[first];
        let display_end = boundaries[last];
        let gap_start = words.last().map_or(0, |last| last.display.end);
        if let Some(gap) = text.get(gap_start..display_start) {
            let (prefix_end, suffix_start) = adjacent_edges(gap);
            display_start = gap_start + suffix_start;
            if let Some(last) = words.last_mut() {
                last.display.end = gap_start + prefix_end;
                // A gap without whitespace belongs to the preceding word once.
                display_start = display_start.max(last.display.end);
            }
        }
        words.push(PacedWord {
            start,
            end: u32::try_from(scalar).map_err(error_text)?,
            display: display_start..display_end,
        });
    }
    if let Some(last) = words.last_mut() {
        let gap = text.get(last.display.end..).ok_or("Invalid word offsets")?;
        last.display.end += adjacent_edges(gap).0;
    }
    Ok(words)
}

#[wasm_bindgen]
impl PacedArticle {
    /// Prepare a cursor at the first word ending after the original scalar
    /// anchor. Anchors past the final word select the final word.
    /// # Errors
    /// Rejects input larger than the confirmed capture body limit or invalid offsets.
    #[wasm_bindgen(constructor)]
    pub fn new(text: &str, anchor: u32) -> Result<Self, String> {
        if text.len() > CAPTURE_BODY_LIMIT {
            return Err("Article exceeds paced reading limit".into());
        }
        let words = paced_words(text)?;
        let index = words
            .partition_point(|word| word.end <= anchor)
            .min(words.len().saturating_sub(1));
        Ok(Self {
            text: text.to_owned(),
            words,
            index,
        })
    }

    /// Return the number of Unicode words in the article.
    #[must_use]
    pub fn count(&self) -> u32 {
        u32::try_from(self.words.len()).unwrap_or_default()
    }

    /// Return the zero-based cursor position, or zero for an empty article.
    #[must_use]
    pub fn index(&self) -> u32 {
        u32::try_from(self.index).unwrap_or_default()
    }

    /// Return the original scalar start of the selected word, or zero when empty.
    #[must_use]
    pub fn start(&self) -> u32 {
        self.words.get(self.index).map_or(0, |word| word.start)
    }

    /// Return the selected word's original spelling and adjacent punctuation.
    /// An empty article has an empty display string.
    #[must_use]
    pub fn word(&self) -> String {
        self.words
            .get(self.index)
            .and_then(|word| self.text.get(word.display.clone()))
            .unwrap_or_default()
            .to_owned()
    }

    /// Select an absolute word index, clamping to the final word when necessary.
    pub fn seek(&mut self, index: u32) {
        self.index = usize::try_from(index)
            .unwrap_or(usize::MAX)
            .min(self.words.len().saturating_sub(1));
    }

    /// Select the next word. Return false at the end or for an empty article.
    #[allow(
        clippy::missing_const_for_fn,
        reason = "Wasm exports cannot be const functions"
    )]
    pub fn advance(&mut self) -> bool {
        if self.index + 1 >= self.words.len() {
            return false;
        }
        self.index += 1;
        true
    }
}
