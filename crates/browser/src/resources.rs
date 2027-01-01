//! Verified V2 plaintext captures and confirmed library organization. Replay the
//! bounded prefix on restore so only checked events supply visible reader state.
mod archive;
mod mutation;
mod order;
mod organization;
mod replay;
mod tags;
pub use archive::{
    prepare_article_request, reserve_article_edit, validate_article_choice,
    validate_article_group_outcome, validate_article_outcome, verify_article_retry,
};
pub use order::{
    move_visible_order, reserve_order_edit, validate_order_choice, validate_order_outcome,
    verify_order_retry,
};
pub use tags::{reserve_tag_edit, validate_tag_choice, validate_tag_outcome, verify_tag_retry};

use crate::{CAPTURE_BODY_LIMIT, error_text};
use openpaper_core::{
    ids::{ItemId, LibraryId},
    library::ConfirmedProjection,
    policy::{BoundedText, SchemaVersion},
    resource_feed::{ResourceChange, ResourceEvent, ResourcePageV2},
    wire::{ChangeBatch, ChangeBatchV1, ReplicaBinding, WireMessage},
};
use openpaper_search::LibraryQuery;
use sha2::{Digest as _, Sha256};
use std::collections::HashMap;
use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;
use wasm_bindgen::prelude::*;

const IMAGE_LIMIT: usize = 4 * WireMessage::MAX_BYTES;
const PAGE_LIMIT: usize = 256;
const ARTICLE_LIMIT: usize = 256;
const POLL_LIMIT: usize = 64;
const EXCERPT_GRAPHEME_LIMIT: usize = 160;
const EXCERPT_BYTE_LIMIT: usize = 768;
const EXCERPT_WORD_TAIL_LIMIT: usize = 24;
// Matches the typed change-batch bound; edits do not consume article slots.
const HISTORY_LIMIT: usize = 4096;

/// Display metadata of a confirmed plaintext item with a bounded excerpt.
#[wasm_bindgen(getter_with_clone)]
#[derive(Debug, Clone)]
pub struct ResourceSummary {
    /// Receiver-assigned item identifier.
    pub id: String,
    /// Captured title, if supplied as bounded text.
    pub title: Option<String>,
    /// Observed URL as supplied within its text limit, without navigation or normalization.
    pub url: Option<String>,
    /// Confirmed lifecycle in the wire vocabulary: "Inbox", "Archived" or "Trashed".
    pub lifecycle: String,
    /// Current confirmed folder identity, absent for an item at the library root.
    #[wasm_bindgen(readonly)]
    pub folder: Option<String>,
    /// Lifetime of this item from the verified immutable plaintext Put.
    pub generation: u32,
    /// Number of Unicode words in the exact confirmed article plaintext.
    #[wasm_bindgen(readonly)]
    pub word_count: u32,
    /// Bounded literal plaintext preview, absent for blank body content.
    #[wasm_bindgen(readonly)]
    pub excerpt: Option<String>,
}

// Keep replay metadata independent of on-demand plaintext display fields.
#[derive(Debug)]
struct ConfirmedSummary {
    id: ItemId,
    title: Option<String>,
    url: Option<String>,
    lifecycle: String,
    folder: Option<String>,
    generation: u32,
}

impl ConfirmedSummary {
    fn with_plaintext_metadata(&self, body: &str) -> ResourceSummary {
        ResourceSummary {
            id: self.id.to_string(),
            title: self.title.clone(),
            url: self.url.clone(),
            lifecycle: self.lifecycle.clone(),
            folder: self.folder.clone(),
            generation: self.generation,
            // The capture byte bound also bounds the number of nonempty words.
            word_count: body.unicode_word_indices().map(|_| 1).sum(),
            excerpt: article_excerpt(body, self.title.as_deref()),
        }
    }
}

fn without_title_line<'a>(body: &'a str, title: Option<&str>) -> &'a str {
    if let Some(title) = title.filter(|title| article_title_present(title))
        && let Some((line, rest)) = body
            .trim_start_matches(|character: char| {
                character.is_whitespace() || character == '\u{feff}'
            })
            .split_once([
                '\r', '\n', '\u{b}', '\u{c}', '\u{85}', '\u{2028}', '\u{2029}',
            ])
        && trim_title(line)
            .split_whitespace()
            .eq(trim_title(title).split_whitespace())
    {
        return rest;
    }
    body
}

