//! Build a new image and checkpoint at most one assignment for the caller.
use super::{
    Checked, Decision, INVALID, Record, Span, Tracked, Versions, fingerprint, spans::Service,
};
use crate::highlights::journal::{Base, Sent};
use openpaper_core::{
    highlight::{MAX_RECORDS, MAX_TOTAL_BYTES},
    ids::AnnotationId,
};
use serde_json::{Value, json};

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Priority {
    Remove,
    Shrink,
    Set,
    Create,
}

struct Assignment {
    id: AnnotationId,
    span: Span,
    expected: u32,
    note: Option<String>,
    priority: Priority,
}

impl Assignment {
    fn checkpoint(self, history: &mut Vec<Tracked>) -> Value {
        let sent = Sent {
            expected_revision: self.expected,
            hash: self.note.as_deref().map(fingerprint),
        };
        if let Some(row) = history.iter_mut().find(|row| row.id == self.id) {
            row.sent = Some(sent);
        } else {
            history.push(Tracked {
                id: self.id,
                start: self.span.0,
                end: self.span.1,
                removed: false,
                base: None,
                sent: Some(sent),
            });
        }
        json!({"id":self.id,"expected_revision":self.expected,
            "start":self.note.as_ref().map(|_|self.span.0),"end":self.note.as_ref().map(|_|self.span.1),
            "note":self.note})
    }
}

#[derive(Default)]
pub(super) struct Merge<'a> {
    pub(super) records: Vec<Record<'a>>,
    pub(super) tracked: Vec<Tracked>,
    pub(super) waiting: bool,
    assignment: Option<Assignment>,
    service_records: usize,
    service_bytes: usize,
    blocked: Option<&'static str>,
}

impl<'a> Merge<'a> {
    pub(super) fn new<'b>(spans: impl Iterator<Item = &'b Versions<'a>>) -> Self
    where
        'a: 'b,
    {
        let mut merge = Self::default();
        for service in spans.filter_map(|versions| versions.remote.as_ref()) {
            merge.service_records += 1;
            merge.service_bytes += service.record.bytes();
        }
        merge
    }

    pub(super) fn checkpoint(&mut self, exhausted: bool, conflicted: bool) -> Checked<Value> {
        if let Some(next) = self.assignment.take() {
            if exhausted {
                return Err(INVALID);
            }
            return Ok(next.checkpoint(&mut self.tracked));
        }
        if !conflicted && let Some(error) = self.blocked {
            return Err(error);
        }
        Ok(Value::Null)
    }

    fn offer(
        &mut self,
        id: AnnotationId,
        span: Span,
        expected: u32,
        desired: Option<&Record<'_>>,
        previous: usize,
    ) {
        // Unresolved conflicts can leave the service fuller than the local image.
        if expected == 0 && self.service_records == MAX_RECORDS {
            self.blocked = Some("Highlight count limit");
            return;
        }
        if desired
            .is_some_and(|record| self.service_bytes - previous + record.bytes() > MAX_TOTAL_BYTES)
        {
            self.blocked = Some("Highlight byte limit");
            return;
        }
        // Shrinks before growth allow later writes to use released byte capacity.
        let priority = match desired {
            None => Priority::Remove,
            Some(_) if expected == 0 => Priority::Create,
            Some(value) if value.bytes() < previous => Priority::Shrink,
            Some(_) => Priority::Set,
        };
        if self
            .assignment
            .as_ref()
            .is_none_or(|current| priority < current.priority)
        {
            self.assignment = Some(Assignment {
                id,
                span,
                expected,
                note: desired.map(|record| record.note.clone()),
                priority,
            });
        }
    }

    pub(super) fn apply(
        &mut self,
        span: Span,
        mut versions: Versions<'a>,
        decision: Decision,
    ) -> Checked<()> {
        if matches!(decision, Decision::Conflict) {
            self.waiting |= versions.history.iter().any(|row| {
                row.removed
                    && row.base.is_none()
                    && !versions.deleted(row.id)
                    && versions
                        .remote
                        .as_ref()
                        .is_none_or(|service| service.record.id != row.id)
            });
            self.tracked.extend(versions.history);
            self.records.extend(versions.local);
            return Ok(());
        }

        let service_id = versions.remote.as_ref().map(|service| service.record.id);
        if let Some(service) = versions.remote.take() {
            self.apply_service(span, service, &mut versions, decision)?;
        } else if matches!(decision, Decision::Write) {
            let record = versions.local.as_ref().ok_or(INVALID)?;
            self.offer(record.id, span, 0, Some(record), 0);
        } else {
            versions.local = None;
        }

        // A request under a displaced ID can still arrive after coalescing.
        // Retain explicit suppression until a pull shows the actual outcome.
        for mut row in std::mem::take(&mut versions.history) {
            if Some(row.id) != service_id && !versions.deleted(row.id) {
                row.removed = versions
                    .local
                    .as_ref()
                    .is_none_or(|record| record.id != row.id);
                self.waiting |= row.removed;
                self.tracked.push(row);
            }
        }
        self.records.extend(versions.local);
        Ok(())
    }

    fn apply_service(
        &mut self,
        span: Span,
        service: Service<'a>,
        versions: &mut Versions<'a>,
        decision: Decision,
    ) -> Checked<()> {
        let remote = service.record;
        let removed = matches!(decision, Decision::Retire)
            || (matches!(decision, Decision::Write) && versions.local.is_none());
        let prior = versions
            .history
            .iter()
            .find(|row| row.id == remote.id)
            .and_then(|row| row.sent.as_ref());
        let sent = prior
            .filter(|sent| sent.expected_revision == service.revision)
            .map(|sent| Sent {
                expected_revision: sent.expected_revision,
                hash: sent.hash,
            });
        self.tracked.push(Tracked {
            id: remote.id,
            start: span.0,
            end: span.1,
            removed,
            sent,
            base: Some(Base {
                revision: service.revision,
                hash: fingerprint(&remote.note),
            }),
        });
        if removed {
            self.offer(remote.id, span, service.revision, None, remote.bytes());
        } else if let Some(record) = &mut versions.local {
            record.id = remote.id;
            if matches!(decision, Decision::Write) {
                self.offer(
                    remote.id,
                    span,
                    service.revision,
                    Some(record),
                    remote.bytes(),
                );
            } else {
                record.edit(remote.note)?;
            }
        } else {
            versions.local = Some(remote);
        }
        Ok(())
    }
}
