//! Article preconditions, assignment admission and scoped permissions.
use super::*;

#[test]
fn malformed_assignments_and_future_revisions_leave_state_untouched() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let scope = article(&mut db, TEXT)?;
    let first = entry(1, 1, Some((0, 3, "note")));
    let write = set(&scope, &first, 0);
    for (fields, status) in [
        (json!({"start":1,"end":1}), 400),
        (json!({"start":4,"end":7}), 400),
        (json!({"start":3,"end":2}), 400),
        (json!({"start":2,"end":9}), 400),
        (json!({"start":null}), 400),
        (json!({"end":2.0}), 400),
        (json!({"note":2}), 400),
        (json!({"note":"😀".repeat(4097)}), 400),
        (json!({"id":"annotation:BAD"}), 400),
        (json!({"expected_revision":4_294_967_296_u64}), 400),
        (json!({"expected_revision":1}), 409),
        (json!({"start":null,"end":null,"note":null}), 400),
        (json!({"extra":3}), 400),
    ] {
        assert_eq!(send(&mut db, SET, &with(&write, &fields)).status, status);
    }
    for field in ["id", "expected_revision", "start", "end", "note"] {
        let mut missing = write.clone();
        missing.as_object_mut().ok_or("object")?.remove(field);
        assert_eq!(send(&mut db, SET, &missing).status, 400);
    }
    assert_eq!(send(&mut db, SET, &write).body["entry"], first);
    assert_eq!(
        send(
            &mut db,
            SET,
            &with(&write, &json!({"start":1,"expected_revision":1}))
        )
        .status,
        409
    );
    assert_eq!(
        send(&mut db, SET, &with(&write, &json!({"expected_revision":1}))).body["entry"],
        first
    );
    let overlapping = entry(2, 2, Some((1, 4, "overlap")));
    assert_eq!(
        send(&mut db, SET, &set(&scope, &overlapping, 0)).body["entry"],
        overlapping
    );
    assert_eq!(
        send(&mut db, CHANGES, &with(&scope, &json!({"after":3}))).status,
        409
    );
    db.execute(
        "UPDATE article_annotations SET revision=4294967295 WHERE revision=2",
        [],
    )?;
    assert_eq!(
        send(
            &mut db,
            SET,
            &with(&write, &json!({"note":"","expected_revision":1}))
        )
        .status,
        409
    );
    Ok(())
}

fn rejected(db: &mut Connection, scope: &Value, status: u16) {
    assert_eq!(
        send(db, CHANGES, &with(scope, &json!({"after":0}))).status,
        status
    );
    assert_eq!(
        send(db, SET, &set(scope, &entry(1, 1, Some((0, 1, ""))), 0)).status,
        status
    );
}

#[test]
fn every_lookup_and_write_verifies_the_exact_live_scope() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let scope = article(&mut db, TEXT)?;
    for field in ["destination", "epoch", "item", "generation", "digest"] {
        let mut missing = scope.clone();
        missing.as_object_mut().ok_or("object")?.remove(field);
        rejected(&mut db, &missing, 400);
    }
    let alt = "550e8400-e29b-41d4-a716-446655449999";
    for field in ["server", "account", "library"] {
        let mut wrong = scope.clone();
        wrong["destination"][field] = json!(format!("{field}:{alt}"));
        rejected(&mut db, &wrong, 403);
    }
    for (fields, status) in [
        (json!({"epoch":format!("incarnation:{alt}")}), 409),
        (json!({"generation":2}), 409),
        (json!({"generation":0}), 400),
        (json!({"item":format!("item:{alt}")}), 404),
        (json!({"digest":BlobId::of(b"other")}), 422),
        (json!({"digest":"bad"}), 400),
    ] {
        rejected(&mut db, &with(&scope, &fields), status);
    }
    let item = scope["item"].as_str().ok_or("item")?;
    let path = format!("/v1/items/{item}");
    for text in [json!(42), Value::Null, json!("")] {
        assert_eq!(
            request(
                &mut db,
                "PUT",
                &path,
                &json!({"id":item,"text":text}),
                TOKEN
            )
            .status,
            200
        );
        rejected(&mut db, &scope, 409);
    }
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    rejected(&mut db, &scope, 404);
    Ok(())
}

