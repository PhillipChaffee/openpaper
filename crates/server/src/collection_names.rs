//! Private, write-once names for confirmed folders and tags, independent of the typed change streams.
use crate::{Failure, Reply, Result, auth::Principal, field, lease, ok, projection, protocol};
use openpaper_core::library::LibraryState;
use rusqlite::{Connection, OptionalExtension as _, params};
use serde_json::{Value, json};
use std::collections::HashSet;

fn scope(db: &Connection, p: &Principal, body: &Value) -> Result<(String, LibraryState)> {
    let (server, epoch, library) = protocol::identity(db, p)?;
    if body["destination"] != json!({"server":server,"account":p.owner,"library":library}) {
        return Err(Failure(403));
    }
    if field(body, "epoch")? != epoch {
        return Err(Failure(409));
    }
    let state = projection::state(
        db,
        &p.owner,
        &epoch,
        library.parse().map_err(|_| Failure(500))?,
    )?;
    Ok((epoch, state))
}

#[derive(Clone, Copy)]
pub(super) enum Collection {
    Folder,
    Tag,
}

impl Collection {
    const fn key(self) -> &'static str {
        match self {
            Self::Folder => "folder",
            Self::Tag => "tag",
        }
    }

    fn confirmed<'a>(self, state: &LibraryState, value: &'a Value) -> Result<&'a str> {
        let id = value.as_str().ok_or(Failure(400))?;
        let known = match self {
            Self::Folder => state.contains_folder(id.parse().map_err(|_| Failure(400))?),
            Self::Tag => state.contains_tag(id.parse().map_err(|_| Failure(400))?),
        };
        known.then_some(id).ok_or(Failure(404))
    }

    fn name(self, db: &Connection, owner: &str, epoch: &str, id: &str) -> Result<Option<String>> {
        let sql = match self {
            Self::Folder => {
                "SELECT name FROM folder_names WHERE owner=?1 AND epoch=?2 AND folder=?3"
            }
            Self::Tag => "SELECT name FROM tag_names WHERE owner=?1 AND epoch=?2 AND tag=?3",
        };
        Ok(db
            .query_row(sql, params![owner, epoch, id], |row| row.get(0))
            .optional()?)
    }

    /// Assign the first name for an owned collection under the current direct-write fence.
    pub(super) fn assign(
        self,
        db: &Connection,
        p: &Principal,
        body: &Value,
        now: i64,
        incarnation: Option<&str>,
    ) -> Result<Reply> {
        p.require("write")?;
        let (epoch, state) = scope(db, p, body)?;
        if let Some(recovery) = lease::direct_fence(db, p, &epoch, now, incarnation)? {
            return Ok(recovery);
        }
        let id = self.confirmed(&state, &body[self.key()])?;
        let label = field(body, "name")?;
        if label.len() > 128 || label.trim() != label || label.chars().any(char::is_control) {
            return Err(Failure(400));
        }
        match self.name(db, &p.owner, &epoch, id)? {
            Some(prior) if prior != label => return Err(Failure(409)),
            None => {
                let sql = match self {
                    Self::Folder => {
                        "INSERT INTO folder_names(owner,epoch,folder,name) VALUES (?1,?2,?3,?4)"
                    }
                    Self::Tag => "INSERT INTO tag_names(owner,epoch,tag,name) VALUES (?1,?2,?3,?4)",
                };
                db.execute(sql, params![p.owner, epoch, id, label])?;
                protocol::account_capacity(db, &p.owner)?;
            }
            Some(_) => {}
        }
        lease::contact(db, p, &epoch, now)?;
        Ok(ok(
            json!({"destination":body["destination"],"epoch":epoch,(self.key()):id,"name":label}),
        ))
    }

    /// Look up confirmed collection names in request order.
    pub(super) fn lookup(self, db: &Connection, p: &Principal, body: &Value) -> Result<Reply> {
        p.require("read")?;
        let key = match self {
            Self::Folder => "folders",
            Self::Tag => "tags",
        };
        let ids = body[key]
            .as_array()
            .filter(|ids| (1..=crate::COLLECTION_BATCH_LIMIT).contains(&ids.len()))
            .ok_or(Failure(400))?;
        let (epoch, state) = scope(db, p, body)?;
        let mut seen = HashSet::new();
        let mut names = Vec::with_capacity(ids.len());
        for value in ids {
            let id = self.confirmed(&state, value)?;
            if !seen.insert(id) {
                return Err(Failure(400));
            }
            let name = self.name(db, &p.owner, &epoch, id)?;
            names.push(json!({(self.key()):id,"name":name}));
        }
        Ok(ok(
            json!({"destination":body["destination"],"epoch":epoch,"names":names}),
        ))
    }

    /// Export current and historical epoch names in deterministic order.
    pub(super) fn export(self, db: &Connection, owner: &str) -> Result<Vec<Value>> {
        let sql = match self {
            Self::Folder => {
                "SELECT epoch,folder,name FROM folder_names WHERE owner=?1 ORDER BY epoch,folder"
            }
            Self::Tag => "SELECT epoch,tag,name FROM tag_names WHERE owner=?1 ORDER BY epoch,tag",
        };
        let mut stmt = db.prepare(sql)?;
        let rows = stmt.query_map([owner], |row| {
            let (epoch, id, name): (String, String, String) =
                (row.get(0)?, row.get(1)?, row.get(2)?);
            Ok(json!({"epoch":epoch,(self.key()):id,"name":name}))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}
