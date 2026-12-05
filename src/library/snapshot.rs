//! Materialized state without a replay journal. Durable receipts remain keyed store rows.
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fmt::Display,
};

use serde::{Deserialize, Serialize};

use super::{Item, LibraryState, Lifecycle, image};
use crate::{
    ids::{FolderId, ItemId, LibraryId, MembershipId, TagId},
    policy::ContractError,
    wire::{FieldRevision, FieldTarget, ReplicaBinding},
};

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredItem {
    id: ItemId,
    lifecycle: Lifecycle,
    folder: Option<FolderId>,
    memberships: Vec<(MembershipId, TagId)>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredState {
    library: LibraryId,
    revision: u64,
    binding: Option<ReplicaBinding>,
    position: u32,
    folders: Vec<FolderId>,
    tags: Vec<TagId>,
    spent: Vec<MembershipId>,
    items: Vec<StoredItem>,
    versions: Vec<FieldRevision>,
}

fn sorted<T: Copy + Display>(set: &HashSet<T>) -> Vec<T> {
    let mut values: Vec<_> = set.iter().copied().collect();
    values.sort_by_cached_key(ToString::to_string);
    values
}

fn unique<T, S: FromIterator<T>>(
    values: Vec<T>,
    len: impl FnOnce(&S) -> usize,
) -> Result<S, ContractError> {
    let count = values.len();
    let set = values.into_iter().collect();
    if len(&set) == count {
        Ok(set)
    } else {
        Err(ContractError::Duplicate)
    }
}

impl LibraryState {
    /// Encodes bounded materialized state. The store retains one exact receipt row per operation ID.
    ///
    /// # Errors
    /// Rejects a projection larger than the 64 MiB local snapshot limit.
    pub fn snapshot(&self) -> Result<Vec<u8>, ContractError> {
        self.encode_state(image::LIBRARY, 0)
    }

    /// Opens a scoped snapshot without fetching any operation receipt or replaying commands.
    /// Connected edits then require the store to call `apply_with_prior` after a durable lookup.
    ///
    /// # Errors
    /// Rejects corrupt, unsupported, foreign, or internally inconsistent images.
    pub fn restore(library: LibraryId, bytes: &[u8]) -> Result<Self, ContractError> {
        let (state, position) = Self::decode_state(library, bytes, image::LIBRARY)?;
        if position != 0 {
            return Err(ContractError::InvalidState);
        }
        Ok(state)
    }

    /// Restores the exact revision and complete binding named by an external transaction header.
    ///
    /// # Errors
    /// Rejects stale revision, changed service/epoch/replica, or unexpected sequence.
    pub fn restore_at(
        library: LibraryId,
        revision: u64,
        binding: Option<&ReplicaBinding>,
        bytes: &[u8],
    ) -> Result<Self, ContractError> {
        let state = Self::restore(library, bytes)?;
        if state.revision != revision || state.binding() != binding {
            return Err(ContractError::InvalidState);
        }
        Ok(state)
    }

    pub(super) fn encode_state(
        &self,
        kind: [u8; 4],
        position: u32,
    ) -> Result<Vec<u8>, ContractError> {
        let mut versions: Vec<_> = self
            .versions
            .iter()
            .map(|((target, field), revision)| FieldRevision {
                target: target.clone(),
                field: field.clone(),
                revision: *revision,
            })
            .collect();
        versions.sort_by_cached_key(|v| format!("{:?}/{:?}", v.target, v.field));
        let items = self
            .order
            .iter()
            .map(|id| {
                let item = &self.items[id];
                let mut memberships: Vec<_> = item
                    .memberships
                    .iter()
                    .flat_map(|(&tag, ids)| ids.iter().map(move |&id| (id, tag)))
                    .collect();
                memberships.sort_by_cached_key(|(id, _)| id.to_string());
                StoredItem {
                    id: *id,
                    lifecycle: item.lifecycle,
                    folder: item.folder,
                    memberships,
                }
            })
            .collect();
        let stored = StoredState {
            library: self.library,
            revision: self.revision,
            binding: self.binding.clone(),
            position,
            folders: self.folders.iter().copied().collect(),
            tags: self.tags.iter().copied().collect(),
            spent: sorted(&self.spent_memberships),
            items,
            versions,
        };
        image::encode(kind, &stored, image::LIBRARY_LIMIT)
    }

    pub(super) fn decode_state(
        library: LibraryId,
        bytes: &[u8],
        kind: [u8; 4],
    ) -> Result<(Self, u32), ContractError> {
        let stored: StoredState = image::decode(kind, bytes, image::LIBRARY_LIMIT)?;
        if stored.library != library {
            return Err(ContractError::ForeignLibrary);
        }
        let mut state = Self::new(library);
        if let Some(binding) = stored.binding {
            state.bind(binding)?;
        }
        state.revision = stored.revision;
        state.external_receipts = true;
        state.folders = unique(stored.folders, BTreeSet::len)?;
        state.tags = unique(stored.tags, BTreeSet::len)?;
        state.spent_memberships = unique(stored.spent, HashSet::len)?;
        let mut active = HashSet::new();
        for item in stored.items {
            state.restore_item(item, &mut active)?;
        }
        for version in stored.versions {
            state.validate_target(&version.target)?;
            if state
                .versions
                .insert((version.target, version.field), version.revision)
                .is_some()
            {
                return Err(ContractError::Duplicate);
            }
        }
        let counts = [
            state.items.len(),
            state.tags.len(),
            state.folders.len(),
            state.spent_memberships.len(),
            state.versions.len(),
        ];
        if state.revision == 0 && counts.iter().any(|count| *count != 0) {
            return Err(ContractError::InvalidState);
        }
        Ok((state, stored.position))
    }

    fn restore_item(
        &mut self,
        stored: StoredItem,
        active: &mut HashSet<MembershipId>,
    ) -> Result<(), ContractError> {
        if stored.folder.is_some_and(|id| !self.folders.contains(&id)) {
            return Err(ContractError::UnknownEntity);
        }
        let mut memberships: BTreeMap<_, BTreeSet<_>> = BTreeMap::new();
        for (id, tag) in stored.memberships {
            if !self.tags.contains(&tag) || !self.spent_memberships.contains(&id) {
                return Err(ContractError::UnknownEntity);
            }
            if !active.insert(id) {
                return Err(ContractError::Duplicate);
            }
            memberships.entry(tag).or_default().insert(id);
        }
        let item = Item {
            lifecycle: stored.lifecycle,
            folder: stored.folder,
            memberships,
        };
        if self.items.insert(stored.id, item).is_some() {
            return Err(ContractError::Duplicate);
        }
        self.order.push(stored.id);
        Ok(())
    }

    pub(super) fn validate_target(&self, target: &FieldTarget) -> Result<(), ContractError> {
        let known = match target {
            FieldTarget::Item(id) => self.items.contains_key(id),
            FieldTarget::Folder(id) => self.folders.contains(id),
            FieldTarget::Tag(id) => self.tags.contains(id),
            FieldTarget::Library(id) => self
                .binding()
                .is_some_and(|binding| binding.remote.library == *id),
        };
        if known {
            Ok(())
        } else {
            Err(ContractError::UnknownEntity)
        }
    }
}
