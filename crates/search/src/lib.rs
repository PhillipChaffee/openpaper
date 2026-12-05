//! A multilingual search contract for rebuildable local indexes.

use openpaper_core::ids::{AnnotationId, ItemId, RevisionId, ScalarRange};
use serde::{Deserialize, Serialize};

#[cfg(not(target_arch = "wasm32"))]
pub mod native;
mod query;
pub mod tokenize;
pub use query::{Cursor, Query};
use tokenize::{Token, tokens};

/// The searchable fields of one immutable reader revision.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Document {
    /// Stable item identity.
    pub item: ItemId,
    /// Revision against which body scalar ranges are measured.
    pub revision: RevisionId,
    /// Item title.
    pub title: String,
    /// Canonical text of the revision.
    pub body: String,
    /// Each note has an independent coordinate space.
    pub notes: Vec<Note>,
    /// Archive membership at the indexed checkpoint.
    pub archived: bool,
}

/// Text and identity of an indexed annotation.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Note {
    /// Persistent annotation identity.
    pub annotation: AnnotationId,
    /// Note text, with offsets independent of the reader body.
    pub text: String,
}

/// Field restriction on a query.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Field {
    /// Search all available fields.
    Any,
    /// Search item titles.
    Title,
    /// Search canonical document text.
    Body,
    /// Search user notes.
    Note,
}

/// Coordinates of a match in one original field.
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Occurrence {
    /// Source field.
    pub field: Field,
    /// Present for a note match.
    pub annotation: Option<AnnotationId>,
    /// Half-open offsets in the field's original Unicode scalar sequence.
    pub range: ScalarRange,
}

/// One matching item and the revision used to calculate its matches.
#[derive(Debug, Serialize, Deserialize)]
pub struct Hit {
    /// Stable item identity.
    pub item: ItemId,
    /// Indexed reader revision.
    pub revision: RevisionId,
    /// Bounded selection of matching passages.
    pub ranges: Vec<Occurrence>,
    /// More passages exist in this item.
    pub truncated: bool,
}

/// An index input or query exceeds the supported contract.
#[derive(Debug, PartialEq, Eq)]
pub struct SearchError(&'static str);

impl std::fmt::Display for SearchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for SearchError {}

/// Tokenized fields for one item.
#[derive(Debug)]
pub struct Indexed<'a> {
    document: &'a Document,
    fields: Vec<(Field, Option<AnnotationId>, Vec<Token>)>,
}

/// Tokenizes the supplied revision, retaining its scalar coordinates.
///
/// # Errors
/// Rejects revisions above the index resource budget.
pub fn compile(document: &Document) -> Result<Indexed<'_>, SearchError> {
    const MAX_BYTES: usize = 8 * 1024 * 1024;
    if document.notes.len() > 4096
        || document
            .notes
            .iter()
            .map(|n| n.text.len())
            .chain([document.title.len(), document.body.len()])
            .fold(0usize, usize::saturating_add)
            > MAX_BYTES
    {
        return Err(SearchError("revision exceeds index budget"));
    }
    let sources = [
        (Field::Title, None, &document.title),
        (Field::Body, None, &document.body),
    ];
    let mut fields = Vec::new();
    let mut remaining = 65_536;
    for (field, annotation, text) in sources.into_iter().chain(
        document
            .notes
            .iter()
            .map(|note| (Field::Note, Some(note.annotation), &note.text)),
    ) {
        let words: Vec<_> = tokens(text).take(remaining + 1).collect();
        remaining = remaining
            .checked_sub(words.len())
            .ok_or(SearchError("revision exceeds token budget"))?;
        fields.push((field, annotation, words));
    }
    Ok(Indexed { document, fields })
}

impl Indexed<'_> {
    /// Distinct normalized keys for candidate lookup.
    #[must_use]
    pub fn terms(&self) -> std::collections::BTreeSet<&str> {
        self.fields
            .iter()
            .flat_map(|(_, _, words)| words.iter().map(|word| word.term.as_str()))
            .collect()
    }

    fn occurrences<'a>(
        &'a self,
        scope: Field,
        phrase: &'a [String],
    ) -> impl Iterator<Item = Occurrence> + 'a {
        use openpaper_core::ids::ScalarOffset;
        self.fields
            .iter()
            .filter(move |(field, _, _)| scope == Field::Any || *field == scope)
            .flat_map(move |(field, annotation, words)| {
                words
                    .windows(phrase.len())
                    .filter(move |window| window.iter().map(|word| &word.term).eq(phrase))
                    .filter_map(move |window| {
                        let range = ScalarRange::new(
                            ScalarOffset::new(window.first()?.start),
                            ScalarOffset::new(window.last()?.end),
                        )?;
                        Some(Occurrence {
                            field: *field,
                            annotation: *annotation,
                            range,
                        })
                    })
            })
    }
}

/// Evaluates the complete query and returns source-linked ranges.
#[must_use]
pub fn matches(record: &Indexed<'_>, query: &Query) -> Option<Hit> {
    if query
        .archived
        .is_some_and(|value| record.document.archived != value)
    {
        return None;
    }
    let mut ranges = Vec::new();
    let mut truncated = false;
    for phrase in &query.groups {
        let mut hits = record.occurrences(query.field, phrase).peekable();
        hits.peek()?;
        ranges.extend(hits.by_ref().take(64 - ranges.len()));
        truncated |= hits.next().is_some();
    }
    Some(Hit {
        item: record.document.item,
        revision: record.document.revision,
        ranges,
        truncated,
    })
}

#[cfg(target_arch = "wasm32")]
pub mod browser;
