//! Reserve ordered edits against a separately verified article checkpoint.
use super::{CommandReceipt, LibraryCommand, LibraryState, Lifecycle};
use crate::{
    ids::{FolderId, ItemId},
    policy::ContractError,
    wire::MutationIdentity,
};
use std::collections::HashSet;

/// A destination for edits reserved against an independently verified download.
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
        self.command_for(vec![item])
    }

    const fn command_for(self, items: Vec<ItemId>) -> LibraryCommand {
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

/// Unique article identities in their author's original order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadedSelection(Vec<ItemId>);

impl DownloadedSelection {
    /// Select one article for an existing single-item edit.
    #[must_use]
    pub fn single(item: ItemId) -> Self {
        Self(vec![item])
    }

    /// Select between two and 4096 distinct articles for one atomic command.
    ///
    /// # Errors
    /// Rejects repeated identities and groups outside the wire bounds.
    pub fn group(items: Vec<ItemId>) -> Result<Self, ContractError> {
        if items.len() < 2 {
            return Err(ContractError::InvalidState);
        }
        if items.len() > 4096 {
            return Err(ContractError::TooLarge);
        }
        if items.iter().collect::<HashSet<_>>().len() != items.len() {
            return Err(ContractError::Duplicate);
        }
        Ok(Self(items))
    }

    /// Identities in wire command order.
    #[must_use]
    pub fn items(&self) -> &[ItemId] {
        &self.0
    }

    /// Propose a complete manual order with `source` in the former visible slot
    /// of `destination`. Intervening visible items shift by one. Hidden items
    /// keep their absolute positions in the complete order.
    ///
    /// # Errors
    /// Requires distinct visible endpoints and a visible subsequence in the
    /// same relative order as the complete selection.
    pub fn move_visible(
        &self,
        visible: &Self,
        source: ItemId,
        destination: ItemId,
    ) -> Result<Self, ContractError> {
        if source == destination {
            return Err(ContractError::InvalidState);
        }
        let position = |id| {
            visible
                .items()
                .iter()
                .position(|&item| item == id)
                .ok_or(ContractError::UnknownEntity)
        };
        let from = position(source)?;
        let to = position(destination)?;
        let mut reordered = visible.0.clone();
        if from < to {
            reordered[from..=to].rotate_left(1);
        } else {
            reordered[to..=from].rotate_right(1);
        }

        let mut proposal = self.clone();
        let mut remaining = proposal.0.iter_mut();
        for (&before, after) in visible.0.iter().zip(reordered) {
            // Consuming each matched slot validates the subsequence in a single scan.
            let slot = remaining
                .find(|slot| **slot == before)
                .ok_or(ContractError::InvalidState)?;
            *slot = after;
        }
        Ok(proposal)
    }

    /// Construct the existing wire command, retaining the selected order.
    #[must_use]
    pub fn command(&self, target: DownloadedTarget) -> LibraryCommand {
        target.command_for(self.0.clone())
    }
}

impl LibraryState {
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
        self.reserve_downloaded_selection(
            &DownloadedSelection::single(item),
            target,
            identity,
            prior,
        )
    }

    /// Reserve one sequence for the whole selection, or replay its existing receipt.
    /// The caller verifies every item, generation and destination against one download
    /// checkpoint and commits the frozen request and authoring state atomically.
    ///
    /// # Errors
    /// Rejects a foreign binding, stale sequence, changed command or inconsistent receipt.
    pub fn reserve_downloaded_selection(
        &mut self,
        selection: &DownloadedSelection,
        target: DownloadedTarget,
        identity: MutationIdentity,
        prior: Option<&CommandReceipt>,
    ) -> Result<CommandReceipt, ContractError> {
        self.author(
            &selection.command(target),
            Some(identity),
            prior,
            |_| Ok(()),
        )
    }
}

