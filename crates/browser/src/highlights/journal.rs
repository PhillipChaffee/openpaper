//! Article-specific consent and explicit offline intent alongside a v1 local image.
use super::{ACTION_LIMIT, Action, Checked, INVALID, State, input, record::selection, restore};
use crate::members;
use openpaper_core::{
    highlight::SelectionIndex,
    ids::{AnnotationId, BlobId},
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use wasm_bindgen::prelude::*;

mod format;

pub(super) const MAX_TRACKED: usize = 2048;

pub(super) struct Base {
    pub(super) revision: u32,
    /// Fingerprint of the accepted note's exact UTF-8 bytes, including an empty note.
    pub(super) hash: BlobId,
}

pub(super) struct Sent {
    pub(super) expected_revision: u32,
    /// A possibly dispatched live note's fingerprint, or None for a deletion.
    pub(super) hash: Option<BlobId>,
}

pub(super) struct Tracked {
    pub(super) id: AnnotationId,
    pub(super) start: u32,
    pub(super) end: u32,
    pub(super) removed: bool,
    pub(super) base: Option<Base>,
    pub(super) sent: Option<Sent>,
}

impl Tracked {
    fn valid_history(&self) -> bool {
        match (&self.base, &self.sent) {
            (None, None) => false,
            (None, Some(sent)) => sent.expected_revision == 0 && sent.hash.is_some(),
            (Some(base), sent) => {
                base.revision > 0
                    && sent.as_ref().is_none_or(|sent| {
                        sent.expected_revision == base.revision
                            && (sent.hash.is_some() || self.removed)
                    })
            }
        }
    }
}

pub(super) struct Journal {
    pub(super) enabled: bool,
    pub(super) token: String,
    /// Canonical annotation ID order. Local-only rows need no entry here.
    pub(super) tracked: Vec<Tracked>,
}

impl Journal {
    pub(super) fn validate(&self, text: &SelectionIndex<'_>, state: &State<'_>) -> Checked<()> {
        if self.tracked.len() > MAX_TRACKED || !valid_token(&self.token) {
            return Err(INVALID);
        }
        let spans: HashMap<_, _> = state.records().iter().map(|r| (r.id, r.span())).collect();
        let mut revisions = HashSet::new();
        let mut previous = None;
        for row in &self.tracked {
            let id = row.id.to_string();
            if previous.as_ref().is_some_and(|prior| prior >= &id)
                || !row.valid_history()
                || row
                    .base
                    .as_ref()
                    .is_some_and(|base| !revisions.insert(base.revision))
            {
                return Err(INVALID);
            }
            match (row.removed, spans.get(&row.id)) {
                (true, None) => {
                    selection(text, row.start, row.end)?;
                }
                (false, Some(span)) if *span == (row.start, row.end) => {}
                _ => return Err(INVALID),
            }
            previous = Some(id);
        }
        Ok(())
    }

    fn apply_local<'a>(&mut self, state: &mut State<'a>, action: Action<'a>) -> Checked<()> {
        let removal = match &action {
            Action::Add(record) if self.tracked.iter().any(|row| row.id == record.id) => {
                return Err(INVALID);
            }
            Action::Remove(id, _) => self.tracked.iter_mut().find(|row| row.id == *id),
            _ => None,
        };
        state.apply(action)?;
        if let Some(row) = removal {
            row.removed = true;
        }
        Ok(())
    }
}

fn valid_token(token: &str) -> bool {
    token.len() == 36
        && token
            .bytes()
            .enumerate()
            .all(|(offset, byte)| match offset {
                8 | 13 | 18 | 23 => byte == b'-',
                14 => byte == b'4',
                19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
                _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte),
            })
}

pub(super) struct LocalArticle<'a> {
    pub(super) scope: input::Scope,
    pub(super) text: SelectionIndex<'a>,
    pub(super) state: State<'a>,
    pub(super) journal: Option<Journal>,
}

impl<'a> LocalArticle<'a> {
    pub(super) fn restore(
        binding: &str,
        reference: &str,
        body: &'a str,
        image: &str,
        raw: &str,
    ) -> Checked<Self> {
        if image.is_empty() && !raw.is_empty() {
            return Err(INVALID);
        }
        let (scope, text, state) = restore(binding, reference, body, image)?;
        let journal = if raw.is_empty() {
            None
        } else {
            let journal = Journal::decode(&scope.saved, raw)?;
            journal.validate(&text, &state)?;
            Some(journal)
        };
        Ok(Self {
            scope,
            text,
            state,
            journal,
        })
    }

    fn consent(&mut self, enable: bool, token: &str) -> Checked<()> {
        if !valid_token(token) {
            return Err(INVALID);
        }
        match &mut self.journal {
            None if enable => {
                self.journal = Some(Journal {
                    enabled: true,
                    token: token.to_owned(),
                    tracked: Vec::new(),
                });
            }
            Some(journal) if enable && !journal.enabled && journal.token != token => {
                journal.enabled = true;
                token.clone_into(&mut journal.token);
            }
            Some(journal) if !enable && journal.enabled && journal.token == token => {
                journal.enabled = false;
            }
            _ => return Err(INVALID),
        }
        Ok(())
    }

    fn apply(&mut self, raw: &str) -> Checked<()> {
        let value = input::decode(raw, ACTION_LIMIT)?;
        let fields = members(raw.as_bytes());
        match value["op"].as_str() {
            Some(op @ ("enable" | "pause")) if fields == 2 => {
                self.consent(op == "enable", value["token"].as_str().ok_or(INVALID)?)
            }
            _ => {
                let action = Action::from_value(&self.text, &value, fields)?;
                if let Some(journal) = &mut self.journal {
                    journal.apply_local(&mut self.state, action)
                } else {
                    self.state.apply(action)
                }
            }
        }
    }

    /// Validate tracked rows against the resulting local image before returning the pair.
    pub(super) fn project(&self) -> Checked<String> {
        let (saved, token) = if let Some(journal) = &self.journal {
            journal.validate(&self.text, &self.state)?;
            (
                journal.encode(&self.scope.saved),
                journal.enabled.then_some(&journal.token),
            )
        } else {
            (String::new(), None)
        };
        let mut result = self.state.project(&self.scope.saved);
        result["journal"] = Value::String(saved);
        result["token"] = json!(token);
        Ok(result.to_string())
    }
}

/// Apply a local highlight action or change consent for the exact verified article.
///
/// Accepts the same binding, reference, text, image and local actions as
/// [`super::article_highlights`]. Begin with an empty journal. Persist both
/// returned strings (`image`, `journal`) together. The `highlights` view
/// derives its quotes from the body. A never-enrolled article keeps an empty journal.
///
/// The `enable` action requires a caller-generated fresh lowercase version 4 UUID
/// in `token`. Enabling keeps existing highlights without marking them as sent.
/// The `pause` action requires the currently enabled token. A pause retains
/// outstanding assignments and removals. Resume with a different token.
/// The returned `token` is null when disabled.
///
/// # Errors
/// Invalid consent, corrupt or foreign metadata, missing images for saved journals,
/// reserved IDs and invalid highlight actions return `Invalid article highlights`.
/// Additions and edits retain the highlight count and byte limit errors.
#[wasm_bindgen]
pub fn article_annotation_local(
    binding_json: &str,
    reference_json: &str,
    text: &str,
    image_json: &str,
    journal_json: &str,
    action_json: &str,
) -> Result<String, String> {
    let mut article =
        LocalArticle::restore(binding_json, reference_json, text, image_json, journal_json)?;
    article.apply(action_json)?;
    Ok(article.project()?)
}
