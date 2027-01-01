//! Reads a projection built through the V1 command and snapshot paths.

use openpaper_core::{
    ids::{FolderId, ItemId, MembershipId, PayloadHash, TagId},
    library::{LibraryCommand as Command, LibraryState, Lifecycle},
};

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

struct Fixture {
    state: LibraryState,
    items: [ItemId; 4],
    folders: [FolderId; 2],
    tags: [TagId; 3],
    adds: [MembershipId; 4],
}

fn fixture() -> Result<Fixture> {
    let mut state = LibraryState::new("library:550e8400-e29b-41d4-a716-446655440001".parse()?);
    let [first, second, third, fourth] = [
        "item:550e8400-e29b-41d4-a716-446655440001".parse()?,
        "item:550e8400-e29b-41d4-a716-446655440002".parse()?,
        "item:550e8400-e29b-41d4-a716-446655440003".parse()?,
        "item:550e8400-e29b-41d4-a716-446655440004".parse()?,
    ];
    let [folder, empty_folder] = [
        "folder:550e8400-e29b-41d4-a716-446655440001".parse()?,
        "folder:550e8400-e29b-41d4-a716-446655440002".parse()?,
    ];
    let [tag, second_tag, empty_tag] = [
        "tag:550e8400-e29b-41d4-a716-446655440001".parse()?,
        "tag:550e8400-e29b-41d4-a716-446655440002".parse()?,
        "tag:550e8400-e29b-41d4-a716-446655440003".parse()?,
    ];
    let ids = |n: u32| format!("membership:550e8400-e29b-41d4-a716-{n:012x}").parse();
    let [removed, first_add, second_add, other_add] = [ids(1)?, ids(2)?, ids(3)?, ids(4)?];
    for item in [first, second, third, fourth] {
        state.apply(&Command::Add { item }, None)?;
    }
    for folder in [empty_folder, folder] {
        state.apply(&Command::CreateFolder { folder }, None)?;
    }
    for tag in [empty_tag, second_tag, tag] {
        state.apply(&Command::CreateTag { tag }, None)?;
    }
    for (item, tag, membership) in [
        (first, second_tag, other_add),
        (first, tag, second_add),
        (first, tag, removed),
        (first, tag, first_add),
    ] {
        state.apply(
            &Command::AddTag {
                item,
                tag,
                membership,
            },
            None,
        )?;
    }
    state.apply(
        &Command::RemoveTag {
            item: first,
            tag,
            observed: vec![removed, other_add].try_into()?,
        },
        None,
    )?;
    state.apply(
        &Command::SetLifecycle {
            items: vec![first, fourth],
            lifecycle: Lifecycle::Archived,
        },
        None,
    )?;
    state.apply(
        &Command::SetLifecycle {
            items: vec![second],
            lifecycle: Lifecycle::Trashed,
        },
        None,
    )?;
    state.apply(
        &Command::Move {
            items: vec![first, second, third],
            folder: Some(folder),
        },
        None,
    )?;
    state.apply(
        &Command::Reorder {
            items: vec![second, fourth, first, third],
        },
        None,
    )?;
    Ok(Fixture {
        state,
        items: [first, second, third, fourth],
        folders: [folder, empty_folder],
        tags: [tag, second_tag, empty_tag],
        adds: [removed, first_add, second_add, other_add],
    })
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn v1_read_fixture_has_frozen_snapshot_bytes() -> Result {
    let Fixture {
        state,
        items: [first, second, third, fourth],
        folders: [folder, _],
        tags: [tag, _, _],
        adds: [removed, _, _, _],
    } = fixture()?;
    let bytes = state.snapshot()?;
    let expected = "6f4250e830b7478333779e533be2abf50e653ec27243f3c11ac88e7f539f3ee0";
    assert_eq!(PayloadHash::of(&bytes).to_string(), expected);
    let mut restored = LibraryState::restore(state.library_id(), &bytes)?;
    assert_eq!(restored.snapshot()?, bytes);
    assert_eq!(restored.order(), &[second, fourth, first, third]);
    assert_eq!(restored.lifecycle(first), Some(Lifecycle::Archived));
    assert_eq!(restored.folder(first), Some(folder));
    assert_eq!(restored.folder(fourth), None);
    assert!(restored.tagged(first, tag));
    assert!(
        restored
            .apply(
                &Command::AddTag {
                    item: first,
                    tag,
                    membership: removed
                },
                None
            )
            .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn v1_read_pages_and_counts_share_section_and_collection_filters() -> Result {
    use LibrarySection::{Archive, Home, Liked, Trash};
    use TagFilter::{Any, Untagged, With};
    use openpaper_core::library::{
        ItemFilter, LibraryItem, LibrarySection, ReadPageSize, TagFilter,
    };

    let Fixture {
        state,
        items: [first, second, third, fourth],
        folders: [folder, empty_folder],
        tags: [tag, second_tag, empty_tag],
        ..
    } = fixture()?;
    let bytes = state.snapshot()?;
    let state = LibraryState::restore(state.library_id(), &bytes)?;
    let rows = [
        LibraryItem {
            id: second,
            position: 0,
            lifecycle: Lifecycle::Trashed,
            folder: Some(folder),
        },
        LibraryItem {
            id: fourth,
            position: 1,
            lifecycle: Lifecycle::Archived,
            folder: None,
        },
        LibraryItem {
            id: first,
            position: 2,
            lifecycle: Lifecycle::Archived,
            folder: Some(folder),
        },
        LibraryItem {
            id: third,
            position: 3,
            lifecycle: Lifecycle::Inbox,
            folder: Some(folder),
        },
    ];
    let foreign: TagId = "tag:550e8400-e29b-41d4-a716-446655440009".parse()?;
    let cases: [(_, _, _, &[usize]); 16] = [
        (None, None, Any, &[0, 1, 2, 3]),
        (Some(Home), None, Any, &[3]),
        (Some(Archive), None, Any, &[1, 2]),
        (Some(Trash), None, Any, &[0]),
        (Some(Liked), None, Any, &[]),
        (None, Some(folder), Any, &[0, 2, 3]),
        (None, Some(empty_folder), Any, &[]),
        (None, None, With(tag), &[2]),
        (None, None, With(second_tag), &[2]),
        (None, None, With(empty_tag), &[]),
        (None, None, With(foreign), &[]),
        (Some(Archive), Some(folder), With(tag), &[2]),
        (Some(Trash), Some(folder), With(tag), &[]),
        (Some(Archive), Some(empty_folder), With(tag), &[]),
        (None, None, Untagged, &[0, 1, 3]),
        (Some(Archive), Some(folder), Untagged, &[]),
    ];
    for (section, folder, tag, expected) in cases {
        let filter = ItemFilter {
            section,
            folder,
            tag,
        };
        assert_eq!(state.item_count(filter), expected.len());
        for slots in [1, 2, ReadPageSize::MAX] {
            let size = ReadPageSize::new(slots).ok_or("valid size")?;
            let mut seen = Vec::new();
            let mut start = Some(0);
            while let Some(position) = start {
                let page = state.item_page(filter, position, size);
                assert!(page.items.len() <= slots);
                assert!(page.next.is_none_or(|next| next > position));
                seen.extend(page.items);
                start = page.next;
            }
            assert_eq!(
                seen,
                expected
                    .iter()
                    .map(|&index| rows[index])
                    .collect::<Vec<_>>()
            );
        }
    }
    let size = ReadPageSize::new(1).ok_or("valid size")?;
    assert!(ReadPageSize::new(0).is_none());
    assert!(ReadPageSize::new(ReadPageSize::MAX + 1).is_none());
    for start in [rows.len(), usize::MAX] {
        let page = state.item_page(ItemFilter::default(), start, size);
        assert!(page.items.is_empty());
        assert_eq!(page.next, None);
    }
    assert_eq!(state.snapshot()?, bytes);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn v1_read_pages_include_empty_collections_and_live_additions() -> Result {
    use openpaper_core::library::ReadPageSize;

    let Fixture {
        state,
        items: [first, second, ..],
        folders: [folder, empty_folder],
        tags: [tag, second_tag, empty_tag],
        adds: [removed, a, b, c],
    } = fixture()?;
    let snapshot = state.snapshot()?;
    let restored = LibraryState::restore(state.library_id(), &snapshot)?;
    let one = ReadPageSize::new(1).ok_or("valid size")?;
    let two = ReadPageSize::new(2).ok_or("valid size")?;
    let absent = "item:550e8400-e29b-41d4-a716-446655440099".parse()?;
    for projection in [&state, &restored] {
        assert_eq!(projection.folder_page(None, one), [folder]);
        assert_eq!(projection.folder_page(Some(folder), two), [empty_folder]);
        assert!(projection.folder_page(Some(empty_folder), one).is_empty());
        assert!(projection.contains_tag(tag));
        assert!(projection.contains_tag(empty_tag));
        assert!(!projection.contains_tag("tag:550e8400-e29b-41d4-a716-446655440099".parse()?));
        assert_eq!(projection.tag_page(None, two), [tag, second_tag]);
        assert_eq!(projection.tag_page(Some(second_tag), two), [empty_tag]);
        assert!(projection.tag_page(Some(empty_tag), one).is_empty());
        assert_eq!(
            projection.membership_page(first, None, two),
            Some(vec![(tag, a), (tag, b)])
        );
        assert_eq!(
            projection.membership_page(first, Some((tag, a)), two),
            Some(vec![(tag, b), (second_tag, c)])
        );
        assert_eq!(
            projection.membership_page(first, Some((tag, b)), one),
            Some(vec![(second_tag, c)])
        );
        assert_eq!(
            projection.membership_page(first, Some((tag, removed)), one),
            Some(vec![(tag, a)])
        );
        assert_eq!(
            projection.membership_page(first, Some((second_tag, c)), one),
            Some(vec![])
        );
        assert_eq!(projection.membership_page(second, None, one), Some(vec![]));
        assert_eq!(projection.membership_page(absent, None, one), None);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn v1_read_page_limits_hold_past_one_full_window() -> Result {
    use openpaper_core::library::{ItemFilter, ReadPageSize};

    let mut state = LibraryState::new("library:550e8400-e29b-41d4-a716-446655440001".parse()?);
    let tag = "tag:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let target = "item:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let size = ReadPageSize::new(ReadPageSize::MAX).ok_or("valid size")?;
    state.apply(&Command::Add { item: target }, None)?;
    state.apply(&Command::CreateTag { tag }, None)?;
    for n in (1..=ReadPageSize::MAX + 1).rev() {
        let item = format!("item:550e8400-e29b-41d4-a716-{n:012x}").parse()?;
        let folder = format!("folder:550e8400-e29b-41d4-a716-{n:012x}").parse()?;
        let membership = format!("membership:550e8400-e29b-41d4-a716-{n:012x}").parse()?;
        for command in [
            Command::Add { item },
            Command::CreateFolder { folder },
            Command::AddTag {
                item: target,
                tag,
                membership,
            },
        ] {
            state.apply(&command, None)?;
        }
    }
    let filter = ItemFilter::default();
    let first = state.item_page(filter, 0, size);
    assert_eq!(first.items.len(), ReadPageSize::MAX);
    let second = state.item_page(filter, first.next.ok_or("next item page")?, size);
    assert_eq!(second.next, None);
    assert_eq!(second.items.len(), 2);
    assert_eq!(
        state.item_count(filter),
        first.items.len() + second.items.len()
    );
    let folders = state.folder_page(None, size);
    assert_eq!(folders.len(), ReadPageSize::MAX);
    assert_eq!(state.folder_page(folders.last().copied(), size).len(), 1);
    let memberships = state
        .membership_page(target, None, size)
        .ok_or("target membership page")?;
    assert_eq!(memberships.len(), ReadPageSize::MAX);
    assert_eq!(
        state
            .membership_page(target, memberships.last().copied(), size)
            .ok_or("target membership page")?
            .len(),
        1
    );
    Ok(())
}
