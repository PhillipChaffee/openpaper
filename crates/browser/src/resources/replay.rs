//! Replay immutable article captures and intervening lifecycle outcomes in feed order.
use super::{ARTICLE_LIMIT, ResourceSummary, plaintext};
use crate::error_text;
use openpaper_core::{
    ids::{ItemId, PayloadHash},
    library::{LibraryCommand, Lifecycle},
    resource_feed::{ResourceChange, ResourceEvent},
    wire::{ChangeRecord, Rejection, TerminalResult},
};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(super) struct Articles {
    pub(super) changes: Vec<ChangeRecord>,
    pub(super) summaries: Vec<ResourceSummary>,
    pub(super) text: HashMap<ItemId, String>,
}

pub(super) fn articles(events: &[ResourceEvent], complete: bool) -> Result<Articles, String> {
    let mut result = Articles::default();
    let mut indices = HashMap::new();
    let mut operations = HashSet::new();
    let mut events = events.iter();
    while let Some(event) = events.next() {
        let typed = if let ResourceChange::Typed { record } = &event.change {
            apply_outcome(record, &indices, &mut result.summaries)?;
            record
        } else {
            let (item, body, summary) = plaintext(&event.change)?;
            if indices.len() == ARTICLE_LIMIT || indices.contains_key(&item) {
                return Err("Excess or duplicate article".into());
            }
            let Some(record) = capture_add(events.next(), item, complete)? else {
                break;
            };
            indices.insert(item, result.summaries.len());
            result.summaries.push(summary);
            result.text.insert(item, body.to_owned());
            record
        };
        if typed.position.get() as usize != result.changes.len() + 1
            || !operations.insert(typed.outcome.operation)
        {
            return Err("Invalid typed position or repeated operation".into());
        }
        if let Some(command) = &typed.effect
            && typed.outcome.payload_hash
                != PayloadHash::of(&serde_json::to_vec(command).map_err(error_text)?)
        {
            return Err("Typed effect hash mismatch".into());
        }
        result.changes.push(typed.clone());
    }
    Ok(result)
}

// An incomplete page may end at the capture. Only expose its text after
// the next event verifies the matching Add.
fn capture_add(
    next: Option<&ResourceEvent>,
    item: ItemId,
    complete: bool,
) -> Result<Option<&ChangeRecord>, String> {
    let Some(next) = next else {
        if complete {
            return Err("Missing capture Add".into());
        }
        return Ok(None);
    };
    let ResourceChange::Typed { record } = &next.change else {
        return Err("Expected typed Add".into());
    };
    if record.effect != Some(LibraryCommand::Add { item }) {
        return Err("Unmatched typed Add".into());
    }
    Ok(Some(record))
}

fn apply_outcome(
    record: &ChangeRecord,
    indices: &HashMap<ItemId, usize>,
    summaries: &mut [ResourceSummary],
) -> Result<(), String> {
    if !record.versions.as_ref().is_empty() {
        return Err("Unexpected field revisions".into());
    }
    match (&record.effect, &record.outcome.result) {
        // The service omits the command for these terminal outcomes; they advance
        // typed position without changing either the article or its generation.
        (
            None,
            TerminalResult::NoOp
            | TerminalResult::PermanentRejection(Rejection::InvalidState | Rejection::Deleted),
        ) => Ok(()),
        (Some(LibraryCommand::SetLifecycle { items, lifecycle }), TerminalResult::Accepted) => {
            let value = match lifecycle {
                Lifecycle::Inbox => "Inbox",
                Lifecycle::Archived => "Archived",
                Lifecycle::Trashed => return Err("Unsupported lifecycle".into()),
            };
            let mut changed = false;
            for item in items {
                let index = indices.get(item).ok_or("Unknown lifecycle target")?;
                let summary = &mut summaries[*index];
                changed |= summary.lifecycle != value;
                value.clone_into(&mut summary.lifecycle);
            }
            if !changed {
                return Err("Accepted lifecycle has no effect".into());
            }
            Ok(())
        }
        _ => Err("Unsupported article change".into()),
    }
}
