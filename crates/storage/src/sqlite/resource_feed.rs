//! Transactional confirmed resource replica independent of the durable authored outbox.
use super::{Store, StoreError, require_owner};
use openpaper_core::{
    library::LibraryState,
    policy::ContractError,
    resource_feed::{ResourceChange, ResourcePageV2},
    wire::ReplicaBinding,
};
use rusqlite::{Connection, OptionalExtension as _, TransactionBehavior, params};

impl Store {
    /// Freezes the observed item generations alongside the original authored
    /// frame. Retrying an earlier operation requires its exact original wrapper.
    ///
    /// # Errors
    /// Rejects stale local revisions, changed retries, foreign mappings and
    /// attempts to attach generations to a previously authored V1 operation.
    pub fn commit_resource_intent(
        &self,
        owner: ReplicaBinding,
        command: openpaper_core::library::LibraryCommand,
        identity: openpaper_core::wire::MutationIdentity,
        generations: std::collections::BTreeMap<String, u32>,
    ) -> Result<openpaper_core::library::CommandReceipt, StoreError> {
        self.commit_generation_intent(owner, command, identity, generations, false)
    }

    /// Recreates a key after the caller observed its specific tombstone.
    ///
    /// # Errors
    /// Rejects a missing or changed local tombstone, foreign binding or altered retry.
    pub fn recreate_resource_item(
        &self,
        owner: ReplicaBinding,
        item: openpaper_core::ids::ItemId,
        identity: openpaper_core::wire::MutationIdentity,
        observed: u32,
    ) -> Result<openpaper_core::library::CommandReceipt, StoreError> {
        if observed == 0 {
            return Err(ContractError::InvalidState.into());
        }
        self.commit_generation_intent(
            owner,
            openpaper_core::library::LibraryCommand::Add { item },
            identity,
            std::collections::BTreeMap::from([(item.to_string(), observed)]),
            true,
        )
    }

    fn commit_generation_intent(
        &self,
        owner: ReplicaBinding,
        command: openpaper_core::library::LibraryCommand,
        identity: openpaper_core::wire::MutationIdentity,
        generations: std::collections::BTreeMap<String, u32>,
        recreate: bool,
    ) -> Result<openpaper_core::library::CommandReceipt, StoreError> {
        let targets = command.target_items();
        if targets.len() != generations.len()
            || targets
                .iter()
                .any(|item| !generations.contains_key(&item.to_string()))
        {
            return Err(ContractError::InvalidState.into());
        }
        self.query(move |db| {
            let operation = identity.operation.to_string();
            let edit = super::Prepared::new(db, owner.local, &command, Some(identity))?;
            let original = edit
                .receipt
                .encoded_request()
                .ok_or(ContractError::InvalidState)?;
            let frame =
                std::str::from_utf8(original.bytes()).map_err(|_| ContractError::InvalidState)?;
            let mut wrapper = serde_json::json!({"frame":frame,"generations":generations});
            if recreate {
                wrapper["recreate"] = true.into();
            }
            let bytes = serde_json::to_vec(&wrapper)?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            require_owner(&tx, &owner)?;
            let local = owner.local.to_string();
            if i64::try_from(edit.receipt.revision).map_err(|_| ContractError::Exhausted)?
                <= edit.base
            {
                let prior: Option<Vec<u8>> = tx
                    .query_row(
                        "SELECT request FROM resource_requests WHERE library=?1 AND operation=?2",
                        params![local, operation],
                        |r| r.get(0),
                    )
                    .optional()?;
                if prior.as_ref() != Some(&bytes) {
                    return Err(ContractError::ChangedPayload.into());
                }
            } else {
                if recreate {
                    require_tombstone(&tx, &local, &generations)?;
                }
                tx.execute(
                    "INSERT INTO resource_requests VALUES (?1,?2,?3)",
                    params![local, operation, bytes],
                )?;
            }
            edit.save(&tx)?;
            tx.commit()?;
            Ok(edit.receipt)
        })
    }

