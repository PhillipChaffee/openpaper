//! A manual order is one generation-bound edit of every confirmed article.
use super::{Command, ItemId, Lifecycle, Result, advance, fixture, populate, tag};
use openpaper_browser::{
    PreparedEdit, PreparedResources, move_visible_order, prepare_resources, reserve_article_edit,
    reserve_order_edit, reserve_tag_edit, restore_resources, validate_order_choice,
    validate_order_outcome, verify_order_retry, verify_tag_retry,
};
use openpaper_core::{
    ids::PayloadHash,
    library::LibraryState,
    wire::{ReplicaBinding, WireMessage, WirePayload},
};
use serde_json::{Value, json};

const OP: &str = "operation:550e8400-e29b-41d4-a716-446655440017";
const OTHER: &str = "operation:550e8400-e29b-41d4-a716-446655440018";

fn intent(binding: &Value, items: &[String]) -> String {
    json!([binding, items, OP, 1]).to_string()
}

fn download() -> Result<(Value, Value, PreparedResources)> {
    let (binding, mut page, _) = fixture()?;
    populate(&mut page, 1, 3)?;
    let view = prepare_resources(&binding.to_string(), "", &[], &serde_json::to_vec(&page)?)?;
    Ok((binding, page, view))
}

fn reserve(binding: &Value, view: &PreparedResources) -> Result<(PreparedEdit, Vec<String>)> {
    let mut items = view.items.clone();
    items.reverse();
    let edit = reserve_order_edit(
        &intent(binding, &items),
        &json!(view.items).to_string(),
        &view.cursor,
        &view.state,
        0,
        &[],
    )?;
    Ok((edit, items))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn order_choices_require_distinct_canonical_ids_and_exact_tuple_shape() -> Result {
    let items: Vec<_> = (1..=4096)
        .map(|n| format!("item:550e8400-e29b-41d4-a716-{n:012}"))
        .collect();
    validate_order_choice(&json!([items, null]).to_string())?;
    validate_order_choice(&json!([items[..2], OP]).to_string())?;
    let a = &items[0];
    let b = &items[1];
    for invalid in [
        json!([[], null]),
        json!([[a], null]),
        json!([[a, a], null]),
        json!([[a, OP], null]),
        json!([[a, b.to_uppercase()], null]),
        json!([[a, b], a]),
        json!([[a, b]]),
        json!([[a, b], null, 1]),
        json!([{"command":"Reorder","items":[a,b]},null]),
        json!([vec![a; 4097], null]),
    ] {
        assert!(validate_order_choice(&invalid.to_string()).is_err());
    }
    assert!(
        validate_order_choice(&format!("{}{}", json!([[a, b], null]), " ".repeat(4096))).is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn order_uses_the_complete_manual_list_and_waits_for_a_confirmed_effect() -> Result {
    let (binding, mut page, view) = download()?;
    let scope = binding.to_string();
    let [a, b, c]: [ItemId; 3] = [
        view.items[0].parse()?,
        view.items[1].parse()?,
        view.items[2].parse()?,
    ];
    let current = advance(
        &scope,
        &mut page,
        &view,
        &[
            Command::SetLifecycle {
                items: vec![a],
                lifecycle: Lifecycle::Archived,
            },
            Command::SetLifecycle {
                items: vec![c],
                lifecycle: Lifecycle::Trashed,
            },
            Command::Reorder {
                items: vec![c, a, b],
            },
        ],
        "current",
    )?;
    let expected = json!([c, a, b]).to_string();
    let choice = json!([[c, a, b], [c, b], b, c]);
    let proposed: Vec<ItemId> = serde_json::from_str(&move_visible_order(&choice.to_string())?)?;
    assert_eq!(proposed, [b, a, c]);
    let reserve = |items: Value, order: &str| {
        reserve_order_edit(
            &json!([binding, items, OP, 1]).to_string(),
            order,
            &current.cursor,
            &current.state,
            0,
            &[],
        )
    };
    for bad in [
        json!([c, a, b]),
        json!([b, a]),
        json!([b, a, b]),
        json!([a, c, format!("item:{}", super::super::OTHER)]),
        json!({"command":"Reorder","items":proposed}),
    ] {
        assert!(reserve(bad, &expected).is_err());
    }
    for stale in [
        json!([a, b, c]),
        json!([c, a]),
        json!([a, b, b]),
        json!(null),
    ] {
        assert!(reserve(json!(proposed), &stale.to_string()).is_err());
    }
    let edit = reserve(json!(proposed), &expected)?;
    let post = edit.request.as_deref().ok_or("POST")?;
    let wrapper: Value = serde_json::from_slice(post)?;
    assert_eq!(
        wrapper["generations"],
        json!({a.to_string():1,b.to_string():1,c.to_string():1})
    );
    let WirePayload::Mutation(mutation) =
        WireMessage::decode(wrapper["frame"].as_str().ok_or("frame")?.as_bytes())?.payload
    else {
        return Err("mutation required".into());
    };
    assert_eq!(mutation.command, Command::Reorder { items: proposed });
    assert_eq!(mutation.identity.operation.to_string(), OP);
    assert_eq!(mutation.identity.sequence, 1);
    assert_eq!(edit.hash, Some(PayloadHash::of(post).to_string()));
    let next: ReplicaBinding = serde_json::from_str(&edit.binding)?;
    assert_eq!(
        (next.last_sequence, edit.revision, edit.replay),
        (1, 1, false)
    );
    let state = LibraryState::restore_at(next.local, 1, Some(&next), &edit.state)?;
    assert!(state.order().is_empty());
    let restored = restore_resources(&scope, &current.cursor, &current.state)?;
    assert_eq!(
        serde_json::from_str::<Value>(&restored.organization)?["order"],
        json!([c, a, b])
    );
    let accepted = advance(
        &scope,
        &mut page,
        &restored,
        std::slice::from_ref(&mutation.command),
        "saved",
    )?;
    let saved = restore_resources(&scope, &accepted.cursor, &accepted.state)?;
    assert_eq!(
        serde_json::from_str::<Value>(&saved.organization)?["order"],
        json!([b, a, c])
    );
    assert_eq!(saved.items, view.items);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn order_requires_matching_full_checkpoints_and_a_fresh_operation() -> Result {
    use sha2::{Digest as _, Sha256};
    let (binding, mut page, view) = download()?;
    let mut items = view.items.clone();
    items.reverse();
    let valid = intent(&binding, &items);
    let expected = json!(view.items).to_string();
    let reserve = |metadata: &str, cursor: &str, image: &[u8]| {
        reserve_order_edit(metadata, &expected, cursor, image, 0, &[])
    };
    let mut foreign = binding.clone();
    foreign["device"] = json!("device:550e8400-e29b-41d4-a716-446655440017");
    let dest = &binding["remote"];
    let mut positional = binding.clone();
    positional["remote"] = json!([dest["server"], dest["account"], dest["library"]]);
    for bad in [
        intent(&foreign, &items),
        intent(&positional, &items),
        json!([binding, items, OP, 0]).to_string(),
        json!([binding, items, OP, 2]).to_string(),
        json!([
            binding,
            items,
            page["events"][1]["record"]["outcome"]["operation"],
            1
        ])
        .to_string(),
        json!([binding, items, OP, 1, null]).to_string(),
        json!([binding, items, null, 1]).to_string(),
        " ".repeat(210_000),
    ] {
        assert!(reserve(&bad, &view.cursor, &view.state).is_err());
    }
    assert!(reserve(&valid, "wrong", &view.state).is_err());
    assert!(reserve(&valid, "", &[]).is_err());
    let mut damaged = view.state.clone();
    damaged[0] ^= 1;
    assert!(reserve(&valid, &view.cursor, &damaged).is_err());
    let mut data: Value = serde_json::from_slice(&view.state[32..])?;
    data[1]["events"][0]["generation"] = json!(2);
    let bytes = serde_json::to_vec(&data)?;
    let mut image = Sha256::digest(&bytes).to_vec();
    image.extend_from_slice(&bytes);
    assert!(reserve(&valid, &view.cursor, &image).is_err());
    page["high_water"] = json!(7);
    let partial = prepare_resources(&binding.to_string(), "", &[], &serde_json::to_vec(&page)?)?;
    assert!(reserve(&valid, &partial.cursor, &partial.state).is_err());
    let edit = reserve(&valid, &view.cursor, &view.state)?;
    let current: Value = serde_json::from_str(&edit.binding)?;
    let next = json!([current, items, OTHER, 2]).to_string();
    let again = |revision, state: &[u8]| {
        reserve_order_edit(&next, &expected, &view.cursor, &view.state, revision, state)
    };
    assert!(again(0, &[]).is_err());
    assert!(again(2, &edit.state).is_err());
    let mut corrupt = edit.state.clone();
    corrupt[0] ^= 1;
    assert!(again(1, &corrupt).is_err());
    assert_eq!(again(1, &edit.state)?.revision, 2);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn order_retries_keep_their_own_receipt_after_other_edits_and_downloads() -> Result {
    let (binding, mut page, view) = download()?;
    let (edit, items) = reserve(&binding, &view)?;
    let current: Value = serde_json::from_str(&edit.binding)?;
    let post = edit.request.as_deref().ok_or("POST")?;
    let later = advance(
        &binding.to_string(),
        &mut page,
        &view,
        &[Command::Reorder {
            items: vec![items[1].parse()?, items[2].parse()?, items[0].parse()?],
        }],
        "later",
    )?;
    let create = Command::CreateTag { tag: tag(1)? };
    let created = reserve_tag_edit(
        &json!([current, create, OTHER, 2]).to_string(),
        &later.cursor,
        &later.state,
        1,
        &edit.state,
    )?;
    let after_tag: Value = serde_json::from_str(&created.binding)?;
    let archive = reserve_article_edit(
        &json!([
            after_tag,
            items,
            "Archived",
            "operation:550e8400-e29b-41d4-a716-446655440019",
            3
        ])
        .to_string(),
        &later.cursor,
        &later.state,
        2,
        &created.state,
    )?;
    let latest: Value = serde_json::from_str(&archive.binding)?;
    let saved = intent(&latest, &items);
    let expected = json!(view.items).to_string();
    let retry =
        |receipt: &[u8]| verify_order_retry(&saved, &expected, 3, &archive.state, 1, receipt, post);
    retry(&edit.receipt)?;
    assert_eq!(&created.receipt[..4], b"OPT1");
    let tag_post = created.request.as_deref().ok_or("tag POST")?;
    let tag_meta = json!([latest, create, OTHER, 2]).to_string();
    verify_tag_retry(&tag_meta, 3, &archive.state, 2, &created.receipt, tag_post)?;
    assert!(verify_tag_retry(&tag_meta, 3, &archive.state, 2, &edit.receipt, tag_post).is_err());
    assert!(retry(&created.receipt).is_err());
    assert!(retry(&archive.receipt).is_err());
    assert!(retry(&edit.receipt[68..]).is_err());
    let mut changed = edit.receipt.clone();
    changed[..4].copy_from_slice(b"OPT1");
    assert!(retry(&changed).is_err());
    for offset in [4, 68, edit.receipt.len() - 1] {
        let mut damaged = edit.receipt.clone();
        damaged[offset] ^= 1;
        assert!(retry(&damaged).is_err());
    }
    assert!(retry(&vec![0; (3 << 20) + 1]).is_err());
    assert!(
        verify_order_retry(&saved, &expected, 3, &archive.state, 2, &edit.receipt, post).is_err()
    );
    assert!(verify_order_retry(&saved, &expected, 3, &edit.state, 1, &edit.receipt, post).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn order_only_accepts_exact_posts_and_supported_service_outcomes() -> Result {
    let (binding, _, view) = download()?;
    let (edit, items) = reserve(&binding, &view)?;
    let current: Value = serde_json::from_str(&edit.binding)?;
    let saved = intent(&current, &items);
    let post = edit.request.as_deref().ok_or("POST")?;
    let command = Command::Reorder {
        items: items
            .iter()
            .map(|s| s.parse())
            .collect::<std::result::Result<_, _>>()?,
    };
    let hash = PayloadHash::of(&serde_json::to_vec(&command)?);
    let reply = |result: Value| json!({"result":result,"operation":OP,"payload_hash":hash});
    for (result, expected) in [
        (json!("Accepted"), "Accepted"),
        (json!("NoOp"), "NoOp"),
        (json!({"PermanentRejection":"Deleted"}), "RejectedDeleted"),
        (
            json!({"PermanentRejection":"InvalidState"}),
            "RejectedInvalidState",
        ),
    ] {
        assert_eq!(
            validate_order_outcome(&saved, post, &serde_json::to_vec(&reply(result))?)?,
            expected
        );
    }
    for bad in [
        json!([OP, hash, "Accepted"]),
        reply(json!({"Accepted":null})),
        reply(json!({"PermanentRejection":{"Deleted":null}})),
        reply(json!({"PermanentRejection":"ChangedPayload"})),
        reply(json!("unknown")),
        json!({"operation":OTHER,"payload_hash":hash,"result":"Accepted"}),
        json!({"operation":OP,"payload_hash":PayloadHash::of(post),"result":"Accepted"}),
        json!({"operation":OP,"payload_hash":hash,"result":"Accepted","extra":1}),
    ] {
        assert!(validate_order_outcome(&saved, post, &serde_json::to_vec(&bad)?).is_err());
    }
    assert!(validate_order_outcome(&saved, post, &vec![b' '; 4097]).is_err());
    let accepted = serde_json::to_vec(&reply(json!("Accepted")))?;
    let expected = json!(view.items).to_string();
    let reject = |metadata: &str, request: &[u8]| {
        assert!(
            verify_order_retry(
                metadata,
                &expected,
                1,
                &edit.state,
                1,
                &edit.receipt,
                request
            )
            .is_err()
        );
        assert!(validate_order_outcome(metadata, request, &accepted).is_err());
    };
    for bad in [
        intent(&binding, &items),
        intent(&current, &view.items),
        json!([current, items, OTHER, 1]).to_string(),
        json!([current, items, OP, 2]).to_string(),
        json!([current, command, OP, 1]).to_string(),
    ] {
        reject(&bad, post);
    }
    let mut wrapper: Value = serde_json::from_slice(post)?;
    wrapper["generations"][&items[0]] = json!(2);
    let changed = serde_json::to_vec(&wrapper)?;
    reject(&saved, &changed);
    let mut forged = edit.receipt.clone();
    forged[4..68].copy_from_slice(PayloadHash::of(&changed).to_string().as_bytes());
    assert!(verify_order_retry(&saved, &expected, 1, &edit.state, 1, &forged, &changed).is_err());
    wrapper["generations"] = json!({});
    reject(&saved, &serde_json::to_vec(&wrapper)?);
    reject(&saved, &[post, b" "].concat());
    reject(&saved, &vec![0; WireMessage::MAX_BYTES + 1]);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn a_later_capture_invalidates_the_old_order_even_at_browser_capacity() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    populate(&mut page, 1, 128)?;
    let first = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let (_, old) = reserve(&binding, &first)?;
    populate(&mut page, 129, 128)?;
    let full = prepare_resources(
        &scope,
        &first.cursor,
        &first.state,
        &serde_json::to_vec(&page)?,
    )?;
    assert!(
        reserve_order_edit(
            &intent(&binding, &old),
            &json!(first.items).to_string(),
            &full.cursor,
            &full.state,
            0,
            &[],
        )
        .is_err()
    );
    let (edit, items) = reserve(&binding, &full)?;
    let post = edit.request.as_deref().ok_or("POST")?;
    let current: Value = serde_json::from_str(&edit.binding)?;
    verify_order_retry(
        &intent(&current, &items),
        &json!(full.items).to_string(),
        1,
        &edit.state,
        1,
        &edit.receipt,
        post,
    )?;
    let wrapper: Value = serde_json::from_slice(post)?;
    assert_eq!(
        wrapper["generations"]
            .as_object()
            .ok_or("generations")?
            .len(),
        256
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn ordinary_reorder_receipt_does_not_authorize_the_same_frame_as_a_v2_post() -> Result {
    let (binding, _, view) = download()?;
    let replica: ReplicaBinding = serde_json::from_value(binding.clone())?;
    let mut library = LibraryState::new(replica.local);
    for item in &view.items {
        library.apply(
            &Command::Add {
                item: item.parse()?,
            },
            None,
        )?;
    }
    library.bind(replica.clone())?;
    let revision = library.revision();
    let state = library.snapshot()?;
    let mut items = view.items.clone();
    items.reverse();
    let reserved = reserve_order_edit(
        &intent(&binding, &items),
        &json!(view.items).to_string(),
        &view.cursor,
        &view.state,
        revision,
        &state,
    )?;
    let post = reserved.request.as_deref().ok_or("POST")?;
    let wrapper: Value = serde_json::from_slice(post)?;
    let frame = wrapper["frame"].as_str().ok_or("frame")?;
    let message: Value = serde_json::from_str(frame)?;
    let mutation = &message["payload"]["Mutation"];
    let ordinary = openpaper_browser::prepare_edit(
        &json!([
            replica.local,
            binding,
            mutation["command"],
            mutation["identity"]
        ])
        .to_string(),
        revision,
        &state,
        0,
        &[],
    )?;
    let expected = json!(view.items).to_string();
    let digest = PayloadHash::of(post).to_string();
    let header = [b"OPO1".as_slice(), digest.as_bytes()].concat();
    assert_eq!(
        reserved.receipt,
        [header.as_slice(), expected.as_bytes(), &ordinary.receipt].concat()
    );
    assert_eq!(ordinary.request.as_deref(), Some(frame.as_bytes()));
    let current: Value = serde_json::from_str(&reserved.binding)?;
    let saved = intent(&current, &items);
    let retry = |receipt: &[u8]| {
        verify_order_retry(
            &saved,
            &expected,
            reserved.revision,
            &reserved.state,
            reserved.revision,
            receipt,
            post,
        )
    };
    assert!(retry(&ordinary.receipt).is_err());
    let prefix_only = [header.as_slice(), &ordinary.receipt].concat();
    assert!(retry(&prefix_only).is_err());
    retry(&reserved.receipt)?;
    assert_eq!(
        LibraryState::restore(replica.local, &reserved.state)?.order(),
        library.order()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn order_recovery_requires_the_original_independently_stored_permutation() -> Result {
    let (binding, _, view) = download()?;
    let (edit, items) = reserve(&binding, &view)?;
    let current: Value = serde_json::from_str(&edit.binding)?;
    let saved = intent(&current, &items);
    let post = edit.request.as_deref().ok_or("POST")?;
    let retry = |original: &str, receipt: &[u8]| {
        verify_order_retry(&saved, original, 1, &edit.state, 1, receipt, post)
    };
    let original = json!(view.items).to_string();
    let mut alternate = view.items;
    alternate.swap(0, 1);
    let wrong = json!(alternate).to_string();
    retry(&original, &edit.receipt)?;
    assert!(retry(&wrong, &edit.receipt).is_err());
    let prefix = &edit.receipt[..68];
    let inner = edit.receipt[68..]
        .strip_prefix(original.as_bytes())
        .ok_or("original order")?;
    let replace = |data: &str| [prefix, data.as_bytes(), inner].concat();
    assert!(retry(&original, &replace(&wrong)).is_err());
    let a = &items[0];
    let b = &items[1];
    for invalid in [
        String::new(),
        "null".into(),
        "{".into(),
        " ".repeat(184_321),
        json!(items).to_string(),
        json!([a, b]).to_string(),
        json!([a, b, b]).to_string(),
        json!([a, b, OP]).to_string(),
        json!([a, b, format!("item:{}", super::super::OTHER)]).to_string(),
    ] {
        assert!(retry(&invalid, &edit.receipt).is_err());
        // Even matching bytes cannot represent an unchanged or incomplete permutation.
        assert!(retry(&invalid, &replace(&invalid)).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn visible_order_choice_requires_two_id_lists_and_two_visible_ids() {
    let a = "item:550e8400-e29b-41d4-a716-446655440001";
    let b = "item:550e8400-e29b-41d4-a716-446655440002";
    let c = "item:550e8400-e29b-41d4-a716-446655440003";
    let uppercase_uuid = "item:550E8400-e29b-41d4-a716-446655440002";
    for invalid in [
        json!({"complete":[a,b], "visible":[a,b], "source":a, "destination":b}),
        json!([[a, b], [a, b], a]),
        json!([[a, b], [a, b], a, b, null]),
        json!([[a, b, b], [a, b], a, b]),
        json!([[a, b], [a, b, b], a, b]),
        json!([[a], [a, b], a, b]),
        json!([[a, b], [a], a, b]),
        json!([[a, b], [b, a], a, b]),
        json!([[a, b], [a, c], a, c]),
        json!([[a, b, c], [a, b], c, a]),
        json!([[a, b], [a, b], a, a]),
        json!([[a, OP], [a, b], a, b]),
        json!([[a, b], [a, b.to_uppercase()], a, b]),
        json!([[a, b], [a, uppercase_uuid], a, b]),
        json!([[a, b], [a, b], "Article title", b]),
        json!([[a, b], [a, b], a, 1]),
    ] {
        let choice = invalid.to_string();
        assert!(move_visible_order(&choice).is_err(), "{choice}");
    }
    assert!(move_visible_order("[").is_err());
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn visible_order_choice_bounds_bytes_and_both_lists() -> Result {
    let ids: Vec<_> = (1..=4097)
        .map(|n| format!("item:550e8400-e29b-41d4-a716-{n:012}"))
        .collect();
    for size in [2, 4096] {
        let items = &ids[..size];
        let mut choice = json!([items, items, items[size - 1], items[0]]).to_string();
        let limit = 4096 + 44 * (size + size);
        choice.push_str(&" ".repeat(limit - choice.len()));
        let mut expected = items.to_vec();
        expected.rotate_right(1);
        let proposed = move_visible_order(&choice)?;
        assert_eq!(proposed, serde_json::to_string(&expected)?);
        choice.push(' ');
        assert!(move_visible_order(&choice).is_err());
    }
    let all = ids.as_slice();
    let pair = &ids[..2];
    for (complete, visible) in [(all, pair), (pair, all), (all, all)] {
        let choice = json!([complete, visible, ids[0], ids[1]]);
        assert!(move_visible_order(&choice.to_string()).is_err());
    }
    Ok(())
}
