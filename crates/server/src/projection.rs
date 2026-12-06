//! Durable mapping between typed item existence and direct resource rows.
use crate::{Failure, Result};
use openpaper_core::{
    ids::{ItemId, LibraryId, PayloadHash},
    library::{LibraryCommand, LibraryState},
    wire::ChangeRecord,
};
use rusqlite::{Connection, OptionalExtension as _, params};
use std::num::NonZeroU32;

pub(crate) fn state(
    db: &Connection,
    owner: &str,
    epoch: &str,
    library: LibraryId,
) -> Result<LibraryState> {
    let image: Option<Vec<u8>> = db
        .query_row(
            "SELECT image FROM mutation_state WHERE owner=?1 AND epoch=?2",
            params![owner, epoch],
            |r| r.get(0),
        )
        .optional()?;
    image.map_or_else(
        || Ok(LibraryState::new(library)),
        |bytes| LibraryState::restore(library, &bytes).map_err(|_| Failure(500)),
    )
}

fn save(db: &Connection, owner: &str, epoch: &str, state: &LibraryState) -> Result<()> {
    let bytes = state.snapshot().map_err(|_| Failure(413))?;
    db.execute("INSERT INTO mutation_state VALUES (?1,?2,?3) ON CONFLICT(owner,epoch) DO UPDATE SET image=excluded.image",params![owner,epoch,bytes])?;
    Ok(())
}

pub(crate) fn position(db: &Connection, owner: &str, epoch: &str) -> Result<NonZeroU32> {
    let high: u32 = db.query_row(
        "SELECT coalesce(max(position),0) FROM mutation_changes WHERE owner=?1 AND epoch=?2",
        params![owner, epoch],
        |r| r.get(0),
    )?;
    NonZeroU32::new(high.checked_add(1).ok_or(Failure(500))?).ok_or(Failure(500))
}

fn item_row(db: &Connection, owner: &str, item: ItemId) -> Result<()> {
    db.execute(
        "INSERT OR IGNORE INTO objects VALUES (?1,'items',?2,json_object('id',?2))",
        params![owner, item.to_string()],
    )?;
    Ok(())
}

pub(crate) fn publish(
    db: &Connection,
    owner: &str,
    epoch: &str,
    record: &ChangeRecord,
) -> Result<()> {
    let body = serde_json::to_string(record).map_err(|_| Failure(500))?;
    if body.len() + 1025 > openpaper_core::wire::WireMessage::MAX_BYTES {
        return Err(Failure(413));
    }
    if let Some(LibraryCommand::Add { item }) = &record.effect {
        item_row(db, owner, *item)?;
    }
    db.execute(
        "INSERT INTO mutation_changes VALUES (?1,?2,?3,?4,?5)",
        params![
            owner,
            epoch,
            record.position.get(),
            record.outcome.operation.to_string(),
            body
        ],
    )?;
    Ok(())
}

pub(crate) fn commit(
    db: &Connection,
    owner: &str,
    epoch: &str,
    applied: &openpaper_sync::AppliedOperation,
) -> Result<()> {
    if applied.change.effect.is_some() {
        save(db, owner, epoch, &applied.state)?;
    }
    publish(db, owner, epoch, &applied.change)
}

fn introduce(
    db: &Connection,
    owner: &str,
    epoch: &str,
    item: ItemId,
    state: LibraryState,
) -> Result<LibraryState> {
    if state.lifecycle(item).is_some() {
        return Ok(state);
    }
    let cmd = LibraryCommand::Add { item };
    let hash = PayloadHash::of(&serde_json::to_vec(&cmd).map_err(|_| Failure(500))?);
    let operation = crate::identifier("operation")
        .parse()
        .map_err(|_| Failure(500))?;
    let applied =
        openpaper_sync::apply_command(state, &cmd, operation, hash, position(db, owner, epoch)?)
            .map_err(|_| Failure(500))?;
    publish(db, owner, epoch, &applied.change)?;
    Ok(applied.state)
}

/// Imports existing typed IDs once per owner and epoch. The caller holds the
/// immediate transaction across import, publication and the migration marker.
pub(crate) fn ensure(db: &Connection, owner: &str, epoch: &str, library: LibraryId) -> Result<()> {
    if db.execute(
        "INSERT OR IGNORE INTO projection_imports VALUES (?1,?2)",
        params![owner, epoch],
    )? == 0
    {
        return Ok(());
    }
    let mut library_state = state(db, owner, epoch, library)?;
    for item in library_state.order() {
        item_row(db, owner, *item)?;
    }
    let mut query =
        db.prepare("SELECT id FROM objects WHERE owner=?1 AND kind='items' ORDER BY id")?;
    let ids = query
        .query_map([owner], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let old_revision = library_state.revision();
    for id in ids {
        if let Ok(item) = id.parse() {
            library_state = introduce(db, owner, epoch, item, library_state)?;
        }
    }
    if library_state.revision() != old_revision {
        save(db, owner, epoch, &library_state)?;
    }
    Ok(())
}

pub(crate) fn open_direct(
    db: &Connection,
    p: &crate::auth::Principal,
    kind: &str,
    id: &str,
) -> Result<Option<(ItemId, String, LibraryId)>> {
    if kind != "items" {
        return Ok(None);
    }
    let Ok(item) = id.parse::<ItemId>() else {
        return Ok(None);
    };
    let (_, epoch, library) = crate::protocol::identity(db, p)?;
    let Ok(library) = library.parse() else {
        return Ok(None);
    };
    ensure(db, &p.owner, &epoch, library)?;
    Ok(Some((item, epoch, library)))
}

pub(crate) fn direct(
    db: &Connection,
    owner: &str,
    epoch: &str,
    library: LibraryId,
    item: ItemId,
    deleted: bool,
) -> Result<()> {
    if deleted {
        db.execute(
            "INSERT OR IGNORE INTO projection_deletions VALUES (?1,?2,?3)",
            params![owner, epoch, item.to_string()],
        )?;
    } else {
        let current = state(db, owner, epoch, library)?;
        let revision = current.revision();
        let next = introduce(db, owner, epoch, item, current)?;
        if next.revision() != revision {
            save(db, owner, epoch, &next)?;
        }
    }
    crate::protocol::account_capacity(db, owner)
}

pub(crate) fn targets_deleted(
    db: &Connection,
    owner: &str,
    epoch: &str,
    cmd: &LibraryCommand,
) -> Result<bool> {
    let items = match cmd {
        LibraryCommand::Add { item }
        | LibraryCommand::AddTag { item, .. }
        | LibraryCommand::RemoveTag { item, .. } => std::slice::from_ref(item),
        LibraryCommand::Move { items, .. }
        | LibraryCommand::SetLifecycle { items, .. }
        | LibraryCommand::Reorder { items } => items.as_slice(),
        LibraryCommand::CreateFolder { .. } | LibraryCommand::CreateTag { .. } => return Ok(false),
    };
    let mut q = db.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM projection_deletions WHERE owner=?1 AND epoch=?2 AND item=?3)",
    )?;
    for item in items {
        if q.query_row(params![owner, epoch, item.to_string()], |r| {
            r.get::<_, bool>(0)
        })? {
            return Ok(true);
        }
    }
    Ok(false)
}
