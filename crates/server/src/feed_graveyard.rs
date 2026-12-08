//! Reconstructs legacy V2 replay events from immutable typed edits after tombstone compaction.
use crate::{Failure, Result};
use openpaper_core::library::LibraryCommand;
use rusqlite::{Connection, OptionalExtension as _, params};
use std::collections::BTreeMap;

struct Item {
    generation: u32,
    latest: u32,
    live: bool,
    last_touch: Option<u32>,
}

type Deletions = BTreeMap<u32, Vec<(String, u32)>>;

fn prepare(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS replay_deletes(epoch TEXT,anchor INTEGER,id TEXT,generation INTEGER,position INTEGER);
         CREATE INDEX IF NOT EXISTS temp.replay_page ON replay_deletes(epoch,position);
         CREATE TEMP TABLE IF NOT EXISTS replay_cache(owner TEXT,epoch TEXT,stream TEXT);"
    )?;
    Ok(())
}

fn derive(db: &Connection, owner: &str, epoch: &str, end: u32) -> Result<Deletions> {
    // Rotation leaves exactly one resource head per key in the frozen prefix. Later
    // direct writes may archive its body but cannot change its generation or action.
    let mut heads=db.prepare("SELECT id,generation,action='put' FROM resource_events WHERE owner=?1 AND epoch=?2 AND position<=?3 AND kind='items' AND generation>1")?;
    let mut items = heads
        .query_map(params![owner, epoch, end], |row| {
            let n = row.get(1)?;
            Ok((
                row.get::<_, String>(0)?,
                Item {
                    generation: n,
                    latest: n,
                    live: row.get(2)?,
                    last_touch: None,
                },
            ))
        })?
        .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
    let mut deletions = Deletions::new();
    if items.is_empty() {
        return Ok(deletions);
    }
    let mut stmt=db.prepare("SELECT e.position,json_extract(m.record,'$.effect') FROM resource_events e JOIN mutation_changes m ON (m.owner,m.epoch,m.position)=(e.owner,e.epoch,e.typed_position) WHERE e.owner=?1 AND e.epoch=?2 AND e.position<=?3 ORDER BY e.position DESC")?;
    let mut rows = stmt.query(params![owner, epoch, end])?;
    let mut only_adds = true;
    while let Some(row) = rows.next()? {
        let Some(body) = row.get::<_, Option<String>>(1)? else {
            continue;
        };
        let cmd: LibraryCommand = serde_json::from_str(&body).map_err(|_| Failure(500))?;
        let added = matches!(cmd, LibraryCommand::Add { .. });
        only_adds &= added;
        for id in cmd.target_items() {
            let key = id.to_string();
            let Some(item) = items.get_mut(&key) else {
                continue;
            };
            // Migration replays legacy Adds before the first numbered V2 generation.
            // Only the bounded, authoritative head generation can authorize a V2 reset.
            if item.generation == 0 {
                continue;
            }
            let anchor = *item.last_touch.get_or_insert(row.get(0)?);
            if added {
                // A successful Add starts exactly one generation. Its last typed reference
                // includes any Reorder naming it. Before the next Add, any Reorder omitting
                // it must follow deletion, so replay may remove it just after this anchor.
                if item.generation < item.latest {
                    deletions
                        .entry(anchor)
                        .or_default()
                        .push((key, item.generation));
                }
                item.generation -= 1;
                item.last_touch = None;
            }
        }
    }
    for group in deletions.values_mut() {
        if only_adds {
            // The retained terminal deletion clears all Add-only incarnations.
            group.retain(|(key, _)| items[key].live);
        }
        group.sort_unstable();
    }
    Ok(deletions)
}

fn stage(db: &Connection, epoch: &str, deletions: Deletions) -> Result<()> {
    let mut insert = db.prepare("INSERT INTO replay_deletes VALUES (?1,?2,?3,?4,?5)")?;
    for (anchor, group) in deletions {
        for (index, (key, generation)) in group.into_iter().enumerate() {
            let position = anchor
                .checked_add(u32::try_from(index + 1).map_err(|_| Failure(500))?)
                .ok_or(Failure(500))?;
            insert.execute(params![epoch, anchor, key, generation, position])?;
        }
    }
    Ok(())
}

pub(super) fn compact(db: &Connection, owner: &str) -> Result<()> {
    prepare(db)?;
    db.execute_batch("DELETE FROM replay_cache; DELETE FROM replay_deletes;")?;
    db.execute("DELETE FROM resource_events AS e WHERE e.owner=?1 AND e.action='delete' AND NOT EXISTS (SELECT 1 FROM resource_heads h WHERE (h.owner,h.epoch,h.kind,h.id,h.position)=(e.owner,e.epoch,e.kind,e.id,e.position))",[owner])?;
    let mut epochs = db
        .prepare("SELECT epoch,max(position) FROM resource_events WHERE owner=?1 GROUP BY epoch")?;
    for row in epochs.query_map([owner], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?))
    })? {
        let (epoch, end) = row?;
        stage(db, &epoch, derive(db, owner, &epoch, end)?)?;
    }
    Ok(())
}

pub(super) fn window(
    db: &Connection,
    owner: &str,
    epoch: &str,
    stream: &str,
    start: u32,
    limit: u64,
) -> Result<()> {
    prepare(db)?;
    // At most one temporary plan per connection. The immutable typed journal is
    // already bounded by the account quota. Repeated pages use the position index.
    let cached: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM replay_cache WHERE owner=?1 AND epoch=?2 AND stream=?3)",
        params![owner, epoch, stream],
        |row| row.get(0),
    )?;
    if cached {
        return Ok(());
    }
    let end: Option<u32> = db
        .query_row(
            "SELECT high_water FROM resource_replay_bounds WHERE owner=?1 AND epoch=?2",
            params![owner, epoch],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(end) = end.filter(|&end| start < end) {
        let last = start
            .saturating_add(u32::try_from(limit).map_err(|_| Failure(400))?)
            .min(end);
        let physical:u32=db.query_row("SELECT count(*) FROM resource_events WHERE owner=?1 AND epoch=?2 AND position>?3 AND position<=?4",params![owner,epoch,start,last],|r|r.get(0))?;
        if physical == last - start {
            return Ok(());
        }
        db.execute_batch("DELETE FROM replay_cache; DELETE FROM replay_deletes;")?;
        stage(db, epoch, derive(db, owner, epoch, end)?)?;
        db.execute(
            "INSERT INTO replay_cache VALUES (?1,?2,?3)",
            params![owner, epoch, stream],
        )?;
    }
    Ok(())
}
