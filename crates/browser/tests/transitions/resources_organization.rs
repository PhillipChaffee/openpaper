//! Confirmed tag observations and manual order in downloaded plaintext snapshots.
use super::{
    Result, fixture,
    folders::{event, extend},
    populate,
};
use openpaper_browser::{
    PreparedResources, prepare_resources, restore_resources, search_resources,
};
use openpaper_core::{
    ids::{ItemId, MembershipId, TagId},
    library::{LibraryCommand as Command, Lifecycle},
};
use serde_json::{Value, json};

fn tag(n: u32) -> Result<TagId> {
    Ok(format!("tag:550e8400-e29b-41d4-a716-{n:012}").parse()?)
}

fn membership(n: u32) -> Result<MembershipId> {
    Ok(format!("membership:550e8400-e29b-41d4-a716-{n:012}").parse()?)
}

fn add(item: ItemId, tag: TagId, n: u32) -> Result<Command> {
    Ok(Command::AddTag {
        item,
        tag,
        membership: membership(n)?,
    })
}

fn remove(item: ItemId, tag: TagId, ids: &[u32]) -> Result<Command> {
    let ids = ids
        .iter()
        .copied()
        .map(membership)
        .collect::<Result<Vec<_>>>()?;
    Ok(Command::RemoveTag {
        item,
        tag,
        observed: ids.try_into()?,
    })
}

