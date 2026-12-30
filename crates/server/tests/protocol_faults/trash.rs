//! Reversible article Trash is a typed edit of a live item at its original generation.
use super::*;
use openpaper_core::{
    ids::{FolderId, ItemId},
    library::{LibraryCommand, LibraryState, Lifecycle},
    wire::MutationEnvelopeV1,
};

fn lifecycle_steps(
    item: ItemId,
    folder: FolderId,
) -> [(u32, LibraryCommand, &'static str, Lifecycle); 6] {
    let lifecycle_edit = |lifecycle| LibraryCommand::SetLifecycle {
        items: vec![item],
        lifecycle,
    };
    [
        (
            1,
            LibraryCommand::CreateFolder { folder },
            "Accepted",
            Lifecycle::Inbox,
        ),
        (
            2,
            LibraryCommand::Move {
                items: vec![item],
                folder: Some(folder),
            },
            "Accepted",
            Lifecycle::Inbox,
        ),
        (
            3,
            lifecycle_edit(Lifecycle::Archived),
            "Accepted",
            Lifecycle::Archived,
        ),
        (
            4,
            lifecycle_edit(Lifecycle::Trashed),
            "Accepted",
            Lifecycle::Trashed,
        ),
        (
            5,
            lifecycle_edit(Lifecycle::Trashed),
            "NoOp",
            Lifecycle::Trashed,
        ),
        (
            6,
            lifecycle_edit(Lifecycle::Inbox),
            "Accepted",
            Lifecycle::Inbox,
        ),
    ]
}

#[test]
fn trash_retry_noop_and_restore_keep_one_plaintext_generation() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let mut frame = frames[0].clone();
    let original: MutationEnvelopeV1 =
        serde_json::from_value(frame["payload"]["Mutation"].clone())?;
    let key = format!("item:{ID}");
    let path = format!("/v1/items/{key}");
    let item = key.parse()?;
    let article = json!({"id":key,"title":"Fixture","text":"Retained text"});
    assert_eq!(request(&mut db, "PUT", &path, &article, TOKEN).status, 200);
    let poll = json!({"epoch":original.identity.epoch});
    let mut cursor = send(&mut db, "/v2/changes", &poll).body["cursor"].clone();
    let folder = format!("folder:{ID}").parse()?;
    let mut trash_receipt = None;
    for (sequence, command, result, lifecycle) in lifecycle_steps(item, folder) {
        let mut identity = original.identity.clone();
        identity.sequence = sequence;
        identity.operation = format!("operation:550e8400-e29b-41d4-a716-{sequence:012}").parse()?;
        let envelope = MutationEnvelopeV1::new(&identity.destination.clone(), identity, &command)?;
        frame["payload"]["Mutation"] = json!(envelope);
        let generations = if sequence == 1 {
            json!({})
        } else {
            json!({(key.clone()):1})
        };
        let body = json!({"frame":frame.to_string(),"generations":generations});
        let reply = send(&mut db, "/v2/mutations", &body);
        assert_eq!(reply.status, 200);
        assert_eq!(
            reply.body,
            json!({"operation":envelope.identity.operation,"payload_hash":envelope.payload_hash,"result":result})
        );
        if sequence == 4 {
            trash_receipt = Some((body.clone(), reply.body.clone()));
        }
        let retry = send(&mut db, "/v2/mutations", &body);
        assert_eq!(retry.status, 200);
        assert_eq!(retry.body, reply.body);
        let page = send(
            &mut db,
            "/v2/changes",
            &json!({"epoch":original.identity.epoch,"cursor":cursor}),
        );
        assert_eq!(page.status, 200);
        let events = page.body["events"].as_array().ok_or("events")?;
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["action"], "typed");
        assert_eq!(events[0]["record"]["outcome"], reply.body);
        assert_eq!(
            events[0]["record"]["effect"],
            json!((result == "Accepted").then_some(&command))
        );
        cursor = page.body["cursor"].clone();
        let stored = request(&mut db, "GET", &path, &Value::Null, TOKEN);
        assert_eq!(stored.status, 200);
        assert_eq!(stored.body, article);
        let image: Vec<u8> =
            db.query_row("SELECT image FROM mutation_state", [], |row| row.get(0))?;
        let state = LibraryState::restore(original.identity.destination.library, &image)?;
        assert_eq!(state.lifecycle(item), Some(lifecycle));
        assert_eq!(state.folder(item), (sequence > 1).then_some(folder));
        let head: (u32, bool) = db.query_row(
            "SELECT generation,live FROM resource_heads WHERE kind='items' AND id=?1",
            [&key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(head, (1, true));
    }
    let (body, receipt) = trash_receipt.ok_or("trash receipt")?;
    let retry = send(&mut db, "/v2/mutations", &body);
    assert_eq!(retry.status, 200);
    assert_eq!(retry.body, receipt);
    let page = send(
        &mut db,
        "/v2/changes",
        &json!({"epoch":original.identity.epoch,"cursor":cursor}),
    );
    assert_eq!(page.status, 200);
    assert_eq!(page.body["events"], json!([]));
    Ok(())
}
