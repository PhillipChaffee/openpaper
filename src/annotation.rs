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

/// A selection retained with its original quote and up to 24 surrounding scalars on each side.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct QuoteAnchor {
    revision: RevisionId,
    range: ScalarRange,
    unique_context: bool,
    unique_quote: bool,
    #[serde(skip)]
    repeat_extent: Option<RepeatExtent>,
    prefix: String,
    quote: String,
    suffix: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RepeatExtent {
    before: usize,
    after: usize,
    digest: RevisionId,
}

impl QuoteAnchor {
    /// Captures a nonempty, in-bounds selection without modifying an earlier annotation.
    #[must_use]
    pub fn capture(revision: &ReaderRevision, range: ScalarRange) -> Option<Self> {
        let [start, end] = range.into();
        let start = usize::try_from(start.get()).ok()?;
        let end = usize::try_from(end.get()).ok()?;
        if start == end || !revision.contains(range) {
            return None;
        }
        let mut chars = revision.text().chars().skip(start.saturating_sub(24));
        let prefix: String = chars.by_ref().take(start.min(24)).collect();
        let quote: String = chars.by_ref().take(end - start).collect();
        let suffix: String = chars.take(24).collect();
        let evidence = [prefix.as_str(), &quote, &suffix].concat();
        let text = revision.text();
        let first = text.find(&quote)?;
        let last = text.rfind(&quote)?;
        let repeat_extent = if first == last {
            None
        } else {
            let selection = text.char_indices().nth(start)?.0;
            let end = last + quote.len();
            Some(RepeatExtent {
                before: selection - first,
                after: end - selection,
                digest: RevisionId::of(&text.as_bytes()[first..end]),
            })
        };
        Some(Self {
            revision: revision.identity(),
            range,
            unique_context: text.find(&evidence) == text.rfind(&evidence),
            unique_quote: first == last,
            repeat_extent,
            prefix,
            quote,
            suffix,
        })
    }

    /// Whether the original quote plus context distinguished it from all other passages.
    #[must_use]
    pub const fn unique_context(&self) -> bool {
        self.unique_context
    }

    /// Whether even the quote alone identified one original passage.
    #[must_use]
    pub const fn unique_quote(&self) -> bool {
        self.unique_quote
    }

    /// Checks whether the competing original occurrences survive around a candidate byte offset.
    ///
    /// For a repeated quote, the complete text from the first original occurrence through
    /// the last must survive at the same distances from the candidate. A unique original
    /// quote needs no competing-occurrence evidence. Restore rederives this evidence.
    #[must_use]
    pub fn retains_repeat_extent(&self, text: &str, candidate: usize) -> bool {
        let Some(extent) = &self.repeat_extent else {
            return true;
        };
        candidate
            .checked_sub(extent.before)
            .zip(candidate.checked_add(extent.after))
            .and_then(|(start, end)| text.get(start..end))
            .is_some_and(|window| RevisionId::of(window.as_bytes()) == extent.digest)
    }

    /// Restores a persisted selector by checking it against its independently retained revision.
    ///
    /// # Errors
    /// Rejects malformed JSON, foreign revisions, changed selectors and invalid positions.
    pub fn restore(revision: &ReaderRevision, bytes: &[u8]) -> Result<Self, &'static str> {
        #[derive(serde::Deserialize)]
        struct Position {
            range: ScalarRange,
        }
        let value: serde_json::Value =
            serde_json::from_slice(bytes).map_err(|_| "Malformed selector")?;
        let position: Position =
            serde_json::from_value(value.clone()).map_err(|_| "Invalid position")?;
        let restored = Self::capture(revision, position.range).ok_or("Invalid selection")?;
        if serde_json::to_value(&restored).map_err(|_| "Invalid selector")? != value {
            return Err("Selector disagrees with original revision");
        }
        Ok(restored)
    }

    /// Original immutable revision and half-open position.
    #[must_use]
    pub const fn position(&self) -> TextAnchor {
        TextAnchor {
            revision: self.revision,
            range: self.range,
        }
    }

    /// Selected text in the original canonical revision.
    #[must_use]
    pub fn quote(&self) -> &str {
        &self.quote
    }

    /// Surrounding canonical text, in logical document order.
    #[must_use]
    pub fn context(&self) -> (&str, &str) {
        (&self.prefix, &self.suffix)
    }
}
