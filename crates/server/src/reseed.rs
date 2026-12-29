//! Authenticated pagination and acknowledgement of a fixed recovery baseline.
use crate::{Failure, Reply, Result, auth::Principal, field, lease, ok, protocol};
use openpaper_core::resource_feed::ResourcePageV2;
use rusqlite::{Connection, OptionalExtension as _, params};
use serde_json::{Value, json};

fn epoch(db: &Connection, p: &Principal, body: &Value) -> Result<String> {
    p.require("read")?;
    p.require("write")?;
    let (_, current, _) = protocol::identity(db, p)?;
    if field(body, "epoch")? != current {
        return Err(Failure(409));
    }
    Ok(current)
}

/// Issues the next owner-checked page in a fixed recovery session.
pub(crate) fn page(db: &Connection, p: &Principal, body: &Value, now: i64) -> Result<Reply> {
    let epoch = epoch(db, p, body)?;
    if !lease::expired(db, p, &epoch, now)? {
        return Err(Failure(409));
    }
    let session = if body.get("session").is_some() {
        let session = field(body, "session")?;
        let cursor = field(body, "cursor")?;
        let valid: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_reseeds WHERE owner=?1 AND epoch=?2 AND device=?3
             AND session=?4 AND cursor=?5 AND position<boundary AND incarnation IS NULL)",
            params![p.owner, epoch, p.device, session, cursor],
            |r| r.get(0),
        )?;
        if !valid {
            return replay_page(db, p, &epoch, session, cursor, now);
        }
        session.to_owned()
    } else {
        if !body["cursor"].is_null() {
            return Err(Failure(409));
        }
        crate::identifier("reseed")
    };
    let response = crate::feed::pull(db, p, body, now)?;
    if response.status != 200 {
        return Ok(response);
    }
    let page: ResourcePageV2 = serde_json::from_value(response.body).map_err(|_| Failure(500))?;
    let position = page
        .events
        .last()
        .map_or(page.start, |event| event.position);
    db.execute(
        "INSERT OR REPLACE INTO sync_reseeds(owner,epoch,device,session,stream,cursor,position,boundary)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        params![p.owner, epoch, p.device, session, page.stream, page.cursor, position, page.high_water],
    )?;
    if let Some(cursor) = body["cursor"].as_str() {
        db.execute(
            "INSERT INTO sync_reseed_replays VALUES (?1,?2,?3,?4,?5)",
            params![
                p.owner,
                epoch,
                p.device,
                cursor,
                body["limit"].as_i64().unwrap_or(64)
            ],
        )?;
    }
    Ok(ok(json!({"session":session,"page":page})))
}

/// Rebuilds the last response from fixed-boundary history, retaining one cursor
/// and limit per device instead of duplicating potentially large resource bodies.
fn replay_page(
    db: &Connection,
    p: &Principal,
    epoch: &str,
    session: &str,
    cursor: &str,
    now: i64,
) -> Result<Reply> {
    let (limit, expected): (u32,String) = db.query_row(
        "SELECT page_limit,cursor FROM sync_reseed_replays JOIN sync_reseeds USING(owner,epoch,device)
         WHERE owner=?1 AND epoch=?2 AND device=?3 AND session=?4 AND input_cursor=?5 AND incarnation IS NULL",
        params![p.owner,epoch,p.device,session,cursor], |r| Ok((r.get(0)?,r.get(1)?)),
    ).optional()?.ok_or(Failure(409))?;
    let response = crate::feed::pull(
        db,
        p,
        &json!({"epoch":epoch,"cursor":cursor,"limit":limit}),
        now,
    )?;
    if response.status != 200 {
        return Ok(response);
    }
    if response.body["cursor"].as_str() != Some(&expected) {
        return Err(Failure(409));
    }
    Ok(ok(json!({"session":session,"page":response.body})))
}

struct Checkpoint {
    stream: String,
    position: u32,
    incarnation: Option<String>,
    watermark: Option<u32>,
}

/// Atomically advances the incarnation for a completed, current baseline.
pub(crate) fn ack(db: &Connection, p: &Principal, body: &Value, now: i64) -> Result<Reply> {
    let epoch = epoch(db, p, body)?;
    let checkpoint = db.query_row(
        "SELECT stream,position,incarnation,watermark FROM sync_reseeds
         WHERE owner=?1 AND epoch=?2 AND device=?3 AND session=?4 AND cursor=?5 AND position=boundary",
        params![p.owner, epoch, p.device, field(body,"session")?, field(body,"cursor")?],
        |r| Ok(Checkpoint {stream:r.get(0)?,position:r.get(1)?,incarnation:r.get(2)?,watermark:r.get(3)?}),
    ).optional()?.ok_or(Failure(409))?;
    let expired = lease::expired(db, p, &epoch, now)?;
    if let (Some(incarnation), Some(watermark)) = (checkpoint.incarnation, checkpoint.watermark) {
        return if expired {
            Ok(lease::recovery())
        } else {
            Ok(receipt(p, &epoch, &incarnation, watermark))
        };
    }
    let current: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM resource_streams WHERE owner=?1 AND epoch=?2 AND stream=?3)
         AND (SELECT coalesce(max(position),0) FROM resource_events WHERE owner=?1 AND epoch=?2)=?4",
        params![p.owner, epoch, checkpoint.stream, checkpoint.position], |r| r.get(0),
    )?;
    if !expired || !current {
        return Err(Failure(409));
    }
    let incarnation = crate::identifier("incarnation");
    let watermark: u32 = db.query_row(
        "INSERT INTO mutation_replicas VALUES (?1,?2,?3,?4,0) ON CONFLICT(owner,epoch,device)
         DO UPDATE SET incarnation=excluded.incarnation RETURNING sequence",
        params![p.owner, epoch, p.device, incarnation],
        |r| r.get(0),
    )?;
    db.execute("UPDATE sync_reseeds SET incarnation=?4,watermark=?5 WHERE owner=?1 AND epoch=?2 AND device=?3",
               params![p.owner, epoch, p.device, incarnation, watermark])?;
    db.execute(
        "INSERT OR REPLACE INTO sync_write_fences VALUES (?1,?2,?3,?4)",
        params![p.owner, epoch, p.device, incarnation],
    )?;
    db.execute("UPDATE sync_leases SET expired=0,last_seen=max(last_seen,?4) WHERE owner=?1 AND epoch=?2 AND device=?3",
               params![p.owner, epoch, p.device, now])?;
    Ok(receipt(p, &epoch, &incarnation, watermark))
}

fn receipt(p: &Principal, epoch: &str, incarnation: &str, watermark: u32) -> Reply {
    ok(json!({"device":p.device,"epoch":epoch,"incarnation":incarnation,"last_sequence":watermark}))
}
