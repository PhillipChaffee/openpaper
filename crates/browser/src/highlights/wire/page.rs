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

#[derive(Default)]
struct Seen {
    ids: HashSet<AnnotationId>,
    spans: HashSet<(u32, u32)>,
    bytes: usize,
}

impl Seen {
    fn add(&mut self, annotation: Annotation<'_>) -> Checked<()> {
        if !self.ids.insert(annotation.id) {
            return Err(INVALID);
        }
        if let Some(live) = annotation.live {
            self.bytes += live.bytes;
            if !self.spans.insert(live.span)
                || self.spans.len() > MAX_RECORDS
                || self.bytes > MAX_TOTAL_BYTES
            {
                return Err(INVALID);
            }
        }
        Ok(())
    }
}

pub(super) fn verify(value: &Value, after: u32, text: &SelectionIndex<'_>) -> Checked<()> {
    exact(value, 8)?;
    let entries = value["entries"].as_array().ok_or(INVALID)?;
    let more = value["more"].as_bool().ok_or(INVALID)?;
    if input::number(&value["after"])? != after
        || entries.len() > PAGE_LIMIT
        || (more && entries.is_empty())
    {
        return Err(INVALID);
    }
    let mut previous = after;
    let mut seen = Seen::default();
    for entry in entries {
        let (annotation, revision) = Annotation::entry(entry, text)?;
        if revision <= previous {
            return Err(INVALID);
        }
        seen.add(annotation)?;
        previous = revision;
    }
    if more && previous == u32::MAX {
        return Err(INVALID);
    }
    Ok(())
}
