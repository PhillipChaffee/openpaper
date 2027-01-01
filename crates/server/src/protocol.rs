//! Owner-scoped ordered mutations and snapshot-bounded pull pages.
use crate::{Failure, Reply, Result, auth::Principal, ok};
use openpaper_core::{
    ids::PayloadHash,
    wire::{ChangeBatchV1, MutationEnvelopeV1, WireMessage, WirePayload},
};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde_json::{Value, json};

pub(crate) fn identity(db: &Connection, p: &Principal) -> Result<(String, String, String)> {
    Ok(db.query_row(
        "SELECT id,epoch,(SELECT library FROM accounts WHERE id=?1) FROM service WHERE singleton=1",
        [&p.owner],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?)
}

pub(crate) struct PreparedMutation {
    envelope: MutationEnvelopeV1,
    digest: String,
    recreate: bool,
    generations: Option<std::collections::BTreeMap<String, u32>>,
}

pub(crate) fn prepare(body: &Value, original: Option<&[u8]>, v2: bool) -> Result<PreparedMutation> {
    for version in [
        body.get("version"),
        body.pointer("/payload/Mutation/version"),
    ] {
        if version.and_then(Value::as_str).is_some_and(|v| v != "v1") {
            return Err(Failure(426));
        }
    }
    let encoded;
    let bytes = if let Some(original) = original {
        original
    } else {
        encoded = serde_json::to_vec(body).map_err(|_| Failure(400))?;
        &encoded
    };
    let generations = if v2 {
        Some(serde_json::from_value(body["generations"].clone()).map_err(|_| Failure(400))?)
    } else {
        None
    };
    let frame_bytes = if v2 {
        body["frame"].as_str().ok_or(Failure(400))?.as_bytes()
    } else {
        bytes
    };
    let frame = WireMessage::decode(frame_bytes).map_err(|_| Failure(400))?;
    let WirePayload::Mutation(m) = frame.payload else {
        return Err(Failure(400));
    };
    let recreate = if v2 {
        body.get("recreate")
            .map_or(Some(false), Value::as_bool)
            .ok_or(Failure(400))?
    } else {
        false
    };
    if recreate
        && !matches!(
            m.command,
            openpaper_core::library::LibraryCommand::Add { .. }
        )
    {
        return Err(Failure(400));
    }
    Ok(PreparedMutation {
        recreate,
        envelope: m,
        generations,
        digest: PayloadHash::of(bytes).to_string(),
    })
}

pub(crate) fn mutate(
    db: &Connection,
    p: &Principal,
    prepared: &PreparedMutation,
    now: i64,
) -> Result<Reply> {
    let m = &prepared.envelope;
    let digest = &prepared.digest;
    let i = &m.identity;
    let (server, epoch, library) = identity(db, p)?;
    if i.destination.server.to_string() != server
        || i.destination.account.to_string() != p.owner
        || i.destination.library.to_string() != library
        || i.device.to_string() != p.device
    {
        return Err(Failure(403));
    }
    if i.epoch.to_string() != epoch {
        return Ok(conflict("epoch_mismatch", json!({"current_epoch":epoch})));
    }
    let replica:Option<(String,u32)>=db.query_row("SELECT incarnation,sequence FROM mutation_replicas WHERE owner=?1 AND epoch=?2 AND device=?3",params![p.owner,epoch,p.device],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    let (last, current_incarnation) = replica.map_or((0, true), |(incarnation, sequence)| {
        (sequence, incarnation == i.incarnation.to_string())
    });
    if i.sequence <= last {
        let prior:Option<(String,String)>=db.query_row("SELECT r.digest,c.record FROM mutation_receipts r JOIN mutation_changes c USING(owner,epoch,position) WHERE r.owner=?1 AND r.epoch=?2 AND r.device=?3 AND r.sequence=?4",params![p.owner,epoch,p.device,i.sequence],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        return match prior {
            Some((old, record)) if &old == digest => {
                let change: Value = serde_json::from_str(&record).map_err(|_| Failure(500))?;
                crate::lease::contact(db, p, &epoch, now)?;
                Ok(ok(change["outcome"].clone()))
            }
            _ if !current_incarnation => Ok(conflict("incarnation_mismatch", json!({}))),
            Some(_) => Ok(conflict("changed_payload", json!({}))),
            None => Ok(conflict("receipt_compacted", json!({"watermark":last}))),
        };
    }
    if !current_incarnation {
        return Ok(conflict("incarnation_mismatch", json!({})));
    }
    if i.sequence != last + 1 {
        return Ok(conflict(
            "expected_sequence",
            json!({"expected_sequence":last+1}),
        ));
    }
    let reused:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM mutation_changes WHERE owner=?1 AND epoch=?2 AND operation=?3)",params![p.owner,epoch,i.operation.to_string()],|r|r.get(0))?;
    if reused {
        return Ok(conflict("operation_reused", json!({})));
    }
    if crate::lease::expired(db, p, &epoch, now)? {
        return Ok(crate::lease::recovery());
    }
    crate::projection::ensure(db, &p.owner, &epoch, i.destination.library)?;
    let position = crate::projection::position(db, &p.owner, &epoch)?;
    let state = crate::projection::state(db, &p.owner, &epoch, i.destination.library)?;
    let Some(generation_mismatch) = check_generations(db, &p.owner, &epoch, prepared)? else {
        return Ok(crate::feed::recovery("generation_required", &Value::Null));
    };
    let applied = if generation_mismatch {
        openpaper_sync::reject_deleted(state, m, position)
    } else {
        openpaper_sync::apply_operation(state, m, position)
    }
    .map_err(|_| Failure(500))?;
    crate::projection::commit(db, &p.owner, &epoch, &applied)?;
    db.execute(
        "INSERT INTO mutation_receipts VALUES (?1,?2,?3,?4,?5,?6)",
        params![p.owner, epoch, p.device, i.sequence, digest, position.get()],
    )?;
    db.execute("INSERT INTO mutation_replicas VALUES (?1,?2,?3,?4,?5) ON CONFLICT(owner,epoch,device) DO UPDATE SET sequence=excluded.sequence",params![p.owner,epoch,p.device,i.incarnation.to_string(),i.sequence])?;
    db.execute(
        "DELETE FROM mutation_receipts WHERE owner=?1 AND epoch=?2 AND device=?3 AND sequence<=?4",
        params![p.owner, epoch, p.device, i.sequence.saturating_sub(256)],
    )?;
    crate::lease::contact(db, p, &epoch, now)?;
    account_capacity(db, &p.owner)?;
    Ok(ok(json!(applied.change.outcome)))
}

fn high_water(db: &Connection, p: &Principal, epoch: &str) -> Result<u32> {
    Ok(db.query_row(
        "SELECT coalesce(max(position),0) FROM mutation_changes WHERE owner=?1 AND epoch=?2",
        params![p.owner, epoch],
        |r| r.get(0),
    )?)
}

fn conflict(error: &str, mut details: Value) -> Reply {
    details["error"] = json!(error);
    details["status"] = json!(409);
    Reply {
        status: 409,
        body: details,
        cookie: None,
    }
}

pub(crate) fn pull(db: &Connection, p: &Principal, req: &Value, now: i64) -> Result<Reply> {
    p.require("read")?;
    let (_, epoch, library) = identity(db, p)?;
    if req.get("epoch").and_then(Value::as_str) != Some(&epoch) {
        return Ok(conflict("epoch_mismatch", json!({"current_epoch":epoch})));
    }
    let limit = req
        .get("limit")
        .map_or(Some(64), Value::as_u64)
        .filter(|n| (1..=256).contains(n))
        .ok_or(Failure(400))?;
    crate::projection::ensure(
        db,
        &p.owner,
        &epoch,
        library.parse().map_err(|_| Failure(500))?,
    )?;
    let latest = high_water(db, p, &epoch)?;
    let (position, boundary) = match req.get("cursor") {
        None | Some(Value::Null) => (0, latest),
        Some(value) => {
            let token = value.as_str().ok_or(Failure(400))?;
            let (position,previous):(u32,u32)=db.query_row("SELECT position,high_water FROM pull_cursors WHERE owner=?1 AND epoch=?2 AND token=?3",params![p.owner,epoch,token],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or(Failure(404))?;
            (
                position,
                if position == previous {
                    latest
                } else {
                    previous
                },
            )
        }
    };
    let barrier: Option<u32> = db.query_row(
        "SELECT barrier FROM resource_streams WHERE owner=?1 AND epoch=?2",
        params![p.owner, epoch],
        |r| r.get(0),
    )?;
    if barrier.is_some_and(|b| position >= b) {
        return Ok(crate::feed::recovery(
            "feed_upgrade_required",
            &req["cursor"],
        ));
    }
    let boundary = barrier.map_or(boundary, |b| b.min(boundary));
    let mut stmt=db.prepare("SELECT record FROM mutation_changes WHERE owner=?1 AND epoch=?2 AND position>?3 AND position<=?4 ORDER BY position LIMIT ?5")?;
    let rows = stmt.query_map(
        params![
            p.owner,
            epoch,
            position,
            boundary,
            i64::try_from(limit).map_err(|_| Failure(400))?
        ],
        |r| r.get::<_, String>(0),
    )?;
    let mut changes = Vec::new();
    let mut next = position;
    let mut size = 0;
    for row in rows {
        let encoded = row?;
        size += encoded.len() + 1;
        if size > WireMessage::MAX_BYTES - 1024 {
            if changes.is_empty() {
                return Err(Failure(413));
            }
            break;
        }
        let record = serde_json::from_str::<Value>(&encoded).map_err(|_| Failure(500))?;
        next = next.checked_add(1).ok_or(Failure(500))?;
        changes.push(record);
    }
    let token:String=db.query_row("INSERT INTO pull_cursors VALUES (?1,?2,?3,?4,?5) ON CONFLICT(owner,epoch,position,high_water) DO UPDATE SET position=excluded.position RETURNING token",params![p.owner,epoch,next,boundary,uuid::Uuid::new_v4().to_string()],|r|r.get(0))?;
    let batch:ChangeBatchV1=serde_json::from_value(json!({"version":"v1","library":library,"epoch":epoch,"cursor":token,"high_water":boundary,"changes":changes})).map_err(|_|Failure(500))?;
    crate::lease::contact(db, p, &epoch, now)?;
    Ok(ok(json!(batch)))
}

fn check_generations(
    db: &Connection,
    owner: &str,
    epoch: &str,
    prepared: &PreparedMutation,
) -> Result<Option<bool>> {
    let m = &prepared.envelope;
    let targets = m.command.target_items();
    if prepared
        .generations
        .as_ref()
        .is_some_and(|g| g.len() != targets.len())
    {
        return Err(Failure(400));
    }
    let mut generation_mismatch = false;
    for item in targets {
        let key = item.to_string();
        let (generation, live) =
            crate::feed::head(db, owner, epoch, "items", &key)?.unwrap_or((0, false));
        if let Some(expected) = &prepared.generations {
            let seen = expected.get(&key).ok_or(Failure(400))?;
            generation_mismatch |= !openpaper_core::resource_feed::generation_matches(
                *seen,
                generation,
                live,
                matches!(
                    m.command,
                    openpaper_core::library::LibraryCommand::Add { .. }
                ),
                prepared.recreate,
            );
        } else if generation > 1 {
            return Ok(None);
        } else {
            generation_mismatch |= !live && generation != 0;
        }
    }
    Ok(Some(generation_mismatch))
}

pub(crate) fn account_capacity(db: &Connection, owner: &str) -> Result<()> {
    crate::feed::bound_history(db, owner, account_available(db, owner)?)
}

pub(crate) fn account_available(db: &Connection, owner: &str) -> Result<i64> {
    // Favorite and reading-position rows include their identifiers and fixed-width numeric fields.
    let bytes:i64=db.query_row("SELECT
        (SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM objects WHERE owner=?1) +
        (SELECT coalesce(sum(length(capture)+length(epoch)+length(digest)+length(item)),0) FROM capture_receipts WHERE owner=?1) +
        (SELECT coalesce(sum(length(folder)+length(epoch)+length(CAST(name AS BLOB))),0) FROM folder_names WHERE owner=?1) +
        (SELECT coalesce(sum(length(tag)+length(epoch)+length(CAST(name AS BLOB))),0) FROM tag_names WHERE owner=?1) +
        (SELECT coalesce(sum(length(epoch)+length(item)+9),0) FROM favorites WHERE owner=?1) +
        (SELECT coalesce(sum(length(epoch)+length(item)+length(digest)+12),0) FROM reading_positions WHERE owner=?1) +
        (SELECT coalesce(sum(length(owner)+length(epoch)+length(item)+length(digest)+length(id)+8+
          CASE WHEN start IS NULL THEN 0 ELSE 12+length(CAST(note AS BLOB)) END),0) FROM article_annotations WHERE owner=?1) +
        (SELECT coalesce(sum(length(image)),0) FROM mutation_state WHERE owner=?1) +
        (SELECT coalesce(sum(length(CAST(record AS BLOB))),0) FROM mutation_changes WHERE owner=?1)",
        [owner], |r|r.get(0))?;
    if bytes > 64 * 1024 * 1024 {
        return Err(Failure(413));
    }
    Ok(64 * 1024 * 1024 - bytes)
}
