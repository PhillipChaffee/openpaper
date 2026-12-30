//! Owner-private, conditional article favorites with a bounded latest-state feed.
use crate::{Failure, Reply, Result, auth::Principal, feed, lease, ok, protocol};
use openpaper_core::{
    ids::{IncarnationId, ItemId},
    wire::ConnectedDestination,
};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde_json::{Value, json};

struct Scope<'a> {
    owner: &'a str,
    epoch: String,
    destination: &'a Value,
}

impl<'a> Scope<'a> {
    fn read(db: &Connection, p: &'a Principal, body: &'a Value, fields: &[&str]) -> Result<Self> {
        let object = body.as_object().ok_or(Failure(400))?;
        if object.len() != fields.len() || fields.iter().any(|field| !object.contains_key(*field)) {
            return Err(Failure(400));
        }
        let _: ConnectedDestination =
            serde_json::from_value(body["destination"].clone()).map_err(|_| Failure(400))?;
        let epoch = body["epoch"].as_str().ok_or(Failure(400))?;
        epoch.parse::<IncarnationId>().map_err(|_| Failure(400))?;
        let (server, current, library) = protocol::identity(db, p)?;
        if body["destination"] != json!({"server":server,"account":p.owner,"library":library}) {
            return Err(Failure(403));
        }
        if epoch != current {
            return Err(Failure(409));
        }
        Ok(Self {
            owner: &p.owner,
            epoch: current,
            destination: &body["destination"],
        })
    }

    fn latest(&self, db: &Connection) -> Result<u32> {
        Ok(db.query_row(
            "SELECT coalesce(max(revision),0) FROM favorites WHERE owner=?1 AND epoch=?2",
            params![self.owner, self.epoch],
            |row| row.get(0),
        )?)
    }
}

fn number(body: &Value, field: &str) -> Result<u32> {
    body[field]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or(Failure(400))
}

fn entry(item: &str, generation: u32, revision: u32, favorite: bool) -> Value {
    json!({"item":item,"generation":generation,"revision":revision,"favorite":favorite})
}

struct Assignment<'a> {
    item: &'a str,
    generation: u32,
    expected: u32,
    favorite: bool,
}

impl<'a> Assignment<'a> {
    fn read(body: &'a Value) -> Result<Self> {
        let item = body["item"].as_str().ok_or(Failure(400))?;
        item.parse::<ItemId>().map_err(|_| Failure(400))?;
        let generation = number(body, "generation")?;
        if generation == 0 {
            return Err(Failure(400));
        }
        Ok(Self {
            item,
            generation,
            expected: number(body, "expected_revision")?,
            favorite: body["favorite"].as_bool().ok_or(Failure(400))?,
        })
    }

    fn obsolete(&self, db: &Connection, scope: &Scope<'_>) -> Result<Option<Reply>> {
        let (generation, live) =
            feed::head(db, scope.owner, &scope.epoch, "items", self.item)?.ok_or(Failure(404))?;
        if live && generation == self.generation {
            return Ok(None);
        }
        let status = if live { 409 } else { 404 };
        if generation < self.generation {
            return Err(Failure(status));
        }
        Ok(Some(Reply {
            status,
            body: json!({"status":status,"error":"favorite_obsolete",
                "destination":scope.destination,"epoch":scope.epoch,
                "item":self.item,"generation":self.generation}),
            cookie: None,
        }))
    }

    fn apply(&self, db: &Connection, scope: &Scope<'_>) -> Result<Value> {
        let generation = self.generation;
        let prior: Option<(u32, bool)> = db.query_row(
            "SELECT revision,favorite FROM favorites WHERE owner=?1 AND epoch=?2 AND item=?3 AND generation=?4",
            params![scope.owner,scope.epoch,self.item,generation], |row| Ok((row.get(0)?,row.get(1)?)),
        ).optional()?;
        if self.expected > prior.map_or(0, |(revision, _)| revision) {
            return Err(Failure(409));
        }
        let (revision, favorite) = match prior {
            Some((revision, value)) if self.expected < revision || self.favorite == value => {
                (revision, value)
            }
            _ => (self.store(db, scope)?, self.favorite),
        };
        Ok(entry(self.item, generation, revision, favorite))
    }

    fn store(&self, db: &Connection, scope: &Scope<'_>) -> Result<u32> {
        let revision = scope.latest(db)?.checked_add(1).ok_or(Failure(409))?;
        db.execute(
            "INSERT INTO favorites VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(owner,epoch,item,generation)
             DO UPDATE SET revision=excluded.revision,favorite=excluded.favorite",
            params![scope.owner,scope.epoch,self.item,self.generation,revision,self.favorite],
        )?;
        // Preserve article cursor images when this independent feed reaches the account limit.
        if feed::archive_bytes(db, scope.owner)? > protocol::account_available(db, scope.owner)? {
            return Err(Failure(413));
        }
        Ok(revision)
    }
}

/// Conditionally assign a favorite under the current direct-write fence.
pub(super) fn set(
    db: &Connection,
    p: &Principal,
    body: &Value,
    now: i64,
    incarnation: Option<&str>,
) -> Result<Reply> {
    p.require("write")?;
    let scope = Scope::read(
        db,
        p,
        body,
        &[
            "destination",
            "epoch",
            "item",
            "generation",
            "expected_revision",
            "favorite",
        ],
    )?;
    let assignment = Assignment::read(body)?;
    if let Some(recovery) = lease::direct_fence(db, p, &scope.epoch, now, incarnation)? {
        return Ok(recovery);
    }
    if let Some(obsolete) = assignment.obsolete(db, &scope)? {
        return Ok(obsolete);
    }
    let result = assignment.apply(db, &scope)?;
    lease::contact(db, p, &scope.epoch, now)?;
    Ok(ok(
        json!({"destination":scope.destination,"epoch":scope.epoch,"entry":result}),
    ))
}

/// Return at most 64 latest rows after the acknowledged revision.
pub(super) fn changes(db: &Connection, p: &Principal, body: &Value) -> Result<Reply> {
    p.require("read")?;
    let scope = Scope::read(db, p, body, &["destination", "epoch", "after"])?;
    let after = number(body, "after")?;
    if after > scope.latest(db)? {
        return Err(Failure(409));
    }
    let mut stmt = db.prepare(
        "SELECT item,generation,revision,favorite FROM favorites WHERE owner=?1 AND epoch=?2 AND revision>?3 ORDER BY revision LIMIT 65",
    )?;
    let mut entries = stmt
        .query_map(params![scope.owner, scope.epoch, after], |row| {
            Ok(entry(
                &row.get::<_, String>(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let more = entries.len() > 64;
    entries.truncate(64);
    Ok(ok(
        json!({"destination":scope.destination,"epoch":scope.epoch,"after":after,"entries":entries,"more":more}),
    ))
}

/// Export each current favorite state, including earlier epochs, in stable order.
pub(super) fn export(db: &Connection, owner: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT item,generation,revision,favorite,epoch FROM favorites WHERE owner=?1 ORDER BY epoch,item,generation",
    )?;
    let rows = stmt.query_map([owner], |row| {
        let mut value = entry(
            &row.get::<_, String>(0)?,
            row.get(1)?,
            row.get(2)?,
            row.get(3)?,
        );
        value["epoch"] = json!(row.get::<_, String>(4)?);
        Ok(value)
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
