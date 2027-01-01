//! Reservations use only checked tag state, and retries use only the frozen intent.
use super::{Command, Lifecycle, Result, add, advance, fixture, membership, populate, remove, tag};
use openpaper_browser::{
    PreparedEdit, PreparedResources, prepare_resources, reserve_article_edit, reserve_tag_edit,
    validate_tag_choice, validate_tag_outcome, verify_article_retry, verify_tag_retry,
};
use openpaper_core::{
    ids::PayloadHash,
    library::LibraryState,
    wire::{ReplicaBinding, WireMessage, WirePayload},
};
use serde_json::{Value, json};

fn operation(n: u32) -> String {
    format!("operation:550e8400-e29b-41d4-a716-{n:012}")
}

fn intent(binding: &Value, command: &Command, sequence: u32) -> String {
    json!([binding, command, operation(sequence), sequence]).to_string()
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn choices_accept_only_explicit_tag_actions_with_canonical_observations() -> Result {
    let (_, _, raw) = fixture()?;
    let item = raw.parse()?;
    let tag = tag(1)?;
    let create = Command::CreateTag { tag };
    for command in [&create, &add(item, tag, 1)?, &remove(item, tag, &[1, 2])?] {
        validate_tag_choice(&json!([command, null]).to_string())?;
        validate_tag_choice(&json!([command, operation(1)]).to_string())?;
    }
    let too_long = format!("{}{}", json!([create, null]), " ".repeat(4096));
    assert!(validate_tag_choice(&too_long).is_err());
    for invalid in [
        json!([Command::Add { item }, null]),
        json!([{"command":"CreateTag","tag":tag,"name":"extra"},null]),
        json!([{"command":"CreateTag","tag":item},null]),
        json!([["CreateTag", tag], null]),
        json!([{"command":"CreateTag","tag":[tag]},null]),
        json!([{"command":2,"tag":tag},null]),
        json!([create]),
        json!([create, tag]),
        json!([create, null, 1]),
        json!([remove(item, tag, &[])?, null]),
        json!([remove(item, tag, &[2, 1])?, null]),
        json!([remove(item, tag, &[1, 1])?, null]),
        json!([{"command":"RemoveTag","item":item,"tag":tag,"observed":vec![membership(1)?;4097]},null]),
    ] {
        assert!(
            validate_tag_choice(&invalid.to_string()).is_err(),
            "{invalid}"
        );
    }
    assert!(
        validate_tag_choice(&format!(
            r#"[{{"command":"CreateTag","tag":"{tag}","tag":"{tag}"}},null]"#
        ))
        .is_err()
    );
    Ok(())
}

fn checked_request(edit: &PreparedEdit, command: &Command, sequence: u32) -> Result<Vec<u8>> {
    let post = edit.request.clone().ok_or("missing POST")?;
    let wrapper: Value = serde_json::from_slice(&post)?;
    let WirePayload::Mutation(mutation) =
        WireMessage::decode(wrapper["frame"].as_str().ok_or("frame")?.as_bytes())?.payload
    else {
        return Err("mutation required".into());
    };
    let mut generations = json!({});
    for item in command.target_items() {
        generations[item.to_string()] = json!(1);
    }
    assert_eq!(wrapper["generations"], generations);
    assert_eq!(&mutation.command, command);
    assert_eq!(mutation.identity.sequence, sequence);
    assert_eq!(mutation.identity.operation.to_string(), operation(sequence));
    assert_eq!(
        mutation.payload_hash,
        PayloadHash::of(&serde_json::to_vec(command)?)
    );
    assert_eq!(edit.hash, Some(PayloadHash::of(&post).to_string()));
    let binding: ReplicaBinding = serde_json::from_str(&edit.binding)?;
    assert_eq!(binding.last_sequence, sequence);
    let state =
        LibraryState::restore_at(binding.local, edit.revision, Some(&binding), &edit.state)?;
    assert!(state.order().is_empty());
    assert!(!edit.replay);
    Ok(post)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn tags_and_archive_share_one_sequence_but_only_downloads_change_membership() -> Result {
    let (binding, mut page, raw) = fixture()?;
    let scope = binding.to_string();
    let view = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let item = raw.parse()?;
    let tag = tag(1)?;
    let create = Command::CreateTag { tag };
    let add = add(item, tag, 1)?;
    let created = reserve_tag_edit(
        &intent(&binding, &create, 1),
        &view.cursor,
        &view.state,
        0,
        &[],
    )?;
    let post = checked_request(&created, &create, 1)?;
    let after: Value = serde_json::from_str(&created.binding)?;
    let local = LibraryState::restore(
        binding["local"].as_str().ok_or("local")?.parse()?,
        &created.state,
    )?;
    assert!(!local.contains_tag(tag));
    assert!(
        reserve_tag_edit(
            &intent(&after, &add, 2),
            &view.cursor,
            &view.state,
            1,
            &created.state
        )
        .is_err()
    );
    let archived = reserve_article_edit(
        &json!([after, item, "Archived", operation(2), 2]).to_string(),
        &view.cursor,
        &view.state,
        1,
        &created.state,
    )?;
    let next: Value = serde_json::from_str(&archived.binding)?;
    let confirmed = advance(
        &scope,
        &mut page,
        &view,
        std::slice::from_ref(&create),
        "created",
    )?;
    let added = reserve_tag_edit(
        &intent(&next, &add, 3),
        &confirmed.cursor,
        &confirmed.state,
        2,
        &archived.state,
    )?;
    assert_eq!(added.revision, 3);
    checked_request(&added, &add, 3)?;
    let latest: Value = serde_json::from_str(&added.binding)?;
    verify_article_retry(
        &json!([latest, item, "Archived", operation(2), 2]).to_string(),
        3,
        &added.state,
        2,
        &archived.receipt,
        archived.request.as_ref().ok_or("archive")?,
    )?;
    verify_tag_retry(
        &intent(&latest, &create, 1),
        3,
        &added.state,
        1,
        &created.receipt,
        &post,
    )?;
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn removal_freezes_the_full_observation_and_leaves_a_concurrent_add_live() -> Result {
    let (binding, mut page, raw) = fixture()?;
    let scope = binding.to_string();
    let view = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let item = raw.parse()?;
    let tag = tag(1)?;
    let mut commands = vec![Command::CreateTag { tag }];
    for n in (1..=257).rev() {
        commands.push(add(item, tag, n)?);
    }
    let first = advance(&scope, &mut page, &view, &commands[..256], "first")?;
    let full = advance(&scope, &mut page, &first, &commands[256..], "full")?;
    let command = remove(item, tag, &(1..=257).collect::<Vec<_>>())?;
    let original = intent(&binding, &command, 1);
    let reserve = |metadata: &str, view: &PreparedResources| {
        reserve_tag_edit(metadata, &view.cursor, &view.state, 0, &[])
    };
    for count in [256, 258] {
        let wrong = remove(item, tag, &(1..=count).collect::<Vec<_>>())?;
        assert!(reserve(&intent(&binding, &wrong, 1), &full).is_err());
    }
    let edit = reserve(&original, &full)?;
    let post = checked_request(&edit, &command, 1)?;
    let later = advance(
        &scope,
        &mut page,
        &full,
        &[add(item, tag, 258)?],
        "concurrent",
    )?;
    assert!(reserve(&original, &later).is_err());
    let current: Value = serde_json::from_str(&edit.binding)?;
    verify_tag_retry(
        &intent(&current, &command, 1),
        1,
        &edit.state,
        1,
        &edit.receipt,
        &post,
    )?;
    let removed = advance(&scope, &mut page, &later, &[command], "removed")?;
    let organization: Value = serde_json::from_str(&removed.organization)?;
    assert_eq!(
        organization["memberships"],
        json!([{"item":item,"tag":tag,"observed":[membership(258)?]}])
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn spent_ids_trashed_items_and_wrong_pairs_cannot_consume_a_sequence() -> Result {
    let (binding, mut page, raw) = fixture()?;
    let scope = binding.to_string();
    populate(&mut page, 1, 2)?;
    let first = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let one = first.items[0].parse()?;
    let two = first.items[1].parse()?;
    let red = tag(1)?;
    let blue = tag(2)?;
    let unknown = tag(3)?;
    let history = advance(
        &scope,
        &mut page,
        &first,
        &[
            Command::CreateTag { tag: red },
            Command::CreateTag { tag: blue },
            add(one, red, 1)?,
            add(one, red, 2)?,
            remove(one, red, &[1])?,
            add(two, red, 3)?,
            Command::SetLifecycle {
                items: vec![two],
                lifecycle: Lifecycle::Trashed,
            },
        ],
        "history",
    )?;
    let reserve = |command: &Command| {
        reserve_tag_edit(
            &json!([binding, command, operation(44), 1]).to_string(),
            &history.cursor,
            &history.state,
            0,
            &[],
        )
    };
    for invalid in [
        Command::CreateTag { tag: red },
        Command::Add { item: one },
        add(one, blue, 1)?,
        add(one, blue, 3)?,
        add(one, red, 4)?,
        add(one, unknown, 4)?,
        add(raw.parse()?, blue, 4)?,
        add(two, blue, 4)?,
        remove(two, red, &[3])?,
        remove(one, red, &[1])?,
        remove(one, blue, &[2])?,
        remove(one, red, &[3])?,
        remove(one, red, &[2, 2])?,
    ] {
        assert!(reserve(&invalid).is_err(), "{invalid:?}");
    }
    assert_eq!(reserve(&add(one, blue, 4)?)?.revision, 1);
    assert_eq!(reserve(&remove(one, red, &[2])?)?.revision, 1);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn reservations_bind_both_checkpoints_and_exclude_confirmed_operations() -> Result {
    let (binding, page, _) = fixture()?;
    let view = prepare_resources(&binding.to_string(), "", &[], &serde_json::to_vec(&page)?)?;
    let create = Command::CreateTag { tag: tag(1)? };
    let valid = intent(&binding, &create, 1);
    let reserve = |metadata: &str, revision, state: &[u8]| {
        reserve_tag_edit(metadata, &view.cursor, &view.state, revision, state)
    };
    let mut foreign = binding.clone();
    foreign["device"] = json!("device:550e8400-e29b-41d4-a716-000000000001");
    let used = &page["events"][1]["record"]["outcome"]["operation"];
    for invalid in [
        intent(&foreign, &create, 1),
        intent(&binding, &create, 2),
        intent(&binding, &create, 0),
        json!([binding, create, used, 1]).to_string(),
        json!([binding, create, null, 1]).to_string(),
        json!([binding, create, operation(1), 1, null]).to_string(),
        " ".repeat(210_000),
    ] {
        assert!(reserve(&invalid, 0, &[]).is_err());
    }
    assert!(reserve_tag_edit(&valid, "other", &view.state, 0, &[]).is_err());
    assert!(reserve_tag_edit(&valid, &view.cursor, &[], 0, &[]).is_err());
    let mut damaged = view.state.clone();
    damaged[0] ^= 1;
    assert!(reserve_tag_edit(&valid, &view.cursor, &damaged, 0, &[]).is_err());
    let edit = reserve(&valid, 0, &[])?;
    let current: Value = serde_json::from_str(&edit.binding)?;
    let next = intent(&current, &Command::CreateTag { tag: tag(2)? }, 2);
    assert!(reserve(&next, 0, &[]).is_err());
    assert!(reserve(&next, 2, &edit.state).is_err());
    let mut corrupt = edit.state.clone();
    corrupt[0] ^= 1;
    assert!(reserve(&next, 1, &corrupt).is_err());
    assert_eq!(reserve(&next, 1, &edit.state)?.revision, 2);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn recovery_and_outcomes_require_the_exact_original_identity_command_and_wrapper() -> Result {
    let (binding, mut page, raw) = fixture()?;
    let view = prepare_resources(&binding.to_string(), "", &[], &serde_json::to_vec(&page)?)?;
    let item = raw.parse()?;
    let tag = tag(1)?;
    let ready = advance(
        &binding.to_string(),
        &mut page,
        &view,
        &[Command::CreateTag { tag }],
        "tag",
    )?;
    let command = add(item, tag, 1)?;
    let original = intent(&binding, &command, 1);
    let edit = reserve_tag_edit(&original, &ready.cursor, &ready.state, 0, &[])?;
    let post = checked_request(&edit, &command, 1)?;
    let current: Value = serde_json::from_str(&edit.binding)?;
    let saved = intent(&current, &command, 1);
    let retry = |metadata: &str, receipt_rev, receipt: &[u8], request: &[u8]| {
        verify_tag_retry(metadata, 1, &edit.state, receipt_rev, receipt, request)
    };
    retry(&saved, 1, &edit.receipt, &post)?;
    let hash = PayloadHash::of(&serde_json::to_vec(&command)?);
    let accepted = json!({"operation":operation(1),"payload_hash":hash,"result":"Accepted"});
    let bytes = serde_json::to_vec(&accepted)?;
    for invalid in [
        json!([operation(1), hash, "Accepted"]),
        json!({"operation":operation(1),"payload_hash":hash,"result":{"Accepted":null}}),
    ] {
        assert!(validate_tag_outcome(&saved, &post, &serde_json::to_vec(&invalid)?).is_err());
    }
    let mut changed = edit.receipt.clone();
    changed[0] ^= 1;
    assert!(retry(&saved, 1, &changed, &post).is_err());
    assert!(retry(&saved, 0, &edit.receipt, &post).is_err());
    assert!(retry(&saved, 1, &[], &post).is_err());
    for invalid in [
        original,
        intent(&current, &command, 2),
        intent(&current, &add(item, tag, 2)?, 1),
        json!([current, command, operation(2), 1]).to_string(),
        json!([current, Command::Add { item }, operation(1), 1]).to_string(),
    ] {
        assert!(retry(&invalid, 1, &edit.receipt, &post).is_err());
        assert!(validate_tag_outcome(&invalid, &post, &bytes).is_err());
    }
    let mut wrapper: Value = serde_json::from_slice(&post)?;
    wrapper["generations"][item.to_string()] = json!(2);
    for invalid in [
        serde_json::to_vec(&wrapper)?,
        [post.as_slice(), b" "].concat(),
    ] {
        assert!(retry(&saved, 1, &edit.receipt, &invalid).is_err());
        assert!(validate_tag_outcome(&saved, &invalid, &bytes).is_err());
    }
    for (key, value) in [
        ("operation", json!(operation(2))),
        ("payload_hash", json!(PayloadHash::of(&post))),
        ("extra", Value::Null),
    ] {
        let mut reply = accepted.clone();
        reply[key] = value;
        assert!(validate_tag_outcome(&saved, &post, &serde_json::to_vec(&reply)?).is_err());
    }
    assert!(validate_tag_outcome(&saved, &post, &vec![b' '; 4097]).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn terminal_results_depend_on_the_reserved_tag_action() -> Result {
    let (binding, mut page, raw) = fixture()?;
    let scope = binding.to_string();
    let view = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let item = raw.parse()?;
    let tag = tag(1)?;
    let create = Command::CreateTag { tag };
    let add = add(item, tag, 1)?;
    let remove = remove(item, tag, &[1])?;
    let empty = advance(
        &scope,
        &mut page,
        &view,
        std::slice::from_ref(&create),
        "tag",
    )?;
    let live = advance(
        &scope,
        &mut page,
        &empty,
        std::slice::from_ref(&add),
        "added",
    )?;
    for (command, download, allow_invalid, allow_deleted) in [
        (&create, &view, false, false),
        (&add, &empty, true, true),
        (&remove, &live, false, true),
    ] {
        let edit = reserve_tag_edit(
            &intent(&binding, command, 1),
            &download.cursor,
            &download.state,
            0,
            &[],
        )?;
        let post = checked_request(&edit, command, 1)?;
        let current: Value = serde_json::from_str(&edit.binding)?;
        let metadata = intent(&current, command, 1);
        let hash = PayloadHash::of(&serde_json::to_vec(command)?);
        for (result, expected) in [
            (json!("Accepted"), Some("Accepted")),
            (json!("NoOp"), Some("NoOp")),
            (
                json!({"PermanentRejection":"Deleted"}),
                allow_deleted.then_some("RejectedDeleted"),
            ),
            (
                json!({"PermanentRejection":"InvalidState"}),
                allow_invalid.then_some("RejectedInvalidState"),
            ),
            (json!({"PermanentRejection":"ChangedPayload"}), None),
        ] {
            let reply = json!({"operation":operation(1),"payload_hash":hash,"result":result});
            let actual = validate_tag_outcome(&metadata, &post, &serde_json::to_vec(&reply)?);
            assert_eq!(actual.as_deref().ok(), expected, "{command:?} {result}");
        }
    }
    Ok(())
}

#[path = "tag_reservation_boundaries.rs"]
mod boundaries;
