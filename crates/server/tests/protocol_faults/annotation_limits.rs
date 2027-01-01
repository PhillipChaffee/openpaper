//! Independent per-article limits, wire-size pages and debits to owner storage.
use super::*;

#[test]
fn count_limited_pages_and_deletion_at_the_live_record_limit() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let scope = article(&mut db, &"x".repeat(513))?;
    for offset in 0..512 {
        if offset % 80 == 0 {
            db.execute("DELETE FROM limits", [])?;
        }
        let row = entry(offset, offset + 1, Some((offset, offset + 1, "")));
        assert_eq!(send(&mut db, SET, &set(&scope, &row, 0)).body["entry"], row);
    }
    let extra = entry(512, 514, Some((512, 513, "")));
    assert_eq!(send(&mut db, SET, &set(&scope, &extra, 0)).status, 413);
    let page =
        |db: &mut Connection, after| send(db, CHANGES, &with(&scope, &json!({"after":after}))).body;
    let first = page(&mut db, 0);
    let rows = first["entries"].as_array().ok_or("entries")?;
    assert_eq!(rows.len(), 64);
    assert_eq!(rows[0]["revision"], 1);
    assert_eq!(rows[63]["revision"], 64);
    assert_eq!(first["more"], true);
    assert_eq!(page(&mut db, 448)["more"], false);
    let edited = entry(0, 513, None);
    assert_eq!(
        send(&mut db, SET, &set(&scope, &edited, 1)).body["entry"],
        edited
    );
    assert_eq!(
        send(&mut db, SET, &set(&scope, &extra, 0)).body["entry"],
        extra
    );
    assert_eq!(page(&mut db, 512)["entries"], json!([edited, extra]));
    Ok(())
}

#[test]
fn utf8_quote_and_note_bytes_share_capacity_and_deletion_releases_it() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let scope = article(&mut db, &"😀".repeat(4200))?;
    let note = "\0雪".repeat(4096);
    let long = entry(99, 0, Some((0, 4097, "")));
    assert_eq!(send(&mut db, SET, &set(&scope, &long, 0)).status, 400);
    for offset in 0..32 {
        let row = entry(offset, offset + 1, Some((offset, offset + 4096, &note)));
        assert_eq!(send(&mut db, SET, &set(&scope, &row, 0)).body["entry"], row);
    }
    let short = entry(90, 34, Some((0, 1, "")));
    assert_eq!(send(&mut db, SET, &set(&scope, &short, 0)).status, 413);
    assert_eq!(
        send(&mut db, SET, &set(&scope, &entry(0, 33, None), 1)).body["entry"]["revision"],
        33
    );
    assert_eq!(
        send(&mut db, SET, &set(&scope, &short, 0)).body["entry"],
        short
    );
    Ok(())
}

#[test]
fn large_escaped_notes_paginate_by_encoded_bytes() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let scope = article(&mut db, "12345")?;
    let note = "\0".repeat(16 * 1024);
    let mut saved = Vec::new();
    for offset in 0..5 {
        let row = entry(offset, offset + 1, Some((offset, offset + 1, &note)));
        assert_eq!(send(&mut db, SET, &set(&scope, &row, 0)).status, 200);
        saved.push(row);
    }
    let mut after = 0;
    for count in [2usize, 2, 1] {
        let page = send(&mut db, CHANGES, &with(&scope, &json!({"after":after})));
        assert_eq!(page.status, 200);
        assert!(page.body.to_string().len() <= 256 * 1024);
        assert_eq!(page.body["entries"], json!(saved[after..after + count]));
        after += count;
        assert_eq!(page.body["more"], after < 5);
    }
    Ok(())
}

#[test]
fn account_quota_counts_tombstones_and_all_note_bytes() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let scope = article(&mut db, TEXT)?;
    let owner = scope["destination"]["account"].as_str().ok_or("owner")?;
    let first = entry(1, 1, Some((0, 1, "")));
    let write = set(&scope, &first, 0);
    assert_eq!(send(&mut db, SET, &write).status, 200);
    let deleted = entry(1, 2, None);
    assert_eq!(send(&mut db, SET, &set(&scope, &deleted, 1)).status, 200);
    let next = entry(2, 3, Some((0, 1, "")));
    assert_eq!(send(&mut db, SET, &set(&scope, &next, 0)).status, 200);
    // Leave exactly four bytes beyond the two stored rows (a tombstone and a live row).
    let key_bytes = owner.len()
        + ["epoch", "item", "digest"]
            .into_iter()
            .filter_map(|k| scope[k].as_str())
            .map(str::len)
            .sum::<usize>()
        + first["id"].as_str().ok_or("id")?.len();
    let allowance = i64::try_from(2 * key_bytes + 8 + 20 + 4)?;
    db.execute("INSERT INTO objects SELECT ?1,'blobs','quota-fixture',zeroblob(64*1024*1024-?2
        -(SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM objects WHERE owner=?1)
        -(SELECT coalesce(sum(length(image)),0) FROM mutation_state WHERE owner=?1)
        -(SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM resource_events WHERE owner=?1)
        -(SELECT coalesce(sum(length(CAST(record AS BLOB))),0) FROM mutation_changes WHERE owner=?1))",params![owner,allowance])?;
    let before = send(&mut db, "/v2/changes", &json!({"epoch":scope["epoch"]})).body;
    let fits = entry(2, 4, Some((0, 1, "\0雪")));
    assert_eq!(
        send(&mut db, SET, &set(&scope, &fits, 3)).body["entry"],
        fits
    );
    let too_big = entry(2, 5, Some((0, 1, "\0雪x")));
    assert_eq!(send(&mut db, SET, &set(&scope, &too_big, 4)).status, 413);
    assert_eq!(
        send(&mut db, CHANGES, &with(&scope, &json!({"after":2}))).body["entries"],
        json!([fits])
    );
    assert_eq!(
        send(&mut db, "/v2/changes", &json!({"epoch":scope["epoch"]})).body,
        before
    );
    Ok(())
}
