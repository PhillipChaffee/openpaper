//! Replay immutable article captures and intervening library organization in feed order.
use super::{ARTICLE_LIMIT, ConfirmedSummary, plaintext};
use crate::error_text;
use openpaper_core::{
    ids::{ItemId, PayloadHash, TagId},
    library::LibraryCommand,
    resource_feed::{ResourceChange, ResourceEvent},
    wire::{ChangeRecord, Rejection, TerminalResult},
};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(super) struct Articles {
    pub(super) changes: Vec<ChangeRecord>,
    pub(super) summaries: Vec<ConfirmedSummary>,
    pub(super) text: HashMap<ItemId, String>,
    pub(super) folders: Vec<String>,
    pub(super) tags: Vec<TagId>,
}

pub(super) fn articles(events: &[ResourceEvent], complete: bool) -> Result<Articles, String> {
    let mut result = Articles::default();
    let mut operations = HashSet::new();
    let mut events = events.iter();
    while let Some(event) = events.next() {
        let typed = if let ResourceChange::Typed { record } = &event.change {
            check_edit(record, &mut result)?;
            record
        } else {
            let (body, summary) = plaintext(&event.change)?;
            let item = summary.id;
            if result.text.len() == ARTICLE_LIMIT || result.text.contains_key(&item) {
                return Err("Excess or duplicate article".into());
            }
            let Some(record) = capture_add(events.next(), item, complete)? else {
                break;
            };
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

// Only the feed knows creation order. The confirmed projection checks every
// effect in sequence and supplies all mutable article fields after the batch.
fn check_edit(record: &ChangeRecord, result: &mut Articles) -> Result<(), String> {
    if !record.versions.as_ref().is_empty() {
        return Err("Unexpected field revisions".into());
    }
    match (&record.effect, &record.outcome.result) {
        (
            None,
            TerminalResult::NoOp
            | TerminalResult::PermanentRejection(Rejection::InvalidState | Rejection::Deleted),
        ) => {}
        (Some(command), TerminalResult::Accepted) => match command {
            LibraryCommand::Add { .. } => return Err("Missing capture Put".into()),
            LibraryCommand::CreateFolder { folder } => result.folders.push(folder.to_string()),
            LibraryCommand::CreateTag { tag } => result.tags.push(*tag),
            LibraryCommand::Move { .. }
            | LibraryCommand::SetLifecycle { .. }
            | LibraryCommand::AddTag { .. }
            | LibraryCommand::RemoveTag { .. }
            | LibraryCommand::Reorder { .. } => {}
        },
        _ => return Err("Unsupported article change".into()),
    }
    Ok(())
}
