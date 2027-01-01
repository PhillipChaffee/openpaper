//! Strict wire boundaries for explicitly selected private article annotations.
use super::input;
use crate::{CAPTURE_BODY_LIMIT, members, supports_feature};
use openpaper_core::highlight::SelectionIndex;
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

mod entry;
mod page;

use entry::{Annotation, Operation};
pub(super) use page::{EntryFacts, check_aggregate, check_entries};

pub(super) const INVALID: &str = "Invalid article annotations";
const CAPABILITY_LIMIT: usize = 32 * 1024;
const REQUEST_LIMIT: usize = 128 * 1024;
const REPLY_LIMIT: usize = 256 * 1024;

type Checked<T> = Result<T, &'static str>;

pub(super) fn object(bytes: &[u8], limit: usize) -> Checked<Value> {
    if bytes.len() > limit {
        return Err(INVALID);
    }
    let value: Value = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    if !value.is_object() || members(bytes) != members(value.to_string().as_bytes()) {
        return Err(INVALID);
    }
    Ok(value)
}

pub(super) fn exact(value: &Value, count: usize) -> Checked<()> {
    if value.as_object().map(serde_json::Map::len) != Some(count) {
        return Err(INVALID);
    }
    Ok(())
}

pub(super) fn scope(binding_json: &str, reference_json: &str, text: &str) -> Checked<Value> {
    if text.is_empty() || text.len() > CAPTURE_BODY_LIMIT {
        return Err(INVALID);
    }
    let binding = input::binding(binding_json)?;
    let article = input::ArticleReference::parse(reference_json, text)?;
    Ok(json!({"destination":binding.remote,"epoch":binding.epoch,
        "item":article.item,"generation":article.generation,"digest":article.digest}))
}

fn selected<'a>(
    binding_json: &str,
    reference_json: &str,
    text: &'a str,
) -> Checked<(Value, SelectionIndex<'a>)> {
    Ok((
        scope(binding_json, reference_json, text)?,
        SelectionIndex::new(text),
    ))
}

fn encode(mut scope: Value, operation: Value, text: &SelectionIndex<'_>) -> Checked<Vec<u8>> {
    Operation::parse(&operation, text)?;
    let Value::Object(fields) = operation else {
        return Err(INVALID);
    };
    scope.as_object_mut().ok_or(INVALID)?.extend(fields);
    let bytes = scope.to_string().into_bytes();
    if bytes.len() > REQUEST_LIMIT {
        return Err(INVALID);
    }
    Ok(bytes)
}

fn reply(scope: &Value, reply: &[u8]) -> Checked<Value> {
    let value = object(reply, REPLY_LIMIT)?;
    if !scope
        .as_object()
        .ok_or(INVALID)?
        .iter()
        .all(|(key, field)| value.get(key) == Some(field))
    {
        return Err(INVALID);
    }
    Ok(value)
}

pub(super) fn checked_page(
    scope: &Value,
    after: u32,
    raw: &[u8],
    text: &SelectionIndex<'_>,
) -> Checked<(Value, Vec<EntryFacts>)> {
    let value = reply(scope, raw)?;
    let entries = page::verify(&value, after, text)?;
    Ok((value, entries))
}

fn verify(
    scope: &Value,
    operation: Operation<'_>,
    raw: &[u8],
    text: &SelectionIndex<'_>,
) -> Checked<String> {
    let value = reply(scope, raw)?;
    match operation {
        Operation::Changes(after) => {
            page::verify(&value, after, text)?;
        }
        Operation::Set {
            expected,
            annotation,
        } => {
            exact(&value, 6)?;
            let (actual, revision) = Annotation::entry(&value["entry"], text)?;
            if actual.id != annotation.id
                || revision < expected
                || (revision == expected && actual != annotation)
            {
                return Err(INVALID);
            }
        }
    }
    Ok(value.to_string())
}

fn invalid(_: &'static str) -> String {
    INVALID.into()
}

/// Check the selected service for the optional `article_annotations_v1` capability.
///
/// # Errors
/// Rejects malformed, ambiguous, oversized or foreign documents and invalid bindings.
/// Returns false when a valid service omits the capability.
#[wasm_bindgen]
pub fn supports_article_annotations(binding_json: &str, bytes: &[u8]) -> Result<bool, String> {
    if bytes.len() > CAPABILITY_LIMIT {
        return Err(INVALID.into());
    }
    supports_feature(
        &input::binding(binding_json).map_err(invalid)?,
        bytes,
        "article_annotations_v1",
    )
    .map_err(|_| INVALID.into())
}

/// Encode a changes lookup (`after`) or conditional annotation assignment for the exact article.
///
/// The assignment has an `id`, `expected_revision` and a half-open scalar selection
/// (`start`, `end`, `note`). All three selection fields are null for deletion.
/// The supplied text must match the reference digest and contain at least one byte.
/// The request includes the selected destination and epoch. It omits the plaintext.
///
/// # Errors
/// Rejects invalid scopes, malformed operations, oversized input and invalid selections.
#[wasm_bindgen]
pub fn article_annotations_request(
    binding_json: &str,
    reference_json: &str,
    text: &str,
    operation_json: &str,
) -> Result<Vec<u8>, String> {
    let (scope, text) = selected(binding_json, reference_json, text).map_err(invalid)?;
    let operation = object(operation_json.as_bytes(), REQUEST_LIMIT).map_err(invalid)?;
    encode(scope, operation, &text).map_err(invalid)
}

/// Validate a successful assignment or changes reply against its original request.
///
/// Returns the complete normalized wire object with its independently checked scope.
/// An assignment can return an authoritative newer state for its ID, including deletion.
/// Changes pages contain increasing revisions after the requested cursor.
///
/// # Errors
/// Rejects malformed, ambiguous, oversized or foreign replies, invalid input, revisions
/// and selections, repeated page identifiers or active spans, and excessive live bytes.
#[wasm_bindgen]
pub fn verify_article_annotations_reply(
    binding_json: &str,
    reference_json: &str,
    text: &str,
    operation_json: &str,
    reply: &[u8],
) -> Result<String, String> {
    let (scope, text) = selected(binding_json, reference_json, text).map_err(invalid)?;
    let operation = object(operation_json.as_bytes(), REQUEST_LIMIT).map_err(invalid)?;
    let operation = Operation::parse(&operation, &text).map_err(invalid)?;
    verify(&scope, operation, reply, &text).map_err(invalid)
}