#[test]
fn read_only_changes_and_fenced_writes_use_existing_grants_and_admission()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let scope = article(&mut db, TEXT)?;
    let write = set(&scope, &entry(1, 1, Some((0, 2, ""))), 0);
    let poll = with(&scope, &json!({"after":0}));
    for (path, body) in [(SET, &write), (CHANGES, &poll)] {
        assert_eq!(request(&mut db, "POST", path, body, "expired").status, 401);
    }
    db.execute("UPDATE grants SET scope='read'", [])?;
    assert_eq!(send(&mut db, SET, &write).status, 403);
    assert_eq!(send(&mut db, CHANGES, &poll).status, 200);
    db.execute("UPDATE grants SET scope='write'", [])?;
    assert_eq!(send(&mut db, CHANGES, &poll).status, 403);
    db.execute("UPDATE grants SET scope='read write'", [])?;
    db.execute("UPDATE sync_leases SET expired=1", [])?;
    assert_eq!(
        send(&mut db, SET, &write).body["error"],
        "device_lease_expired"
    );
    assert_eq!(send(&mut db, CHANGES, &poll).body["entries"], json!([]));
    db.execute("UPDATE sync_leases SET expired=0", [])?;
    db.execute("INSERT INTO sync_write_fences SELECT owner,epoch,device,'new-incarnation' FROM sync_leases",[])?;
    assert_eq!(
        send(&mut db, SET, &write).body["error"],
        "incarnation_mismatch"
    );
    let req = Request {
        method: "POST",
        path: SET,
        credential: TOKEN,
        cookie: false,
        csrf: "",
        body: write,
        peer: "test",
        schema: "1",
        version: "2",
    };
    assert_eq!(
        openpaper_server::handle_with_replica(&mut db, &req, false, "", Some("new-incarnation"))
            .body["entry"]["revision"],
        1
    );
    db.execute("UPDATE limits SET count=120 WHERE bucket='all:test'", [])?;
    assert_eq!(send(&mut db, CHANGES, &poll).status, 429);
    assert_eq!(send(&mut db, SET, &req.body).status, 429);
    Ok(())
}

#[test]
fn annotation_assignment_requires_both_read_and_write_grants() -> Result<(), Box<dyn Error>> {
    for grant in ["read", "write"] {
        let mut db = Connection::open_in_memory()?;
        let scope = article(&mut db, TEXT)?;
        let owner = &scope["destination"]["account"];
        let limited = second_device(&db, owner, grant)?;
        let first = entry(1, 1, Some((0, 3, "first")));
        let current = entry(1, 2, Some((0, 3, "current synthetic note")));
        assert_eq!(
            send(&mut db, SET, &set(&scope, &first, 0)).body["entry"],
            first
        );
        assert_eq!(
            send(&mut db, SET, &set(&scope, &current, 1)).body["entry"],
            current
        );
        let poll = with(&scope, &json!({"after":0}));
        let page = with(&poll, &json!({"entries":[current],"more":false}));
        let limited_page = request(&mut db, "POST", CHANGES, &poll, limited);
        if grant == "read" {
            assert_eq!(limited_page.status, 200);
            assert_eq!(limited_page.body, page);
        } else {
            assert_eq!(limited_page.status, 403);
            assert_eq!(
                limited_page.body,
                json!({"status":403,"error":"access_denied"})
            );
        }

        let version = |db: &Connection| {
            db.query_row(
                "SELECT revision FROM export_versions WHERE owner=?1",
                [owner.as_str().unwrap_or_default()],
                |row| row.get::<_, u32>(0),
            )
        };
        let before = version(&db)?;
        let replacement = entry(1, 3, Some((0, 3, "replacement")));
        let stale = set(&scope, &replacement, 1);
        for attempt in [
            stale.clone(),
            set(&scope, &replacement, 2),
            set(&scope, &entry(2, 0, Some((1, 3, ""))), 0),
            set(&scope, &entry(1, 3, None), 2),
        ] {
            let denied = request(&mut db, "POST", SET, &attempt, limited);
            assert_eq!(denied.status, 403, "grant {grant}");
            assert_eq!(denied.body, json!({"status":403,"error":"access_denied"}));
            assert_eq!(send(&mut db, CHANGES, &poll).body, page);
            assert_eq!(version(&db)?, before);
        }
        let authoritative = send(&mut db, SET, &stale);
        assert_eq!(authoritative.status, 200);
        assert_eq!(authoritative.body["entry"], current);
        assert_eq!(version(&db)?, before);
        assert_eq!(
            send(&mut db, SET, &set(&scope, &replacement, 2)).body["entry"],
            replacement
        );
        assert_eq!(version(&db)?, before + 1);
    }
    Ok(())
}