fn article_excerpt(body: &str, title: Option<&str>) -> Option<String> {
    let mut excerpt = String::new();
    let mut count = 0;
    let mut separated = false;
    for grapheme in without_title_line(body, title).graphemes(true) {
        if grapheme.chars().all(char::is_whitespace) {
            if count > 0 {
                separated = true;
            }
            continue;
        }
        let space = usize::from(separated);
        if count + space + 1 > EXCERPT_GRAPHEME_LIMIT
            || excerpt.len() + space + grapheme.len() > EXCERPT_BYTE_LIMIT
        {
            return Some(truncated_excerpt(excerpt, count, separated));
        }
        if separated {
            excerpt.push(' ');
        }
        excerpt.push_str(grapheme);
        count += space + 1;
        separated = false;
    }
    (!excerpt.is_empty()).then_some(excerpt)
}

fn truncated_excerpt(mut excerpt: String, mut count: usize, mut at_word_end: bool) -> String {
    // Reserve space for the ellipsis only after observing more nonblank content.
    while count >= EXCERPT_GRAPHEME_LIMIT || excerpt.len() + '…'.len_utf8() > EXCERPT_BYTE_LIMIT {
        let Some((index, grapheme)) = excerpt.grapheme_indices(true).next_back() else {
            break;
        };
        at_word_end = grapheme == " ";
        excerpt.truncate(index);
        count -= 1;
    }
    // If truncation lands inside a word, look for a nearby preceding boundary.
    if !at_word_end
        && let Some((index, _)) = excerpt
            .grapheme_indices(true)
            .rev()
            .take(EXCERPT_WORD_TAIL_LIMIT)
            .find(|(_, grapheme)| *grapheme == " ")
    {
        excerpt.truncate(index);
    }
    excerpt.push('…');
    excerpt
}

fn trim_title(title: &str) -> &str {
    title.trim_matches(|character: char| character.is_whitespace() || character == '\u{feff}')
}

/// Determine whether a captured title is nonblank.
///
/// Unicode whitespace and the byte order mark are ignored at both ends.
#[wasm_bindgen]
#[must_use]
pub fn article_title_present(title: &str) -> bool {
    !trim_title(title).is_empty()
}

/// Return the literal captured title or the shared untitled display label.
#[wasm_bindgen]
#[must_use]
pub fn article_display_title(title: &str) -> String {
    if article_title_present(title) {
        title.into()
    } else {
        "Untitled article".into()
    }
}

/// Return confirmed-title indices in ascending Unicode scalar order.
///
/// Uses the same trimming policy as [`article_title_present`], then lowercases
/// and canonically normalizes titles to NFC. Blank titles sort last and equal
/// keys keep their original confirmed feed order.
#[wasm_bindgen]
#[must_use]
pub fn article_title_order(titles: Vec<String>) -> Vec<u32> {
    let mut entries: Vec<_> = titles
        .into_iter()
        .zip(0..)
        .map(|(title, ordinal)| {
            let key: String = trim_title(&title)
                .chars()
                .flat_map(char::to_lowercase)
                .nfc()
                .collect();
            (key.is_empty(), key, ordinal)
        })
        .collect();
    entries.sort_unstable();
    entries.into_iter().map(|(_, _, ordinal)| ordinal).collect()
}

/// Result of one verified plaintext search snapshot.
#[wasm_bindgen(getter_with_clone)]
#[derive(Debug)]
pub struct ResourceSearch {
    /// Confirmed item identities matched in feed order.
    pub matches: Vec<String>,
    /// All confirmed metadata from the same checkpoint as the matches.
    pub summaries: Vec<ResourceSummary>,
    /// Confirmed folder identities in creation order, including empty folders.
    #[wasm_bindgen(readonly)]
    pub folders: Vec<String>,
    /// Confirmed JSON with manual `order`, creation-ordered `tags` and live
    /// `memberships` in feed order then tag ID. Each pair lists its ascending
    /// `observed` addition IDs. Empty collections are arrays.
    #[wasm_bindgen(readonly)]
    pub organization: String,
}

/// Browser checkpoint for the V2 feed. Persist the opaque image and cursor together.
#[wasm_bindgen(getter_with_clone)]
#[derive(Debug)]
pub struct PreparedResources {
    /// Serialized checkpoint, including a possible pending item body.
    pub state: Vec<u8>,
    /// Successor cursor for this exact snapshot.
    pub cursor: String,
    /// Last applied resource event, including a pending Put.
    pub position: u32,
    /// Last confirmed typed change, independent of the resource position.
    pub typed_position: u32,
    /// Inclusive outer snapshot boundary.
    pub high_water: u32,
    /// Confirmed item identities in feed order.
    pub items: Vec<String>,
    /// Confirmed folder identities in creation order, including empty folders.
    #[wasm_bindgen(readonly)]
    pub folders: Vec<String>,
    /// Confirmed JSON with manual `order`, creation-ordered `tags` and live
    /// `memberships` in feed order then tag ID. Each pair lists its ascending
    /// `observed` addition IDs. Empty collections are arrays.
    #[wasm_bindgen(readonly)]
    pub organization: String,
    poll_limit: usize,
    text: HashMap<ItemId, String>,
    summaries: Vec<ConfirmedSummary>,
}

