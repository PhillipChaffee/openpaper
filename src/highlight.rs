//! Plaintext selection validation and highlight limits shared by Rust clients.

use crate::{ScalarOffset, ScalarRange};

/// Maximum number of live highlight records per article.
pub const MAX_RECORDS: usize = 512;
/// Maximum UTF-8 byte length of an individual quote or note.
pub const MAX_FIELD_BYTES: usize = 16 * 1024;
/// Maximum combined UTF-8 byte length of all live quotes and notes per article.
pub const MAX_TOTAL_BYTES: usize = 1024 * 1024;

/// An index into the Unicode scalar boundaries of a verified plaintext body.
///
/// The caller verifies article identity before constructing the index. The
/// index borrows the body and builds its byte offsets once for repeated lookups.
pub struct SelectionIndex<'a> {
    body: &'a str,
    offsets: Vec<usize>,
}

impl std::fmt::Debug for SelectionIndex<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SelectionIndex").finish_non_exhaustive()
    }
}

impl<'a> SelectionIndex<'a> {
    /// Indexes the supplied body, including its final byte boundary.
    #[must_use]
    pub fn new(body: &'a str) -> Self {
        let offsets = body
            .char_indices()
            .map(|(byte, _)| byte)
            .chain(std::iter::once(body.len()))
            .collect();
        Self { body, offsets }
    }

    fn byte(&self, offset: ScalarOffset) -> Option<usize> {
        let index = usize::try_from(offset.get()).ok()?;
        self.offsets.get(index).copied()
    }

    /// Borrows the exact quote for a half-open scalar range.
    ///
    /// Returns `None` for out-of-bounds, empty, whitespace-only or over-limit selections.
    #[must_use]
    pub fn quote(&self, range: ScalarRange) -> Option<&'a str> {
        let [start, end] = range.into();
        let quote = self.body.get(self.byte(start)?..self.byte(end)?)?;
        (quote.len() <= MAX_FIELD_BYTES && !quote.trim().is_empty()).then_some(quote)
    }
}

/// Checks a note's UTF-8 byte length, allowing empty and whitespace-only notes.
#[must_use]
pub const fn note_fits(note: &str) -> bool {
    note.len() <= MAX_FIELD_BYTES
}
