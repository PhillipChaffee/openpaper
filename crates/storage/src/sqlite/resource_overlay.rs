//! Rebuilds the normal authoring image from confirmed state and durable local work.
use super::{StoreError, binding, read_image, restore, write_image};
use openpaper_core::{
    ids::LibraryId,
    library::{LibraryCommand, LibraryState},
    policy::ContractError,
    resource_feed::generation_matches,
    wire::{MutationOutcomeV1, TerminalResult},
};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Deserialize)]
struct Observation {
    generations: BTreeMap<String, u32>,
    #[serde(default)]
    recreate: bool,
}

pub(super) fn upgrade(db: &Connection) -> Result<(), StoreError> {
    let mut query = db.prepare(
        "SELECT a.library FROM resource_active a LEFT JOIN resource_receipt_projections w USING(library)
         WHERE w.library IS NULL",
    )?;
    let libraries = query.query_map([], |r| r.get::<_, String>(0))?;
    for library in libraries {
        refresh_active(db, library?.parse().map_err(|_| StoreError::Corrupt)?)?;
    }
    Ok(())
}

pub(super) fn refresh_active(db: &Connection, library: LibraryId) -> Result<(), StoreError> {
    let active = db.query_row(
        "SELECT a.stream,i.image FROM resource_active a LEFT JOIN resource_images i USING(library,stream)
         WHERE a.library=?1",
        [library.to_string()],
        |r| <(String, Vec<u8>)>::try_from(r),
    ).optional()?;
    if let Some((stream, bytes)) = active {
        refresh(
            db,
            library,
            &stream,
            LibraryState::restore(library, &bytes)?,
        )?;
    }
    Ok(())
}

pub(super) fn refresh(
    db: &Connection,
    library: LibraryId,
    stream: &str,
    mut confirmed: LibraryState,
) -> Result<(), StoreError> {
    let local = library.to_string();
    let (_, owner) = binding(db, library)?.ok_or(StoreError::Corrupt)?;
    let mut working = restore(library, read_image(db, library)?, Some(&owner))?;
    // Only connected commands have operation IDs. Their accepted effects
    // remain visible until the active feed contains the operation.
    let mut query = db.prepare(
        "SELECT c.command,w.request,c.outcome FROM commands c
         LEFT JOIN resource_requests w USING(library,operation)
         WHERE c.library=?1 AND c.operation IS NOT NULL AND NOT EXISTS(
             SELECT 1 FROM resource_outcomes o
             WHERE o.library=c.library AND o.stream=?2 AND o.operation=c.operation)
         ORDER BY c.revision",
    )?;
    let rows = query.query_map(params![local, stream], |r| {
        <(Vec<u8>, Option<Vec<u8>>, Option<Vec<u8>>)>::try_from(r)
    })?;
    for row in rows {
        let (command, wrapper, outcome) = row?;
        let command: LibraryCommand = serde_json::from_slice(&command)?;
        let replay = if let Some(bytes) = outcome {
            // The server already checked the generations. In particular, its
            // document Put can arrive one page before the typed Add.
            serde_json::from_slice::<MutationOutcomeV1>(&bytes)?.result == TerminalResult::Accepted
        } else {
            let observation = wrapper
                .as_deref()
                .map(serde_json::from_slice::<Observation>)
                .transpose()?;
            applicable(db, &local, stream, &command, observation.as_ref())?
        };
        if replay {
            // An earlier pending operation can cease to be applicable after a
            // pull. Keep its original intent durable for reconciliation.
            match confirmed.apply_confirmed_command(&command) {
                Ok(_)
                | Err(
                    ContractError::UnknownEntity
                    | ContractError::InvalidState
                    | ContractError::Duplicate,
                ) => (),
                Err(err) => return Err(err.into()),
            }
        }
    }
    if working.adopt_resource_projection(confirmed)? {
        let revision = i64::try_from(working.revision()).map_err(|_| ContractError::Exhausted)?;
        write_image(db, library, revision, &working.snapshot()?)?;
    }
    db.execute(
        "INSERT OR IGNORE INTO resource_receipt_projections VALUES (?1)",
        [local],
    )?;
    Ok(())
}

fn applicable(
    db: &Connection,
    library: &str,
    stream: &str,
    command: &LibraryCommand,
    observation: Option<&Observation>,
) -> Result<bool, StoreError> {
    for item in command.target_items() {
        let key = item.to_string();
        let head:Option<(u32,bool)>=db.query_row("SELECT generation,body IS NOT NULL FROM resource_documents WHERE library=?1 AND stream=?2 AND kind='items' AND id=?3",params![library,stream,key],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        let (generation, live) = head.unwrap_or((0, false));
        let applies = if let Some(seen) = observation {
            let expected = *seen.generations.get(&key).ok_or(StoreError::Corrupt)?;
            if generation == 0 && expected == 0 {
                true
            } else {
                generation_matches(
                    expected,
                    generation,
                    live,
                    matches!(command, LibraryCommand::Add { .. }),
                    seen.recreate,
                )
            }
        } else {
            head.is_none() || (live && generation == 1)
        };
        if !applies {
            return Ok(false);
        }
    }
    Ok(true)
}
