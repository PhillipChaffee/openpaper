//! Local selections bound to the verified article and replica.
use crate::{CAPTURE_BODY_LIMIT, CapturePlan};
use openpaper_core::highlight::{MAX_FIELD_BYTES, MAX_RECORDS, MAX_TOTAL_BYTES, SelectionIndex};
use wasm_bindgen::prelude::*;

mod export;
mod input;
mod journal;
mod reconcile;
mod record;
mod search;
mod snapshot;
mod state;
mod wire;

pub use journal::article_annotation_local;
pub use reconcile::article_annotation_reconcile;
pub use wire::{
    article_annotations_request, supports_article_annotations, verify_article_annotations_reply,
};

pub use search::{HighlightSearch, prepare_highlight_search};
pub use snapshot::{ArticleAnnotationPull, prepare_annotation_pull};

use state::{Action, State};

const INVALID: &str = "Invalid article highlights";
const SCOPE_LIMIT: usize = 4096;

// Each UTF-8 byte can expand to six JSON bytes. Allow ample space for all
// fixed record fields and scope metadata, including their enclosing objects.
const IMAGE_LIMIT: usize = 6 * MAX_TOTAL_BYTES + 160 * MAX_RECORDS + SCOPE_LIMIT;
const ACTION_LIMIT: usize = 6 * MAX_FIELD_BYTES + SCOPE_LIMIT;

type Checked<T> = Result<T, &'static str>;

/// Apply one device-local highlights transition for verified UTF-8 plaintext.
///
/// The binding is a complete replica; the reference names the canonical item,
/// positive generation and lowercase SHA-256 digest of the supplied plaintext.
/// An empty image begins a new state. Persist the returned `image` string
/// verbatim for the next call. It retains only identity, coordinates, revisions
/// and notes. The `highlights` array derives quotes from immutable plaintext
/// and orders them by half-open scalar coordinates and then identifier.
///
/// Actions are `show`, `add` (`id`, `start`, `end`, `note`), `edit` (`id`,
/// `revision`, `note`) and `remove` (`id`, `revision`), under the `op` key.
/// Revisions start at one and advance only when a note changes. Replica
/// sequence advancement does not invalidate the image.
///
/// # Errors
/// A valid addition beyond 512 records returns `Highlight count limit`.
/// A valid addition or edit exceeding 1 MiB of combined UTF-8 excerpts and
/// notes returns `Highlight byte limit`. Other failures, including stale edits,
/// invalid selections and over-limit saved images, return `Invalid article highlights`.
#[wasm_bindgen]
pub fn article_highlights(
    binding_json: &str,
    reference_json: &str,
    text: &str,
    image_json: &str,
    action_json: &str,
) -> Result<String, String> {
    let (scope, text, mut state) = restore(binding_json, reference_json, text, image_json)?;
    state.apply(Action::parse(&text, action_json)?)?;
    Ok(state.project(&scope.saved).to_string())
}

#[wasm_bindgen]
impl CapturePlan {
    /// Apply a local highlight action to the complete, verified UTF-8 source
    /// (at most 262,144 bytes). The original saved passage and its note remain
    /// independent of these additional half-open scalar ranges.
    ///
    /// An empty `image` starts a collection. Persist the returned `image` for
    /// this exact Begin and item. The accompanying `highlights` array includes
    /// quotes in source order. Actions, fields, revisions and limits follow
    /// [`crate::article_highlights`].
    ///
    /// # Errors
    /// Rejects invalid receipts, pages, source bytes and original passages. A body
    /// over 262,144 bytes returns `Page exceeds the highlight byte limit`.
    /// Adding the exact original selection returns `Already highlighted on save`.
    /// Other invalid transitions or stored images return `Invalid article highlights`.
    /// Valid additions or edits exceeding shared limits return `Highlight count limit`
    /// or `Highlight byte limit`.
    pub fn local_page_highlights(
        &self,
        receipt: &[u8],
        item: &str,
        source: &[u8],
        image: &str,
        action: &str,
    ) -> Result<String, String> {
        let (body, passage) = self.local_highlight_source(receipt, item, source)?;
        let scope = serde_json::json!(["local-page-highlights-v1", self.hash(), item]);
        let text = SelectionIndex::new(body);
        let mut state = State::restore(&scope, &text, image)?;
        let action = Action::parse(&text, action)?;
        if let Some(range) = passage {
            let [start, end] = range.into();
            let covered = |record: &record::Record<'_>| {
                let (left, right) = record.span();
                (u64::from(left), u64::from(right)) == (start.get(), end.get())
            };
            if state.records().iter().any(covered) {
                return Err(INVALID.into());
            }
            if matches!(&action, Action::Add(record) if covered(record)) {
                return Err("Already highlighted on save".into());
            }
        }
        state.apply(action)?;
        Ok(state.project(&scope).to_string())
    }
}

/// Export annotations from the exact verified plaintext without altering the image.
///
/// Accepts the article identifiers, binding and image used by [`article_highlights`].
/// Formats are `text`, `markdown`, `html` and version 1 `json`. The title follows
/// the capture limit of 1024 Unicode scalar values and the shared untitled fallback.
/// The output includes selected excerpts and notes in source order, and JSON retains
/// their identities, revisions, and scalar coordinates for a lossless representation.
///
/// # Errors
/// Rejects unknown formats, empty selections, invalid input or mismatched scope.
#[wasm_bindgen]
pub fn article_highlight_export(
    binding_json: &str,
    reference_json: &str,
    text: &str,
    image_json: &str,
    title: &str,
    format: &str,
) -> Result<String, String> {
    let (scope, _, state) = restore(binding_json, reference_json, text, image_json)?;
    Ok(export::render(
        &scope.article,
        state.records(),
        title,
        format,
    )?)
}

fn restore<'a>(
    binding_json: &str,
    reference_json: &str,
    body: &'a str,
    image_json: &str,
) -> Checked<(input::Scope, SelectionIndex<'a>, State<'a>)> {
    if body.len() > CAPTURE_BODY_LIMIT {
        return Err(INVALID);
    }
    let scope = input::scope(binding_json, reference_json, body)?;
    let text = SelectionIndex::new(body);
    let state = State::restore(&scope.saved, &text, image_json)?;
    Ok((scope, text, state))
}
