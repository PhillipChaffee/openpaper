//! Owner-scoped combined history and resource generations.
use crate::{Failure, Reply, Result, auth::Principal, ok};
use openpaper_core::resource_feed::{ResourceChange, ResourceEvent, ResourcePageV2};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde_json::{Value, json};

pub(crate) fn head(
    db: &Connection,
    owner: &str,
    epoch: &str,
    kind: &str,
    id: &str,
) -> Result<Option<(u32, bool)>> {
    Ok(db.query_row("SELECT generation,live FROM resource_heads WHERE owner=?1 AND epoch=?2 AND kind=?3 AND id=?4",params![owner,epoch,kind,id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?)
}

pub(crate) fn barrier(db: &Connection, owner: &str, epoch: &str) -> Result<()> {
    db.execute("UPDATE resource_streams SET barrier=(SELECT coalesce(max(position),0) FROM mutation_changes WHERE owner=?1 AND epoch=?2) WHERE owner=?1 AND epoch=?2 AND barrier IS NULL",params![owner,epoch])?;
    Ok(())
}

pub(crate) fn freeze(
    db: &Connection,
    owner: &str,
    epoch: &str,
    kind: &str,
    id: &str,
) -> Result<()> {
    db.execute("UPDATE resource_events SET body=(SELECT body FROM objects WHERE owner=?1 AND kind=?3 AND id=?4) WHERE owner=?1 AND epoch=?2 AND position=(SELECT position FROM resource_heads WHERE owner=?1 AND epoch=?2 AND kind=?3 AND id=?4 AND live=1)",params![owner,epoch,kind,id])?;
    Ok(())
}

pub(crate) fn resource(
    db: &Connection,
    owner: &str,
    epoch: &str,
    kind: &str,
    id: &str,
    live: bool,
) -> Result<()> {
    let prior = head(db, owner, epoch, kind, id)?;
    let generation = match prior {
        Some((n, false)) if live => n.checked_add(1).ok_or(Failure(500))?,
        Some((n, _)) => n,
        None => 1,
    };
    let action = if live { "put" } else { "delete" };
    let position:u32=db.query_row("INSERT INTO resource_events SELECT ?1,?2,coalesce(max(position),0)+1,?3,?4,?5,?6,NULL,NULL FROM resource_events WHERE owner=?1 AND epoch=?2 RETURNING position",params![owner,epoch,action,kind,id,generation],|r|r.get(0))?;
    db.execute("INSERT INTO resource_heads VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(owner,epoch,kind,id) DO UPDATE SET generation=excluded.generation,live=excluded.live,position=excluded.position",params![owner,epoch,kind,id,generation,live,position])?;
    Ok(())
}

pub(crate) fn typed(db: &Connection, owner: &str, epoch: &str, position: u32) -> Result<()> {
    db.execute("INSERT INTO resource_events SELECT ?1,?2,coalesce(max(position),0)+1,'typed',NULL,NULL,NULL,NULL,?3 FROM resource_events WHERE owner=?1 AND epoch=?2",params![owner,epoch,position])?;
    Ok(())
}

pub(crate) fn ensure(db: &Connection, owner: &str, epoch: &str) -> Result<()> {
    if db.execute(
        "INSERT OR IGNORE INTO resource_streams VALUES (?1,?2,?3,NULL)",
        params![owner, epoch, crate::identifier("stream")],
    )? == 0
    {
        return Ok(());
    }
    let mut history = db.prepare(
        "SELECT position FROM mutation_changes WHERE owner=?1 AND epoch=?2 ORDER BY position",
    )?;
    for row in history.query_map(params![owner, epoch], |r| r.get::<_, u32>(0))? {
        typed(db, owner, epoch, row?)?;
    }
    let mut removed = db.prepare(
        "SELECT item FROM projection_deletions WHERE owner=?1 AND epoch=?2 ORDER BY item",
    )?;
    for row in removed.query_map(params![owner, epoch], |r| r.get::<_, String>(0))? {
        resource(db, owner, epoch, "items", &row?, false)?;
        barrier(db, owner, epoch)?;
    }
    let mut objects=db.prepare("SELECT kind,id,CASE WHEN json_valid(body) THEN (body=json_object('id',id) AND kind='items') OR (kind='libraries' AND id=(SELECT library FROM accounts WHERE id=?1) AND body=json_object('id',id,'name','Library')) ELSE 0 END FROM objects WHERE owner=?1 ORDER BY kind,id")?;
    for row in objects.query_map([owner], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, bool>(2)?,
        ))
    })? {
        let (kind, id, bare) = row?;
        resource(db, owner, epoch, &kind, &id, true)?;
        if !(bare && (kind == "libraries" || id.parse::<openpaper_core::ids::ItemId>().is_ok())) {
            barrier(db, owner, epoch)?;
        }
    }
    crate::projection::repair_legacy_deleted(db, owner, epoch)?;
    Ok(())
}

