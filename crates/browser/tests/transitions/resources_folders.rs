//! Verified folders and item placement in the bounded V2 resource history.
use super::{Result, TEXT, fixture, populate};
use openpaper_browser::{
    PreparedResources, prepare_resources, restore_resources, search_resources,
};
use openpaper_core::{
    ids::{FolderId, PayloadHash},
    library::{LibraryCommand, Lifecycle},
    wire::{WireMessage, WirePayload},
};
use serde_json::{Value, json};

fn legacy_folder() -> Result<(FolderId, Value)> {
    let mutation = include_str!("../../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .filter_map(|line| WireMessage::decode(line.as_bytes()).ok())
        .find_map(|message| match message.payload {
            WirePayload::Mutation(mutation)
                if matches!(mutation.command, LibraryCommand::CreateFolder { .. }) =>
            {
                Some(mutation)
            }
            _ => None,
        })
        .ok_or("Missing legacy CreateFolder frame")?;
    let LibraryCommand::CreateFolder { folder } = mutation.command else {
        return Err("Expected CreateFolder".into());
    };
    Ok((
        folder,
        json!({"position":1,"action":"typed","record":{
            "position":1,"effect":LibraryCommand::CreateFolder { folder },"versions":[],
            "outcome":{"operation":mutation.identity.operation,"payload_hash":mutation.payload_hash,"result":"Accepted"}
        }}),
    ))
}

pub(super) fn event(command: &LibraryCommand, typed: u32, position: u32) -> Result<Value> {
    let hash = PayloadHash::of(&serde_json::to_vec(command)?);
    let operation = format!("operation:550e8400-e29b-41d4-a716-{:012}", 1000 + typed);
    Ok(json!({"position":position,"action":"typed","record":{
        "position":typed,"effect":command,"versions":[],
        "outcome":{"operation":operation,"payload_hash":hash,"result":"Accepted"}
    }}))
}

pub(super) fn extend(
    scope: &str,
    page: &mut Value,
    prior: &PreparedResources,
    events: &[Value],
    cursor: &str,
) -> Result<PreparedResources> {
    page["start"] = json!(prior.position);
    page["high_water"] = json!(
        prior
            .high_water
            .max(prior.position + u32::try_from(events.len())?)
    );
    page["events"] = json!(events);
    page["cursor"] = json!(cursor);
    Ok(prepare_resources(
        scope,
        &prior.cursor,
        &prior.state,
        &serde_json::to_vec(page)?,
    )?)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn legacy_folder_only_prefix_preserves_empty_folders_and_pending_capture() -> Result {
    let (binding, mut page, item) = fixture()?;
    let scope = binding.to_string();
    let (folder, mut legacy) = legacy_folder()?;
    let mut put = page["events"][0].clone();
    let mut add = page["events"][1].clone();
    let library = &binding["remote"]["library"];
    let primary = json!({"position":1,"action":"put","kind":"libraries","id":library,"generation":1,
        "body":{"id":library,"name":"Library"}});
    legacy["position"] = json!(2);
    put["position"] = json!(3);
    add["position"] = json!(4);
    add["record"]["position"] = json!(2);
    page["events"] = json!([primary, legacy]);
    page["high_water"] = json!(2);
    let initial_search = search_resources(&scope, "", &[], "clay")?.ok_or("query")?;
    assert!(initial_search.folders.is_empty());
    let folders = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    assert_eq!(folders.folders, vec![folder.to_string()]);
    assert_eq!((folders.position, folders.typed_position), (2, 1));
    assert!(folders.summaries().is_empty());
    let empty_search =
        search_resources(&scope, &folders.cursor, &folders.state, "clay")?.ok_or("query")?;
    assert_eq!(empty_search.folders, folders.folders);
    assert!(empty_search.matches.is_empty());

    page["start"] = json!(2);
    page["high_water"] = json!(4);
    page["events"] = json!([put]);
    page["cursor"] = json!("pending");
    let pending = prepare_resources(
        &scope,
        &folders.cursor,
        &folders.state,
        &serde_json::to_vec(&page)?,
    )?;
    let pending = restore_resources(&scope, "pending", &pending.state)?;
    assert_eq!(pending.folders, folders.folders);
    assert_eq!(pending.text(&item)?, None);
    let ready = extend(&scope, &mut page, &pending, &[add], "ready")?;
    assert_eq!(ready.text(&item)?.as_deref(), Some(TEXT));
    assert_eq!(ready.folders, folders.folders);
    assert_eq!(ready.summaries()[0].folder, None);
    assert_eq!((ready.position, ready.typed_position), (4, 2));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn bulk_folder_moves_preserve_article_lifetimes_and_no_effect_outcomes() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    populate(&mut page, 1, 2)?;
    let articles = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let first = articles.items[0].parse()?;
    let second = articles.items[1].parse()?;
    let folder: FolderId = "folder:550e8400-e29b-41d4-a716-000000000002".parse()?;
    let spare: FolderId = "folder:550e8400-e29b-41d4-a716-000000000001".parse()?;
    let create = LibraryCommand::CreateFolder { folder };
    let first_move = LibraryCommand::Move {
        items: vec![first],
        folder: Some(folder),
    };
    let both_move = LibraryCommand::Move {
        items: vec![first, second],
        folder: Some(folder),
    };
    let mut repeated_folder = event(&create, 6, 8)?;
    repeated_folder["record"]["effect"] = Value::Null;
    repeated_folder["record"]["outcome"]["result"] = json!("NoOp");
    let mut noop = event(&both_move, 7, 9)?;
    noop["record"]["effect"] = Value::Null;
    noop["record"]["outcome"]["result"] = json!("NoOp");
    let mut rejected = event(&first_move, 8, 10)?;
    rejected["record"]["effect"] = Value::Null;
    rejected["record"]["outcome"]["result"] = json!({"PermanentRejection":"InvalidState"});
    let archived = LibraryCommand::SetLifecycle {
        items: vec![first],
        lifecycle: Lifecycle::Archived,
    };
    let placed = extend(
        &scope,
        &mut page,
        &articles,
        &[
            event(&create, 3, 5)?,
            event(&first_move, 4, 6)?,
            event(&both_move, 5, 7)?,
            repeated_folder,
            noop,
            rejected,
            event(&LibraryCommand::CreateFolder { folder: spare }, 9, 11)?,
            event(&archived, 10, 12)?,
        ],
        "placed",
    )?;
    let restored = restore_resources(&scope, &placed.cursor, &placed.state)?;
    assert_eq!(
        restored.folders,
        vec![folder.to_string(), spare.to_string()]
    );
    assert_eq!(restored.items, articles.items);
    assert_eq!(restored.summaries()[0].lifecycle, "Archived");
    for summary in restored.summaries() {
        assert_eq!(summary.folder, Some(folder.to_string()));
        assert_eq!(summary.generation, 1);
    }
    assert_eq!((restored.position, restored.typed_position), (12, 10));
    let found =
        search_resources(&scope, &restored.cursor, &restored.state, "clay")?.ok_or("query")?;
    assert_eq!(found.folders, restored.folders);
    assert_eq!(found.summaries[0].folder, Some(folder.to_string()));
    let root = LibraryCommand::Move {
        items: vec![first, second],
        folder: None,
    };
    let moved = extend(
        &scope,
        &mut page,
        &restored,
        &[event(&root, 11, 13)?],
        "root",
    )?;
    assert!(
        moved
            .summaries()
            .iter()
            .all(|summary| summary.folder.is_none())
    );
    assert_eq!(moved.folders, restored.folders);
    assert_eq!(moved.summaries()[0].lifecycle, "Archived");
    assert_eq!(
        moved.portable_article(&articles.items[0])?,
        articles.portable_article(&articles.items[0])?
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn invalid_folder_effects_cannot_replace_the_verified_checkpoint() -> Result {
    let (binding, mut page, item) = fixture()?;
    let scope = binding.to_string();
    let first = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let item_id = item.parse()?;
    let folder: FolderId = "folder:550e8400-e29b-41d4-a716-000000000002".parse()?;
    let unknown = format!("folder:{}", super::OTHER).parse()?;
    let create = LibraryCommand::CreateFolder { folder };
    let saved = extend(
        &scope,
        &mut page,
        &first,
        &[event(&create, 2, 3)?],
        "created",
    )?;
    let mut invalid = Vec::new();
    for command in [
        create,
        LibraryCommand::Move {
            items: vec![item_id],
            folder: None,
        },
        LibraryCommand::Move {
            items: vec![item_id],
            folder: Some(unknown),
        },
        LibraryCommand::Move {
            items: vec![format!("item:{}", super::OTHER).parse()?],
            folder: Some(folder),
        },
        LibraryCommand::Move {
            items: vec![item_id, item_id],
            folder: Some(folder),
        },
        LibraryCommand::Move {
            items: Vec::new(),
            folder: Some(folder),
        },
    ] {
        invalid.push(event(&command, 3, 4)?);
    }
    let valid = event(
        &LibraryCommand::Move {
            items: vec![item_id],
            folder: Some(folder),
        },
        3,
        4,
    )?;
    let mut wrong_hash = valid.clone();
    wrong_hash["record"]["outcome"]["payload_hash"] = json!("0".repeat(64));
    invalid.push(wrong_hash);
    let mut wrong_outcome = valid;
    wrong_outcome["record"]["outcome"]["result"] = json!("NoOp");
    invalid.push(wrong_outcome);
    for bad in invalid {
        assert!(
            extend(
                &scope,
                &mut page,
                &saved,
                std::slice::from_ref(&bad),
                "invalid"
            )
            .is_err(),
            "{bad}"
        );
    }
    let restored = restore_resources(&scope, &saved.cursor, &saved.state)?;
    assert_eq!(restored.folders, vec![folder.to_string()]);
    assert_eq!(restored.summaries()[0].folder, None);
    Ok(())
}
