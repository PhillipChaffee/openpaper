//! A multilingual search contract for rebuildable local indexes.

use openpaper_core::ids::{AnnotationId, ItemId, RevisionId, ScalarRange};
use serde::{Deserialize, Serialize};

#[cfg(not(target_arch = "wasm32"))]
pub mod native;
mod query;
pub mod tokenize;
pub use query::{Cursor, LibraryQuery, Query};
use tokenize::tokens;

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

/// Size-validated searchable fields of one item.
#[derive(Debug)]
pub struct Indexed<'a> {
    document: &'a Document,
}

/// Validates the supplied revision for streaming tokenization.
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
    Ok(Indexed { document })
}

impl Indexed<'_> {
    fn fields(&self) -> impl Iterator<Item = (Field, Option<AnnotationId>, &str)> {
        let doc = self.document;
        [
            (Field::Title, None, doc.title.as_str()),
            (Field::Body, None, doc.body.as_str()),
        ]
        .into_iter()
        .chain(
            doc.notes
                .iter()
                .map(|note| (Field::Note, Some(note.annotation), note.text.as_str())),
        )
    }

    /// Distinct normalized keys for candidate lookup. Repeated words occupy one entry.
    #[must_use]
    pub fn terms(&self) -> std::collections::BTreeSet<String> {
        let mut keys = std::collections::BTreeSet::new();
        for (_, _, text) in self.fields() {
            for word in tokens(text) {
                keys.insert(word.term);
            }
        }
        keys
    }

    fn occurrences<'a>(
        &'a self,
        scope: Field,
        phrase: &'a [String],
    ) -> impl Iterator<Item = Occurrence> + 'a {
        self.fields()
            .filter(move |(field, _, _)| scope == Field::Any || *field == scope)
            .flat_map(move |(field, annotation, text)| {
                phrase_occurrences(field, annotation, text, phrase)
            })
    }
}

fn phrase_occurrences<'a>(
    field: Field,
    annotation: Option<AnnotationId>,
    text: &'a str,
    phrase: &'a [String],
) -> impl Iterator<Item = Occurrence> + 'a {
    use openpaper_core::ids::ScalarOffset;
    let mut window = std::collections::VecDeque::with_capacity(phrase.len());
    tokens(text).filter_map(move |word| {
        if window.len() == phrase.len() {
            window.pop_front();
        }
        let end = word.end;
        window.push_back(word);
        if !window.iter().map(|word| &word.term).eq(phrase) {
            return None;
        }
        let start = window.front()?.start;
        Some(Occurrence {
            field,
            annotation,
            range: ScalarRange::new(ScalarOffset::new(start), ScalarOffset::new(end))?,
        })
    })
}

/// Find every occurrence of one literal phrase in a single text field.
///
/// Matching uses adjacent normalized word tokens, including overlapping occurrences.
/// Ranges are ordered and measured in the original Unicode scalar sequence.
/// The caller bounds the text size before scanning.
///
/// # Errors
/// Rejects phrases longer than 1024 UTF-8 bytes or outside the range of 1 to 32 tokens.
pub fn literal_phrase_ranges(text: &str, raw: &str) -> Result<Vec<ScalarRange>, SearchError> {
    if raw.len() > 1024 {
        return Err(SearchError("phrase exceeds query length"));
    }
    let phrase: Vec<_> = tokens(raw).map(|word| word.term).take(33).collect();
    if phrase.is_empty() || phrase.len() > 32 {
        return Err(SearchError("expected 1 to 32 phrase tokens"));
    }
    Ok(phrase_occurrences(Field::Body, None, text, &phrase)
        .map(|hit| hit.range)
        .collect())
}

/// Check a parsed query against confirmed title and body text with no revision or annotation
/// coordinates.
///
/// Archive restrictions cannot be evaluated by this plaintext view.
/// The caller bounds the title and body size before scanning.
#[must_use]
pub fn matches_plaintext(title: &str, body: &str, query: &Query) -> bool {
    if query.archived.is_some() {
        return false;
    }
    let fields = [(Field::Title, title), (Field::Body, body)];
    let available = || {
        fields
            .into_iter()
            .filter(|(field, _)| query.field == Field::Any || *field == query.field)
    };
    let mut remaining: std::collections::BTreeSet<_> = query
        .groups
        .iter()
        .filter_map(|group| match group.as_slice() {
            [word] => Some(word.as_str()),
            _ => None,
        })
        .collect();
    if !remaining.is_empty() {
        for word in available().flat_map(|(_, text)| tokens(text)) {
            remaining.remove(word.term.as_str());
            if remaining.is_empty() {
                break;
            }
        }
    }
    remaining.is_empty()
        && query
            .groups
            .iter()
            .filter(|phrase| phrase.len() > 1)
            .all(|phrase| {
                available().any(|(field, text)| {
                    phrase_occurrences(field, None, text, phrase)
                        .next()
                        .is_some()
                })
            })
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
