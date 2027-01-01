//! Search contract over decomposed Unicode and document revisions.
use openpaper_search::{
    Document, Field, LibraryQuery, Query, compile, literal_phrase_ranges, matches,
};
use std::error::Error;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn literal_phrase_reports_overlaps_in_original_scalars() -> Result<(), Box<dyn Error>> {
    let text = "🪶 Cafe\u{301} CAFÉ, cafe";
    let ranges = literal_phrase_ranges(text, "café café")?;
    assert_eq!(
        serde_json::to_value(ranges)?,
        serde_json::json!([["2", "12"], ["8", "18"]])
    );
    assert!(literal_phrase_ranges(text, "cafe tea")?.is_empty());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn literal_phrase_bounds_utf8_bytes_and_word_count_independently() -> Result<(), Box<dyn Error>> {
    let longest = "é".repeat(512);
    let most_words = "w ".repeat(32);
    for phrase in [&longest, &most_words] {
        assert_eq!(literal_phrase_ranges(phrase, phrase)?.len(), 1);
    }
    assert!(literal_phrase_ranges("", &(longest + "a")).is_err());
    assert!(literal_phrase_ranges("", &(most_words + "w")).is_err());
    assert!(literal_phrase_ranges("", "…").is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn scalar_phrase_uses_original_coordinates() -> Result<(), Box<dyn Error>> {
    let document: Document = serde_json::from_value(serde_json::json!({
        "item":"item:11111111-1111-4111-8111-111111111111",
        "revision":"55".repeat(32), "title":"", "body":"😀 Cafe\u{301} — 東京 مرحبا",
        "notes":[], "archived":false
    }))?;
    let query = Query::parse(r#""café 東京""#, Field::Body, None)?;
    let hit = matches(&compile(&document)?, &query).ok_or("missing phrase")?;
    assert_eq!(
        serde_json::to_value(hit.ranges[0].range)?,
        serde_json::json!(["2", "12"])
    );
    Ok(())
}

fn document(n: u32, title: &str, body: &str, archived: bool) -> Result<Document, Box<dyn Error>> {
    Ok(serde_json::from_value(serde_json::json!({
        "item":format!("item:11111111-1111-4111-8111-{n:012x}"),
        "revision":"55".repeat(32), "title":title, "body":body, "archived":archived,
        "notes":[{"annotation":"annotation:11111111-1111-4111-8111-111111111111","text":"שלום עולם"}]
    }))?)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn query_edges_and_original_fields() -> Result<(), Box<dyn Error>> {
    let doc = document(1, "Café ١٢", "東京 — café", true)?;
    let row = compile(&doc)?;
    for text in [
        "",
        "!!!",
        "\"\"",
        "\"open",
        &"z".repeat(1025),
        &"x ".repeat(33),
    ] {
        assert!(Query::parse(text, Field::Any, None).is_err());
    }
    for (text, field, archive, count) in [
        ("cafe", Field::Any, None, 2),
        ("cafe", Field::Body, Some(true), 1),
        ("cafe", Field::Title, Some(false), 0),
        ("cafe", Field::Note, None, 0),
        ("cafe שלום", Field::Any, None, 3),
        ("\"שלום עולם\"", Field::Note, None, 1),
        ("\"cafe שלום\"", Field::Any, None, 0),
        ("unseen", Field::Any, None, 0),
        ("\"京 東\"", Field::Body, None, 0),
        ("東京", Field::Title, None, 0),
    ] {
        let q = Query::parse(text, field, archive)?;
        assert_eq!(matches(&row, &q).map_or(0, |hit| hit.ranges.len()), count);
    }
    let repeated = document(2, "", &"word ".repeat(65), true)?;
    let hits = matches(
        &compile(&repeated)?,
        &Query::parse("word", Field::Body, None)?,
    )
    .ok_or("missing hit")?;
    assert!(hits.truncated);
    assert_eq!(hits.ranges.len(), 64);
    let mut big = document(3, "", "", false)?;
    big.body = "a".repeat(8 * 1024 * 1024 + 1);
    assert!(compile(&big).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn plaintext_membership_agrees_with_indexed_matching() -> Result<(), Box<dyn Error>> {
    use openpaper_search::matches_plaintext;
    let mut doc = document(4, "Café mixed", "東京 repeated word repeated", false)?;
    doc.notes.clear();
    let indexed = compile(&doc)?;
    for raw in [
        "cafe 東京 repeated repeated",
        "\"cafe mixed\" 東京",
        "\"repeated word\" \"word repeated\"",
        "\"mixed 東京\"",
        "\"word missing\" repeated",
        "unseen repeated",
        "\"repeated\"",
        "東京",
    ] {
        for field in [Field::Any, Field::Title, Field::Body, Field::Note] {
            let query = Query::parse(raw, field, None)?;
            assert_eq!(
                matches_plaintext(&doc.title, &doc.body, &query),
                matches(&indexed, &query).is_some()
            );
        }
    }
    assert!(!matches_plaintext(
        &doc.title,
        &doc.body,
        &Query::parse("cafe", Field::Any, Some(false))?
    ));
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn sqlite_reopen_rebuild_update_and_continuation() -> Result<(), Box<dyn Error>> {
    use openpaper_core::ids::LibraryId;
    use openpaper_search::native::NativeIndex;
    let path = std::env::temp_dir().join(format!("openpaper-index-{}.db", std::process::id()));
    let a: LibraryId = "library:11111111-1111-4111-8111-111111111111".parse()?;
    let b = "library:22222222-1111-4111-8111-111111111111".parse()?;
    let docs = [
        document(1, "", "東京", true)?,
        document(2, "", "東京", true)?,
        document(3, "", "東京", true)?,
    ];
    let mut index = NativeIndex::open(&path, a)?;
    let start = index.generation()?;
    let version = index.index_revision(&start, true, &docs, &[])?;
    drop(index);
    let mut index = NativeIndex::open(&path, a)?;
    let query = Query::parse("\"東京\"", Field::Body, Some(true))?;
    let page = index.query(&query, None, 1)?;
    assert_eq!(page.hits[0].item, docs[0].item);
    let cursor = page.next.ok_or("missing continuation")?;
    let rest = index.query(&query, Some(&cursor), 2)?;
    assert_eq!(
        rest.hits.iter().map(|hit| hit.item).collect::<Vec<_>>(),
        [docs[1].item, docs[2].item]
    );
    assert!(rest.next.is_none());
    let mut other = NativeIndex::open(&path, b)?;
    assert!(other.query(&query, None, 100)?.hits.is_empty());
    assert!(other.query(&query, Some(&cursor), 1).is_err());
    assert!(
        index
            .query(&Query::parse("cafe", Field::Body, None)?, Some(&cursor), 1)
            .is_err()
    );
    assert!(index.query(&query, None, 0).is_err());
    assert!(index.index_revision(&start, false, &[], &[]).is_err());
    let duplicate = [docs[0].clone(), docs[0].clone()];
    assert!(
        index
            .index_revision(&version, true, &duplicate, &[])
            .is_err()
    );
    assert_eq!(index.generation()?, version);
    assert_eq!(index.query(&query, None, 100)?.hits.len(), 3);
    let updated = document(1, "", "café", true)?;
    index.index_revision(&version, false, &[updated], &[docs[2].item])?;
    assert!(index.query(&query, Some(&cursor), 1).is_err());
    assert_eq!(index.query(&query, None, 100)?.hits.len(), 1);
    assert_eq!(
        index
            .query(&Query::parse("CAFE", Field::Any, None)?, None, 100)?
            .hits[0]
            .item,
        docs[0].item
    );
    drop(index);
    drop(other);
    std::fs::remove_file(path)?;
    Ok(())
}

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test::wasm_bindgen_test_configure!(run_in_browser);

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen_test::wasm_bindgen_test]
fn browser_contract() -> Result<(), String> {
    use openpaper_search::browser::{BrowserQuery, item_key, library_key, search_keys};
    let library = "library:11111111-1111-4111-8111-111111111111";
    assert_eq!(library_key(library)?, library);
    assert!(library_key("x").is_err());
    assert!(BrowserQuery::new(library, "東京", "invalid", None).is_err());
    assert!(BrowserQuery::new(library, "", "body", None).is_err());
    assert!(BrowserQuery::new("x", "東京", "body", None).is_err());
    let query = BrowserQuery::new(library, "東京", "body", None)?;
    let doc = document(1, "", "東京", false).map_err(|e| e.to_string())?;
    assert_eq!(item_key(&doc.item.to_string())?, doc.item.to_string());
    assert!(item_key("wrong").is_err());
    let data = serde_json::to_string(&doc).map_err(|e| e.to_string())?;
    let keys = search_keys(&data)?;
    assert!(query.keys().iter().all(|key| keys.contains(key)));
    assert!(search_keys("{}").is_err());
    let result = query.evaluate(&data)?.ok_or("missing hit")?;
    assert!(result.contains(&doc.item.to_string()));
    assert!(query.evaluate("").is_err());
    let miss = BrowserQuery::new(library, "nothing", "any", None)?;
    assert!(miss.evaluate(&data)?.is_none());
    let cursor = query.cursor("inc:1", &doc.item.to_string())?;
    assert_eq!(query.resume("inc:1", &cursor)?, doc.item.to_string());
    assert!(query.resume("inc:2", &cursor).is_err());
    assert!(query.resume("inc:1", "?").is_err());
    assert!(query.cursor("inc:1", "?").is_err());
    let other = BrowserQuery::new(
        "library:22222222-1111-4111-8111-111111111111",
        "東京",
        "body",
        None,
    )?;
    assert!(other.resume("inc:1", &cursor).is_err());
    assert!(miss.resume("inc:1", &cursor).is_err());
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn corrupt_index_and_denied_writes_can_be_rebuilt() -> Result<(), Box<dyn Error>> {
    use openpaper_search::native::NativeIndex;
    let path = std::env::temp_dir().join(format!("openpaper-fault-{}.db", std::process::id()));
    let library = "library:11111111-1111-4111-8111-111111111111".parse()?;
    let mut index = NativeIndex::open(&path, library)?;
    let raw = rusqlite::Connection::open(&path)?;
    let base = document(1, "cached", "rebuild", true)?;
    let version = index.index_revision(
        &index.generation()?,
        false,
        std::slice::from_ref(&base),
        &[],
    )?;
    for hook in [
        "BEFORE DELETE ON docs",
        "BEFORE INSERT ON docs",
        "BEFORE UPDATE ON generations",
    ] {
        raw.execute_batch(&format!(
            "CREATE TRIGGER interrupted {hook} BEGIN SELECT RAISE(ABORT,'interrupted'); END;"
        ))?;
        assert!(
            index
                .index_revision(&version, false, std::slice::from_ref(&base), &[])
                .is_err()
        );
        assert_eq!(index.generation()?, version);
        assert_eq!(
            index
                .query(&Query::parse("rebuild", Field::Body, None)?, None, 2)?
                .hits
                .len(),
            1
        );
        raw.execute_batch("DROP TRIGGER interrupted")?;
    }
    raw.execute_batch("UPDATE docs SET data='bad'")?;
    assert!(
        index
            .query(&Query::parse("cached", Field::Any, None)?, None, 2)
            .is_err()
    );
    let mut oversized = base.clone();
    oversized.notes.resize(4097, base.notes[0].clone());
    assert_eq!(
        index
            .index_revision(&version, true, &[oversized], &[])
            .err()
            .ok_or("expected resource limit")?
            .to_string(),
        "revision exceeds index budget"
    );
    index.index_revision(&version, true, &[base], &[])?;
    raw.execute_batch("UPDATE generations SET version=4294967295")?;
    assert!(
        index
            .index_revision(&index.generation()?, false, &[], &[])
            .is_err()
    );
    raw.execute_batch("DROP TABLE generations")?;
    assert!(
        index
            .query(&Query::parse("cached", Field::Any, None)?, None, 2)
            .is_err()
    );
    assert!(index.index_revision(&version, false, &[], &[]).is_err());
    drop(index);
    drop(raw);
    std::fs::remove_file(path)?;
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn ten_thousand_item_native_parity() -> Result<(), Box<dyn Error>> {
    use openpaper_search::native::NativeIndex;
    let mut index = NativeIndex::open(
        std::path::Path::new(":memory:"),
        "library:11111111-1111-4111-8111-111111111111".parse()?,
    )?;
    let mut version = index.generation()?;
    for chunk in 0..100 {
        let docs = (chunk * 100..chunk * 100 + 100)
            .map(|n| {
                let term = if n % 499 == 0 { "needle" } else { "ordinary" };
                document(
                    n,
                    &format!("library item {n}"),
                    &format!("😀 Cafe\u{301} — 東京 مرحبا {term}"),
                    n % 2 == 0,
                )
            })
            .collect::<Result<Vec<_>, _>>()?;
        version = index.index_revision(&version, chunk == 0, &docs, &[])?;
    }
    let q = Query::parse(r#"needle "café 東京""#, Field::Body, Some(true))?;
    let first = index.query(&q, None, 1)?;
    let next = index.query(&q, first.next.as_ref(), 1)?;
    assert!(first.hits[0].item.to_string().ends_with("000000000000"));
    assert!(next.hits[0].item.to_string().ends_with("0000000003e6"));
    assert_eq!(
        serde_json::to_value(first.hits[0].ranges[1].range)?,
        serde_json::json!(["2", "12"])
    );
    assert!(
        index
            .query(&Query::parse("OR NEAR *", Field::Any, None)?, None, 1)?
            .hits
            .is_empty()
    );
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn recreated_sqlite_index_rejects_old_writer_and_cursor() -> Result<(), Box<dyn Error>> {
    use openpaper_search::native::NativeIndex;
    let local = "library:11111111-1111-4111-8111-111111111111".parse()?;
    let path = std::path::Path::new(":memory:");
    let mut original = NativeIndex::open(path, local)?;
    let query = Query::parse("term", Field::Any, None)?;
    let docs = [
        document(1, "", "term", false)?,
        document(2, "", "term", false)?,
    ];
    let old = original.index_revision(&original.generation()?, false, &docs, &[])?;
    let cursor = original
        .query(&query, None, 1)?
        .next
        .ok_or("missing cursor")?;
    drop(original);
    let mut replacement = NativeIndex::open(path, local)?;
    replacement.index_revision(&replacement.generation()?, false, &docs, &[])?;
    assert!(replacement.query(&query, Some(&cursor), 1).is_err());
    assert!(
        replacement
            .index_revision(&old, false, &[], &[docs[0].item])
            .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn densely_tokenized_revision_streams_bounded_matches() -> Result<(), Box<dyn Error>> {
    let doc = document(1, "", &"a ".repeat(65537), false)?;
    let indexed = compile(&doc)?;
    assert_eq!(indexed.terms().len(), 3);
    let hit =
        matches(&indexed, &Query::parse("a", Field::Body, None)?).ok_or("missing dense hit")?;
    assert_eq!(hit.ranges.len(), 64);
    assert!(hit.truncated);
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn legacy_large_revision_and_ordinary_match_survive_upgrade_and_rebuild()
-> Result<(), Box<dyn Error>> {
    use openpaper_core::ids::PayloadHash;
    use openpaper_search::native::NativeIndex;
    let path = std::env::temp_dir().join(format!("openpaper-legacy-{}.db", std::process::id()));
    let library = "library:11111111-1111-4111-8111-111111111111";
    let docs = [
        document(1, "", &("coffee ".repeat(65537) + "after boundary"), false)?,
        document(2, "", "coffee", false)?,
    ];
    let db = rusqlite::Connection::open(&path)?;
    db.execute_batch("CREATE TABLE generations(library TEXT PRIMARY KEY, version INTEGER NOT NULL);CREATE TABLE docs(library TEXT NOT NULL,item TEXT NOT NULL,data TEXT NOT NULL, UNIQUE(library,item));CREATE VIRTUAL TABLE postings USING fts5(terms, tokenize='ascii');")?;
    db.execute("INSERT INTO generations VALUES (?1,17)", [library])?;
    for doc in &docs {
        db.execute(
            "INSERT INTO docs VALUES(?1,?2,?3)",
            rusqlite::params![library, doc.item.to_string(), serde_json::to_string(doc)?],
        )?;
        let keys = ["coffee", "after", "boundary"]
            .map(|term| PayloadHash::of(term.as_bytes()).to_string())
            .join(" ");
        db.execute(
            "INSERT INTO postings(rowid,terms) VALUES(?1,?2)",
            rusqlite::params![db.last_insert_rowid(), keys],
        )?;
    }
    drop(db);
    let mut index = NativeIndex::open(&path, library.parse()?)?;
    let query = Query::parse("coffee", Field::Body, None)?;
    for rebuild in [false, true] {
        if rebuild {
            index.index_revision(&index.generation()?, true, &docs, &[])?;
        }
        let page = index.query(&query, None, 1)?;
        assert_eq!(page.hits[0].item, docs[0].item);
        assert!(page.hits[0].truncated);
        let next = index.query(&query, Some(&page.next.ok_or("missing continuation")?), 1)?;
        assert_eq!(next.hits[0].item, docs[1].item);
        let tail = index.query(
            &Query::parse("\"after boundary\"", Field::Body, None)?,
            None,
            1,
        )?;
        assert_eq!(tail.hits[0].item, docs[0].item);
    }
    drop(index);
    std::fs::remove_file(path)?;
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn library_search_combines_field_words_phrases_and_plain_terms() -> Result<(), Box<dyn Error>> {
    let title = "Cafe\u{301} lights in winter";
    let body = "雪 falls — softly tonight";
    for raw in [
        r#"TiTlE:"CAFÉ lights" BoDy:雪 winter tonight"#,
        r#"title:cafe body:"falls softly" "in winter""#,
        "title:cafe\u{2003}tonight body:softly lights",
        "title:winter-tonight",
        "lights tonight",
        r#""cafe lights""falls softly""#,
    ] {
        assert!(
            LibraryQuery::parse(raw)?.matches(title, body, None),
            "{raw}"
        );
    }
    for raw in [
        "title:softly",
        "body:winter",
        "body:tonight title:tonight",
        r#"title:"falls softly""#,
        r#"body:"cafe lights""#,
        r#""winter 雪""#,
        r#"body:"falls tonight""#,
        "title:lights body:雪 absent",
    ] {
        assert!(
            !LibraryQuery::parse(raw)?.matches(title, body, None),
            "{raw}"
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn library_search_preserves_literal_markers_and_other_clients() -> Result<(), Box<dyn Error>> {
    use openpaper_search::matches_plaintext;
    for raw in [
        r#""title:blue""#,
        r#""body:blue domain:news.org""#,
        "subtitle:blue",
        "note:blue",
        "other-title:blue",
    ] {
        let query = LibraryQuery::parse(raw)?;
        assert!(query.matches("", raw, None), "{raw}");
        assert!(
            !query.matches("blue", "blue", Some("https://news.org")),
            "{raw}"
        );
    }
    let literal = Query::parse("title:blue", Field::Body, None)?;
    assert!(matches_plaintext("", "title:blue", &literal));
    assert!(!matches_plaintext("blue", "blue", &literal));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn library_search_bounds_the_whole_original_query() {
    let bytes = format!("title:{}", "é".repeat(509));
    let words = format!("domain:news.org title:x body:\"a b\" {}", "y ".repeat(28));
    for limit in [bytes, words] {
        assert!(LibraryQuery::parse(&limit).is_ok());
        assert!(LibraryQuery::parse(&(limit + "z")).is_err());
    }
    for bad in [
        "",
        "…",
        "title:",
        "BODY: ",
        "title: body:word",
        "title:\u{202f}word",
        "body: \"ok\"",
        "title:… word",
        "body:\"\"",
        "title:\"…\"",
        "body:\"open",
        "domain:news.org \"\"",
        "domain:",
        "domain: news.org",
        "domain:\"news.org\"",
        "domain:a DOMAIN:a",
    ] {
        assert!(LibraryQuery::parse(bad).is_err(), "{bad}");
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn library_search_accepts_only_hostname_selectors() {
    for invalid in [
        ".",
        ".news.org",
        "news..org",
        "news.org..",
        "*.news.org",
        "news_org",
        "-news.org",
        "news-.org",
        "https://news.org",
        "news.org/",
        "news.org:80",
        "user@news.org",
        "news.org?q",
        "news.org#x",
        "%6eews.org",
        "127.0.0.1",
        "127.1",
        "[::1]",
        "::1",
        &format!("{}.org", "a".repeat(64)),
        &format!("{}org", "a.".repeat(126)),
    ] {
        assert!(
            LibraryQuery::parse(&format!("domain:{invalid}")).is_err(),
            "{invalid}"
        );
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn library_search_matches_only_saved_http_host_labels() -> Result<(), Box<dyn Error>> {
    let query = LibraryQuery::parse("DoMaIn:EXAMPLE.org.")?;
    assert!(!query.matches("example.org", "", None));
    for source in [
        "https://example.org",
        "https://example.org/reports/[draft]",
        "https://example.org?tags[]=cafe",
        "https://example.org#test[1]",
        "HTTP://blog.News.Example.Org.:80/something",
        "https://other.test:password@example.org:8443/path?a=b#fragment",
    ] {
        assert!(query.matches("", "", Some(source)), "{source}");
    }
    for source in [
        "https://example.org.evil.test",
        "https://notexample.org",
        "https://example.org@evil.test/example.org?x=example.org#example.org",
        "ftp://example.org",
        "https://bad..example.org",
        "https://example.org..",
        "https://example.org:99999",
        "https:example.org",
        " https://example.org",
        "https:///example.org",
        "https://?example.org",
        "https://example.org\\@evil.test",
        "https://exam\nple.org",
        "example.org",
        "file:///example.org",
        "https://[::1]",
        "",
    ] {
        assert!(
            !query.matches("example.org", "example.org", Some(source)),
            "{source}"
        );
    }
    for raw in ["domain:bücher.de", "domain:xn--bcher-kva.de"] {
        let idn = LibraryQuery::parse(raw)?;
        assert!(idn.matches("", "", Some("https://SHOP.BÜCHER.DE./")));
        assert!(idn.matches("", "", Some("http://xn--bcher-kva.de")));
        assert!(!idn.matches("", "", Some("https://bucher.de")));
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn library_search_preserves_whitespace_inside_unicode_tokens() -> Result<(), Box<dyn Error>> {
    use openpaper_search::matches_plaintext;
    let number = "1\u{202f}000";
    assert_eq!(Query::parse(number, Field::Any, None)?.keys().len(), 1);
    for (raw, literal, field) in [
        (number, number, Field::Any),
        ("title:1\u{202f}000", number, Field::Title),
        ("body:1\u{202f}000", number, Field::Body),
        ("units:1\u{202f}000", "units:1\u{202f}000", Field::Any),
        ("1\u{202f}000\"units\"", "1\u{202f}000\"units\"", Field::Any),
    ] {
        let expected = Query::parse(literal, field, None)?;
        let query = LibraryQuery::parse(raw)?;
        for (title, body) in [
            ("units:1\u{202f}000", ""),
            ("units", number),
            ("1", "000 units"),
            ("1 000 units", ""),
        ] {
            assert_eq!(
                query.matches(title, body, None),
                matches_plaintext(title, body, &expected),
                "{raw:?} in {title:?}, {body:?}"
            );
        }
    }
    let mixed = LibraryQuery::parse(&format!("title:units {number} body:total"))?;
    assert!(mixed.matches("units", "total 1\u{202f}000", None));
    assert!(!mixed.matches("units", "total 1 000", None));
    let limit = format!("domain:news.org title:{number} {}", "x ".repeat(30));
    assert!(LibraryQuery::parse(&limit).is_ok());
    assert!(LibraryQuery::parse(&(limit + "y")).is_err());
    Ok(())
}
