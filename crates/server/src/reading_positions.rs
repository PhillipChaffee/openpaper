//! Owner-private conditional positions for an exact live plaintext article.
use super::article_scope::{Scope, number};
use crate::{Failure, Reply, Result, auth::Principal, feed, lease, ok, protocol};
use openpaper_core::{
    ids::{BlobId, ItemId},
    wire::ConnectedDestination,
};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde_json::{Value, json};

// The HTTP transport first validates JSON into a Value, which discards duplicate keys.
// Walk its original object members and validate the sole nested object as a typed destination.
pub(super) fn verify_transport(body: &Value, raw: &[u8]) -> Result<()> {
    let fields = body.as_object().ok_or(Failure(400))?;
    let mut rest = raw.trim_ascii().strip_prefix(b"{").ok_or(Failure(400))?;
    for index in 0..fields.len() {
        if index > 0 {
            rest = rest.trim_ascii().strip_prefix(b",").ok_or(Failure(400))?;
        }
        rest = member(rest)?;
    }
    if rest.trim_ascii() != b"}" {
        return Err(Failure(400));
    }
    Ok(())
}

fn member(raw: &[u8]) -> Result<&[u8]> {
    let mut names = serde_json::Deserializer::from_slice(raw).into_iter::<String>();
    let name = names
        .next()
        .ok_or(Failure(400))?
        .map_err(|_| Failure(400))?;
    let value = raw[names.byte_offset()..]
        .trim_ascii()
        .strip_prefix(b":")
        .ok_or(Failure(400))?;
    let mut values = serde_json::Deserializer::from_slice(value).into_iter::<Value>();
    values
        .next()
        .ok_or(Failure(400))?
        .map_err(|_| Failure(400))?;
    let (raw_value, rest) = value.split_at(values.byte_offset());
    if name == "destination" {
        let _: ConnectedDestination =
            serde_json::from_slice(raw_value).map_err(|_| Failure(400))?;
    }
    Ok(rest)
}

struct ExactArticle<'a> {
    item: &'a str,
    generation: u32,
    digest: &'a str,
}

#[derive(Clone, Copy)]
struct Position {
    revision: u32,
    offset: u32,
}

impl<'a> ExactArticle<'a> {
    fn read(body: &'a Value) -> Result<Self> {
        let item = body["item"].as_str().ok_or(Failure(400))?;
        item.parse::<ItemId>().map_err(|_| Failure(400))?;
        let generation = number(body, "generation")?;
        if generation == 0 {
            return Err(Failure(400));
        }
        let digest = body["digest"].as_str().ok_or(Failure(400))?;
        digest.parse::<BlobId>().map_err(|_| Failure(400))?;
        Ok(Self {
            item,
            generation,
            digest,
        })
    }

