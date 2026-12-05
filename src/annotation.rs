//! Revision-bound selection coordinates.

use crate::{
    document::ReaderRevision,
    ids::{RevisionId, ScalarRange},
};

/// An annotation selection tied to one immutable canonical text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TextAnchor {
    /// Content address of the selected reader revision.
    pub revision: RevisionId,
    /// Half-open Unicode scalar coordinates within that revision.
    pub range: ScalarRange,
}

impl TextAnchor {
    /// Binds coordinates only if they lie within the supplied revision.
    #[must_use]
    pub fn bind(revision: &ReaderRevision, range: ScalarRange) -> Option<Self> {
        revision.contains(range).then_some(Self {
            revision: revision.identity(),
            range,
        })
    }
}
