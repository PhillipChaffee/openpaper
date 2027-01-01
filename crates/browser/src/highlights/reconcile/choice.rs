//! Bind each explicit choice to the exact versions displayed for one selection.
use super::{Checked, INVALID, Span, Versions, fingerprint, input};
use crate::highlights::{ACTION_LIMIT, record::selection, wire};
use openpaper_core::{
    highlight::SelectionIndex,
    ids::{AnnotationId, BlobId},
};
use serde_json::{Value, json};

pub(super) const CHANGED: &str = "Annotation choice changed";

pub(super) struct Choice {
    key: BlobId,
    local: bool,
    pub(super) fresh: AnnotationId,
}

pub(super) fn parse(raw: &str, token: &str) -> Checked<Option<Choice>> {
    let action = wire::object(raw.as_bytes(), ACTION_LIMIT).map_err(|_| INVALID)?;
    if action["token"].as_str() != Some(token) {
        return Err(INVALID);
    }
    match action["op"].as_str() {
        Some("sync") => {
            wire::exact(&action, 2).map_err(|_| INVALID)?;
            Ok(None)
        }
        Some("resolve") => {
            wire::exact(&action, 5).map_err(|_| INVALID)?;
            let key = action["key"]
                .as_str()
                .ok_or(INVALID)?
                .parse()
                .map_err(|_| INVALID)?;
            let local = match action["choice"].as_str() {
                Some("local") => true,
                Some("remote") => false,
                _ => return Err(INVALID),
            };
            Ok(Some(Choice {
                key,
                local,
                fresh: input::annotation(&action["fresh"])?,
            }))
        }
        _ => Err(INVALID),
    }
}

impl Versions<'_> {
    pub(super) fn resolve(&mut self, request: &Choice, key: BlobId) -> Checked<super::Decision> {
        use super::Decision;
        if key != request.key {
            return Err(CHANGED);
        }
        // Even choosing the service note cannot cancel a dispatched delete.
        // Save the selected content on a fresh ID before releasing that span.
        if self.deleting() {
            let local = self.local.as_mut().ok_or(INVALID)?;
            local.id = request.fresh;
            if !request.local {
                local.edit(self.remote.as_ref().ok_or(INVALID)?.record.note.clone())?;
            }
            return Ok(Decision::Retire);
        }
        if !request.local {
            return Ok(Decision::Adopt);
        }
        if self.remote.is_none() {
            self.local.as_mut().ok_or(INVALID)?.id = request.fresh;
        }
        Ok(Decision::Write)
    }

    pub(super) fn key(&self, scope: &Value, token: &str, span: Span) -> BlobId {
        let local = self
            .local
            .as_ref()
            .map(|record| (record.id, record.revision, fingerprint(&record.note)));
        let remote = self.remote.as_ref().map(|service| {
            (
                service.record.id,
                service.revision,
                fingerprint(&service.record.note),
            )
        });
        let history: Vec<_> = self.history.iter().map(super::Tracked::encode).collect();
        let observation = json!([scope, token, span, local, remote, history, self.tombstones]);
        fingerprint(&observation.to_string())
    }

    pub(super) fn conflict(
        &self,
        text: &SelectionIndex<'_>,
        span: Span,
        key: BlobId,
    ) -> Checked<Value> {
        let quote = selection(text, span.0, span.1)?;
        let local = self.local.as_ref().map(|record| &record.note);
        let remote = self.remote.as_ref().map(|service| &service.record.note);
        Ok(json!({"key":key,"quote":quote,"local":local,"remote":remote}))
    }
}
