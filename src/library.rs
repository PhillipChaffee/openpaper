//! Account-free local library transitions.

mod confirmed;
mod image;
mod read;
mod receipt;
mod snapshot;
pub use confirmed::ConfirmedProjection;
pub use read::{ItemFilter, ItemPage, LibraryItem, LibrarySection, ReadPageSize, TagFilter};

use crate::{
    ids::{FolderId, ItemId, LibraryId, MembershipId, TagId},
    policy::{ContractError, SchemaVersion},
    wire::{EncodedRequest, MutationEnvelopeV1, MutationIdentity, WireMessage, WirePayload},
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

/// Item location within the library lifecycle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum Lifecycle {
    /// Available in the reading inbox.
    Inbox,
    /// Filed in the archive.
    Archived,
    /// Retained in the trash.
    Trashed,
}

/// A single-article edit reserved against an independently verified download.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadedTarget {
    /// Set the article's lifecycle to inbox.
    Inbox,
    /// Set the article's lifecycle to archived.
    Archived,
    /// Retain the article in Trash until it is restored.
    Trashed,
    /// Move to an existing folder, or to the root when absent.
    Folder(Option<FolderId>),
}

impl DownloadedTarget {
    /// Construct the existing wire command for a single downloaded item.
    #[must_use]
    pub fn command(self, item: ItemId) -> LibraryCommand {
        let items = vec![item];
        match self {
            Self::Inbox => LibraryCommand::SetLifecycle {
                items,
                lifecycle: Lifecycle::Inbox,
            },
            Self::Archived => LibraryCommand::SetLifecycle {
                items,
                lifecycle: Lifecycle::Archived,
            },
            Self::Trashed => LibraryCommand::SetLifecycle {
                items,
                lifecycle: Lifecycle::Trashed,
            },
            Self::Folder(folder) => LibraryCommand::Move { items, folder },
        }
    }
}

/// An atomic edit. Bulk targets must all exist and occur exactly once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "command", deny_unknown_fields)]
pub enum LibraryCommand {
    /// Introduces a new inbox item.
    Add {
        /// Item being introduced.
        item: ItemId,
    },
    /// Creates a folder.
    CreateFolder {
        /// Target folder identity.
        folder: FolderId,
    },
    /// Creates a tag.
    CreateTag {
        /// Target tag identity.
        tag: TagId,
    },
    /// Sets the lifecycle of the target items.
    SetLifecycle {
        /// Ordered target item identities.
        #[serde(deserialize_with = "decode_targets")]
        #[schemars(with = "crate::policy::BoundedList<ItemId, 4096>")]
        items: Vec<ItemId>,
        /// Requested lifecycle.
        lifecycle: Lifecycle,
    },
    /// Moves the target items into a folder or the library root.
    Move {
        /// Ordered target item identities.
        #[serde(deserialize_with = "decode_targets")]
        #[schemars(with = "crate::policy::BoundedList<ItemId, 4096>")]
        items: Vec<ItemId>,
        /// Target folder identity.
        folder: Option<FolderId>,
    },
    /// Adds one independently identifiable tag membership.
    AddTag {
        /// Item being tagged.
        item: ItemId,
        /// Existing tag.
        tag: TagId,
        /// Unique identity for this addition.
        membership: MembershipId,
    },
    /// Removes just the additions observed by the author.
    RemoveTag {
        /// Item being edited.
        item: ItemId,
        /// Existing tag.
        tag: TagId,
        /// Observed tag additions to remove.
        observed: crate::policy::BoundedList<MembershipId, 4096>,
    },
    /// Replaces the manual library order with a complete permutation.
    Reorder {
        /// Ordered target item identities.
        #[serde(deserialize_with = "decode_targets")]
        #[schemars(with = "crate::policy::BoundedList<ItemId, 4096>")]
        items: Vec<ItemId>,
    },
}

fn decode_targets<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<Vec<ItemId>, D::Error> {
    crate::policy::BoundedList::<ItemId, 4096>::deserialize(decoder).map(Into::into)
}

/// Durable store receipt after the proposed local edit is committed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandReceipt {
    library: LibraryId,
    /// Store revision to commit with the edit.
    pub revision: u64,
    /// Outbox record when the library is connected.
    outbox: Option<(MutationEnvelopeV1, EncodedRequest)>,
}