fn advance(
    scope: &str,
    page: &mut Value,
    prior: &PreparedResources,
    commands: &[Command],
    cursor: &str,
) -> Result<PreparedResources> {
    let mut events = Vec::new();
    for (command, step) in commands.iter().zip(1..) {
        events.push(event(
            command,
            prior.typed_position + step,
            prior.position + step,
        )?);
    }
    extend(scope, page, prior, &events, cursor)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn confirmed_organization_advances_the_feed() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    populate(&mut page, 1, 2)?;
    page["events"][0]["body"]["title"] = json!("Clay");
    page["events"][2]["body"]["title"] = json!("clay");
    let prior = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let first = prior.items[0].parse()?;
    let second = prior.items[1].parse()?;
    let blue = tag(2)?;
    let red = tag(1)?;
    let saved = advance(
        &scope,
        &mut page,
        &prior,
        &[
            Command::CreateTag { tag: blue },
            Command::CreateTag { tag: red },
            add(first, blue, 3)?,
            add(first, blue, 1)?,
            add(first, blue, 2)?,
            add(second, red, 4)?,
            add(first, red, 5)?,
            remove(first, blue, &[2, 2, 4, 9])?,
            Command::Reorder {
                items: vec![second, first],
            },
        ],
        "ordered",
    )?;
    let restored = restore_resources(&scope, &saved.cursor, &saved.state)?;
    assert_eq!(restored.items, prior.items);
    assert_eq!((restored.position, restored.typed_position), (13, 11));
    assert_eq!(saved.organization, restored.organization);
    let expected = json!({
        "order": [second, first], "tags": [blue, red],
        "memberships": [
            {"item":first,"tag":red,"observed":[membership(5)?]},
            {"item":first,"tag":blue,"observed":[membership(1)?,membership(3)?]},
            {"item":second,"tag":red,"observed":[membership(4)?]}
        ]
    });
    assert_eq!(
        serde_json::from_str::<Value>(&saved.organization)?,
        expected
    );
    let found = search_resources(&scope, &saved.cursor, &saved.state, "clay")?.ok_or("query")?;
    assert_eq!(found.matches, prior.items);
    assert_eq!(found.organization, saved.organization);
    let titles = found
        .summaries
        .iter()
        .map(|s| s.title.clone().unwrap_or_default())
        .collect();
    assert_eq!(openpaper_browser::article_title_order(titles), [0, 1]);
    let empty = advance(
        &scope,
        &mut page,
        &restored,
        &[remove(first, blue, &[1, 2, 3])?],
        "untag",
    )?;
    let result: Value = serde_json::from_str(&empty.organization)?;
    assert_eq!(result["tags"], json!([blue, red]));
    assert_eq!(
        result["memberships"],
        json!([expected["memberships"][0], expected["memberships"][2]])
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn organization_includes_only_confirmed_items_across_split_captures() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    let search = search_resources(&scope, "", &[], "clay")?.ok_or("query")?;
    assert_eq!(
        search.organization,
        r#"{"order":[],"tags":[],"memberships":[]}"#
    );
    let capture = page["events"].clone();
    page["events"] = json!([]);
    page["high_water"] = json!(0);
    let initial = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    assert_eq!(initial.organization, search.organization);

    page["events"] = capture.clone();
    populate(&mut page, 1, 2)?;
    let saved = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let first = saved.items[0].parse()?;
    let second = saved.items[1].parse()?;
    let tag = tag(1)?;
    let ordered = advance(
        &scope,
        &mut page,
        &saved,
        &[
            Command::CreateTag { tag },
            add(second, tag, 1)?,
            Command::Reorder {
                items: vec![second, first],
            },
        ],
        "ordered",
    )?;
    let mut put = capture[0].clone();
    let third = put["id"].as_str().ok_or("item")?.to_owned();
    put["position"] = json!(8);
    page["start"] = json!(7);
    page["high_water"] = json!(9);
    page["events"] = json!([put]);
    page["cursor"] = json!("pending");
    let pending = prepare_resources(
        &scope,
        &ordered.cursor,
        &ordered.state,
        &serde_json::to_vec(&page)?,
    )?;
    let pending = restore_resources(&scope, "pending", &pending.state)?;
    assert_eq!(pending.organization, ordered.organization);
    assert_eq!(pending.text(&third)?, None);
    let search =
        search_resources(&scope, &pending.cursor, &pending.state, "clay")?.ok_or("query")?;
    assert_eq!(search.organization, ordered.organization);
    assert_eq!(search.matches, ordered.items);
    let invalid = event(&add(first, tag, 2)?, 6, 9)?;
    assert!(extend(&scope, &mut page, &pending, &[invalid], "mismatch").is_err());
    let mut next = capture[1].clone();
    next["position"] = json!(9);
    next["record"]["position"] = json!(6);
    let ready = extend(&scope, &mut page, &pending, &[next], "ready")?;
    let view: Value = serde_json::from_str(&ready.organization)?;
    assert_eq!(view["order"], json!([second, first, third]));
    assert_eq!(
        view["memberships"],
        json!([{"item":second,"tag":tag,"observed":[membership(1)?]}])
    );
    assert_eq!(ready.items, [first.to_string(), second.to_string(), third]);
    assert_eq!((ready.position, ready.typed_position), (9, 6));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn article_edits_preserve_full_manual_order_and_search_metadata() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    populate(&mut page, 1, 2)?;
    page["events"][2]["body"]["text"] = json!("only the other article");
    let saved = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let first = saved.items[0].parse()?;
    let second = saved.items[1].parse()?;
    let tag = tag(1)?;
    let folder = format!("folder:{}", super::OTHER).parse()?;
    let mut current = advance(
        &scope,
        &mut page,
        &saved,
        &[
            Command::CreateTag { tag },
            add(first, tag, 1)?,
            Command::Reorder {
                items: vec![second, first],
            },
            Command::CreateFolder { folder },
            Command::Move {
                items: vec![first],
                folder: Some(folder),
            },
        ],
        "organized",
    )?;
    let organization = current.organization.clone();
    for (lifecycle, name) in [
        (Lifecycle::Archived, "Archived"),
        (Lifecycle::Trashed, "Trashed"),
        (Lifecycle::Inbox, "Inbox"),
    ] {
        let command = Command::SetLifecycle {
            items: vec![first],
            lifecycle,
        };
        current = advance(&scope, &mut page, &current, &[command], name)?;
        let found =
            search_resources(&scope, &current.cursor, &current.state, "clay")?.ok_or("query")?;
        assert_eq!(current.organization, organization);
        assert_eq!(found.organization, organization);
        assert_eq!(found.matches, [first.to_string()]);
        assert_eq!(found.folders, [folder.to_string()]);
        assert_eq!(found.summaries.len(), 2);
        assert_eq!(found.summaries[0].folder, Some(folder.to_string()));
        assert_eq!(found.summaries[0].lifecycle, name);
        assert_eq!(
            found.summaries[0].excerpt.as_deref(),
            Some("Clay kiln 雪 😀")
        );
        assert_eq!(found.summaries[1].id, second.to_string());
        assert_eq!(current.summaries()[0].lifecycle, name);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn one_tag_spanning_membership_pages_is_exposed_once_in_full() -> Result {
    let (binding, mut page, raw) = fixture()?;
    let scope = binding.to_string();
    let saved = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let item = raw.parse()?;
    let tag = tag(1)?;
    let mut commands = vec![Command::CreateTag { tag }];
    for n in (1..=257).rev() {
        commands.push(add(item, tag, n)?);
    }
    let prior = advance(&scope, &mut page, &saved, &commands[..256], "page1")?;
    let full = advance(&scope, &mut page, &prior, &commands[256..], "page2")?;
    let expected = (1..=257).map(membership).collect::<Result<Vec<_>>>()?;
    let snapshot: Value = serde_json::from_str(&full.organization)?;
    assert_eq!(
        snapshot["memberships"],
        json!([{"item":item,"tag":tag,"observed":expected}])
    );
    let found = search_resources(&scope, &full.cursor, &full.state, "unmatched")?.ok_or("query")?;
    assert!(found.matches.is_empty());
    assert_eq!(found.organization, full.organization);
    let partial = advance(
        &scope,
        &mut page,
        &full,
        &[remove(item, tag, &[1, 257])?],
        "shorter",
    )?;
    let snapshot: Value = serde_json::from_str(&partial.organization)?;
    assert_eq!(
        snapshot["memberships"][0]["observed"],
        json!(&expected[1..256])
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn ineffective_and_invalid_effects_cannot_advance_the_feed() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    populate(&mut page, 1, 2)?;
    let saved = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let first = saved.items[0].parse()?;
    let second = saved.items[1].parse()?;
    let unknown = format!("item:{}", super::OTHER).parse()?;
    let blue = tag(1)?;
    let absent = tag(2)?;
    let prior = advance(
        &scope,
        &mut page,
        &saved,
        &[
            Command::CreateTag { tag: blue },
            add(first, blue, 1)?,
            add(first, blue, 2)?,
            remove(first, blue, &[1])?,
            Command::Reorder {
                items: vec![second, first],
            },
        ],
        "ordered",
    )?;
    for command in [
        Command::Add { item: unknown },
        Command::CreateTag { tag: blue },
        add(first, blue, 1)?,
        add(first, blue, 2)?,
        add(second, blue, 1)?,
        add(second, blue, 2)?,
        add(first, absent, 3)?,
        add(unknown, blue, 3)?,
        remove(first, blue, &[1])?,
        remove(first, blue, &[])?,
        remove(first, blue, &[7])?,
        remove(first, absent, &[2])?,
        remove(second, blue, &[2])?,
        remove(unknown, blue, &[2])?,
        Command::Reorder {
            items: vec![second, first],
        },
        Command::Reorder { items: vec![] },
        Command::Reorder { items: vec![first] },
        Command::Reorder {
            items: vec![first, first],
        },
        Command::Reorder {
            items: vec![first, unknown],
        },
    ] {
        assert!(
            advance(
                &scope,
                &mut page,
                &prior,
                std::slice::from_ref(&command),
                "bad"
            )
            .is_err(),
            "{command:?}"
        );
    }
    let restored = restore_resources(&scope, &prior.cursor, &prior.state)?;
    assert_eq!(restored.organization, prior.organization);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn terminal_results_advance_without_projecting_contradictory_effects() -> Result {
    let (binding, mut page, raw) = fixture()?;
    let scope = binding.to_string();
    let saved = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let item = raw.parse()?;
    let tag = tag(1)?;
    let prior = advance(
        &scope,
        &mut page,
        &saved,
        &[
            Command::CreateTag { tag },
            add(item, tag, 1)?,
            remove(item, tag, &[1])?,
        ],
        "removed",
    )?;
    let accepted = event(&add(item, tag, 2)?, 5, 6)?;
    for (path, value) in [
        ("/record/effect", Value::Null),
        ("/record/outcome/result", json!("NoOp")),
        (
            "/record/outcome/result",
            json!({"PermanentRejection":"InvalidState"}),
        ),
        ("/record/outcome/payload_hash", json!("0".repeat(64))),
        ("/record/position", json!(6)),
        (
            "/record/versions",
            json!([{"target":{"Item":item},"field":"Lifecycle","revision":1}]),
        ),
    ] {
        let mut invalid = accepted.clone();
        *invalid.pointer_mut(path).ok_or("field")? = value;
        assert!(
            extend(&scope, &mut page, &prior, &[invalid], "bad").is_err(),
            "{path}"
        );
    }
    let mut events = Vec::new();
    for (typed, command, result) in [
        (5, remove(item, tag, &[1])?, json!("NoOp")),
        (6, Command::Reorder { items: vec![item] }, json!("NoOp")),
        (
            7,
            add(item, tag, 1)?,
            json!({"PermanentRejection":"InvalidState"}),
        ),
        (
            8,
            add(item, tag, 2)?,
            json!({"PermanentRejection":"Deleted"}),
        ),
    ] {
        let mut record = event(&command, typed, typed + 1)?;
        record["record"]["effect"] = Value::Null;
        record["record"]["outcome"]["result"] = result;
        events.push(record);
    }
    let next = extend(&scope, &mut page, &prior, &events, "next-page")?;
    assert_eq!((next.position, next.typed_position), (9, 8));
    assert_eq!(next.organization, prior.organization);
    let expected = format!(r#"{{"order":["{item}"],"tags":["{tag}"],"memberships":[]}}"#);
    assert_eq!(next.organization, expected);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn fielded_search_keeps_the_entire_confirmed_snapshot() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    populate(&mut page, 1, 2)?;
    let source = "https://news.example.org:8443/story";
    page["events"][0]["body"]["url"] = json!(source);
    page["events"][0]["body"]["title"] = json!("Café studio");
    page["events"][2]["body"]["url"] = json!("https://elsewhere.test/example.org");
    page["events"][2]["body"]["title"] = json!("Other studio");
    let prior = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let [first, second] = prior.items.as_slice() else {
        return Err("expected two confirmed items".into());
    };
    let folder = "folder:550e8400-e29b-41d4-a716-000000000004".parse()?;
    let blue = tag(2)?;
    let saved = advance(
        &scope,
        &mut page,
        &prior,
        &[
            Command::CreateFolder { folder },
            Command::CreateTag { tag: blue },
            add(first.parse()?, blue, 1)?,
            Command::Reorder {
                items: vec![second.parse()?, first.parse()?],
            },
        ],
        "organized",
    )?;
    let search = |query: &str| search_resources(&scope, &saved.cursor, &saved.state, query);
    for (raw, expected) in [
        ("title:studio body:kiln", vec![first, second]),
        (
            r#"title:"cafe studio" body:雪 domain:EXAMPLE.org"#,
            vec![first],
        ),
        ("domain:example.org", vec![first]),
        ("title:kiln domain:example.org", vec![]),
    ] {
        let result = search(raw)?.ok_or("valid library query")?;
        assert!(result.matches.iter().eq(expected), "{raw}");
        assert_eq!(result.organization, saved.organization);
        assert_eq!(result.folders, [folder.to_string()]);
        let [hit, other] = result.summaries.as_slice() else {
            return Err("missing unfiltered summaries".into());
        };
        assert_eq!((&hit.id, &other.id), (first, second));
        assert_eq!(hit.url.as_deref(), Some(source));
        assert_eq!(hit.word_count, 3);
        assert_eq!(other.excerpt.as_deref(), Some("Clay kiln 雪 😀"));
    }
    assert!(search("body:")?.is_none());
    assert!(search_resources(&scope, "stale", &saved.state, "domain:example.org").is_err());
    let empty = search_resources(&scope, "", &[], "domain:example.org")?.ok_or("empty snapshot")?;
    assert!(empty.matches.is_empty() && empty.summaries.is_empty());
    Ok(())
}

#[path = "tag_reservations.rs"]
mod reservations;

#[path = "order_reservations.rs"]
mod order_reservations;
