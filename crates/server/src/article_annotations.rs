//! Conditional private highlights on one verified plaintext article.
use super::article_scope::{ExactArticle, Scope, number};
use crate::{Failure, Reply, Result, auth::Principal, lease, ok};
use openpaper_core::{
    highlight::{SelectionIndex, note_fits},
    ids::{AnnotationId, ScalarOffset, ScalarRange},
};
use rusqlite::Connection;
use serde_json::{Value, json};

#[path = "article_annotations/store.rs"]
mod store;
use store::Store;
pub(super) use store::export;

const CHANGES: &[&str] = &[
    "destination",
    "epoch",
    "item",
    "generation",
    "digest",
    "after",
];
const SET: &[&str] = &[
    "destination",
    "epoch",
    "item",
    "generation",
    "digest",
    "id",
    "expected_revision",
    "start",
    "end",
    "note",
];
const MAX_TEXT_BYTES: usize = 256 * 1024;

#[derive(PartialEq, Eq)]
struct Selection {
    start: u32,
    end: u32,
    note: String,
}

impl Selection {
    fn read(body: &Value, expected: u32) -> Result<Option<Self>> {
        if body["start"].is_null() && body["end"].is_null() && body["note"].is_null() {
            return (expected > 0).then_some(None).ok_or(Failure(400));
        }
        let note = body["note"]
            .as_str()
            .filter(|s| note_fits(s))
            .ok_or(Failure(400))?;
        Ok(Some(Self {
            start: number(body, "start")?,
            end: number(body, "end")?,
            note: note.to_owned(),
        }))
    }

    fn quote_bytes(&self, text: &str) -> Result<usize> {
        let range = ScalarRange::new(
            ScalarOffset::new(u64::from(self.start)),
            ScalarOffset::new(u64::from(self.end)),
        )
        .ok_or(Failure(400))?;
        SelectionIndex::new(text)
            .quote(range)
            .map(str::len)
            .ok_or(Failure(400))
    }
}

struct Entry {
    id: String,
    revision: u32,
    selection: Option<Selection>,
}

impl Entry {
    fn wire(&self) -> Value {
        let selection = self.selection.as_ref();
        json!({"id":self.id,"revision":self.revision,"start":selection.map(|s|s.start),
            "end":selection.map(|s|s.end),"note":selection.map(|s|&s.note)})
    }
}

fn envelope(body: &Value) -> Value {
    json!({"destination":body["destination"],"epoch":body["epoch"],"item":body["item"],
        "generation":body["generation"],"digest":body["digest"]})
}

fn plaintext(db: &Connection, scope: &Scope<'_>, article: &ExactArticle<'_>) -> Result<String> {
    let text = article.plaintext(db, scope)?;
    if text.len() > MAX_TEXT_BYTES {
        return Err(Failure(413));
    }
    Ok(text)
}

pub(super) fn changes(db: &Connection, p: &Principal, body: &Value) -> Result<Reply> {
    p.require("read")?;
    let scope = Scope::read(db, p, body, CHANGES)?;
    let article = ExactArticle::read(body)?;
    let after = number(body, "after")?;
    plaintext(db, &scope, &article)?;
    let store = Store::new(db, &scope, &article);
    if after > store.latest()? {
        return Err(Failure(409));
    }
    let mut page = envelope(body);
    page["after"] = json!(after);
    page["more"] = json!(false);
    page["entries"] = json!([]);
    let (entries, more) = store.page(after, page.to_string().len())?;
    page["entries"] = Value::Array(entries);
    page["more"] = json!(more);
    Ok(ok(page))
}

pub(super) fn set(
    db: &Connection,
    p: &Principal,
    body: &Value,
    now: i64,
    incarnation: Option<&str>,
) -> Result<Reply> {
    p.require("read")?;
    p.require("write")?;
    let scope = Scope::read(db, p, body, SET)?;
    let article = ExactArticle::read(body)?;
    let id = body["id"].as_str().ok_or(Failure(400))?;
    id.parse::<AnnotationId>().map_err(|_| Failure(400))?;
    let expected = number(body, "expected_revision")?;
    let selection = Selection::read(body, expected)?;
    if let Some(recovery) = lease::direct_fence(db, p, &scope.epoch, now, incarnation)? {
        return Ok(recovery);
    }
    let text = plaintext(db, &scope, &article)?;
    let quote_bytes = selection
        .as_ref()
        .map(|s| s.quote_bytes(&text))
        .transpose()?;
    let store = Store::new(db, &scope, &article);
    let entry = assign(&store, id, expected, selection, quote_bytes)?;
    lease::contact(db, p, &scope.epoch, now)?;
    let mut result = envelope(body);
    result["entry"] = entry.wire();
    Ok(ok(result))
}

fn assign(
    store: &Store<'_>,
    id: &str,
    expected: u32,
    selection: Option<Selection>,
    quote_bytes: Option<usize>,
) -> Result<Entry> {
    let prior = store.find(id)?;
    if expected > prior.as_ref().map_or(0, |row| row.revision) {
        return Err(Failure(409));
    }
    if let Some(prior) = prior {
        if expected < prior.revision || selection == prior.selection {
            return Ok(prior);
        }
        if let Some(new) = &selection
            && prior
                .selection
                .is_none_or(|old| (old.start, old.end) != (new.start, new.end))
        {
            return Err(Failure(409));
        }
    }
    let revision = store.latest()?.checked_add(1).ok_or(Failure(409))?;
    let entry = Entry {
        id: id.to_owned(),
        revision,
        selection,
    };
    store.save(&entry, quote_bytes)?;
    Ok(entry)
}
