//! Owner-private conditional positions for an exact live plaintext article.
use super::article_scope::{ExactArticle, Scope, number};
use crate::{Failure, Reply, Result, auth::Principal, feed, lease, ok, protocol};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde_json::{Value, json};

#[derive(Clone, Copy)]
struct Position {
    revision: u32,
    offset: u32,
}

impl ExactArticle<'_> {
    fn scalar_count(&self, db: &Connection, scope: &Scope<'_>) -> Result<u32> {
        u32::try_from(self.plaintext(db, scope)?.chars().count()).map_err(|_| Failure(500))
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
