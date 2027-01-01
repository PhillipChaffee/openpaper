//! Combined resource order and typed order advance independently.
use super::{Result, frame};
use openpaper_browser::{prepare_resources, restore_resources};
use serde_json::{Value, json};

const TEXT: &str = "Clay kiln\n雪 😀";
const OTHER: &str = "550e8400-e29b-41d4-a716-446655440001";

fn fixture() -> Result<(Value, Value, String)> {
    let (_, op) = frame("/payload/Mutation")?;
    let id = &op["identity"];
    let binding = json!({"local":id["destination"]["library"],"remote":id["destination"],
        "epoch":id["epoch"],"device":format!("device:{OTHER}"),"incarnation":id["incarnation"],"last_sequence":0});
    let (_, record) = frame("/payload/Changes/changes/0")?;
    let item = record["effect"]["item"].as_str().ok_or("item")?.to_owned();
    let page = json!({"version":2,"destination":binding["remote"],"epoch":binding["epoch"],
        "stream":"stream-a","cursor":"next","start":0,"high_water":2,"events":[
            {"position":1,"action":"put","kind":"items","id":item,"generation":1,
             "body":{"id":item,"text":TEXT,"title":null,"url":null}},
            {"position":2,"action":"typed","record":record}]});
    Ok((binding, page, item))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn split_capture_survives_restore_and_waits_for_add() -> Result {
    let (binding, mut page, item) = fixture()?;
    let scope = binding.to_string();
    let add = page["events"]
        .as_array_mut()
        .ok_or("events")?
        .pop()
        .ok_or("add")?;
    let first = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    assert_eq!((first.position, first.typed_position), (1, 0));
    assert_eq!(first.text(&item)?, None);
    assert_eq!(first.article_generation(&item)?, None);
    assert_eq!(first.portable_article(&item)?, None);
    let reopened = restore_resources(&scope, "next", &first.state)?;
    assert_eq!(reopened.text(&item)?, None);
    page["start"] = json!(1);
    page["events"] = json!([add]);
    page["cursor"] = json!("finished");
    let advance = |page: &Value| {
        prepare_resources(&scope, "next", &reopened.state, page.to_string().as_bytes())
    };
    for (field, value) in [
        ("cursor", json!("next")),
        ("stream", json!("other")),
        ("start", json!(0)),
        ("high_water", json!(3)),
        ("events", json!([])),
    ] {
        let mut bad = page.clone();
        bad[field] = value;
        assert!(advance(&bad).is_err(), "{field}");
    }
    let saved = advance(&page)?;
    assert_eq!((saved.position, saved.typed_position), (2, 1));
    assert_eq!(saved.text(&item)?.as_deref(), Some(TEXT));
    let restored = restore_resources(&scope, &saved.cursor, &saved.state)?;
    assert_eq!(restored.text(&item)?.as_deref(), Some(TEXT));
    assert_eq!(restored.article_generation(&item)?, Some(1));
    assert_eq!(restored.article_generation(&format!("item:{OTHER}"))?, None);
    assert!(restored.article_generation("bad").is_err());
    assert_eq!(restored.text(&format!("item:{OTHER}"))?, None);
    assert!(restored.text("bad").is_err());
    assert!(restored.portable_article("bad").is_err());
    assert_eq!(restored.portable_article(&format!("item:{OTHER}"))?, None);
    page["start"] = json!(2);
    page["events"] = json!([]);
    let empty = prepare_resources(
        &scope,
        "finished",
        &saved.state,
        &serde_json::to_vec(&page)?,
    )?;
    assert_eq!(empty.state, saved.state);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn malformed_scope_or_event_never_produces_a_checkpoint() -> Result {
    let (binding, page, _) = fixture()?;
    let scope = binding.to_string();
    let prepare = |page: &Value| prepare_resources(&scope, "", &[], page.to_string().as_bytes());
    for (field, value) in [
        ("/version", json!(1)),
        ("/destination/server", json!(format!("server:{OTHER}"))),
        ("/destination/account", json!(format!("account:{OTHER}"))),
        ("/destination/library", json!(format!("library:{OTHER}"))),
        ("/epoch", json!(format!("incarnation:{OTHER}"))),
        ("/stream", json!("")),
        ("/cursor", json!(" ")),
        ("/start", json!(1)),
        ("/high_water", json!(1)),
        ("/events", json!([])),
        ("/events/0/position", json!(2)),
        ("/events/1/position", json!(3)),
        ("/events/0/kind", json!("blobs")),
        ("/events/0/generation", json!(2)),
        ("/events/0/body/id", json!(format!("item:{OTHER}"))),
        ("/events/0/body/text", json!(null)),
        ("/events/0/body/text", json!("x".repeat(262_145))),
        ("/events/1/record/position", json!(2)),
        (
            "/events/1/record/effect/item",
            json!(format!("item:{OTHER}")),
        ),
        ("/events/1/record/effect", Value::Null),
        (
            "/events/1/record/outcome/result",
            json!({"PermanentRejection":"Deleted"}),
        ),
        (
            "/events/1/record/outcome/payload_hash",
            json!("0".repeat(64)),
        ),
        (
            "/events/1",
            json!({"action":"delete","position":2,"kind":"items","id":"a","generation":1}),
        ),
    ] {
        let mut bad = page.clone();
        *bad.pointer_mut(field).ok_or("path")? = value;
        assert!(prepare(&bad).is_err(), "{field}");
    }
    let saved = prepare(&page)?;
    let mut foreign = binding;
    foreign["device"] = json!("device:550e8400-e29b-41d4-a716-446655440000");
    assert!(restore_resources(&foreign.to_string(), "next", &saved.state).is_err());
    assert!(restore_resources(&scope, "wrong", &saved.state).is_err());
    let mut corrupted = saved.state;
    corrupted[0] ^= 1;
    assert!(restore_resources(&scope, "next", &corrupted).is_err());
    assert!(restore_resources(&scope, "", &[]).is_err());
    assert!(prepare_resources(&scope, "old", &[], b"{}").is_err());
    assert!(prepare_resources(&scope, "", &[], b"{}").is_err());
    assert!(prepare_resources(&scope, "", &[], &vec![0; 1_048_577]).is_err());
    Ok(())
}

fn populate(page: &mut Value, first: u32, count: u32) -> Result {
    use openpaper_core::{ids::PayloadHash, library::LibraryCommand};
    let put = page["events"][0].clone();
    let add = page["events"][1].clone();
    let mut events = Vec::new();
    for index in first..first + count {
        let suffix = format!("550e8400-e29b-41d4-a716-{index:012}");
        let item = format!("item:{suffix}");
        let mut body = put.clone();
        body["position"] = json!(2 * index - 1);
        body["id"] = json!(item);
        body["body"]["id"] = json!(item);
        events.push(body);
        let mut typed = add.clone();
        typed["position"] = json!(2 * index);
        let record = &mut typed["record"];
        record["position"] = json!(index);
        let command = LibraryCommand::Add {
            item: item.parse()?,
        };
        record["effect"] = json!(command);
        record["outcome"]["operation"] = json!(format!("operation:{suffix}"));
        record["outcome"]["payload_hash"] = json!(PayloadHash::of(&serde_json::to_vec(&command)?));
        events.push(typed);
    }
    page["start"] = json!(2 * (first - 1));
    page["high_water"] = json!(2 * (first + count - 1));
    page["cursor"] = json!(format!("cursor-{first}"));
    page["events"] = json!(events);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn bounded_snapshots_advance_without_overwriting_confirmed_items() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    let prepare = |page: &Value| prepare_resources(&scope, "", &[], page.to_string().as_bytes());
    populate(&mut page, 1, 2)?;
    let mut duplicate = page.clone();
    duplicate["events"][3]["record"]["outcome"]["operation"] =
        page["events"][1]["record"]["outcome"]["operation"].clone();
    assert!(prepare(&duplicate).is_err());
    duplicate["events"][2]["id"] = page["events"][0]["id"].clone();
    duplicate["events"][2]["body"] = page["events"][0]["body"].clone();
    assert!(prepare(&duplicate).is_err());
    let mut pending = page.clone();
    pending["events"] = json!([page["events"][0]]);
    pending["high_water"] = json!(1);
    assert!(prepare(&pending).is_err());
    pending["cursor"] = json!("c".repeat(513));
    pending["high_water"] = json!(2);
    assert!(prepare(&pending).is_err());
    assert!(restore_resources(&" ".repeat(4097), "", &[]).is_err());
    assert!(restore_resources(&scope, "", &vec![0; 4_194_305]).is_err());
    populate(&mut page, 1, 129)?;
    assert!(prepare(&page).is_err());
    populate(&mut page, 1, 128)?;
    let first = prepare(&page)?;
    assert_eq!(first.items.len(), 128);
    populate(&mut page, 129, 128)?;
    let second = prepare_resources(
        &scope,
        &first.cursor,
        &first.state,
        &serde_json::to_vec(&page)?,
    )?;
    assert_eq!((second.position, second.typed_position), (512, 256));
    assert_eq!(second.items.len(), 256);
    assert_eq!(second.text(&first.items[0])?.as_deref(), Some(TEXT));
    populate(&mut page, 257, 1)?;
    assert!(
        prepare_resources(
            &scope,
            &second.cursor,
            &second.state,
            &serde_json::to_vec(&page)?
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn plaintext_poll_uses_only_the_verified_continuation() -> Result {
    use openpaper_browser::resource_poll;
    let (mut binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    let poll = |cursor: &str, image: &[u8]| -> Result<Value> {
        Ok(serde_json::from_slice(&resource_poll(
            &scope, cursor, image,
        )?)?)
    };
    let mut expected = json!({"epoch":binding["epoch"],"cursor":null,"limit":2,"bounded_limit":64});
    assert_eq!(poll("", &[])?, expected);
    assert!(poll("unbound", &[]).is_err());
    assert!(resource_poll("{}", "", &[]).is_err());

    let cursor = "opaque:next/+?=";
    page["cursor"] = json!(cursor);
    for count in 0..=2 {
        let mut part = page.clone();
        part["events"]
            .as_array_mut()
            .ok_or("events")?
            .truncate(count);
        if count == 0 {
            part["high_water"] = json!(0);
        }
        let checkpoint = prepare_resources(&scope, "", &[], &serde_json::to_vec(&part)?)?;
        expected["cursor"] = json!(cursor);
        assert_eq!(poll(cursor, &checkpoint.state)?, expected);
        assert!(poll("", &checkpoint.state).is_err());
        assert!(poll("stale", &checkpoint.state).is_err());
        let mut damaged = checkpoint.state;
        damaged[0] ^= 1;
        assert!(poll(cursor, &damaged).is_err());
    }

    let checkpoint = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    binding["epoch"] = json!(format!("incarnation:{OTHER}"));
    assert!(resource_poll(&binding.to_string(), cursor, &checkpoint.state).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn lists_only_confirmed_summaries_in_resource_order() -> Result {
    let (binding, mut page, _) = fixture()?;
    populate(&mut page, 1, 3)?;
    let title = "雪 😀 e\u{301}";
    let url = "https://example.invalid/粘土?q=🫖";
    page["events"][0]["body"]["title"] = json!(title);
    page["events"][0]["body"]["url"] = json!(url);
    page["events"][2]["body"]["title"] = json!(title);
    let scope = binding.to_string();
    let saved = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let reopened = restore_resources(&scope, &saved.cursor, &saved.state)?;
    let rows = reopened.summaries();
    assert_eq!(rows.len(), 3);
    for (n, row) in rows.iter().enumerate() {
        assert_eq!(row.id, page["events"][2 * n]["id"]);
    }
    assert_eq!(rows[0].title.as_deref(), Some(title));
    assert_eq!(rows[0].url.as_deref(), Some(url));
    assert_eq!(rows[1].title, rows[0].title);
    assert_ne!(rows[1].id, rows[0].id);
    assert_eq!(rows[1].url, None);
    assert_eq!(rows[2].title, None);
    assert_eq!(rows[2].url, None);
    for row in rows {
        let article = reopened.portable_article(&row.id)?.ok_or("export")?;
        assert_eq!(
            serde_json::from_str::<Value>(&article)?,
            json!({
                "version":1, "id":row.id, "title":row.title, "url":row.url, "text":TEXT
            })
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn maximum_capture_without_metadata_exports_to_epub() -> Result {
    use openpaper_browser::article_epub;
    const CAPTURE_LIMIT: usize = 256 * 1024;
    let (binding, mut page, item) = fixture()?;
    let mut body = json!({"id": item, "text": ""});
    let text = "&".repeat(CAPTURE_LIMIT - body.to_string().len());
    body["text"] = json!(text);
    assert_eq!(body.to_string().len(), CAPTURE_LIMIT);
    page["events"][0]["body"] = body;
    let scope = binding.to_string();
    let saved = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let reopened = restore_resources(&scope, &saved.cursor, &saved.state)?;
    let portable = reopened.portable_article(&item)?.ok_or("export")?;
    assert_eq!(portable.len(), CAPTURE_LIMIT + 36);
    assert_eq!(
        serde_json::from_str::<Value>(&portable)?,
        json!({
            "version": 1, "id": item, "title": null, "url": null, "text": text
        })
    );
    let epub = article_epub(&portable, "2026-12-24T18:00:00Z")?;
    let escaped = "&amp;".repeat(text.len());
    assert!(epub.len() < 6 * CAPTURE_LIMIT);
    assert!(
        epub.windows(escaped.len())
            .any(|part| part == escaped.as_bytes())
    );
    assert!(article_epub(&format!("{portable} "), "2026-12-24T18:00:00Z").is_err());
    page["events"][0]["body"]["text"] = json!(format!("{text}&"));
    assert!(prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn searches_only_confirmed_plaintext_from_one_snapshot() -> Result {
    use openpaper_browser::search_resources;
    let (binding, mut page, _) = fixture()?;
    populate(&mut page, 1, 3)?;
    page["events"][0]["body"]["title"] = json!("Café lantern");
    page["events"][2]["body"]["title"] = json!("Café lantern");
    page["events"][2]["body"]["text"] = json!("Deep greenhouse");
    page["events"][4]["body"]["title"] = json!("Pending lantern");
    page["events"][4]["body"]["text"] = json!("Secret greenhouse");
    page["events"].as_array_mut().ok_or("events")?.pop();
    let scope = binding.to_string();
    let saved = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let search = |query: &str| -> Result<Option<Vec<String>>> {
        let result = search_resources(&scope, &saved.cursor, &saved.state, query)?;
        if let Some(snapshot) = &result {
            let ids: Vec<_> = snapshot
                .summaries
                .iter()
                .map(|row| row.id.clone())
                .collect();
            assert_eq!(ids, saved.items);
        }
        Ok(result.map(|snapshot| snapshot.matches))
    };
    assert_eq!(
        search("\"CAFE\u{301} lantern\"")?,
        Some(saved.items.clone())
    );
    assert_eq!(
        search("greenhouse café")?,
        Some(vec![saved.items[1].clone()])
    );
    assert_eq!(search("\"lantern greenhouse\"")?, Some(vec![]));
    assert_eq!(search("pending")?, Some(vec![]));
    assert_eq!(search("secret")?, Some(vec![]));
    assert_eq!(search("\"broken")?, None);
    let empty = search_resources(&scope, "", &[], "lantern")?.ok_or("empty snapshot")?;
    assert!(empty.matches.is_empty() && empty.summaries.is_empty());
    assert!(search_resources(&scope, "foreign", &saved.state, "lantern").is_err());
    assert!(search_resources("{}", "", &[], "lantern").is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn word_counts_follow_confirmed_plaintext_in_list_and_search() -> Result {
    use openpaper_browser::{article_word_ends, search_resources};
    let (binding, mut page, _) = fixture()?;
    populate(&mut page, 1, 4)?;
    let title = "Shared title";
    let near_limit = "a ".repeat(130_000);
    let bodies = ["😀 Cafe\u{301}, 漢字!", "… 😀!", "", &near_limit];
    let counts = [3, 0, 0, 130_000];
    for (n, text) in bodies.iter().enumerate() {
        page["events"][2 * n]["body"]["text"] = json!(text);
        page["events"][2 * n]["body"]["title"] = json!(title);
    }
    let scope = binding.to_string();
    let add = page["events"]
        .as_array_mut()
        .ok_or("events")?
        .pop()
        .ok_or("add")?;
    let pending = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    assert_eq!(pending.summaries().len(), 3);
    let pending_search =
        search_resources(&scope, &pending.cursor, &pending.state, "a")?.ok_or("query")?;
    assert_eq!(pending_search.summaries.len(), 3);
    assert!(pending_search.matches.is_empty());
    let pending = restore_resources(&scope, &pending.cursor, &pending.state)?;
    page["start"] = json!(7);
    page["events"] = json!([add]);
    page["cursor"] = json!("confirmed");
    let saved = prepare_resources(
        &scope,
        &pending.cursor,
        &pending.state,
        &serde_json::to_vec(&page)?,
    )?;
    let restored = restore_resources(&scope, &saved.cursor, &saved.state)?;
    for view in [&saved, &restored] {
        let listed = view.summaries();
        let found = search_resources(&scope, &view.cursor, &view.state, "a")?.ok_or("query")?;
        assert_eq!(found.matches, vec![view.items[3].clone()]);
        for (n, (listed, searched)) in listed.iter().zip(&found.summaries).enumerate() {
            assert_eq!(listed.id, view.items[n]);
            assert_eq!(searched.id, listed.id);
            assert_eq!(listed.title.as_deref(), Some(title));
            assert_eq!(view.text(&listed.id)?.as_deref(), Some(bodies[n]));
            assert_eq!(listed.word_count, counts[n]);
            assert_eq!(searched.word_count, listed.word_count);
            assert_eq!(
                usize::try_from(listed.word_count)?,
                article_word_ends(bodies[n])?.len()
            );
        }
        assert_eq!(listed.len(), 4);
        assert_eq!(found.summaries.len(), 4);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn excerpts_follow_confirmed_body_in_list_and_search() -> Result {
    use openpaper_browser::search_resources;
    use unicode_segmentation::UnicodeSegmentation;
    let (binding, mut page, _) = fixture()?;
    let cases = [
        ("", None),
        (" \t\r\n\u{2003}", None),
        (
            "Title\r\n  שלום   e\u{301}  \n👩‍🚀 ",
            Some("שלום e\u{301} 👩‍🚀"),
        ),
        ("Title and more", Some("Title and more")),
        ("Title", Some("Title")),
        ("   Title\n", None),
        (
            "\u{feff}Title\u{2028}\u{2003}second line",
            Some("second line"),
        ),
        ("  <b>literal</b> \t words", Some("<b>literal</b> words")),
    ];
    for (body, expected) in cases {
        page["events"][0]["body"]["title"] = json!("Title");
        page["events"][0]["body"]["text"] = json!(body);
        let scope = binding.to_string();
        let saved = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
        assert_eq!(saved.summaries()[0].excerpt.as_deref(), expected);
        let restored = restore_resources(&scope, &saved.cursor, &saved.state)?;
        let searched =
            search_resources(&scope, &saved.cursor, &saved.state, "Title")?.ok_or("query")?;
        assert_eq!(restored.summaries()[0].excerpt.as_deref(), expected);
        assert_eq!(searched.summaries[0].excerpt.as_deref(), expected);
        assert_eq!(restored.text(&saved.items[0])?.as_deref(), Some(body));
    }
    let cases = [
        ("x".repeat(160), "x".repeat(160)),
        (format!("{}\n  ", "x".repeat(160)), "x".repeat(160)),
        ("x".repeat(161), format!("{}…", "x".repeat(159))),
        (
            "e\u{301}".repeat(161),
            format!("{}…", "e\u{301}".repeat(159)),
        ),
        ("🇵🇪".repeat(160), format!("{}…", "🇵🇪".repeat(95))),
        ("🇵🇪".repeat(96), "🇵🇪".repeat(96)),
        ("👩‍🚀".repeat(160), format!("{}…", "👩‍🚀".repeat(69))),
        (format!("a{}z", "\u{301}".repeat(500)), "…".into()),
        (
            format!("{}{}", "word ".repeat(30), "a".repeat(200_000)),
            format!("{}…", "word ".repeat(30).trim_end()),
        ),
    ];
    for (body, expected) in cases {
        page["events"][0]["body"]["text"] = json!(body);
        let scope = binding.to_string();
        let saved = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
        let listed = saved.summaries();
        let excerpt = listed[0].excerpt.as_deref().ok_or("excerpt")?;
        assert_eq!(excerpt, expected);
        assert!(excerpt.len() <= 768);
        assert!(excerpt.graphemes(true).count() <= 160);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn excerpt_reserves_ellipsis_before_choosing_word_boundary() -> Result {
    let (binding, mut page, _) = fixture()?;
    let words = "word ".repeat(31);
    let flags = "🇵🇪".repeat(95);
    let cases = [
        (
            format!("{words}extra next"),
            format!("{}…", words.trim_end()),
        ),
        (format!("{flags} 1234567 next"), format!("{flags}…")),
        (format!("{flags} abcd xé"), format!("{flags} abcd…")),
        (format!("{flags} abcd x!é"), format!("{flags} abcd…")),
        (format!("{words}end next"), format!("{words}end…")),
        (
            format!("first second a{}", "\u{301}".repeat(500)),
            "first second…".into(),
        ),
    ];
    let mut actual = Vec::new();
    let mut expected = Vec::new();
    for (body, preview) in cases {
        page["events"][0]["body"]["text"] = json!(body);
        let saved = prepare_resources(&binding.to_string(), "", &[], &serde_json::to_vec(&page)?)?;
        actual.push(saved.summaries()[0].excerpt.clone().ok_or("excerpt")?);
        expected.push(preview);
    }
    assert_eq!(actual, expected);
    Ok(())
}

fn legacy_image(binding: &Value, page: &Value) -> Result<Vec<u8>> {
    use openpaper_core::{resource_feed::ResourcePageV2, wire::ReplicaBinding};
    use sha2::{Digest as _, Sha256};
    let scope: ReplicaBinding = serde_json::from_value(binding.clone())?;
    let history: ResourcePageV2 = serde_json::from_value(page.clone())?;
    let data = serde_json::to_vec(&(scope, history))?;
    let mut image = Sha256::digest(&data).to_vec();
    image.extend_from_slice(&data);
    Ok(image)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn legacy_confirmed_metadata_preserves_all_saved_articles() -> Result {
    let (binding, mut page, _) = fixture()?;
    populate(&mut page, 1, 5)?;
    let title = "😀".repeat(1024);
    let url = "雪".repeat(8192);
    let fields = [
        (json!({}), json!(url), None, Some(url.as_str())),
        (json!(title), json!(false), Some(title.as_str()), None),
        (
            json!("😀".repeat(1025)),
            json!(url),
            None,
            Some(url.as_str()),
        ),
        (
            json!(title),
            json!("雪".repeat(8193)),
            Some(title.as_str()),
            None,
        ),
        (
            json!(title),
            json!(url),
            Some(title.as_str()),
            Some(url.as_str()),
        ),
    ];
    for (n, (title, url, _, _)) in fields.iter().enumerate() {
        page["events"][2 * n]["body"]["title"] = title.clone();
        page["events"][2 * n]["body"]["url"] = url.clone();
    }
    let scope = binding.to_string();
    let image = legacy_image(&binding, &page)?;
    let cursor = "cursor-1";
    let restored = restore_resources(&scope, cursor, &image)?;
    assert_eq!(restored.state, image);
    assert_eq!(restored.cursor, cursor);
    assert_eq!((restored.position, restored.typed_position), (10, 5));
    let rows = restored.summaries();
    assert_eq!(rows.len(), fields.len());
    for (n, (row, (_, _, title, url))) in rows.iter().zip(fields).enumerate() {
        assert_eq!(row.id, page["events"][2 * n]["id"]);
        assert_eq!(restored.text(&row.id)?.as_deref(), Some(TEXT));
        assert_eq!(row.title.as_deref(), title);
        assert_eq!(row.url.as_deref(), url);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn legacy_pending_metadata_survives_poll_and_matching_add() -> Result {
    use openpaper_browser::resource_poll;
    let (binding, mut page, item) = fixture()?;
    let scope = binding.to_string();
    let add = page["events"]
        .as_array_mut()
        .ok_or("events")?
        .pop()
        .ok_or("add")?;
    page["events"][0]["body"]["title"] = json!(1);
    let url = "https://example.invalid/雪?q=🫖";
    page["events"][0]["body"]["url"] = json!(url);
    let image = legacy_image(&binding, &page)?;
    let pending = restore_resources(&scope, "next", &image)?;
    assert_eq!(pending.state, image);
    assert_eq!((pending.position, pending.typed_position), (1, 0));
    assert!(pending.summaries().is_empty());
    assert_eq!(pending.text(&item)?, None);
    assert_eq!(pending.cursor, "next");
    let request: Value = serde_json::from_slice(&resource_poll(&scope, "next", &image)?)?;
    assert_eq!(
        request,
        json!({"epoch":binding["epoch"],"cursor":"next","limit":2,"bounded_limit":64})
    );
    let put = page["events"][0].clone();
    page["start"] = json!(1);
    page["cursor"] = json!("finished");
    page["events"] = json!([add]);
    let saved = prepare_resources(&scope, "next", &image, &serde_json::to_vec(&page)?)?;
    assert_eq!((saved.position, saved.typed_position), (2, 1));
    assert_eq!(saved.text(&item)?.as_deref(), Some(TEXT));
    let rows = saved.summaries();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, item);
    assert_eq!(rows[0].title, None);
    assert_eq!(rows[0].url.as_deref(), Some(url));
    page["events"] = json!([put, add]);
    page["start"] = json!(0);
    assert_eq!(saved.state, legacy_image(&binding, &page)?);
    Ok(())
}

fn registered_library(page: &Value) -> Value {
    let library = &page["destination"]["library"];
    json!({"position":1,"action":"put","kind":"libraries","id":library,"generation":1,
        "body":{"id":library,"name":"Library"}})
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn registered_library_advances_raw_cursor_without_typed_items() -> Result {
    use openpaper_browser::resource_poll;
    let (binding, mut page, item) = fixture()?;
    let scope = binding.to_string();
    let library = registered_library(&page);
    let mut put = page["events"][0].clone();
    let mut add = page["events"][1].clone();
    put["position"] = json!(2);
    add["position"] = json!(3);
    page["high_water"] = json!(1);
    page["events"] = json!([library]);
    let initial = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    assert_eq!(
        (initial.position, initial.typed_position, initial.high_water),
        (1, 0, 1)
    );
    assert_eq!(initial.state, legacy_image(&binding, &page)?);
    assert_eq!(initial.cursor, "next");
    assert!(initial.items.is_empty());
    assert!(initial.summaries().is_empty());
    let initial = restore_resources(&scope, &initial.cursor, &initial.state)?;
    assert_eq!(initial.text(&item)?, None);
    page["start"] = json!(1);
    page["high_water"] = json!(3);
    page["cursor"] = json!("pending");
    page["events"] = json!([put]);
    let pending = prepare_resources(
        &scope,
        &initial.cursor,
        &initial.state,
        &serde_json::to_vec(&page)?,
    )?;
    assert_eq!(
        (pending.position, pending.typed_position, pending.high_water),
        (2, 0, 3)
    );
    assert!(pending.items.is_empty());
    assert!(pending.summaries().is_empty());
    assert_eq!(pending.text(&item)?, None);
    let pending = restore_resources(&scope, &pending.cursor, &pending.state)?;
    let request: Value =
        serde_json::from_slice(&resource_poll(&scope, &pending.cursor, &pending.state)?)?;
    assert_eq!(
        request,
        json!({"epoch":binding["epoch"],"cursor":"pending","limit":2,"bounded_limit":64})
    );
    page["start"] = json!(2);
    page["cursor"] = json!("confirmed");
    page["events"] = json!([add]);
    let confirmed = prepare_resources(
        &scope,
        &pending.cursor,
        &pending.state,
        &serde_json::to_vec(&page)?,
    )?;
    assert_eq!(
        (
            confirmed.position,
            confirmed.typed_position,
            confirmed.high_water
        ),
        (3, 1, 3)
    );
    let confirmed = restore_resources(&scope, &confirmed.cursor, &confirmed.state)?;
    assert_eq!(confirmed.items, vec![item.clone()]);
    assert_eq!(confirmed.summaries()[0].id, item);
    assert_eq!(confirmed.text(&item)?.as_deref(), Some(TEXT));
    assert_eq!(confirmed.cursor, "confirmed");
    page["start"] = json!(0);
    page["events"] = json!([library, put, add]);
    assert_eq!(confirmed.state, legacy_image(&binding, &page)?);
    let all = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    assert_eq!(all.state, confirmed.state);
    page["cursor"] = json!("pending");
    page["events"] = json!([library, put]);
    let split = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    assert_eq!(split.state, pending.state);
    assert_eq!(split.state, legacy_image(&binding, &page)?);
    page["start"] = json!(2);
    page["cursor"] = json!("confirmed");
    page["events"] = json!([add]);
    let resumed = prepare_resources(
        &scope,
        &split.cursor,
        &split.state,
        &serde_json::to_vec(&page)?,
    )?;
    assert_eq!(resumed.state, confirmed.state);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn malformed_or_misplaced_library_events_fail_closed() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    let library = registered_library(&page);
    let mut put = page["events"][0].clone();
    let mut add = page["events"][1].clone();
    put["position"] = json!(2);
    add["position"] = json!(3);
    page["high_water"] = json!(3);
    page["events"] = json!([library, put, add]);
    let reject = |bad: &Value| -> Result {
        assert!(prepare_resources(&scope, "", &[], &serde_json::to_vec(bad)?).is_err());
        assert!(restore_resources(&scope, "next", &legacy_image(&binding, bad)?).is_err());
        Ok(())
    };
    for (field, value) in [
        ("/events/0/id", json!(format!("library:{OTHER}"))),
        ("/events/0/body/id", json!(format!("library:{OTHER}"))),
        ("/events/0/body/name", json!("Renamed")),
        (
            "/events/0/body",
            json!({"id":library["id"],"name":"Library","extra":true}),
        ),
        ("/events/0/generation", json!(2)),
        ("/events/0/kind", json!("annotations")),
        ("/events/0/position", json!(2)),
        ("/events/1/kind", json!("blobs")),
        ("/events/2/record/position", json!(2)),
        (
            "/events/2/record/outcome/payload_hash",
            json!("0".repeat(64)),
        ),
    ] {
        let mut bad = page.clone();
        *bad.pointer_mut(field).ok_or("path")? = value;
        reject(&bad)?;
    }
    let mut bad = page.clone();
    bad["events"][0] = json!({"position":1,"action":"delete","kind":"libraries","id":library["id"],"generation":1});
    reject(&bad)?;
    bad["events"][0] = library.clone();
    bad["events"][1] = library.clone();
    bad["events"][1]["position"] = json!(2);
    reject(&bad)?;
    bad["events"] = json!([put, add, library]);
    for (n, event) in bad["events"]
        .as_array_mut()
        .ok_or("events")?
        .iter_mut()
        .enumerate()
    {
        event["position"] = json!(n + 1);
    }
    reject(&bad)?;
    bad["events"] = json!([library, put]);
    bad["events"][1]["position"] = json!(2);
    bad["high_water"] = json!(2);
    reject(&bad)?;
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn library_prefix_retains_the_original_item_pair_limit() -> Result {
    let (binding, mut page, _) = fixture()?;
    let scope = binding.to_string();
    populate(&mut page, 1, 257)?;
    let mut events = vec![registered_library(&page)];
    for (n, mut event) in page["events"]
        .as_array()
        .ok_or("events")?
        .iter()
        .cloned()
        .enumerate()
    {
        event["position"] = json!(n + 2);
        events.push(event);
    }
    page["high_water"] = json!(513);
    page["events"] = json!(&events[..256]);
    let first = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    assert_eq!((first.position, first.typed_position), (256, 127));
    page["start"] = json!(256);
    page["cursor"] = json!("second");
    page["events"] = json!(&events[256..512]);
    let second = prepare_resources(
        &scope,
        &first.cursor,
        &first.state,
        &serde_json::to_vec(&page)?,
    )?;
    assert_eq!((second.position, second.typed_position), (512, 255));
    page["start"] = json!(512);
    page["cursor"] = json!("third");
    page["events"] = json!(&events[512..513]);
    let third = prepare_resources(
        &scope,
        &second.cursor,
        &second.state,
        &serde_json::to_vec(&page)?,
    )?;
    let third = restore_resources(&scope, &third.cursor, &third.state)?;
    assert_eq!((third.position, third.typed_position), (513, 256));
    assert_eq!(third.items.len(), 256);
    page["high_water"] = json!(515);
    page["start"] = json!(513);
    page["cursor"] = json!("excess");
    page["events"] = json!(&events[513..]);
    assert!(
        prepare_resources(
            &scope,
            &third.cursor,
            &third.state,
            &serde_json::to_vec(&page)?
        )
        .is_err()
    );
    Ok(())
}

#[path = "resources_lifecycle.rs"]
mod lifecycle;

#[path = "resources_folders.rs"]
mod folders;

#[path = "archive_request.rs"]
mod archive_request;

#[path = "archive_reservation.rs"]
mod archive_reservation;

#[path = "article_move.rs"]
mod article_move;

#[path = "folder_names.rs"]
mod folder_names;

#[path = "tag_names.rs"]
mod tag_names;

#[path = "resources_trash.rs"]
mod trash;

#[path = "favorites.rs"]
mod favorites;

#[path = "article_groups.rs"]
mod article_groups;

#[path = "resources_organization.rs"]
mod organization;

#[path = "resource_poll_capacity.rs"]
mod poll_capacity;