// A fresh replica may start at any generation, but subsequent generations must be consecutive.
// Only trim a prefix, and keep the final deletion in it to clear the old item and its fields.
// Non-Add typed edits can observe the exact item set or order, so preserve their deletion boundaries.
fn compact_deletions(db: &Connection, owner: &str) -> Result<()> {
    db.execute(
        "WITH history AS (
            SELECT e.epoch,e.position,e.kind,e.id,e.action, sum(CASE
                WHEN e.action <> 'typed' THEN 0
                WHEN NOT coalesce(json_valid(m.record),0) THEN 1
                WHEN json_type(m.record,'$.effect') = 'null'
                  OR json_extract(m.record,'$.effect.command') = 'Add' THEN 0
                ELSE 1 END) OVER (PARTITION BY e.epoch ORDER BY e.position) AS phase
            FROM resource_events e LEFT JOIN mutation_changes m
              ON (m.owner,m.epoch,m.position) = (e.owner,e.epoch,e.typed_position)
            WHERE e.owner=?1
        ), deletions AS (
            SELECT epoch,position,phase,
              min(phase) OVER (PARTITION BY epoch,kind,id) AS first_phase,
              max(position) OVER (PARTITION BY epoch,kind,id,phase) AS last_position
            FROM history WHERE action='delete'
        )
        DELETE FROM resource_events WHERE owner=?1 AND (epoch,position) IN
          (SELECT epoch,position FROM deletions WHERE phase=first_phase AND position<last_position)",
        [owner],
    )?;
    Ok(())
}

/// Starts a fresh recoverable baseline if historical documents exceed the remaining capacity.
pub(crate) fn bound_history(db: &Connection, owner: &str, available: i64) -> Result<()> {
    let archives: i64 = db.query_row(
        "SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM resource_events WHERE owner=?1",
        [owner],
        |r| r.get(0),
    )?;
    if archives <= available {
        return Ok(());
    }
    db.execute_batch("CREATE TEMP TABLE IF NOT EXISTS resource_positions(epoch TEXT,old INTEGER,fresh INTEGER,PRIMARY KEY(epoch,old)); DELETE FROM resource_positions;")?;
    db.execute(
        "DELETE FROM resource_events WHERE owner=?1 AND body IS NOT NULL",
        [owner],
    )?;
    compact_deletions(db, owner)?;
    db.execute("INSERT INTO resource_positions SELECT epoch,position,row_number() OVER(PARTITION BY epoch ORDER BY position) FROM resource_events WHERE owner=?1",[owner])?;
    db.execute(
        "UPDATE resource_events SET position=-position WHERE owner=?1",
        [owner],
    )?;
    db.execute("UPDATE resource_events AS e SET position=(SELECT fresh FROM resource_positions WHERE epoch=e.epoch AND old=-e.position) WHERE owner=?1",[owner])?;
    db.execute("UPDATE resource_heads AS h SET position=(SELECT fresh FROM resource_positions WHERE epoch=h.epoch AND old=h.position) WHERE owner=?1",[owner])?;
    db.execute(
        "UPDATE resource_streams SET stream=?2 WHERE owner=?1",
        params![owner, crate::identifier("stream")],
    )?;
    Ok(())
}

pub(crate) fn recovery(error: &str, cursor: &Value) -> Reply {
    Reply {
        status: 426,
        body: json!({"status":426,"error":error,"recover":"/v2/changes","restart_cursor":null,"previous_cursor":cursor,"pending":"preserve_original_bytes"}),
        cookie: None,
    }
}

