//! Materialize list and search metadata from the same checked projection.
use super::ConfirmedSummary;
use crate::error_text;
use openpaper_core::{
    ids::{ItemId, MembershipId, TagId},
    library::{LibraryState, Lifecycle, ReadPageSize},
};
use std::fmt::Write as _;

pub(super) const EMPTY: &str = r#"{"order":[],"tags":[],"memberships":[]}"#;

pub(super) fn project(
    state: &LibraryState,
    tags: &[TagId],
    summaries: &mut [ConfirmedSummary],
) -> Result<String, String> {
    let order = serde_json::to_string(state.order()).map_err(error_text)?;
    let tags = serde_json::to_string(tags).map_err(error_text)?;
    let mut output = format!(r#"{{"order":{order},"tags":{tags},"memberships":["#);
    let mut separator = "";
    for summary in summaries {
        let item = summary.id;
        let lifecycle = match state.lifecycle(item).ok_or("Missing confirmed article")? {
            Lifecycle::Inbox => "Inbox",
            Lifecycle::Archived => "Archived",
            Lifecycle::Trashed => "Trashed",
        };
        lifecycle.clone_into(&mut summary.lifecycle);
        summary.folder = state.folder(item).map(|folder| folder.to_string());

        // Collect one item's sorted pairs before grouping so a tag spanning
        // several read pages still has one complete observed set.
        let pairs = live_additions(state, item)?;
        for group in pairs.chunk_by(|a, b| a.0 == b.0) {
            let tag = group[0].0;
            let observed: Vec<_> = group.iter().map(|&(_, id)| id).collect();
            let observed = serde_json::to_string(&observed).map_err(error_text)?;
            // Both identifiers have canonical scoped UUID spelling.
            write!(
                output,
                r#"{separator}{{"item":"{item}","tag":"{tag}","observed":{observed}}}"#
            )
            .map_err(error_text)?;
            separator = ",";
        }
    }
    output.push_str("]}");
    Ok(output)
}

fn live_additions(
    state: &LibraryState,
    item: ItemId,
) -> Result<Vec<(TagId, MembershipId)>, String> {
    let size = ReadPageSize::new(ReadPageSize::MAX).ok_or("Invalid membership page size")?;
    let mut pairs = Vec::new();
    loop {
        let page = state
            .membership_page(item, pairs.last().copied(), size)
            .ok_or("Missing confirmed article")?;
        let complete = page.len() < ReadPageSize::MAX;
        pairs.extend(page);
        if complete {
            return Ok(pairs);
        }
    }
}
