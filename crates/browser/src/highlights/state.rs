//! Strict image restoration and local annotation transitions.
use super::{
    ACTION_LIMIT, Checked, IMAGE_LIMIT, INVALID, input,
    record::{Record, note},
};
use crate::members;
use openpaper_core::{
    highlight::{MAX_RECORDS, MAX_TOTAL_BYTES, SelectionIndex},
    ids::AnnotationId,
};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) enum Action<'a> {
    Show,
    Add(Record<'a>),
    Edit(AnnotationId, u32, String),
    Remove(AnnotationId, u32),
}

impl<'a> Action<'a> {
    pub(super) fn parse(text: &SelectionIndex<'a>, raw: &str) -> Checked<Self> {
        let value = input::decode(raw, ACTION_LIMIT)?;
        Self::from_value(text, &value, members(raw.as_bytes()))
    }

    pub(super) fn from_value(
        text: &SelectionIndex<'a>,
        value: &Value,
        fields: usize,
    ) -> Checked<Self> {
        match (value["op"].as_str(), fields) {
            (Some("show"), 1) => Ok(Self::Show),
            (Some("add"), 5) => Ok(Self::Add(Record::parse(text, value, 1)?)),
            (Some("edit"), 4) => Ok(Self::Edit(
                input::annotation(&value["id"])?,
                input::positive(&value["revision"])?,
                note(&value["note"])?,
            )),
            (Some("remove"), 3) => Ok(Self::Remove(
                input::annotation(&value["id"])?,
                input::positive(&value["revision"])?,
            )),
            _ => Err(INVALID),
        }
    }
}

#[derive(Default)]
pub(super) struct State<'a> {
    records: Vec<Record<'a>>,
}

impl<'a> State<'a> {
    pub(super) fn restore(scope: &Value, text: &SelectionIndex<'a>, raw: &str) -> Checked<Self> {
        if raw.is_empty() {
            return Ok(Self::default());
        }
        let value = input::decode(raw, IMAGE_LIMIT)?;
        let rows = value["records"].as_array().ok_or(INVALID)?;
        if rows.len() > MAX_RECORDS || value["version"] != 1 || &value["scope"] != scope {
            return Err(INVALID);
        }
        input::exact(&value, raw, 3 + 5 * rows.len())?;
        let records = rows
            .iter()
            .map(|value| Record::parse(text, value, input::positive(&value["revision"])?))
            .collect::<Checked<Vec<_>>>()?;
        let state = Self { records };
        state.validate_order()?;
        state.validate_size().map_err(|_| INVALID)?;
        Ok(state)
    }

    fn validate_order(&self) -> Checked<()> {
        let mut ids = HashSet::new();
        // Equal spans are prohibited, so sorting by coordinates also gives the
        // prescribed (start, end, id) ordering without comparing identifiers.
        if !self
            .records
            .windows(2)
            .all(|pair| pair[0].span() < pair[1].span())
            || !self.records.iter().all(|record| ids.insert(record.id))
        {
            return Err(INVALID);
        }
        Ok(())
    }

    fn validate_size(&self) -> Checked<()> {
        if self.records.iter().map(Record::bytes).sum::<usize>() > MAX_TOTAL_BYTES {
            return Err("Highlight byte limit");
        }
        Ok(())
    }

    fn add(&mut self, record: Record<'a>) -> Checked<()> {
        if self.records.iter().any(|existing| existing.id == record.id) {
            return Err(INVALID);
        }
        let position = self
            .records
            .binary_search_by_key(&record.span(), Record::span)
            .err()
            .ok_or(INVALID)?;
        if self.records.len() == MAX_RECORDS {
            return Err("Highlight count limit");
        }
        self.records.insert(position, record);
        Ok(())
    }

    fn current(&self, id: AnnotationId, revision: u32) -> Checked<usize> {
        self.records
            .iter()
            .position(|record| record.id == id && record.revision == revision)
            .ok_or(INVALID)
    }

    pub(super) fn apply(&mut self, action: Action<'a>) -> Checked<()> {
        match action {
            Action::Show => return Ok(()),
            Action::Add(record) => self.add(record)?,
            Action::Edit(id, revision, note) => {
                let index = self.current(id, revision)?;
                self.records[index].edit(note)?;
            }
            Action::Remove(id, revision) => {
                let index = self.current(id, revision)?;
                self.records.remove(index);
            }
        }
        self.validate_size()
    }

    pub(super) fn into_records(self) -> Vec<Record<'a>> {
        self.records
    }

    /// Check the complete merged image so deletions can free capacity for imports.
    pub(super) fn merged(records: Vec<Record<'a>>) -> Checked<Self> {
        if records.len() > MAX_RECORDS {
            return Err("Highlight count limit");
        }
        let state = Self { records };
        state.validate_order()?;
        state.validate_size()?;
        Ok(state)
    }

    pub(super) fn records(&self) -> &[Record<'a>] {
        &self.records
    }

    pub(super) fn project(&self, scope: &Value) -> Value {
        let records: Vec<_> = self.records.iter().map(Record::saved).collect();
        let saved = json!({"version":1,"scope":scope,"records":records}).to_string();
        let highlights: Vec<_> = self.records.iter().map(Record::view).collect();
        // Escaping the saved image again costs at most twice IMAGE_LIMIT. The
        // view adds at most six times MAX_TOTAL_BYTES and 160 bytes per record, plus
        // its enclosing JSON fields and delimiters.
        json!({"image":saved,"highlights":highlights})
    }
}
