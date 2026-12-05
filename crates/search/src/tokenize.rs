//! Token positions refer to original text even when comparison changes length.
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
use unicode_segmentation::UnicodeSegmentation;

/// Comparison term and its half-open source scalar coordinates.
#[derive(Debug)]
pub struct Token {
    /// Folded token used in postings.
    pub term: String,
    /// Beginning of the original word.
    pub start: u64,
    /// End of the original word.
    pub end: u64,
}

/// Segments words and folds their spelling while retaining exact source coordinates.
#[must_use]
pub fn tokens(text: &str) -> Vec<Token> {
    let mut previous = 0;
    let mut scalar = 0;
    text.unicode_word_indices()
        .filter_map(|(byte, word)| {
            let start = scalar + text[previous..byte].chars().count() as u64;
            let end = start + word.chars().count() as u64;
            scalar = end;
            previous = byte + word.len();
            let term: String = word
                .nfkd()
                .filter(|ch| !is_combining_mark(*ch))
                .flat_map(char::to_lowercase)
                .collect();
            (!term.is_empty()).then_some(Token { term, start, end })
        })
        .collect()
}
