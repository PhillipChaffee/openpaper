//! Profile-local note on one original, verified capture selection.
use super::CapturePlan;
use openpaper_core::{
    highlight::{MAX_FIELD_BYTES, note_fits},
    ids::PayloadHash,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use wasm_bindgen::prelude::*;

const INVALID: &str = "Invalid local passage note";
const TOO_LONG: &str = "Passage note exceeds the UTF-8 byte limit";
// Every note byte can require a six-byte JSON escape. Allow space for the envelope.
const MAX_JSON: usize = 6 * MAX_FIELD_BYTES + 1024;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct NoteImage {
    version: String,
    begin: PayloadHash,
    item: String,
    revision: u32,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    note: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Action {
    Show {},
    Save { revision: u32, note: String },
    Remove { revision: u32 },
}

fn object<T: DeserializeOwned>(json: &str) -> Result<T, &'static str> {
    if json.len() > MAX_JSON {
        return Err(TOO_LONG);
    }
    // Serde structs also accept positional arrays. Local storage uses named fields.
    if !json.trim_start().starts_with('{') {
        return Err(INVALID);
    }
    serde_json::from_str(json).map_err(|_| INVALID)
}

fn validate_note(text: &str) -> Result<(), &'static str> {
    if !note_fits(text) {
        return Err(TOO_LONG);
    }
    if text.trim().is_empty() {
        return Err(INVALID);
    }
    Ok(())
}

impl NoteImage {
    fn read(raw: &str, begin: PayloadHash, item: &str) -> Result<Self, &'static str> {
        if raw.is_empty() {
            return Ok(Self {
                version: "v1".to_owned(),
                begin,
                item: item.to_owned(),
                revision: 0,
                note: None,
            });
        }
        let saved: Self = object(raw)?;
        if saved.version != "v1"
            || saved.begin != begin
            || saved.item != item
            || saved.revision == 0
        {
            return Err(INVALID);
        }
        if let Some(note) = &saved.note {
            validate_note(note)?;
        }
        Ok(saved)
    }

    fn apply(&mut self, action: Action) -> Result<(), &'static str> {
        let (expected, note) = match action {
            Action::Show {} => return Ok(()),
            Action::Save { revision, note } => {
                validate_note(&note)?;
                (revision, Some(note))
            }
            Action::Remove { revision } => {
                if self.note.is_none() {
                    return Err(INVALID);
                }
                (revision, None)
            }
        };
        if self.revision != expected {
            return Err("Stale passage note revision");
        }
        self.revision = expected
            .checked_add(1)
            .ok_or("Passage note revision exhausted")?;
        self.note = note;
        Ok(())
    }
}

#[wasm_bindgen]
impl CapturePlan {
    /// Read or edit a private note after the caller verifies the saved source and
    /// selection using `local_page_details` or `local_page_reader` and `finish`.
    /// An empty image starts at revision zero with a null note. The JSON action has
    /// an `op` of `show`, `save` or `remove`. Both edits require the current numeric
    /// `revision`. A save also requires a nonblank plain-text `note`.
    ///
    /// The result has `version` ("v1"), `begin` (the exact original frame digest),
    /// `item`, `revision` and `note`. Persist a successful edit verbatim. Removal
    /// retains the incremented revision with a null note. Revision zero is read-only.
    ///
    /// # Errors
    /// Rejects ineligible pages and selections, receipt or image substitutions,
    /// malformed input, stale or exhausted revisions and removal of an absent note.
    /// An oversized note returns `Passage note exceeds the UTF-8 byte limit`.
    pub fn local_passage_note(
        &self,
        receipt: &[u8],
        item: &str,
        image: &str,
        action: &str,
    ) -> Result<String, String> {
        self.local_page_url(receipt, item)?;
        let [selection] = self.manifest.selections.as_ref() else {
            return Err("Expected a saved passage".into());
        };
        let [start, end] = selection.range.into();
        let quote = selection.quote.as_ref();
        if quote.trim().is_empty()
            || end.get() > u64::from(self.manifest.payload.length)
            || end.get() - start.get() != quote.chars().count() as u64
        {
            return Err("Invalid saved passage".into());
        }
        let mut saved = NoteImage::read(image, self.hash, item)?;
        saved.apply(object(action)?)?;
        serde_json::to_string(&saved).map_err(|_| INVALID.into())
    }
}