    /// Reads the byte-exact generation-bound request for an authored operation.
    ///
    /// # Errors
    /// Returns an error for foreign mappings or an unavailable database.
    pub fn resource_request(
        &self,
        owner: ReplicaBinding,
        operation: openpaper_core::ids::OperationId,
    ) -> Result<Option<openpaper_core::wire::EncodedRequest>, StoreError> {
        self.query(move |db| {
            require_owner(db, &owner)?;
            let bytes: Option<Vec<u8>> = db
                .query_row(
                    "SELECT request FROM resource_requests WHERE library=?1 AND operation=?2",
                    params![owner.local.to_string(), operation.to_string()],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(bytes.map(openpaper_core::wire::EncodedRequest::new))
        })
    }

    /// Looks up the observed generation, including a hard-deleted key.
    ///
    /// # Errors
    /// Returns an error for foreign mappings or an unavailable database.
    pub fn resource_generation(
        &self,
        owner: ReplicaBinding,
        kind: String,
        id: String,
    ) -> Result<Option<(u32, bool)>, StoreError> {
        self.query(move|db|{
            require_owner(db,&owner)?;
            Ok(db.query_row("SELECT generation,body IS NOT NULL FROM resource_documents JOIN resource_active USING(library,stream) WHERE library=?1 AND kind=?2 AND id=?3",params![owner.local.to_string(),kind,id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?)
        })
    }

    /// Returns the last durable resource cursor, including an in-progress recovery.
    ///
    /// # Errors
    /// Returns a storage error for a foreign binding or failed read.
    pub fn resource_cursor(&self, owner: ReplicaBinding) -> Result<Option<String>, StoreError> {
        self.query(move |db| {
            require_owner(db, &owner)?;
            Ok(db
                .query_row(
                    "SELECT cursor FROM resource_checkpoints WHERE library=?1",
                    [owner.local.to_string()],
                    |r| r.get(0),
                )
                .optional()?)
        })
    }

    /// Reads the active complete resource generation and opaque JSON body.
    ///
    /// # Errors
    /// Returns a storage error for a foreign binding or corrupt record.
    pub fn resource_document(
        &self,
        owner: ReplicaBinding,
        kind: String,
        id: String,
    ) -> Result<Option<(u32, serde_json::Value)>, StoreError> {
        self.query(move|db|{
            require_owner(db,&owner)?;
            let row:Option<(u32,String)>=db.query_row("SELECT d.generation,d.body FROM resource_documents d JOIN resource_active a USING(library,stream) WHERE d.library=?1 AND d.kind=?2 AND d.id=?3 AND d.body IS NOT NULL",params![owner.local.to_string(),kind,id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
            row.map(|(g,body)|Ok((g,serde_json::from_str(&body)?))).transpose()
        })
    }

    /// Looks up a terminal operation in the active resource snapshot.
    ///
    /// # Errors
    /// Returns an error for a foreign binding or unreadable outcome.
    pub fn resource_outcome(
        &self,
        owner: ReplicaBinding,
        operation: openpaper_core::ids::OperationId,
    ) -> Result<Option<openpaper_core::wire::MutationOutcomeV1>, StoreError> {
        self.query(move|db|{
            require_owner(db,&owner)?;
            let value:Option<String>=db.query_row("SELECT outcome FROM resource_outcomes JOIN resource_active USING(library,stream) WHERE library=?1 AND operation=?2",params![owner.local.to_string(),operation.to_string()],|r|r.get(0)).optional()?;
            value.map(|v|Ok(serde_json::from_str(&v)?)).transpose()
        })
    }

    /// Reads the typed state of the active complete resource checkpoint.
    ///
    /// # Errors
    /// Returns an error when the initial snapshot is incomplete or corrupt.
    pub fn resource_state(&self, owner: ReplicaBinding) -> Result<LibraryState, StoreError> {
        self.query(move|db|{
            require_owner(db,&owner)?;
            let image:Vec<u8>=db.query_row("SELECT image FROM resource_images JOIN resource_active USING(library,stream) WHERE library=?1",[owner.local.to_string()],|r|r.get(0))?;
            Ok(LibraryState::restore(owner.local,&image)?)
        })
    }

    /// Commits the resource page and opaque cursor together. A recovery snapshot
    /// becomes active only once it reaches its fixed boundary. Authored bytes
    /// and V1 checkpoints remain available during recovery.
    ///
    /// # Errors
    /// Rejects foreign, stale, malformed or noncontiguous pages and failed writes.
    pub fn apply_resource_page(
        &self,
        owner: ReplicaBinding,
        previous: Option<String>,
        page: ResourcePageV2,
    ) -> Result<(), StoreError> {
        self.query(move|db|{
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            require_owner(&tx,&owner)?;
            validate_scope(&owner,&page)?;
            let local=owner.local.to_string();
            let old:Option<Checkpoint>=tx.query_row("SELECT stream,cursor,position,high_water FROM resource_checkpoints WHERE library=?1",[&local],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
            let start=validate_window(&page,previous.as_ref(),old.as_ref())?;
            let mut state=load_image(&tx,&owner,&page,old.as_ref())?;
            let mut position=start;
            for event in page.events{
                position=position.checked_add(1).ok_or(ContractError::Exhausted)?;
                if event.position!=position || position>page.high_water{return Err(ContractError::InvalidState.into());}
                apply(&tx,&local,&page.stream,&mut state,event.change)?;
            }
            tx.execute("INSERT OR REPLACE INTO resource_images VALUES (?1,?2,?3)",params![local,page.stream,state.snapshot()?])?;
            tx.execute("INSERT OR REPLACE INTO resource_checkpoints VALUES (?1,?2,?3,?4,?5)",params![local,page.stream,page.cursor,position,page.high_water])?;
            if position==page.high_water{
                tx.execute("INSERT OR REPLACE INTO resource_active VALUES (?1,?2)",params![local,page.stream])?;
                for table in ["resource_documents","resource_images","resource_outcomes"]{
                    tx.execute(&format!("DELETE FROM {table} WHERE library=?1 AND stream<>?2"),params![local,page.stream])?;
                }
            }
            let active:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM resource_active WHERE library=?1 AND stream=?2)",params![local,page.stream],|r|r.get(0))?;
            if active{super::resource_overlay::refresh(&tx,owner.local,&page.stream,state)?;}
            Ok(tx.commit()?)
        })
    }
}

fn require_tombstone(
    db: &Connection,
    local: &str,
    generations: &std::collections::BTreeMap<String, u32>,
) -> Result<(), StoreError> {
    let (item, generation) = generations
        .first_key_value()
        .ok_or(ContractError::InvalidState)?;
    let deleted:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM resource_documents JOIN resource_active USING(library,stream) WHERE library=?1 AND kind='items' AND id=?2 AND generation=?3 AND body IS NULL)",params![local,item,generation],|r|r.get(0))?;
    if !deleted {
        return Err(ContractError::InvalidState.into());
    }
    Ok(())
}

type Checkpoint = (String, String, u32, u32);

fn validate_scope(owner: &ReplicaBinding, page: &ResourcePageV2) -> Result<(), StoreError> {
    if page.version != 2 || page.destination != owner.remote || page.epoch != owner.epoch {
        return Err(ContractError::ForeignLibrary.into());
    }
    if page.stream.is_empty() || page.cursor.is_empty() || page.events.len() > 256 {
        return Err(ContractError::InvalidState.into());
    }
    Ok(())
}

fn validate_window(
    page: &ResourcePageV2,
    previous: Option<&String>,
    old: Option<&Checkpoint>,
) -> Result<u32, StoreError> {
    if old.map(|v| &v.1) != previous {
        return Err(StoreError::Concurrent);
    }
    let (start, boundary) = old
        .filter(|v| v.0 == page.stream)
        .map_or((0, 0), |v| (v.2, v.3));
    let valid_boundary = if start < boundary {
        page.high_water == boundary
    } else {
        page.high_water >= start
    };
    if !valid_boundary || page.start != start || (page.events.is_empty() && start < page.high_water)
    {
        return Err(ContractError::InvalidState.into());
    }
    Ok(start)
}

fn load_image(
    db: &Connection,
    owner: &ReplicaBinding,
    page: &ResourcePageV2,
    old: Option<&Checkpoint>,
) -> Result<LibraryState, StoreError> {
    let local = owner.local.to_string();
    if old.is_some_and(|v| v.0 == page.stream) {
        let bytes: Vec<u8> = db.query_row(
            "SELECT image FROM resource_images WHERE library=?1 AND stream=?2",
            params![local, page.stream],
            |r| r.get(0),
        )?;
        return Ok(LibraryState::restore(owner.local, &bytes)?);
    }
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM resource_retired WHERE library=?1 AND stream=?2)",
        params![local, page.stream],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(ContractError::InvalidState.into());
    }
    if let Some((prior, _, _, _)) = old {
        db.execute(
            "INSERT OR IGNORE INTO resource_retired VALUES (?1,?2)",
            params![local, prior],
        )?;
    }
    Ok(LibraryState::new(owner.local))
}

fn apply(
    db: &Connection,
    local: &str,
    stream: &str,
    state: &mut LibraryState,
    change: ResourceChange,
) -> Result<(), StoreError> {
    validate_generation(db, local, stream, &change)?;
    match change {
        ResourceChange::Put {
            kind,
            id,
            generation,
            body,
        } => {
            db.execute(
                "INSERT OR REPLACE INTO resource_documents VALUES (?1,?2,?3,?4,?5,?6)",
                params![local, stream, kind, id, generation, body.to_string()],
            )?;
        }
        ResourceChange::Delete {
            kind,
            id,
            generation,
        } => {
            db.execute(
                "INSERT OR REPLACE INTO resource_documents VALUES (?1,?2,?3,?4,?5,NULL)",
                params![local, stream, kind, id, generation],
            )?;
            if kind == "items"
                && let Ok(item) = id.parse()
            {
                state.remove_confirmed_item(item)?;
            }
        }
        ResourceChange::Typed { record } => {
            if record.effect.is_some()
                && record.outcome.result != openpaper_core::wire::TerminalResult::Accepted
            {
                return Err(ContractError::InvalidState.into());
            }
            if let Some(cmd) = record.effect {
                state.apply_confirmed_command(&cmd)?;
            }
            db.execute(
                "INSERT INTO resource_outcomes VALUES (?1,?2,?3,?4)",
                params![
                    local,
                    stream,
                    record.outcome.operation.to_string(),
                    serde_json::to_string(&record.outcome)?
                ],
            )?;
        }
    }
    Ok(())
}

fn validate_generation(
    db: &Connection,
    local: &str,
    stream: &str,
    change: &ResourceChange,
) -> Result<(), StoreError> {
    if let ResourceChange::Put {
        kind,
        id,
        generation,
        ..
    }
    | ResourceChange::Delete {
        kind,
        id,
        generation,
    } = change
    {
        let prior:Option<(u32,bool)>=db.query_row("SELECT generation,body IS NOT NULL FROM resource_documents WHERE library=?1 AND stream=?2 AND kind=?3 AND id=?4",params![local,stream,kind,id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        if *generation == 0
            || id.is_empty()
            || !matches!(
                kind.as_str(),
                "items" | "libraries" | "annotations" | "blobs" | "jobs" | "cursors"
            )
            || prior.is_some_and(|(n, live)| {
                if live {
                    n != *generation
                } else {
                    n.checked_add(1) != Some(*generation)
                }
            })
        {
            return Err(ContractError::InvalidState.into());
        }
    }
    Ok(())
}
