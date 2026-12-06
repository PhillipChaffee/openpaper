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
    let mut query=db.prepare("SELECT a.library,a.stream,i.image FROM resource_active a JOIN resource_images i USING(library,stream) LEFT JOIN resource_working_copies w USING(library) WHERE w.library IS NULL")?;
    let rows = query.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Vec<u8>>(2)?,
        ))
    })?;
    for row in rows {
        let (local, stream, image) = row?;
        let library = local.parse().map_err(|_| StoreError::Corrupt)?;
        refresh(
            db,
            library,
            &stream,
            LibraryState::restore(library, &image)?,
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
    let mut query=db.prepare("SELECT c.command,c.outcome,w.request FROM commands c LEFT JOIN resource_requests w USING(library,operation) WHERE c.library=?1 AND NOT EXISTS(SELECT 1 FROM resource_outcomes o WHERE o.library=c.library AND o.stream=?2 AND o.operation=c.operation) ORDER BY c.revision")?;
    let rows = query.query_map(params![local, stream], |r| {
        Ok((
            r.get::<_, Vec<u8>>(0)?,
            r.get::<_, Option<Vec<u8>>>(1)?,
            r.get::<_, Option<Vec<u8>>>(2)?,
        ))
    })?;
    for row in rows {
        let (command, outcome, wrapper) = row?;
        if let Some(bytes) = outcome
            && serde_json::from_slice::<MutationOutcomeV1>(&bytes)?.result
                != TerminalResult::Accepted
        {
            continue;
        }
        let command: LibraryCommand = serde_json::from_slice(&command)?;
        let observation = wrapper
            .map(|v| serde_json::from_slice::<Observation>(&v))
            .transpose()?;
        if applicable(db, &local, stream, &command, observation.as_ref())? {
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
        "INSERT OR IGNORE INTO resource_working_copies VALUES (?1)",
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
