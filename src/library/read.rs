//! Bounded reads of a materialized V1 projection.

use std::ops::Bound::{self, Excluded, Included, Unbounded};

use super::{Item, LibraryState, Lifecycle};
use crate::ids::{FolderId, ItemId, MembershipId, TagId};

/// Reader section of the V1 library.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LibrarySection {
    /// Inbox items.
    Home,
    /// Archived items.
    Archive,
    /// Trashed items.
    Trash,
    /// Empty in V1, which has no liked field.
    Liked,
}

/// Intersection of optional V1 item predicates.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ItemFilter {
    /// Section restriction. The default includes every lifecycle.
    pub section: Option<LibrarySection>,
    /// Folder restriction. The default includes root and folder placements.
    pub folder: Option<FolderId>,
    /// Tag restriction. The default includes tagged and untagged items.
    pub tag: TagFilter,
}

/// Tag predicate for a V1 item.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum TagFilter {
    /// Includes all items.
    #[default]
    Any,
    /// Includes only items with zero live additions.
    Untagged,
    /// Includes items with at least one live addition to this tag.
    With(TagId),
}

impl ItemFilter {
    fn matches(self, item: &Item) -> bool {
        let in_section = match self.section {
            None => true,
            Some(LibrarySection::Home) => item.lifecycle == Lifecycle::Inbox,
            Some(LibrarySection::Archive) => item.lifecycle == Lifecycle::Archived,
            Some(LibrarySection::Trash) => item.lifecycle == Lifecycle::Trashed,
            Some(LibrarySection::Liked) => false,
        };
        in_section
            && self.folder.is_none_or(|folder| item.folder == Some(folder))
            && match self.tag {
                TagFilter::Any => true,
                TagFilter::Untagged => item.memberships.is_empty(),
                TagFilter::With(tag) => item.memberships.contains_key(&tag),
            }
    }
}

/// Validated number of entries to inspect or return in one read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadPageSize(usize);

impl ReadPageSize {
    /// Maximum entries per read.
    pub const MAX: usize = 256;

    /// Accepts a size from 1 through [`Self::MAX`].
    #[must_use]
    pub const fn new(size: usize) -> Option<Self> {
        if size == 0 || size > Self::MAX {
            None
        } else {
            Some(Self(size))
        }
    }
}

/// Item details from the V1 library projection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LibraryItem {
    /// Stable item identity.
    pub id: ItemId,
    /// Zero-based position in the full manual order.
    pub position: usize,
    /// Current lifecycle.
    pub lifecycle: Lifecycle,
    /// Current folder, or root placement when absent.
    pub folder: Option<FolderId>,
}

/// Matches within a fixed-size window of the manual order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ItemPage {
    /// Matching rows, in manual order.
    pub items: Vec<LibraryItem>,
    /// Start of the next window, even if this window had zero matches.
    pub next: Option<usize>,
}

impl LibraryState {
    /// Counts items matching the same predicate as [`Self::item_page`].
    /// A count scans the materialized items once and allocates no collection.
    #[must_use]
    pub fn item_count(&self, filter: ItemFilter) -> usize {
        self.items
            .values()
            .filter(|item| filter.matches(item))
            .count()
    }

    /// Reads up to `size` consecutive manual positions beginning at `start`, returning matches.
    /// A position at or past the end returns an empty terminal page. Continuations apply to
    /// the same materialized state and filter.
    #[must_use]
    pub fn item_page(&self, filter: ItemFilter, start: usize, size: ReadPageSize) -> ItemPage {
        let end = start.saturating_add(size.0).min(self.order.len());
        let items = self
            .order
            .get(start..end)
            .unwrap_or_default()
            .iter()
            .enumerate()
            .filter_map(|(offset, &id)| {
                let item = &self.items[&id];
                filter.matches(item).then_some(LibraryItem {
                    id,
                    position: start + offset,
                    lifecycle: item.lifecycle,
                    folder: item.folder,
                })
            })
            .collect();
        ItemPage {
            items,
            next: (end < self.order.len()).then_some(end),
        }
    }

    /// Reports whether the projection contains this folder, including empty folders.
    #[must_use]
    pub fn contains_folder(&self, folder: FolderId) -> bool {
        self.folders.contains(&folder)
    }

    /// Reads folder IDs in ascending ID order, including empty folders.
    /// Start with no cursor and continue after the last ID of a full page.
    #[must_use]
    pub fn folder_page(&self, after: Option<FolderId>, size: ReadPageSize) -> Vec<FolderId> {
        self.folders
            .range(exclusive(after))
            .take(size.0)
            .copied()
            .collect()
    }

    /// Reports whether the projection contains this tag, including empty tags.
    #[must_use]
    pub fn contains_tag(&self, tag: TagId) -> bool {
        self.tags.contains(&tag)
    }

    /// Reads tag IDs in ascending ID order, including empty tags.
    /// Start with no cursor and continue after the last ID of a full page.
    #[must_use]
    pub fn tag_page(&self, after: Option<TagId>, size: ReadPageSize) -> Vec<TagId> {
        self.tags
            .range(exclusive(after))
            .take(size.0)
            .copied()
            .collect()
    }

    /// Reads an item's live observed additions ordered by tag ID, then membership ID.
    /// Start with no cursor and continue after the last pair of a full page.
    /// An unknown item returns `None`. An existing item with no further additions returns an empty page.
    #[must_use]
    pub fn membership_page(
        &self,
        item: ItemId,
        after: Option<(TagId, MembershipId)>,
        size: ReadPageSize,
    ) -> Option<Vec<(TagId, MembershipId)>> {
        let item = self.items.get(&item)?;
        let lower = after.map_or(Unbounded, |(tag, _)| Included(tag));
        Some(
            item.memberships
                .range((lower, Unbounded))
                .flat_map(|(&tag, ids)| {
                    let after_id = after.filter(|(cursor, _)| *cursor == tag).map(|(_, id)| id);
                    ids.range(exclusive(after_id)).map(move |&id| (tag, id))
                })
                .take(size.0)
                .collect(),
        )
    }
}

fn exclusive<T>(after: Option<T>) -> (Bound<T>, Bound<T>) {
    (after.map_or(Unbounded, Excluded), Unbounded)
}
