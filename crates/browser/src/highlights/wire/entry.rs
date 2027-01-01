//! Parse wire assignments and authoritative records against the same scalar index.
use super::super::input;
use super::{Checked, INVALID, exact};
use openpaper_core::{
    highlight::{SelectionIndex, note_fits},
    ids::{AnnotationId, ScalarOffset, ScalarRange},
};
use serde_json::Value;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Live<'a> {
    pub(super) span: (u32, u32),
    pub(super) bytes: usize,
    note: &'a str,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Annotation<'a> {
    pub(super) id: AnnotationId,
    pub(super) live: Option<Live<'a>>,
}

impl<'a> Annotation<'a> {
    fn parse(value: &'a Value, text: &SelectionIndex<'_>) -> Checked<Self> {
        let id = input::annotation(&value["id"])?;
        let start = value.get("start").ok_or(INVALID)?;
        let end = value.get("end").ok_or(INVALID)?;
        let note = value.get("note").ok_or(INVALID)?;
        let live = if (start, end, note) == (&Value::Null, &Value::Null, &Value::Null) {
            None
        } else {
            Some(Live::parse(start, end, note, text)?)
        };
        Ok(Self { id, live })
    }

    pub(super) fn entry(value: &'a Value, text: &SelectionIndex<'_>) -> Checked<(Self, u32)> {
        exact(value, 5)?;
        let annotation = Self::parse(value, text)?;
        let revision = input::positive(&value["revision"])?;
        if revision == 1 && annotation.live.is_none() {
            return Err(INVALID);
        }
        Ok((annotation, revision))
    }
}

impl<'a> Live<'a> {
    fn parse(
        start: &Value,
        end: &Value,
        note: &'a Value,
        text: &SelectionIndex<'_>,
    ) -> Checked<Self> {
        let start = input::number(start)?;
        let end = input::number(end)?;
        let note = note
            .as_str()
            .filter(|note| note_fits(note))
            .ok_or(INVALID)?;
        let range = ScalarRange::new(
            ScalarOffset::new(u64::from(start)),
            ScalarOffset::new(u64::from(end)),
        )
        .ok_or(INVALID)?;
        let quote = text.quote(range).ok_or(INVALID)?;
        Ok(Self {
            span: (start, end),
            bytes: quote.len() + note.len(),
            note,
        })
    }
}

#[derive(Clone, Copy)]
pub(super) enum Operation<'a> {
    Changes(u32),
    Set {
        expected: u32,
        annotation: Annotation<'a>,
    },
}

impl<'a> Operation<'a> {
    pub(super) fn parse(value: &'a Value, text: &SelectionIndex<'_>) -> Checked<Self> {
        if let Some(after) = value.get("after") {
            exact(value, 1)?;
            return Ok(Self::Changes(input::number(after)?));
        }
        exact(value, 5)?;
        let expected = input::number(&value["expected_revision"])?;
        let annotation = Annotation::parse(value, text)?;
        if expected == 0 && annotation.live.is_none() {
            return Err(INVALID);
        }
        Ok(Self::Set {
            expected,
            annotation,
        })
    }
}
