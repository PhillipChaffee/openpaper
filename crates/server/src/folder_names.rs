//! Private, write-once names for confirmed folders, independent of the typed change streams.
use crate::{Failure, Reply, Result, auth::Principal, field, lease, ok, projection, protocol};
use openpaper_core::{ids::FolderId, library::LibraryState};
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

fn confirmed<'a>(state: &LibraryState, value: &'a Value) -> Result<&'a str> {
    let id = value.as_str().ok_or(Failure(400))?;
    let folder = id.parse::<FolderId>().map_err(|_| Failure(400))?;
    if !state.contains_folder(folder) {
        return Err(Failure(404));
    }
    Ok(id)
}

fn name(db: &Connection, owner: &str, epoch: &str, folder: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT name FROM folder_names WHERE owner=?1 AND epoch=?2 AND folder=?3",
            params![owner, epoch, folder],
            |row| row.get(0),
        )
        .optional()?)
}

/// Assign the first name for an owned folder under the current direct-write fence.
pub(super) fn assign(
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
    let folder = confirmed(&state, &body["folder"])?;
    let label = field(body, "name")?;
    if label.len() > 128 || label.trim() != label || label.chars().any(char::is_control) {
        return Err(Failure(400));
    }
    match name(db, &p.owner, &epoch, folder)? {
        Some(prior) if prior != label => return Err(Failure(409)),
        None => {
            db.execute(
                "INSERT INTO folder_names(owner,epoch,folder,name) VALUES (?1,?2,?3,?4)",
                params![p.owner, epoch, folder, label],
            )?;
            protocol::account_capacity(db, &p.owner)?;
        }
        Some(_) => {}
    }
    lease::contact(db, p, &epoch, now)?;
    Ok(ok(
        json!({"destination":body["destination"],"epoch":epoch,"folder":folder,"name":label}),
    ))
}

/// Look up confirmed folder names in request order.
pub(super) fn lookup(db: &Connection, p: &Principal, body: &Value) -> Result<Reply> {
    p.require("read")?;
    let folders = body["folders"]
        .as_array()
        .filter(|f| (1..=64).contains(&f.len()))
        .ok_or(Failure(400))?;
    let (epoch, state) = scope(db, p, body)?;
    let mut seen = HashSet::new();
    let mut names = Vec::with_capacity(folders.len());
    for value in folders {
        let folder = confirmed(&state, value)?;
        if !seen.insert(folder) {
            return Err(Failure(400));
        }
        names.push(json!({"folder":folder,"name":name(db,&p.owner,&epoch,folder)?}));
    }
    Ok(ok(
        json!({"destination":body["destination"],"epoch":epoch,"names":names}),
    ))
}

/// Export current and historical epoch names in deterministic order.
pub(super) fn export(db: &Connection, owner: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT epoch,folder,name FROM folder_names WHERE owner=?1 ORDER BY epoch,folder",
    )?;
    let rows = stmt.query_map([owner], |row| {
        let (epoch, folder, name): (String, String, String) =
            (row.get(0)?, row.get(1)?, row.get(2)?);
        Ok(json!({"epoch":epoch,"folder":folder,"name":name}))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
