//! Resolve preserved selectors against immutable canonical revisions.
use openpaper_core::{
    ScalarOffset, ScalarRange, annotation::QuoteAnchor, document::ReaderRevision,
};

/// Result for a retained selector. Unresolved anchors keep their original quote and position.
#[derive(Debug, Copy, Clone, PartialEq, Eq, serde::Serialize)]
pub enum AnchorResolution {
    /// The original immutable revision and coordinates.
    Exact(ScalarRange),
    /// A uniquely qualified passage on another revision.
    Projected(ScalarRange),
    /// Evidence is absent or ambiguous.
    Unresolved,
}

// Reverse search includes overlapping occurrences, e.g. "aaa" in "aaaa".
fn unique_start(text: &str, evidence: &str) -> Option<usize> {
    let start = text.find(evidence)?;
    (text.rfind(evidence) == Some(start)).then_some(start)
}

fn projection(anchor: &QuoteAnchor, text: &str) -> Option<usize> {
    if !anchor.unique_context() {
        return None;
    }
    let (prefix, suffix) = anchor.context();
    let quote = anchor.quote();
    if prefix.is_empty() && suffix.is_empty() {
        return (text == quote).then_some(0);
    }
    let evidence = [prefix, quote, suffix].concat();
    if let Some(left) = unique_start(text, &evidence) {
        let candidate = left + prefix.len();
        return anchor
            .retains_repeat_extent(text, candidate)
            .then_some(candidate);
    }
    // When surrounding material changed, require a unique original AND target quote
    // and substantial unchanged evidence on at least one side.
    if !anchor.unique_quote() {
        return None;
    }
    let left = unique_start(text, quote)?;
    let left_matches = prefix.chars().count() >= 12 && text[..left].ends_with(prefix);
    let right_matches =
        suffix.chars().count() >= 12 && text[left + quote.len()..].starts_with(suffix);
    (left_matches || right_matches).then_some(left)
}

/// Resolves a retained annotation without rewriting its original context or note.
#[must_use]
pub fn resolve_anchor(anchor: &QuoteAnchor, revision: &ReaderRevision) -> AnchorResolution {
    if revision.identity() == anchor.position().revision {
        return AnchorResolution::Exact(anchor.position().range);
    }
    let text = revision.text();
    let Some(left) = projection(anchor, text) else {
        return AnchorResolution::Unresolved;
    };
    let offset = text[..left].chars().count() as u64;
    let start = ScalarOffset::new(offset);
    let end = ScalarOffset::new(offset + anchor.quote().chars().count() as u64);
    ScalarRange::new(start, end).map_or(AnchorResolution::Unresolved, AnchorResolution::Projected)
}
