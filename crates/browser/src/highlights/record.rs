//! Validated individual highlight records.
use super::{Checked, INVALID, input};
use openpaper_core::{
    highlight::{SelectionIndex, note_fits},
    ids::{AnnotationId, ScalarOffset, ScalarRange},
};
use serde_json::{Value, json};

pub(super) fn note(value: &Value) -> Checked<String> {
    let text = value.as_str().ok_or(INVALID)?;
    if !note_fits(text) {
        return Err(INVALID);
    }
    Ok(text.to_owned())
}

pub(super) fn selection<'a>(text: &SelectionIndex<'a>, start: u32, end: u32) -> Checked<&'a str> {
    let range = ScalarRange::new(
        ScalarOffset::new(u64::from(start)),
        ScalarOffset::new(u64::from(end)),
    )
    .ok_or(INVALID)?;
    text.quote(range).ok_or(INVALID)
}

pub(super) struct Record<'a> {
    pub(super) id: AnnotationId,
    pub(super) revision: u32,
    start: u32,
    end: u32,
    pub(super) quote: &'a str,
    pub(super) note: String,
}

impl<'a> Record<'a> {
    pub(super) fn parse(text: &SelectionIndex<'a>, value: &Value, revision: u32) -> Checked<Self> {
        let start = input::number(&value["start"])?;
        let end = input::number(&value["end"])?;
        Ok(Self {
            id: input::annotation(&value["id"])?,
            revision,
            start,
            end,
            quote: selection(text, start, end)?,
            note: note(&value["note"])?,
        })
    }

    pub(super) const fn span(&self) -> (u32, u32) {
        (self.start, self.end)
    }

    pub(super) const fn bytes(&self) -> usize {
        self.quote.len() + self.note.len()
    }

    pub(super) fn edit(&mut self, note: String) -> Checked<()> {
        if self.note != note {
            self.revision = self.revision.checked_add(1).ok_or(INVALID)?;
            self.note = note;
        }
        Ok(())
    }

    pub(super) fn saved(&self) -> Value {
        json!({"id":self.id,"revision":self.revision,"start":self.start,"end":self.end,"note":self.note})
    }

    pub(super) fn view(&self) -> Value {
        let mut value = self.saved();
        value["quote"] = json!(self.quote);
        value
    }
}