    fn scalar_count(&self, db: &Connection, scope: &Scope<'_>) -> Result<u32> {
        scope.require_live_item(db, self.item, self.generation)?;
        let data: String = db
            .query_row(
                "SELECT body FROM objects WHERE owner=?1 AND kind='items' AND id=?2",
                params![scope.owner, self.item],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(Failure(404))?;
        let body: Value = serde_json::from_str(&data).map_err(|_| Failure(500))?;
        let text = body["text"]
            .as_str()
            .filter(|text| !text.is_empty())
            .ok_or(Failure(409))?;
        if self.digest != BlobId::of(text.as_bytes()).to_string() {
            return Err(Failure(422));
        }
        u32::try_from(text.chars().count()).map_err(|_| Failure(500))
    }

    fn prior(&self, db: &Connection, scope: &Scope<'_>, count: u32) -> Result<Option<Position>> {
        let prior = db.query_row(
            "SELECT revision,offset FROM reading_positions WHERE owner=?1 AND epoch=?2 AND item=?3 AND generation=?4 AND digest=?5",
            params![scope.owner,scope.epoch,self.item,self.generation,self.digest],
            |row| Ok(Position { revision: row.get(0)?, offset: row.get(1)? }),
        ).optional()?;
        if prior.is_some_and(|position| position.revision == 0 || position.offset >= count) {
            return Err(Failure(500));
        }
        Ok(prior)
    }

    fn store(&self, db: &Connection, scope: &Scope<'_>, position: Position) -> Result<()> {
        db.execute(
            "INSERT INTO reading_positions VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(owner,epoch,item,generation,digest)
             DO UPDATE SET revision=excluded.revision,offset=excluded.offset",
            params![scope.owner,scope.epoch,self.item,self.generation,self.digest,position.revision,position.offset],
        )?;
        // Private positions must fit without compacting the article history.
        if feed::archive_bytes(db, scope.owner)? > protocol::account_available(db, scope.owner)? {
            return Err(Failure(413));
        }
        Ok(())
    }

    fn reply(&self, scope: &Scope<'_>, position: Option<Position>) -> Reply {
        let revision = position.map_or(0, |p| p.revision);
        let offset = position.map(|p| p.offset);
        ok(
            json!({"destination":scope.destination,"epoch":scope.epoch,"entry":{
            "item":self.item,"generation":self.generation,"digest":self.digest,"revision":revision,"offset":offset}}),
        )
    }
}

const LOOKUP_FIELDS: &[&str] = &["destination", "epoch", "item", "generation", "digest"];
const WRITE_FIELDS: &[&str] = &[
    "destination",
    "epoch",
    "item",
    "generation",
    "digest",
    "expected_revision",
    "offset",
];

/// Read a position for the exact current article text and generation.
pub(super) fn get(db: &Connection, p: &Principal, body: &Value) -> Result<Reply> {
    p.require("read")?;
    let scope = Scope::read(db, p, body, LOOKUP_FIELDS)?;
    let article = ExactArticle::read(body)?;
    let count = article.scalar_count(db, &scope)?;
    let prior = article.prior(db, &scope, count)?;
    Ok(article.reply(&scope, prior))
}

/// Set a position conditionally under the current direct-write fence.
pub(super) fn set(
    db: &Connection,
    p: &Principal,
    body: &Value,
    now: i64,
    incarnation: Option<&str>,
) -> Result<Reply> {
    p.require("write")?;
    let scope = Scope::read(db, p, body, WRITE_FIELDS)?;
    let article = ExactArticle::read(body)?;
    let expected = number(body, "expected_revision")?;
    let offset = number(body, "offset")?;
    if let Some(recovery) = lease::direct_fence(db, p, &scope.epoch, now, incarnation)? {
        return Ok(recovery);
    }
    let count = article.scalar_count(db, &scope)?;
    if offset >= count {
        return Err(Failure(400));
    }
    let prior = article.prior(db, &scope, count)?;
    let revision = prior.map_or(0, |p| p.revision);
    if expected > revision {
        return Err(Failure(409));
    }
    let position =
        if let Some(current) = prior.filter(|p| expected < p.revision || offset == p.offset) {
            current
        } else {
            let position = Position {
                revision: revision.checked_add(1).ok_or(Failure(409))?,
                offset,
            };
            article.store(db, &scope, position)?;
            position
        };
    lease::contact(db, p, &scope.epoch, now)?;
    Ok(article.reply(&scope, Some(position)))
}

/// Export private positions across exact article keys and epochs in stable order.
pub(super) fn export(db: &Connection, owner: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT epoch,item,generation,digest,revision,offset FROM reading_positions WHERE owner=?1 ORDER BY epoch,item,generation,digest",
    )?;
    let rows = stmt.query_map([owner], |row| {
        Ok(json!({"epoch":row.get::<_,String>(0)?,"item":row.get::<_,String>(1)?,"generation":row.get::<_,u32>(2)?,
            "digest":row.get::<_,String>(3)?,"revision":row.get::<_,u32>(4)?,"offset":row.get::<_,u32>(5)?}))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