#[wasm_bindgen]
impl PreparedResources {
    /// List confirmed metadata with plaintext word counts and excerpts in feed order.
    #[must_use]
    pub fn summaries(&self) -> Vec<ResourceSummary> {
        // Replay inserts confirmed metadata and text together.
        self.summaries
            .iter()
            .map(|summary| summary.with_plaintext_metadata(&self.text[&summary.id]))
            .collect()
    }

    /// Serialize a single confirmed article as portable UTF-8 JSON, version 1.
    /// Includes only its immutable ID, original bounded title and URL (or null),
    /// and exact plaintext. Pending or absent items return no value.
    ///
    /// # Errors
    /// Rejects a malformed item identifier or a missing confirmed summary.
    pub fn portable_article(&self, item: &str) -> Result<Option<String>, String> {
        let item = item.parse::<ItemId>().map_err(error_text)?;
        let Some(text) = self.text.get(&item) else {
            return Ok(None);
        };
        let summary = self
            .summaries
            .iter()
            .find(|summary| summary.id == item)
            .ok_or("Missing confirmed summary")?;
        serde_json::to_string(&serde_json::json!({
            "version": 1,
            "id": summary.id,
            "title": summary.title,
            "url": summary.url,
            "text": text,
        }))
        .map(Some)
        .map_err(error_text)
    }

    /// Return the immutable Put generation from this confirmed article view.
    /// Pending or absent items return no value.
    ///
    /// # Errors
    /// Rejects a malformed item identifier.
    pub fn article_generation(&self, item: &str) -> Result<Option<u32>, String> {
        let item = item.parse::<ItemId>().map_err(error_text)?;
        Ok(self
            .summaries
            .iter()
            .find(|summary| summary.id == item)
            .map(|summary| summary.generation))
    }

    /// Read exact plaintext by item ID, or no value for pending or absent items.
    ///
    /// # Errors
    /// Rejects a malformed item identifier.
    pub fn text(&self, item: &str) -> Result<Option<String>, String> {
        Ok(self
            .text
            .get(&item.parse::<ItemId>().map_err(error_text)?)
            .cloned())
    }
}

fn binding(raw: &str) -> Result<ReplicaBinding, String> {
    if raw.len() > 4096 {
        return Err("Oversized replica binding".into());
    }
    let mut scope: ReplicaBinding = serde_json::from_str(raw).map_err(error_text)?;
    scope.last_sequence = 0;
    Ok(scope)
}

fn token(value: &str) -> bool {
    !value.is_empty() && value.len() <= 512 && value.bytes().all(|b| b.is_ascii_graphic())
}

fn article_put(event: &ResourceEvent) -> bool {
    matches!(&event.change, ResourceChange::Put { kind, .. } if kind == "items")
}

fn decode(scope: &ReplicaBinding, cursor: &str, image: &[u8]) -> Result<ResourcePageV2, String> {
    if image.len() > IMAGE_LIMIT {
        return Err("Oversized checkpoint".into());
    }
    let (digest, data) = image.split_at_checked(32).ok_or("Missing checkpoint")?;
    if digest != Sha256::digest(data).as_slice() {
        return Err("Damaged checkpoint".into());
    }
    let (saved, history): (ReplicaBinding, ResourcePageV2) =
        serde_json::from_slice(data).map_err(error_text)?;
    if &saved != scope || history.cursor != cursor {
        return Err("Stale or foreign checkpoint".into());
    }
    // Replayed input is bounded by a valid-size stored prefix plus one page.
    if history
        .events
        .iter()
        .filter(|event| article_put(event))
        .nth(ARTICLE_LIMIT)
        .is_some()
    {
        return Err("Invalid stored article count".into());
    }
    Ok(history)
}

/// Reopen a V2 checkpoint against the selected replica and its independently stored cursor.
///
/// # Errors
/// Rejects stale, corrupt, oversized or unsupported checkpoints.
#[wasm_bindgen]
pub fn restore_resources(
    binding_json: &str,
    cursor: &str,
    image: &[u8],
) -> Result<PreparedResources, String> {
    let scope = binding(binding_json)?;
    let page = decode(&scope, cursor, image)?;
    project(scope, page)
}

