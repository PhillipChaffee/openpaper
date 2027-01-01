//! Reconcile one exact article from a complete pull and a matching local checkpoint.
use super::{
    Checked, INVALID, State, input,
    journal::{LocalArticle, Tracked},
    record::Record,
    snapshot,
};
use openpaper_core::ids::BlobId;
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

mod apply;
mod choice;
mod spans;

use apply::Merge;
use spans::{Decision, Span, Versions};

fn fingerprint(note: &str) -> BlobId {
    BlobId::of(note.as_bytes())
}

/// Reconcile saved selections for an enabled article against a fresh, complete pull.
///
/// Use the binding, reference, text, `image` and `journal` of
/// [`super::article_annotation_local`] and the snapshot from
/// [`super::ArticleAnnotationPull::finish`]. The `sync` action takes the enabled
/// `token`. The result adds `assignment`, `conflicts` and `waiting` to the local
/// projection. Publish both strings atomically under the same consent and local
/// generation before dispatching the nullable assignment with
/// [`super::article_annotations_request`]. Pull again from zero after each attempt.
/// A lost reply leaves the sent fingerprint available for the next reconciliation.
///
/// The first unresolved selection in scalar order includes an opaque `key`,
/// derived `quote`, and literal `local` and `remote` notes. Null means removal,
/// and an empty string means a highlight without a note. With the same checkpoint
/// and another complete pull, `resolve` takes the `token`, `key`, a `choice` of
/// `local` or `remote`, and a `fresh` unused annotation ID for keeping a note after
/// a service deletion. A suppressed create still absent from the pull sets
/// `waiting` without resending its old content.
///
/// # Errors
/// A stale conflict returns `Annotation choice changed`. Merged images exceeding
/// capacity return `Highlight count limit` or `Highlight byte limit`. Invalid
/// inputs, consent, scopes, history or revisions fail without a new checkpoint.
/// The service's last possible revision permits reads only. Writes blocked by
/// service capacity wait while a conflict or another feasible assignment remains.
#[wasm_bindgen]
pub fn article_annotation_reconcile(
    binding_json: &str,
    reference_json: &str,
    text: &str,
    image_json: &str,
    journal_json: &str,
    snapshot_json: &str,
    action_json: &str,
) -> Result<String, String> {
    let mut article =
        LocalArticle::restore(binding_json, reference_json, text, image_json, journal_json)?;
    let journal = article
        .journal
        .as_mut()
        .filter(|journal| journal.enabled)
        .ok_or(INVALID)?;
    let mut choice = choice::parse(action_json, &journal.token)?;
    let entries = snapshot::restore(binding_json, reference_json, text, snapshot_json)?;
    let spans = spans::index(
        &article.text,
        article.state.into_records(),
        std::mem::take(&mut journal.tracked),
        &entries,
        choice.as_ref().map(|request| request.fresh),
    )?;
    let exhausted = entries
        .last()
        .is_some_and(|entry| entry["revision"] == u32::MAX);
    let mut merge = Merge::new(spans.values());
    let mut conflicts = Vec::new();
    for (span, mut versions) in spans {
        let mut decision = versions.decide();
        if matches!(decision, Decision::Conflict) && conflicts.is_empty() {
            let key = versions.key(&article.scope.saved, &journal.token, span);
            if let Some(request) = choice.take() {
                decision = versions.resolve(&request, key)?;
            } else {
                conflicts.push(versions.conflict(&article.text, span, key)?);
            }
        }
        merge.apply(span, versions, decision)?;
    }
    if choice.is_some() {
        return Err(choice::CHANGED.into());
    }
    let assignment = merge.checkpoint(exhausted, !conflicts.is_empty())?;
    article.state = State::merged(merge.records)?;
    merge.tracked.sort_by_cached_key(|row| row.id.to_string());
    journal.tracked = merge.tracked;
    let mut result = article.project()?;
    result["assignment"] = assignment;
    result["conflicts"] = Value::Array(conflicts);
    result["waiting"] = json!(merge.waiting);
    Ok(result.to_string())
}
