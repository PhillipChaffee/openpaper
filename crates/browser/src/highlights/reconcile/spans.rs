//! Index verified rows by exact scalar span while enforcing history by ID.
use super::{Checked, INVALID, Record, Tracked, fingerprint, input};
use openpaper_core::{highlight::SelectionIndex, ids::AnnotationId};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};

pub(super) type Span = (u32, u32);

pub(super) struct Service<'a> {
    pub(super) record: Record<'a>,
    pub(super) revision: u32,
}

impl Service<'_> {
    fn matches_history(&self, row: &Tracked) -> bool {
        let observed = fingerprint(&self.record.note);
        // With a write in flight, a newer revision can represent another
        // replica restoring the base after our write succeeded.
        row.base.as_ref().is_some_and(|base| {
            base.hash == observed && (row.sent.is_none() || base.revision == self.revision)
        }) || row
            .sent
            .as_ref()
            .is_some_and(|sent| sent.hash == Some(observed))
    }
}

#[derive(Default)]
pub(super) struct Versions<'a> {
    pub(super) local: Option<Record<'a>>,
    pub(super) remote: Option<Service<'a>>,
    pub(super) history: Vec<Tracked>,
    pub(super) tombstones: Vec<(AnnotationId, u32)>,
}

pub(super) fn index<'a>(
    text: &SelectionIndex<'a>,
    local: Vec<Record<'a>>,
    tracked: Vec<Tracked>,
    entries: &[Value],
    fresh: Option<AnnotationId>,
) -> Checked<BTreeMap<Span, Versions<'a>>> {
    let mut spans = BTreeMap::<Span, Versions>::new();
    let mut by_id = HashMap::new();
    let mut revisions = HashMap::new();
    for entry in entries {
        let id = input::annotation(&entry["id"])?;
        let revision = input::positive(&entry["revision"])?;
        let span = if entry["note"].is_null() {
            None
        } else {
            let record = Record::parse(text, entry, 1)?;
            let span = record.span();
            spans.entry(span).or_default().remote = Some(Service { record, revision });
            Some(span)
        };
        if fresh == Some(id) {
            return Err(INVALID);
        }
        by_id.insert(id, (revision, span));
        revisions.insert(revision, id);
    }
    for record in local {
        let span = record.span();
        if fresh == Some(record.id) {
            return Err(INVALID);
        }
        let versions = spans.entry(span).or_default();
        versions.observe(record.id, span, by_id.get(&record.id).copied())?;
        versions.local = Some(record);
    }
    for row in tracked {
        let span = (row.start, row.end);
        if fresh == Some(row.id) {
            return Err(INVALID);
        }
        let versions = spans.entry(span).or_default();
        let observation = by_id.get(&row.id).copied();
        versions.track(row, observation, &revisions)?;
    }
    for versions in spans.values_mut() {
        versions.apply_replacement_deletion();
    }
    Ok(spans)
}

impl Versions<'_> {
    fn track(
        &mut self,
        row: Tracked,
        observation: Option<(u32, Option<Span>)>,
        revisions: &HashMap<u32, AnnotationId>,
    ) -> Checked<()> {
        if row.removed {
            self.observe(row.id, (row.start, row.end), observation)?;
        }
        if let Some(base) = &row.base {
            let (revision, _) = observation.ok_or(INVALID)?;
            if revision < base.revision
                || revisions
                    .get(&base.revision)
                    .is_some_and(|other| *other != row.id)
                || (revision == base.revision
                    && !self.remote.as_ref().is_some_and(|service| {
                        service.record.id == row.id
                            && fingerprint(&service.record.note) == base.hash
                    }))
            {
                return Err(INVALID);
            }
        }
        self.history.push(row);
        Ok(())
    }

    fn observe(
        &mut self,
        id: AnnotationId,
        span: Span,
        observation: Option<(u32, Option<Span>)>,
    ) -> Checked<()> {
        match observation {
            Some((_, Some(actual))) if actual != span => return Err(INVALID),
            Some((revision, None)) => self.tombstones.push((id, revision)),
            _ => {}
        }
        Ok(())
    }

    pub(super) fn deleted(&self, id: AnnotationId) -> bool {
        self.tombstones.iter().any(|(observed, _)| *observed == id)
    }

    fn tracked(&self, id: AnnotationId) -> Option<&Tracked> {
        self.history.iter().find(|row| row.id == id)
    }

    fn unchanged(&self, record: &Record<'_>) -> bool {
        self.tracked(record.id).is_some_and(|row| {
            row.sent.is_none()
                && row
                    .base
                    .as_ref()
                    .is_some_and(|base| base.hash == fingerprint(&record.note))
        })
    }

    // A single pull can show both a replacement's deletion and the late
    // arrival of a suppressed create. Retire the unchanged replacement first,
    // just as if its tombstone had arrived in a separate pull.
    fn apply_replacement_deletion(&mut self) {
        let Some(local) = &self.local else { return };
        if self.deleted(local.id)
            && self.unchanged(local)
            && self
                .remote
                .as_ref()
                .and_then(|service| self.tracked(service.record.id))
                .is_some_and(|row| row.removed && row.base.is_none())
        {
            self.history.retain(|row| row.id != local.id);
            self.tombstones.retain(|(id, _)| *id != local.id);
            self.local = None;
        }
    }

    pub(super) fn deleting(&self) -> bool {
        self.remote.as_ref().is_some_and(|service| {
            self.tracked(service.record.id)
                .and_then(|row| row.sent.as_ref())
                .is_some_and(|sent| {
                    sent.hash.is_none() && sent.expected_revision == service.revision
                })
        })
    }

    pub(super) fn decide(&self) -> Decision {
        let Some(service) = &self.remote else {
            return match &self.local {
                None => Decision::Adopt,
                Some(local) if !self.deleted(local.id) => Decision::Write,
                Some(local) if self.unchanged(local) => Decision::Adopt,
                Some(_) => Decision::Conflict,
            };
        };
        let remote = &service.record;
        let history = self.tracked(remote.id);
        // A previously issued delete may still win. Retain a new local ID until
        // the old live span is released, even when the two notes are identical.
        if !self.deleting()
            && self
                .local
                .as_ref()
                .is_some_and(|local| local.note == remote.note)
        {
            return Decision::Adopt;
        }
        if let Some(row) = history {
            if service.matches_history(row) {
                return match &self.local {
                    Some(local) if row.removed && self.deleted(local.id) => Decision::Conflict,
                    Some(_) if row.removed => Decision::Retire,
                    _ => Decision::Write,
                };
            }
            if row.removed {
                return Decision::Conflict;
            }
        }
        if self
            .local
            .as_ref()
            .is_none_or(|local| self.unchanged(local))
        {
            Decision::Adopt
        } else {
            Decision::Conflict
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum Decision {
    Adopt,
    Write,
    /// Delete the unchanged old ID while keeping a separate local replacement.
    Retire,
    Conflict,
}
