//! Durable mapping between typed item existence and direct resource rows.
use crate::{Failure, Result};
use openpaper_core::{
    ids::{FolderId, ItemId, LibraryId, PayloadHash, TagId},
    library::{LibraryCommand, LibraryState, Lifecycle},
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
        if !crate::feed::head(db, owner, epoch, "items", &item.to_string())?
            .is_some_and(|(_, live)| live)
        {
            crate::feed::resource(db, owner, epoch, "items", &item.to_string(), true)?;
        }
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
    crate::feed::typed(db, owner, epoch, record.position.get())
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
    apply_direct(db, owner, epoch, state, &LibraryCommand::Add { item })
}

fn apply_direct(
    db: &Connection,
    owner: &str,
    epoch: &str,
    state: LibraryState,
    cmd: &LibraryCommand,
) -> Result<LibraryState> {
    let hash = PayloadHash::of(&serde_json::to_vec(cmd).map_err(|_| Failure(500))?);
    let operation = crate::identifier("operation")
        .parse()
        .map_err(|_| Failure(500))?;
    let applied =
        openpaper_sync::apply_command(state, cmd, operation, hash, position(db, owner, epoch)?)
            .map_err(|_| Failure(500))?;
    if applied.change.effect.as_ref() != Some(cmd) {
        return Err(Failure(500));
    }
    publish(db, owner, epoch, &applied.change)?;
    Ok(applied.state)
}

pub(crate) fn archive(
    db: &Connection,
    owner: &str,
    epoch: &str,
    library: LibraryId,
    item: ItemId,
) -> Result<()> {
    let current = state(db, owner, epoch, library)?;
    let command = LibraryCommand::SetLifecycle {
        items: vec![item],
        lifecycle: Lifecycle::Archived,
    };
    let next = apply_direct(db, owner, epoch, current, &command)?;
    save(db, owner, epoch, &next)
}

pub(crate) fn move_to_folder(
    db: &Connection,
    owner: &str,
    epoch: &str,
    library: LibraryId,
    item: ItemId,
    folder: FolderId,
) -> Result<()> {
    let current = state(db, owner, epoch, library)?;
    if !current.contains_folder(folder) {
        return Err(Failure(409));
    }
    let command = LibraryCommand::Move {
        items: vec![item],
        folder: Some(folder),
    };
    let next = apply_direct(db, owner, epoch, current, &command)?;
    if next.folder(item) != Some(folder) {
        return Err(Failure(500));
    }
    save(db, owner, epoch, &next)
}

pub(crate) fn repair_legacy_deleted(db: &Connection, owner: &str, epoch: &str) -> Result<()> {
    let mut q=db.prepare("SELECT d.item,EXISTS(SELECT 1 FROM objects WHERE owner=d.owner AND kind='items' AND id=d.item) FROM projection_deletions d WHERE d.owner=?1 AND d.epoch=?2 ORDER BY d.item")?;
    let rows = q
        .query_map(params![owner, epoch], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if rows.is_empty() {
        return Ok(());
    }
    let library: String =
        db.query_row("SELECT library FROM accounts WHERE id=?1", [owner], |r| {
            r.get(0)
        })?;
    let mut image = state(db, owner, epoch, library.parse().map_err(|_| Failure(500))?)?;
    for (id, live) in rows {
        let item = id.parse().map_err(|_| Failure(500))?;
        image
            .remove_confirmed_item(item)
            .map_err(|_| Failure(500))?;
        if live {
            image = introduce(db, owner, epoch, item, image)?;
        }
    }
    save(db, owner, epoch, &image)
}

/// Imports existing typed IDs once per owner and epoch. The caller holds the
/// immediate transaction across import, publication and the migration marker.
pub(crate) fn ensure(db: &Connection, owner: &str, epoch: &str, library: LibraryId) -> Result<()> {
    import(db, owner, epoch, library)?;
    crate::protocol::account_capacity(db, owner)
}

fn import(db: &Connection, owner: &str, epoch: &str, library: LibraryId) -> Result<()> {
    crate::feed::ensure(db, owner, epoch)?;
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
        let key = item.to_string();
        if crate::feed::head(db, owner, epoch, "items", &key)?.is_none() {
            crate::feed::resource(db, owner, epoch, "items", &key, true)?;
        }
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
    read: bool,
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
    import(db, &p.owner, &epoch, library)?;
    if read {
        crate::protocol::account_capacity(db, &p.owner)?;
    }
    Ok(Some((item, epoch, library)))
}

pub(crate) fn direct(
    db: &Connection,
    owner: &str,
    epoch: &str,
    library: LibraryId,
    item: ItemId,
    deleted: bool,
    tags: &[TagId],
) -> Result<()> {
    if deleted {
        let mut current = state(db, owner, epoch, library)?;
        current
            .remove_confirmed_item(item)
            .map_err(|_| Failure(500))?;
        save(db, owner, epoch, &current)?;
        db.execute(
            "INSERT OR IGNORE INTO projection_deletions VALUES (?1,?2,?3)",
            params![owner, epoch, item.to_string()],
        )?;
    } else {
        let current = state(db, owner, epoch, library)?;
        if tags.iter().any(|tag| !current.contains_tag(*tag)) {
            return Err(Failure(409));
        }
        let revision = current.revision();
        let mut next = introduce(db, owner, epoch, item, current)?;
        for &tag in tags {
            let membership = crate::identifier("membership")
                .parse()
                .map_err(|_| Failure(500))?;
            let command = LibraryCommand::AddTag {
                item,
                tag,
                membership,
            };
            next = apply_direct(db, owner, epoch, next, &command)?;
            if !next.tagged(item, tag) {
                return Err(Failure(500));
            }
        }
        if next.revision() != revision {
            save(db, owner, epoch, &next)?;
        }
    }
    Ok(())
}