pub(crate) fn pull(db: &Connection, p: &Principal, req: &Value, now: i64) -> Result<Reply> {
    p.require("read")?;
    let (server, epoch, library) = crate::protocol::identity(db, p)?;
    if req["epoch"].as_str() != Some(&epoch) {
        return Err(Failure(409));
    }
    let limit = req
        .get("limit")
        .map_or(Some(64), Value::as_u64)
        .filter(|n| (1..=256).contains(n))
        .ok_or(Failure(400))?;
    ensure(db, &p.owner, &epoch)?;
    crate::projection::ensure(
        db,
        &p.owner,
        &epoch,
        library.parse().map_err(|_| Failure(500))?,
    )?;
    let stream: String = db.query_row(
        "SELECT stream FROM resource_streams WHERE owner=?1 AND epoch=?2",
        params![p.owner, epoch],
        |r| r.get(0),
    )?;
    let latest: u32 = db.query_row(
        "SELECT coalesce(max(position),0) FROM resource_events WHERE owner=?1 AND epoch=?2",
        params![p.owner, epoch],
        |r| r.get(0),
    )?;
    let (start, boundary) = if req["cursor"].is_null() {
        (0, latest)
    } else {
        let token = req["cursor"].as_str().ok_or(Failure(400))?;
        let (prior,start,high):(String,u32,u32)=db.query_row("SELECT stream,position,high_water FROM resource_cursors WHERE token=?1 AND owner=?2 AND epoch=?3",params![token,p.owner,epoch],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?.ok_or(Failure(404))?;
        if prior != stream {
            return Ok(recovery("resource_history_rebased", &req["cursor"]));
        }
        (start, if start == high { latest } else { high })
    };
    let mut query=db.prepare("SELECT e.position,e.action,e.kind,e.id,e.generation,coalesce(e.body,o.body),m.record FROM resource_events e LEFT JOIN objects o ON o.owner=e.owner AND o.kind=e.kind AND o.id=e.id LEFT JOIN mutation_changes m ON m.owner=e.owner AND m.epoch=e.epoch AND m.position=e.typed_position WHERE e.owner=?1 AND e.epoch=?2 AND e.position>?3 AND e.position<=?4 ORDER BY e.position LIMIT ?5")?;
    let mut rows = query.query(params![
        p.owner,
        epoch,
        start,
        boundary,
        i64::try_from(limit).map_err(|_| Failure(400))?
    ])?;
    let mut events = Vec::new();
    let mut size = 0;
    while let Some(row) = rows.next()? {
        let change = match row.get::<_, String>(1)?.as_str() {
            "typed" => ResourceChange::Typed {
                record: serde_json::from_str(&row.get::<_, String>(6)?)
                    .map_err(|_| Failure(500))?,
            },
            "delete" => ResourceChange::Delete {
                kind: row.get(2)?,
                id: row.get(3)?,
                generation: row.get(4)?,
            },
            "put" => ResourceChange::Put {
                kind: row.get(2)?,
                id: row.get(3)?,
                generation: row.get(4)?,
                body: serde_json::from_str(&row.get::<_, String>(5)?).map_err(|_| Failure(500))?,
            },
            _ => return Err(Failure(500)),
        };
        let event = ResourceEvent {
            position: row.get(0)?,
            change,
        };
        size += serde_json::to_vec(&event).map_err(|_| Failure(500))?.len();
        if size > crate::http::MAX_BODY && !events.is_empty() {
            break;
        }
        events.push(event);
    }
    let next = events.last().map_or(start, |e| e.position);
    let cursor:String=db.query_row("INSERT INTO resource_cursors VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(owner,epoch,stream,position,high_water) DO UPDATE SET position=excluded.position RETURNING token",params![p.owner,epoch,stream,next,boundary,crate::identifier("cursor")],|r|r.get(0))?;
    let destination =
        serde_json::from_value(json!({"server":server,"account":p.owner,"library":library}))
            .map_err(|_| Failure(500))?;
    let page = ResourcePageV2 {
        version: 2,
        destination,
        epoch: epoch.parse().map_err(|_| Failure(500))?,
        stream,
        start,
        high_water: boundary,
        cursor,
        events,
    };
    crate::lease::contact(db, p, &epoch, now)?;
    Ok(ok(json!(page)))
}
