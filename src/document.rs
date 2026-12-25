//! Immutable canonical text of a reader revision.

use crate::ids::{RevisionId, ScalarRange};

/// Revision identity covers both the canonical text and the processor/configuration identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReaderRevision {
    identity: RevisionId,
    text: String,
}

impl ReaderRevision {
    /// Creates a revision from canonical text and a digest of its preparation inputs.
    #[must_use]
    pub fn new(inputs: RevisionId, text: String) -> Self {
        let mut bytes = inputs.to_string().into_bytes();
        bytes.extend_from_slice(text.as_bytes());
        Self {
            identity: RevisionId::of(&bytes),
            text,
        }
    }

    /// Returns the immutable content address.
    #[must_use]
    pub const fn identity(&self) -> RevisionId {
        self.identity
    }

    /// Returns the text against which scalar offsets are measured.
    #[must_use]
    pub fn text(&self) -> &str {
        &self.text
    }

    /// Checks whether the selection lies within this revision.
    #[must_use]
    pub fn contains(&self, range: ScalarRange) -> bool {
        range.fits(&self.text)
    }
}
