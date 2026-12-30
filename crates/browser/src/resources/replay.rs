//! Replay immutable article captures and intervening library organization in feed order.
use super::{ARTICLE_LIMIT, ConfirmedSummary, plaintext};
use crate::error_text;
use openpaper_core::{
    ids::{FolderId, ItemId, PayloadHash},
    library::{LibraryCommand, Lifecycle},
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
}

pub(super) fn articles(events: &[ResourceEvent], complete: bool) -> Result<Articles, String> {
    let mut result = Articles::default();
    let mut indices = HashMap::new();
    let mut operations = HashSet::new();
    let mut folders = HashSet::new();
    let mut events = events.iter();
    while let Some(event) = events.next() {
        let typed = if let ResourceChange::Typed { record } = &event.change {
            apply_outcome(record, &indices, &mut folders, &mut result)?;
            record
        } else {
            let (body, summary) = plaintext(&event.change)?;
            let item = summary.id;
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
    folders: &mut HashSet<FolderId>,
    result: &mut Articles,
) -> Result<(), String> {
    if !record.versions.as_ref().is_empty() {
        return Err("Unexpected field revisions".into());
    }
    match (&record.effect, &record.outcome.result) {
        // The service omits the command for these terminal outcomes; they advance
        // typed position without changing confirmed article or folder metadata.
        (
            None,
            TerminalResult::NoOp
            | TerminalResult::PermanentRejection(Rejection::InvalidState | Rejection::Deleted),
        ) => Ok(()),
        (Some(LibraryCommand::SetLifecycle { items, lifecycle }), TerminalResult::Accepted) => {
            let value = match lifecycle {
                Lifecycle::Inbox => "Inbox",
                Lifecycle::Archived => "Archived",
                Lifecycle::Trashed => "Trashed",
            };
            edit_targets(items, indices, &mut result.summaries, |summary| {
                let changed = summary.lifecycle != value;
                value.clone_into(&mut summary.lifecycle);
                changed
            })
        }
        (Some(LibraryCommand::CreateFolder { folder }), TerminalResult::Accepted) => {
            if !folders.insert(*folder) {
                return Err("Accepted folder already exists".into());
            }
            result.folders.push(folder.to_string());
            Ok(())
        }
        (Some(LibraryCommand::Move { items, folder }), TerminalResult::Accepted) => {
            if folder.is_some_and(|id| !folders.contains(&id)) {
                return Err("Unknown destination folder".into());
            }
            let value = folder.map(|id| id.to_string());
            edit_targets(items, indices, &mut result.summaries, |summary| {
                let changed = summary.folder != value;
                summary.folder.clone_from(&value);
                changed
            })
        }
        _ => Err("Unsupported article change".into()),
    }
}

fn edit_targets(
    items: &[ItemId],
    indices: &HashMap<ItemId, usize>,
    summaries: &mut [ConfirmedSummary],
    mut edit: impl FnMut(&mut ConfirmedSummary) -> bool,
) -> Result<(), String> {
    let mut changed = false;
    for item in items {
        let index = indices.get(item).ok_or("Unknown article edit target")?;
        changed |= edit(&mut summaries[*index]);
    }
    if !changed {
        return Err("Accepted article edit has no effect".into());
    }
    Ok(())
}