impl LibraryCommand {
    /// Check the shape of a downloaded tag action before reading the confirmed feed.
    ///
    /// # Errors
    /// Rejects unrelated commands and removals without a nonempty, strictly
    /// ascending list of observed membership IDs.
    pub fn validate_tag_choice(&self) -> Result<(), ContractError> {
        match self {
            Self::CreateTag { .. } | Self::AddTag { .. } => Ok(()),
            Self::RemoveTag { observed, .. }
                if !observed.as_ref().is_empty()
                    && observed.as_ref().is_sorted_by(|a, b| a < b) =>
            {
                Ok(())
            }
            _ => Err(ContractError::InvalidState),
        }
    }
}

impl LibraryState {
    /// Reserve one explicit tag action without changing the local tag projection.
    ///
    /// Verify the generation and operation against the same downloaded checkpoint
    /// and commit the binding, authoring image, receipt and V2 request together.
    /// Replay the stored bytes on retry, even if new additions have since arrived.
    ///
    /// # Errors
    /// Rejects invalid or foreign actions, existing tags on creation, missing or
    /// trashed targets, spent additions, already live pairs, inexact observations
    /// and invalid sequence or revision allocations.
    pub fn reserve_downloaded_tag(
        &mut self,
        command: &LibraryCommand,
        identity: MutationIdentity,
        confirmed: &super::ConfirmedProjection,
    ) -> Result<CommandReceipt, ContractError> {
        command.validate_tag_choice()?;
        let state = confirmed.state();
        if state.library != self.library {
            return Err(ContractError::ForeignLibrary);
        }
        state
            .binding()
            .ok_or(ContractError::InvalidState)?
            .check(&identity)?;
        match command {
            LibraryCommand::CreateTag { tag } if !state.tags.contains(tag) => {}
            LibraryCommand::AddTag {
                item,
                tag,
                membership,
            } if !state.spent_memberships.contains(membership)
                && !state
                    .downloaded_item(*item, *tag)?
                    .memberships
                    .contains_key(tag) => {}
            LibraryCommand::RemoveTag {
                item,
                tag,
                observed,
            } if state
                .downloaded_item(*item, *tag)?
                .memberships
                .get(tag)
                .is_some_and(|ids| ids.iter().eq(observed.as_ref())) => {}
            _ => return Err(ContractError::InvalidState),
        }
        self.author(command, Some(identity), None, |_| Ok(()))
    }

    fn downloaded_item(
        &self,
        item: ItemId,
        tag: super::TagId,
    ) -> Result<&super::Item, ContractError> {
        self.items
            .get(&item)
            .filter(|entry| self.tags.contains(&tag) && entry.lifecycle != Lifecycle::Trashed)
            .ok_or(ContractError::UnknownEntity)
    }
}

impl LibraryState {
    /// Reserve one new manual order without changing either article projection.
    ///
    /// Supply the complete confirmed order the user saw, including archived and
    /// trashed items. The caller checks the download boundary, generations and
    /// operation history and commits the receipt and POST against both checkpoints.
    ///
    /// # Errors
    /// Rejects other commands, unchanged or partial permutations, stale orders,
    /// mismatched replicas, field bases and invalid sequence or revision allocations.
    pub fn reserve_downloaded_order(
        &mut self,
        command: &LibraryCommand,
        expected_order: &[ItemId],
        identity: MutationIdentity,
        confirmed: &super::ConfirmedProjection,
    ) -> Result<CommandReceipt, ContractError> {
        let LibraryCommand::Reorder { items } = command else {
            return Err(ContractError::InvalidState);
        };
        let state = confirmed.state();
        if state.library != self.library {
            return Err(ContractError::ForeignLibrary);
        }
        state
            .binding()
            .ok_or(ContractError::InvalidState)?
            .check(&identity)?;
        let binding = self.binding().ok_or(ContractError::InvalidState)?;
        if binding.last_sequence.checked_add(1) != Some(identity.sequence)
            || !identity.base.as_ref().is_empty()
            || expected_order != state.order()
            || items.len() < 2
            || items.len() != expected_order.len()
            || items == expected_order
        {
            return Err(ContractError::InvalidState);
        }
        state.validate_targets(items)?;
        self.author(command, Some(identity), None, |_| Ok(()))
    }
}