impl CommandReceipt {
    /// Connected intent paired with its frozen transport representation.
    #[must_use]
    pub fn mutation(&self) -> Option<&MutationEnvelopeV1> {
        self.outbox.as_ref().map(|(envelope, _)| envelope)
    }

    /// Exact bytes the store persists with the local revision and replays on retry.
    #[must_use]
    pub fn encoded_request(&self) -> Option<&EncodedRequest> {
        self.outbox.as_ref().map(|(_, request)| request)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Item {
    lifecycle: Lifecycle,
    folder: Option<FolderId>,
    memberships: BTreeMap<TagId, BTreeSet<MembershipId>>,
}

impl Item {
    fn remove_observed(&mut self, tag: TagId, observed: &[MembershipId]) {
        if let Some(ids) = self.memberships.get_mut(&tag) {
            for membership in observed {
                ids.remove(membership);
            }
            if ids.is_empty() {
                self.memberships.remove(&tag);
            }
        }
    }
}

/// Pure library state with a local revision counter.
#[derive(Debug, Clone)]
pub struct LibraryState {
    library: LibraryId,
    binding: Option<crate::wire::ReplicaBinding>,
    revision: u64,
    spent_memberships: HashSet<MembershipId>,
    operations: HashMap<crate::ids::OperationId, CommandReceipt>,
    external_receipts: bool,
    versions: HashMap<(crate::wire::FieldTarget, crate::wire::Field), u32>,
    items: HashMap<ItemId, Item>,
    folders: BTreeSet<FolderId>,
    tags: BTreeSet<TagId>,
    order: Vec<ItemId>,
}

impl LibraryState {
    /// Opens an empty account-free library.
    #[must_use]
    pub fn new(library: LibraryId) -> Self {
        Self {
            library,
            binding: None,
            revision: 0,
            spent_memberships: HashSet::new(),
            operations: HashMap::new(),
            external_receipts: false,
            versions: HashMap::new(),
            items: HashMap::new(),
            folders: BTreeSet::new(),
            tags: BTreeSet::new(),
            order: Vec::new(),
        }
    }

    /// Accepts a reconciled binding between this local library and its remote destination.
    ///
    /// # Errors
    /// Rejects foreign local state or replacement of an active binding.
    pub fn bind(&mut self, binding: crate::wire::ReplicaBinding) -> Result<(), ContractError> {
        if binding.local != self.library {
            return Err(ContractError::ForeignLibrary);
        }
        if self.binding.is_some() {
            return Err(ContractError::InvalidState);
        }
        self.binding = Some(binding);
        Ok(())
    }

    /// Current materialized local revision, used for transaction compare-and-set.
    #[must_use]
    pub const fn revision(&self) -> u64 {
        self.revision
    }

    /// Complete reconciled binding and last allocated local outbox sequence.
    #[must_use]
    pub const fn binding(&self) -> Option<&crate::wire::ReplicaBinding> {
        self.binding.as_ref()
    }

    /// Identity of the local library that owns this projection.
    #[must_use]
    pub const fn library_id(&self) -> LibraryId {
        self.library
    }

    /// Last confirmed revision for an entity field.
    #[must_use]
    pub fn field_revision(
        &self,
        target: &crate::wire::FieldTarget,
        field: &crate::wire::Field,
    ) -> Option<u32> {
        self.versions.get(&(target.clone(), field.clone())).copied()
    }

    /// Reads the lifecycle of an existing item.
    #[must_use]
    pub fn lifecycle(&self, item: ItemId) -> Option<Lifecycle> {
        self.items.get(&item).map(|entry| entry.lifecycle)
    }

    /// Reads the current folder of an existing item.
    #[must_use]
    pub fn folder(&self, item: ItemId) -> Option<FolderId> {
        self.items.get(&item).and_then(|entry| entry.folder)
    }

    /// Checks actual item membership in a tag.
    #[must_use]
    pub fn tagged(&self, item: ItemId, tag: TagId) -> bool {
        self.items
            .get(&item)
            .is_some_and(|entry| entry.memberships.contains_key(&tag))
    }

    /// Reads the explicit manual ordering.
    #[must_use]
    pub fn order(&self) -> &[ItemId] {
        &self.order
    }

    /// Applies an edit atomically in memory for a store to commit.
    ///
    /// # Errors
    /// Invalid membership, ordering, or binding leaves the library untouched.
    pub fn apply(
        &mut self,
        command: &LibraryCommand,
        remote: Option<MutationIdentity>,
    ) -> Result<CommandReceipt, ContractError> {
        if self.external_receipts && remote.is_some() {
            return Err(ContractError::ReceiptLookupRequired);
        }
        self.apply_with_prior(command, remote, None)
    }

    /// Applies an edit after the store looked up its scoped operation ID in the same transaction.
    ///
    /// # Errors
    /// Rejects stale, foreign, or changed prior receipts before editing the projection.
    pub fn apply_with_prior(
        &mut self,
        command: &LibraryCommand,
        remote: Option<MutationIdentity>,
        prior: Option<&CommandReceipt>,
    ) -> Result<CommandReceipt, ContractError> {
        self.author(command, remote, prior, |state| state.edit(command))
    }

    /// Reserves this replica's next mutation sequence for a downloaded article.
    /// Its lifecycle remains in the confirmed feed until the service reports an effect.
    ///
    /// The caller must verify the item and its generation in the selected download
    /// checkpoint, look up the operation's prior receipt, and atomically commit the
    /// updated image, binding, receipt and frozen generation-bound request against
    /// those checkpoints. Retrying also requires matching the original generation.
    ///
    /// # Errors
    /// Rejects an unbound or mismatched identity, an out-of-order sequence,
    /// an inconsistent prior receipt, changed request bytes or revision exhaustion.
    pub fn reserve_downloaded_lifecycle(
        &mut self,
        item: ItemId,
        lifecycle: Lifecycle,
        identity: MutationIdentity,
        prior: Option<&CommandReceipt>,
    ) -> Result<CommandReceipt, ContractError> {
        let target = match lifecycle {
            Lifecycle::Inbox => DownloadedTarget::Inbox,
            Lifecycle::Archived => DownloadedTarget::Archived,
            Lifecycle::Trashed => DownloadedTarget::Trashed,
        };
        self.reserve_downloaded_article(item, target, identity, prior)
    }

    /// Reserve or replay a single downloaded article edit without materializing it locally.
    ///
    /// At allocation the caller verifies the item, generation and any destination folder
    /// against the same downloaded checkpoint. Commit the receipt, frozen request,
    /// binding and authoring image atomically against both checkpoints. Retries use the
    /// original receipt, item generation and target even after another edit advances the device.
    ///
    /// # Errors
    /// Rejects binding, identity, sequence, revision or prior receipt inconsistencies.
    pub fn reserve_downloaded_article(
        &mut self,
        item: ItemId,
        target: DownloadedTarget,
        identity: MutationIdentity,
        prior: Option<&CommandReceipt>,
    ) -> Result<CommandReceipt, ContractError> {
        self.author(&target.command(item), Some(identity), prior, |_| Ok(()))
    }

    fn author(
        &mut self,
        command: &LibraryCommand,
        remote: Option<MutationIdentity>,
        prior: Option<&CommandReceipt>,
        materialize: impl FnOnce(&mut Self) -> Result<(), ContractError>,
    ) -> Result<CommandReceipt, ContractError> {
        if prior.is_some_and(|receipt| {
            receipt.library != self.library || receipt.revision > self.revision
        }) {
            return Err(ContractError::InvalidState);
        }
        if remote.is_none() && prior.is_some() {
            return Err(ContractError::InvalidState);
        }
        let outbox = match (&self.binding, remote) {
            (None, None) => None,
            (Some(binding), Some(identity)) => {
                binding.check(&identity)?;
                let sequence = identity.sequence;
                let envelope = MutationEnvelopeV1::new(&binding.remote, identity, command)?;
                let frame = WireMessage {
                    version: SchemaVersion::V1,
                    payload: WirePayload::Mutation(envelope.clone()),
                };
                let request = frame.encode()?;
                if let Some(prior) =
                    prior.or_else(|| self.operations.get(&envelope.identity.operation))
                {
                    if prior
                        .mutation()
                        .is_some_and(|old| old.identity.sequence > binding.last_sequence)
                    {
                        return Err(ContractError::InvalidState);
                    }
                    prior
                        .encoded_request()
                        .ok_or(ContractError::InvalidState)?
                        .check_retry(request.bytes())?;
                    return Ok(prior.clone());
                }
                if binding.last_sequence.checked_add(1) != Some(sequence) {
                    return Err(ContractError::InvalidState);
                }
                Some((envelope, request))
            }
            _ => return Err(ContractError::InvalidState),
        };
        let revision = self
            .revision
            .checked_add(1)
            .ok_or(ContractError::Exhausted)?;
        materialize(self)?;
        let receipt = CommandReceipt {
            library: self.library,
            revision,
            outbox,
        };
        if let (Some(binding), Some(envelope)) = (&mut self.binding, receipt.mutation()) {
            binding.last_sequence = envelope.identity.sequence;
            if !self.external_receipts {
                self.operations
                    .insert(envelope.identity.operation, receipt.clone());
            }
        }
        self.revision = revision;
        Ok(receipt)
    }

    fn validate_targets(&self, items: &[ItemId]) -> Result<(), ContractError> {
        if items.is_empty() {
            return Err(ContractError::InvalidState);
        }
        if items.len() > 4096 {
            return Err(ContractError::TooLarge);
        }
        if items.iter().any(|item| !self.items.contains_key(item)) {
            return Err(ContractError::UnknownEntity);
        }
        if items.iter().collect::<HashSet<_>>().len() != items.len() {
            return Err(ContractError::Duplicate);
        }
        Ok(())
    }

    /// Applies one server command to the unbound confirmed library. Returns whether
    /// it changed materialized state. Repeated creation of an existing entity is
    /// already satisfied. Invalid bulk edits leave the projection untouched.
    ///
    /// # Errors
    /// Returns an error for invalid targets, a bound replica or revision exhaustion.
    pub fn apply_confirmed_command(
        &mut self,
        command: &LibraryCommand,
    ) -> Result<bool, ContractError> {
        if self.binding.is_some() {
            return Err(ContractError::InvalidState);
        }
        if self.command_satisfied(command)? {
            return Ok(false);
        }
        self.apply(command, None)?;
        Ok(true)
    }

    // Share the service's no-op decision with receivers checking accepted effects.
    // Commands that are not already satisfied still go through edit's validation.
    fn command_satisfied(&self, command: &LibraryCommand) -> Result<bool, ContractError> {
        Ok(match command {
            LibraryCommand::Add { item } => self.items.contains_key(item),
            LibraryCommand::CreateFolder { folder } => self.folders.contains(folder),
            LibraryCommand::CreateTag { tag } => self.tags.contains(tag),
            LibraryCommand::AddTag {
                item,
                tag,
                membership,
            } => self
                .items
                .get(item)
                .and_then(|entry| entry.memberships.get(tag))
                .is_some_and(|ids| ids.contains(membership)),
            LibraryCommand::RemoveTag {
                item,
                tag,
                observed,
            } => self
                .items
                .get(item)
                .filter(|_| self.tags.contains(tag))
                .ok_or(ContractError::UnknownEntity)?
                .memberships
                .get(tag)
                .is_none_or(|ids| observed.as_ref().iter().all(|id| !ids.contains(id))),
            LibraryCommand::Move { items, folder } => {
                self.validate_targets(items)?;
                if folder.is_some_and(|id| !self.folders.contains(&id)) {
                    return Err(ContractError::UnknownEntity);
                }
                items.iter().all(|id| self.folder(*id) == *folder)
            }
            LibraryCommand::SetLifecycle { items, lifecycle } => {
                self.validate_targets(items)?;
                items
                    .iter()
                    .all(|id| self.lifecycle(*id) == Some(*lifecycle))
            }
            LibraryCommand::Reorder { items } => !items.is_empty() && items == &self.order,
        })
    }

    /// Installs the confirmed state plus applicable local intents in the
    /// authoring image. Keeps the owning binding, sequence and authored receipts.
    ///
    /// # Errors
    /// Rejects a foreign base, a bound projection source or revision exhaustion.
    pub fn adopt_resource_projection(&mut self, mut image: Self) -> Result<bool, ContractError> {
        if self.library != image.library || self.binding.is_none() || image.binding.is_some() {
            return Err(ContractError::ForeignLibrary);
        }
        if self.items == image.items
            && self.folders == image.folders
            && self.tags == image.tags
            && self.spent_memberships == image.spent_memberships
            && self.order == image.order
            && self.versions == image.versions
        {
            return Ok(false);
        }
        image.revision = self
            .revision
            .checked_add(1)
            .ok_or(ContractError::Exhausted)?;
        image.binding = self.binding.take();
        image.operations = std::mem::take(&mut self.operations);
        image.external_receipts = self.external_receipts;
        *self = image;
        Ok(true)
    }

    /// Removes a direct item generation from the confirmed resource projection.
    ///
    /// # Errors
    /// Rejects optimistic replicas and revision exhaustion.
    pub fn remove_confirmed_item(&mut self, item: ItemId) -> Result<(), ContractError> {
        if self.binding.is_some() {
            return Err(ContractError::InvalidState);
        }
        if self.items.contains_key(&item) {
            let next = self
                .revision
                .checked_add(1)
                .ok_or(ContractError::Exhausted)?;
            self.items.remove(&item);
            self.order.retain(|id| *id != item);
            self.versions
                .retain(|(target, _), _| target != &crate::wire::FieldTarget::Item(item));
            self.revision = next;
        }
        Ok(())
    }
    fn edit(&mut self, command: &LibraryCommand) -> Result<(), ContractError> {
        match command {
            LibraryCommand::Add { item } => {
                if self.items.contains_key(item) {
                    return Err(ContractError::Duplicate);
                }
                self.items.insert(
                    *item,
                    Item {
                        lifecycle: Lifecycle::Inbox,
                        folder: None,
                        memberships: BTreeMap::new(),
                    },
                );
                self.order.push(*item);
            }
            LibraryCommand::CreateFolder { folder } => {
                if !self.folders.insert(*folder) {
                    return Err(ContractError::Duplicate);
                }
            }
            LibraryCommand::CreateTag { tag } => {
                if !self.tags.insert(*tag) {
                    return Err(ContractError::Duplicate);
                }
            }
            LibraryCommand::Reorder { items } => {
                self.validate_targets(items)?;
                if self.items.len() != items.len() {
                    return Err(ContractError::InvalidState);
                }
                self.order.clone_from(items);
            }
            LibraryCommand::Move { items, folder } => {
                if folder.is_some_and(|id| !self.folders.contains(&id)) {
                    return Err(ContractError::UnknownEntity);
                }
                self.bulk(items, |entry| entry.folder = *folder)?;
            }
            LibraryCommand::SetLifecycle { items, lifecycle } => {
                self.bulk(items, |entry| entry.lifecycle = *lifecycle)?;
            }
            LibraryCommand::AddTag {
                item,
                tag,
                membership,
            } => {
                if self.spent_memberships.contains(membership) {
                    return Err(ContractError::Duplicate);
                }
                self.tagged_item(*item, *tag)?
                    .memberships
                    .entry(*tag)
                    .or_default()
                    .insert(*membership);
                self.spent_memberships.insert(*membership);
            }
            LibraryCommand::RemoveTag {
                item,
                tag,
                observed,
            } => {
                let entry = self.tagged_item(*item, *tag)?;
                entry.remove_observed(*tag, observed.as_ref());
            }
        }
        Ok(())
    }

    fn tagged_item(&mut self, item: ItemId, tag: TagId) -> Result<&mut Item, ContractError> {
        if !self.tags.contains(&tag) {
            return Err(ContractError::UnknownEntity);
        }
        self.items
            .get_mut(&item)
            .ok_or(ContractError::UnknownEntity)
    }

    fn bulk(
        &mut self,
        items: &[ItemId],
        mut edit: impl FnMut(&mut Item),
    ) -> Result<(), ContractError> {
        self.validate_targets(items)?;
        for id in items {
            if let Some(entry) = self.items.get_mut(id) {
                edit(entry);
            }
        }
        Ok(())
    }
}

impl LibraryCommand {
    /// Items whose observed generations bind this mutation to a resource lifetime.
    #[must_use]
    pub const fn target_items(&self) -> &[ItemId] {
        match self {
            Self::Add { item } | Self::AddTag { item, .. } | Self::RemoveTag { item, .. } => {
                std::slice::from_ref(item)
            }
            Self::Move { items, .. }
            | Self::SetLifecycle { items, .. }
            | Self::Reorder { items } => items.as_slice(),
            Self::CreateFolder { .. } | Self::CreateTag { .. } => &[],
        }
    }
}
