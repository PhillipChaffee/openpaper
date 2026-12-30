//! Local selections bound to the verified article and replica.
use crate::CAPTURE_BODY_LIMIT;
use wasm_bindgen::prelude::*;

mod input;
mod record;
mod state;

use record::Text;
use state::{Action, State};

const INVALID: &str = "Invalid article highlights";
const MAX_RECORDS: usize = 512;
const MAX_FIELD: usize = 16 * 1024;
const MAX_TOTAL: usize = 1024 * 1024;
const SCOPE_LIMIT: usize = 4096;
// Each UTF-8 byte can expand to six JSON bytes. Allow ample space for all
// fixed record fields and scope metadata, including their enclosing objects.
const IMAGE_LIMIT: usize = 6 * MAX_TOTAL + 160 * MAX_RECORDS + SCOPE_LIMIT;
const ACTION_LIMIT: usize = 6 * MAX_FIELD + SCOPE_LIMIT;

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
/// Rejects malformed or foreign inputs, invalid selections, duplicate records,
/// stale revisions, and values outside the capture or highlight limits.
#[wasm_bindgen]
pub fn article_highlights(
    binding_json: &str,
    reference_json: &str,
    text: &str,
    image_json: &str,
    action_json: &str,
) -> Result<String, String> {
    if text.len() > CAPTURE_BODY_LIMIT {
        return Err(INVALID.into());
    }
    let scope = input::scope(binding_json, reference_json, text)?;
    let text = Text::new(text);
    let mut state = State::restore(&scope, &text, image_json)?;
    state.apply(Action::parse(&text, action_json)?)?;
    Ok(state.project(&scope))
}