/// Search a single verified checkpoint in feed order.
///
/// The V2 prefix bounds the scan to 256 articles and a 4 MiB image.
/// [`LibraryQuery`] matches confirmed title and body text and optionally the
/// hostname of the saved source. An invalid query returns no value. No matches
/// return an empty match list with the same checkpoint's metadata.
///
/// # Errors
/// Rejects invalid bindings and incomplete, corrupt, foreign or unsupported checkpoints.
#[wasm_bindgen]
pub fn search_resources(
    binding_json: &str,
    cursor: &str,
    image: &[u8],
    raw: &str,
) -> Result<Option<ResourceSearch>, String> {
    let Ok(query) = LibraryQuery::parse(raw) else {
        return Ok(None);
    };
    let scope = binding(binding_json)?;
    if cursor.is_empty() && image.is_empty() {
        return Ok(Some(ResourceSearch {
            matches: Vec::new(),
            summaries: Vec::new(),
            folders: Vec::new(),
            organization: organization::EMPTY.into(),
        }));
    }
    let page = decode(&scope, cursor, image)?;
    let view = project(scope, page)?;
    let mut hits = Vec::new();
    let mut summaries = Vec::with_capacity(view.summaries.len());
    for summary in &view.summaries {
        let body = view.text.get(&summary.id).ok_or("Missing confirmed text")?;
        if query.matches(
            summary.title.as_deref().unwrap_or_default(),
            body,
            summary.url.as_deref(),
        ) {
            hits.push(summary.id.to_string());
        }
        summaries.push(summary.with_plaintext_metadata(body));
    }
    Ok(Some(ResourceSearch {
        matches: hits,
        summaries,
        folders: view.folders,
        organization: view.organization,
    }))
}

/// Encode the JSON request body for POST /v2/changes without sending it.
///
/// Empty cursor and image start at the selected epoch with a null cursor.
/// Subsequent polls use the verified checkpoint cursor, including mid-pair.
/// Older servers use `limit` (2). Servers that support `bounded_limit` use
/// up to 64 events within a 1 MiB frame. The verified history and remaining
/// article slots bound each request. A full article list can still receive edits.
/// A single event that cannot fit yields HTTP 413 without skipping its cursor.
///
/// # Errors
/// Rejects malformed bindings and incomplete, stale, foreign or damaged checkpoints.
#[wasm_bindgen]
pub fn resource_poll(binding_json: &str, cursor: &str, image: &[u8]) -> Result<Vec<u8>, String> {
    let scope = binding(binding_json)?;
    let epoch = scope.epoch;
    let (continuation, limit) = if image.is_empty() && cursor.is_empty() {
        (None, POLL_LIMIT)
    } else {
        let page = decode(&scope, cursor, image)?;
        let view = project(scope, page)?;
        (Some(view.cursor), view.poll_limit)
    };
    serde_json::to_vec(&serde_json::json!({
        "epoch":epoch, "cursor":continuation, "limit":2, "bounded_limit":limit
    }))
    .map_err(error_text)
}

/// Prepare one V2 page without changing storage. Start with an empty cursor and image.
///
/// Accept at most 256 events and 1 MiB per page, retaining at most 256 Put/Add
/// pairs, an optional initial primary library Put, and a 4 MiB image. A pending
/// item Put requires a following event in this snapshot. Article and organization
/// changes share the 4096-event history bound.
///
/// # Errors
/// Rejects unsupported events, changed scope, cursor, stream or boundary, and gaps
/// in either sequence. On error keep the previous checkpoint unchanged.
#[wasm_bindgen]
pub fn prepare_resources(
    binding_json: &str,
    cursor: &str,
    image: &[u8],
    frame: &[u8],
) -> Result<PreparedResources, String> {
    let scope = binding(binding_json)?;
    if frame.len() > WireMessage::MAX_BYTES {
        return Err("Oversized resource page".into());
    }
    let mut page: ResourcePageV2 = serde_json::from_slice(frame).map_err(error_text)?;
    if page.events.len() > PAGE_LIMIT || (page.events.is_empty() && page.start != page.high_water) {
        return Err("Invalid resource page size".into());
    }
    if !image.is_empty() {
        let mut prior = decode(&scope, cursor, image)?;
        let unfinished = page.start < prior.high_water;
        if prior.stream != page.stream
            || prior.events.len() != page.start as usize
            || (unfinished && page.high_water != prior.high_water)
            || (!page.events.is_empty() && page.cursor == cursor)
        {
            return Err("Stale resource page".into());
        }
        prior.events.append(&mut page.events);
        page.events = prior.events;
        page.start = 0;
    } else if !cursor.is_empty() {
        return Err("Cursor without checkpoint".into());
    }
    project(scope, page)
}

