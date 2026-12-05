//! A confirmed projection receives server effects independently of pending local intent.
use std::collections::HashSet;

use super::LibraryState;
use crate::{
    ids::LibraryId,
    policy::ContractError,
    wire::{ChangeBatchV1, ConnectedDestination, ReplicaBinding},
};

const CONFIRMED: [u8; 4] = *b"OPC1";

/// Confirmed server state at a library/epoch checkpoint. The store persists its cursor in the same transaction.
#[derive(Debug, Clone)]
pub struct ConfirmedProjection {
    state: LibraryState,
    position: u32,
}

impl ConfirmedProjection {
    /// Starts an empty confirmed projection for a reconciled replica.
    ///
    /// # Errors
    /// Rejects a binding that belongs to another local library.
    pub fn new(library: LibraryId, binding: ReplicaBinding) -> Result<Self, ContractError> {
        let mut state = LibraryState::new(library);
        state.bind(binding)?;
        Ok(Self { state, position: 0 })
    }

    /// Inspects confirmed entities, field versions, binding and projection revision.
    #[must_use]
    pub const fn state(&self) -> &LibraryState {
        &self.state
    }

    /// Last materialized change position in the bound epoch.
    #[must_use]
    pub const fn position(&self) -> u32 {
        self.position
    }

    /// Materializes a complete page atomically, without creating local intent or advancing its sequence.
    ///
    /// # Errors
    /// Rejects foreign or stale pages, unknown entities and inconsistent field revisions.
    pub fn apply_changes(
        &mut self,
        source: &ConnectedDestination,
        batch: &ChangeBatchV1,
    ) -> Result<u64, ContractError> {
        let binding = self.state.binding().ok_or(ContractError::InvalidState)?;
        if &binding.remote != source
            || source.library != batch.library
            || binding.epoch != batch.epoch
        {
            return Err(ContractError::ForeignLibrary);
        }
        if batch.high_water < self.position
            || batch
                .changes
                .as_ref()
                .first()
                .is_some_and(|first| first.position.get() <= self.position)
        {
            return Err(ContractError::InvalidState);
        }
        if batch.changes.as_ref().is_empty() {
            return Ok(self.state.revision);
        }
        let mut next = self.state.clone();
        let mut position = self.position;
        for record in batch.changes.as_ref() {
            if let Some(command) = &record.effect {
                next.edit(command)?;
            }
            apply_versions(&mut next, record.versions.as_ref())?;
            position = record.position.get();
        }
        next.revision = next
            .revision
            .checked_add(1)
            .ok_or(ContractError::Exhausted)?;
        self.state = next;
        self.position = position;
        Ok(self.state.revision)
    }

    /// Encodes the confirmed projection, including its epoch and position.
    ///
    /// # Errors
    /// Rejects a projection exceeding the local snapshot size limit.
    pub fn snapshot(&self) -> Result<Vec<u8>, ContractError> {
        self.state.encode_state(CONFIRMED, self.position)
    }

    /// Restores against the expected local library, binding, projection revision and cursor position.
    ///
    /// # Errors
    /// Rejects corrupt images, mismatched headers, optimistic state, or stale checkpoints.
    pub fn restore_at(
        library: LibraryId,
        revision: u64,
        binding: &ReplicaBinding,
        position: u32,
        bytes: &[u8],
    ) -> Result<Self, ContractError> {
        let (state, saved) = LibraryState::decode_state(library, bytes, CONFIRMED)?;
        if state.revision > u64::from(saved) || (state.revision == 0 && saved != 0) {
            return Err(ContractError::InvalidState);
        }
        if state.revision != revision || state.binding() != Some(binding) || saved != position {
            return Err(ContractError::InvalidState);
        }
        Ok(Self { state, position })
    }
}

fn apply_versions(
    state: &mut LibraryState,
    versions: &[crate::wire::FieldRevision],
) -> Result<(), ContractError> {
    let mut seen = HashSet::new();
    for version in versions {
        state.validate_target(&version.target)?;
        let key = (version.target.clone(), version.field.clone());
        if !seen.insert(key.clone()) {
            return Err(ContractError::Duplicate);
        }
        if state
            .versions
            .insert(key, version.revision)
            .is_some_and(|old| old > version.revision)
        {
            return Err(ContractError::InvalidState);
        }
    }
    Ok(())
}
