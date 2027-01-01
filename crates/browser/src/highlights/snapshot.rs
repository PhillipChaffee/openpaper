//! Accumulate bounded, verified change pages for one immutable remote article.
use super::wire::{self, EntryFacts, INVALID};
use openpaper_core::{highlight::SelectionIndex, ids::AnnotationId};
use serde_json::{Value, json};
use std::{collections::HashMap, fmt};
use wasm_bindgen::prelude::*;

#[cfg(test)]
mod tests;

const MAX_ENTRIES: usize = 32_768;
const MAX_PAGES: usize = 2048;
const MAX_BYTES: usize = 16 * 1024 * 1024;

type Checked<T> = Result<T, &'static str>;

#[derive(PartialEq, Eq)]
enum Status {
    Pulling,
    Complete,
    Failed,
}

struct Latest {
    facts: EntryFacts,
    entry: Value,
}

/// An opaque full annotation pull pinned to one verified article and remote destination.
#[wasm_bindgen]
pub struct ArticleAnnotationPull {
    binding: String,
    reference: String,
    text: String,
    scope: Value,
    latest: HashMap<AnnotationId, Latest>,
    status: Status,
    after: u32,
    entries: usize,
    pages: usize,
    bytes: usize,
}

impl fmt::Debug for ArticleAnnotationPull {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ArticleAnnotationPull")
            .finish_non_exhaustive()
    }
}

/// Begin a full annotation pull with an initial `after` cursor of zero.
///
/// The replica binding and article reference select the exact remote destination,
/// epoch, item, generation and digest. The supplied UTF-8 text must match the
/// reference digest. All inputs are pinned for the lifetime of this pull.
///
/// # Errors
/// Rejects malformed or oversized scope inputs and empty, oversized or mismatched text.
#[wasm_bindgen]
pub fn prepare_annotation_pull(
    binding_json: &str,
    reference_json: &str,
    text: &str,
) -> Result<ArticleAnnotationPull, String> {
    let scope = wire::scope(binding_json, reference_json, text).map_err(|_| INVALID)?;
    Ok(ArticleAnnotationPull {
        binding: binding_json.to_owned(),
        reference: reference_json.to_owned(),
        text: text.to_owned(),
        scope,
        latest: HashMap::new(),
        status: Status::Pulling,
        after: 0,
        entries: 0,
        pages: 0,
        bytes: 0,
    })
}

#[wasm_bindgen]
impl ArticleAnnotationPull {
    /// The last accepted `/changes` revision, or zero before the first entry.
    #[must_use]
    #[allow(
        clippy::missing_const_for_fn,
        reason = "wasm-bindgen requires non-const functions"
    )]
    pub fn after(&self) -> u32 {
        self.after
    }

    /// Whether a terminal page and the combined live capacity have been validated.
    #[must_use]
    pub fn complete(&self) -> bool {
        self.status == Status::Complete
    }

    /// Accept one independently verified `/changes` page for the current cursor.
    ///
    /// Checks the page again against the pinned scope, scalar text and all wire
    /// limits. The latest entry for an ID replaces its earlier revision. A live
    /// span cannot move, and a tombstone is final. A terminal page also checks
    /// all remaining live spans and their combined UTF-8 bytes.
    ///
    /// # Errors
    /// Rejects invalid pages, appended pages after completion, or more than 32,768
    /// cumulative entries, 2048 pages, or 16 MiB of input JSON. Any error permanently
    /// invalidates the pull, including a previously accepted terminal page.
    pub fn append(&mut self, page_json: &str) -> Result<(), String> {
        if self.append_page(page_json).is_err() {
            self.status = Status::Failed;
            self.latest.clear();
            return Err(INVALID.into());
        }
        Ok(())
    }

    /// Consume a completed pull and return its compact version 1 snapshot JSON.
    ///
    /// The object contains `scope` and the latest `entries` in increasing unique
    /// revision order. Live entries carry scalar coordinates and notes, and all
    /// tombstones are retained. No article excerpts are included.
    ///
    /// # Errors
    /// Rejects interrupted, invalid or incomplete pulls and an invalid final snapshot.
    pub fn finish(self) -> Result<String, String> {
        if !self.complete() {
            return Err(INVALID.into());
        }
        let mut latest: Vec<_> = self.latest.into_values().collect();
        latest.sort_unstable_by_key(|row| row.facts.revision);
        let mut snapshot = json!({"version":1,"scope":self.scope});
        snapshot["entries"] = Value::Array(latest.into_iter().map(|row| row.entry).collect());
        let snapshot_json = snapshot.to_string();
        drop(snapshot);
        restore(&self.binding, &self.reference, &self.text, &snapshot_json).map_err(|_| INVALID)?;
        Ok(snapshot_json)
    }
}

impl ArticleAnnotationPull {
    fn append_page(&mut self, raw: &str) -> Checked<()> {
        if self.status != Status::Pulling
            || self.pages == MAX_PAGES
            || raw.len() > MAX_BYTES - self.bytes
        {
            return Err(INVALID);
        }
        // The index borrows the pinned body for this page; the pull owns the body.
        let index = SelectionIndex::new(&self.text);
        let (mut value, facts) =
            wire::checked_page(&self.scope, self.after, raw.as_bytes(), &index)?;
        if facts.len() > MAX_ENTRIES - self.entries {
            return Err(INVALID);
        }
        let after = facts.last().map_or(self.after, |row| row.revision);
        let count = facts.len();
        let Value::Array(rows) = std::mem::take(&mut value["entries"]) else {
            return Err(INVALID);
        };
        for (entry, facts) in rows.into_iter().zip(facts) {
            if self.latest.get(&facts.id).is_some_and(|prior| {
                prior.facts.span.is_none()
                    || (facts.span.is_some() && prior.facts.span != facts.span)
            }) {
                return Err(INVALID);
            }
            self.latest.insert(facts.id, Latest { facts, entry });
        }
        if value["more"].as_bool() == Some(false) {
            wire::check_aggregate(self.latest.values().map(|row| row.facts))?;
            self.status = Status::Complete;
        }
        self.after = after;
        self.entries += count;
        self.pages += 1;
        self.bytes += raw.len();
        Ok(())
    }
}

pub(super) fn restore(
    binding_json: &str,
    reference_json: &str,
    text: &str,
    snapshot_json: &str,
) -> Checked<Vec<Value>> {
    let scope = wire::scope(binding_json, reference_json, text)?;
    let mut value = wire::object(snapshot_json.as_bytes(), MAX_BYTES)?;
    wire::exact(&value, 3)?;
    if value["version"].as_u64() != Some(1) || value["scope"] != scope {
        return Err(INVALID);
    }
    let Value::Array(entries) = std::mem::take(&mut value["entries"]) else {
        return Err(INVALID);
    };
    if entries.len() > MAX_ENTRIES {
        return Err(INVALID);
    }
    wire::check_entries(&entries, 0, &SelectionIndex::new(text))?;
    Ok(entries)
}