fn project(scope: ReplicaBinding, page: ResourcePageV2) -> Result<PreparedResources, String> {
    project_with_state(scope, page).map(|(view, _)| view)
}

fn project_with_state(
    scope: ReplicaBinding,
    page: ResourcePageV2,
) -> Result<(PreparedResources, ConfirmedProjection), String> {
    let article_events = match page.events.split_first() {
        Some((event, rest)) if primary_library(&event.change, scope.remote.library) => rest,
        _ => &page.events,
    };
    if page.version != 2
        || page.destination != scope.remote
        || page.epoch != scope.epoch
        || page.start != 0
        || !token(&page.stream)
        || !token(&page.cursor)
        || article_events.len() > HISTORY_LIMIT
    {
        return Err("Invalid resource scope or prefix".into());
    }
    let position = u32::try_from(page.events.len()).map_err(error_text)?;
    if position > page.high_water
        || page
            .events
            .iter()
            .zip(1..)
            .any(|(event, n)| event.position != n)
    {
        return Err("Incomplete or noncontiguous resource snapshot".into());
    }
    let data = serde_json::to_vec(&(&scope, &page)).map_err(error_text)?;
    let replay::Articles {
        changes,
        mut summaries,
        text,
        folders,
        tags,
    } = replay::articles(article_events, position == page.high_water)?;
    let items = summaries
        .iter()
        .map(|summary| summary.id.to_string())
        .collect();
    let batch = ChangeBatchV1::try_new(ChangeBatch {
        version: SchemaVersion::V1,
        library: scope.remote.library,
        epoch: scope.epoch,
        cursor: page.cursor.clone().try_into()?,
        high_water: u32::try_from(changes.len()).map_err(error_text)?,
        changes: changes.try_into()?,
    })
    .map_err(error_text)?;
    let mut confirmed = ConfirmedProjection::new(scope.local, scope).map_err(error_text)?;
    confirmed
        .apply_effective_changes(&page.destination, &batch)
        .map_err(error_text)?;
    // Capacity can be retried with a shorter server page only after its complete
    // sequence and typed effects have been verified.
    let slots = ARTICLE_LIMIT
        .checked_sub(text.len())
        .ok_or("Resource article slots full")?;
    let pending = article_events.last().is_some_and(article_put);
    let pair_events = (2 * slots)
        .checked_sub(usize::from(pending))
        .ok_or("Resource article slots full")?;
    // A full article list can still accept a whole page of organization edits.
    let count = if slots == 0 { POLL_LIMIT } else { pair_events };
    let poll_limit = count
        .min(HISTORY_LIMIT - article_events.len())
        .clamp(1, POLL_LIMIT);
    if data.len() + 32 > IMAGE_LIMIT {
        return Err("Resource checkpoint full".into());
    }
    let mut state = Sha256::digest(&data).to_vec();
    state.extend_from_slice(&data);
    let organization = organization::project(confirmed.state(), &tags, &mut summaries)?;
    let view = PreparedResources {
        poll_limit,
        state,
        cursor: page.cursor,
        position,
        typed_position: confirmed.position(),
        high_water: page.high_water,
        items,
        folders,
        organization,
        summaries,
        text,
    };
    Ok((view, confirmed))
}

fn primary_library(change: &ResourceChange, library: LibraryId) -> bool {
    matches!(change, ResourceChange::Put { kind, id, generation: 1, body }
        if kind == "libraries" && *id == library.to_string()
            && *body == serde_json::json!({"id":id,"name":"Library"}))
}

fn metadata<const MAX: usize>(value: &serde_json::Value) -> Option<String> {
    BoundedText::<MAX>::try_from(value.as_str()?.to_owned())
        .ok()
        .map(String::from)
}

fn plaintext(change: &ResourceChange) -> Result<(&str, ConfirmedSummary), String> {
    let ResourceChange::Put {
        kind,
        id,
        generation: 1,
        body,
    } = change
    else {
        return Err("Expected initial Put".into());
    };
    if kind != "items" || body["id"] != *id || body.to_string().len() > CAPTURE_BODY_LIMIT {
        return Err("Invalid capture resource".into());
    }
    Ok((
        body["text"].as_str().ok_or("Missing text")?,
        ConfirmedSummary {
            id: id.parse().map_err(error_text)?,
            lifecycle: "Inbox".into(),
            folder: None,
            generation: 1,
            title: metadata::<1024>(&body["title"]),
            url: metadata::<8192>(&body["url"]),
        },
    ))
}
