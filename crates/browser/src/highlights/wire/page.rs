//! Independent consistency checks for a single change page.
use super::super::input;
use super::{Checked, INVALID, entry::Annotation, exact};
use openpaper_core::{
    highlight::{MAX_RECORDS, MAX_TOTAL_BYTES, SelectionIndex},
    ids::AnnotationId,
};
use serde_json::Value;
use std::collections::HashSet;

const PAGE_LIMIT: usize = 64;

#[derive(Clone, Copy)]
pub(in crate::highlights) struct EntryFacts {
    pub(in crate::highlights) id: AnnotationId,
    pub(in crate::highlights) revision: u32,
    pub(in crate::highlights) span: Option<(u32, u32)>,
    bytes: usize,
}

#[derive(Default)]
struct Seen {
    ids: HashSet<AnnotationId>,
    spans: HashSet<(u32, u32)>,
    bytes: usize,
}

impl Seen {
    fn add(&mut self, entry: EntryFacts) -> Checked<()> {
        if !self.ids.insert(entry.id) {
            return Err(INVALID);
        }
        if let Some(span) = entry.span {
            self.bytes += entry.bytes;
            if !self.spans.insert(span)
                || self.spans.len() > MAX_RECORDS
                || self.bytes > MAX_TOTAL_BYTES
            {
                return Err(INVALID);
            }
        }
        Ok(())
    }
}

pub(in crate::highlights) fn check_aggregate(
    entries: impl IntoIterator<Item = EntryFacts>,
) -> Checked<()> {
    let mut seen = Seen::default();
    for entry in entries {
        seen.add(entry)?;
    }
    Ok(())
}

pub(in crate::highlights) fn check_entries(
    entries: &[Value],
    after: u32,
    text: &SelectionIndex<'_>,
) -> Checked<Vec<EntryFacts>> {
    let mut previous = after;
    let mut seen = Seen::default();
    let mut facts = Vec::with_capacity(entries.len());
    for entry in entries {
        let (annotation, revision) = Annotation::entry(entry, text)?;
        if revision <= previous {
            return Err(INVALID);
        }
        let entry = EntryFacts {
            id: annotation.id,
            revision,
            span: annotation.live.map(|live| live.span),
            bytes: annotation.live.map_or(0, |live| live.bytes),
        };
        seen.add(entry)?;
        facts.push(entry);
        previous = revision;
    }
    Ok(facts)
}

pub(super) fn verify(
    value: &Value,
    after: u32,
    text: &SelectionIndex<'_>,
) -> Checked<Vec<EntryFacts>> {
    exact(value, 8)?;
    let entries = value["entries"].as_array().ok_or(INVALID)?;
    let more = value["more"].as_bool().ok_or(INVALID)?;
    if input::number(&value["after"])? != after
        || entries.len() > PAGE_LIMIT
        || (more && entries.is_empty())
    {
        return Err(INVALID);
    }
    let facts = check_entries(entries, after, text)?;
    let previous = facts.last().map_or(after, |entry| entry.revision);
    if more && previous == u32::MAX {
        return Err(INVALID);
    }
    Ok(facts)
}
