//! Frozen local V1 frame and history fixtures.
use openpaper_storage::{Store, StoreError};

const LIB: &str = "library:11111111-1111-4111-8111-111111111111";
const OP: &str = "local-operation:22222222-2222-4222-8222-222222222222";
const FRAME: &[u8] = include_bytes!("fixtures/local_v1_add.json");

#[test]
fn frozen_frame_replays_only_exact_bytes_after_reopen() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let library = LIB.parse()?;
    let id = OP.parse()?;
    assert_eq!(store.lookup_local_v1(library, id)?, None);
    let receipt = store.commit_local_v1(library, FRAME)?;
    assert_eq!((receipt.before, receipt.after), (0, 1));
    drop(store);
    let store = Store::open(directory.path())?;
    assert_eq!(store.lookup_local_v1(library, id)?, Some(receipt));
    assert_eq!(store.commit_local_v1(library, FRAME)?, receipt);
    assert!(matches!(
        store.commit_local_v1(library, &[FRAME, b" "].concat()),
        Err(StoreError::ReusedIdentity)
    ));
    Ok(())
}

#[test]
fn rejects_noncanonical_revision_and_unknown_or_duplicate_fields() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let fixture = std::str::from_utf8(FRAME)?;
    for changed in [
        fixture.replace("\"0\"", "\"00\""),
        fixture.replace("\"0\"", "0"),
        fixture.replace("\"0\"", "\"-1\""),
        fixture.replace("\"0\"", "\"9223372036854775808\""),
        fixture.replace("\"version\":1", "\"version\":1,\"version\":1"),
        fixture.replace("\"version\":1", "\"version\":1,\"v2\":{}"),
        fixture.replace("local-operation:", "operation:"),
        fixture.replace(
            "22222222-2222-4222-8222-222222222222",
            "00000000-0000-0000-0000-000000000000",
        ),
        fixture.replace(
            "22222222-2222-4222-8222-222222222222",
            "ffffffff-ffff-ffff-ffff-ffffffffffff",
        ),
        fixture.replace(
            "22222222-2222-4222-8222-222222222222",
            "22222222222242228222222222222222",
        ),
        fixture.replace("22222222-2222-4222-8222-222222222222", "abc"),
        fixture.replace("\"version\":1", "\"version\":2"),
        "[]".to_owned(),
    ] {
        assert!(matches!(
            store.commit_local_v1(LIB.parse()?, changed.as_bytes()),
            Err(StoreError::InvalidLocalFrame)
        ));
    }
    Ok(())
}

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn next_frame() -> Result<Vec<u8>> {
    Ok(std::str::from_utf8(FRAME)?
        .replace("22222222-", "22222223-")
        .replace("33333333-", "33333334-")
        .replace("\"0\"", "\"1\"")
        .into_bytes())
}

#[test]
fn capacity_boundaries_and_replay() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let lib = LIB.parse()?;
    let first = store.commit_local_v1(lib, FRAME)?;
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    let next = next_frame()?;
    let capacity = store.local_v1_capacity(lib)?;
    assert_eq!(capacity.slots, 16_383);
    assert_eq!(capacity.bytes, (64 << 20) - i64::try_from(FRAME.len())?);
    db.execute("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<16382) INSERT INTO local_v1_receipts SELECT ?1,CAST(i AS TEXT),x'',x'',0,1 FROM n",[LIB])?;
    assert_eq!(store.local_v1_capacity(lib)?.slots, 1);
    store.commit_local_v1(lib, &next)?;
    assert_eq!(store.local_v1_capacity(lib)?.slots, 0);
    let third = String::from_utf8(next)?
        .replace("22222223-", "22222224-")
        .replace("\"1\"", "\"2\"");
    assert!(matches!(
        store.commit_local_v1(lib, third.as_bytes()),
        Err(StoreError::ReceiptCapacity)
    ));
    assert_eq!(store.commit_local_v1(lib, FRAME)?, first);
    Ok(())
}

#[test]
fn failed_commit_rolls_back_extension_and_corrupt_history_is_rejected() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let lib = LIB.parse()?;
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    db.execute_batch(
        "CREATE TRIGGER fault BEFORE INSERT ON optimistic BEGIN SELECT raise(ABORT,'fault'); END",
    )?;
    assert!(matches!(
        store.commit_local_v1(lib, FRAME),
        Err(StoreError::Database(_))
    ));
    assert_eq!(db.query_row("SELECT (SELECT count(*) FROM commands)+(SELECT count(*) FROM sqlite_schema WHERE name='local_v1_receipts')",[],|row| row.get::<_,i64>(0))?,0);
    db.execute_batch("DROP TRIGGER fault")?;
    let receipt = store.commit_local_v1(lib, FRAME)?;
    db.execute_batch("UPDATE local_v1_receipts SET digest=zeroblob(32)")?;
    assert!(matches!(
        store.lookup_local_v1(lib, receipt.operation),
        Err(StoreError::Corrupt)
    ));
    Ok(())
}

#[test]
fn foreign_scope_stale_frames_and_unsupported_batches_have_no_effect() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let lib = LIB.parse()?;
    let other = LIB.replace("11111111-", "11111112-").parse()?;
    assert!(matches!(
        store.commit_local_v1(other, FRAME),
        Err(StoreError::Contract(
            openpaper_core::policy::ContractError::ForeignLibrary
        ))
    ));
    assert!(matches!(
        store.commit_local_v1(lib, &next_frame()?),
        Err(StoreError::Concurrent)
    ));
    let command = serde_json::json!({"command":"Reorder","items":vec!["item:33333333-3333-4333-8333-333333333333";4097]});
    let mut frame: serde_json::Value = serde_json::from_slice(FRAME)?;
    frame["command"] = command;
    assert!(matches!(
        store.commit_local_v1(lib, &serde_json::to_vec(&frame)?),
        Err(StoreError::FrameSize)
    ));
    assert!(matches!(
        store.commit_local_v1(lib, &vec![0; 262_145]),
        Err(StoreError::FrameSize)
    ));
    assert_eq!(store.local_v1_capacity(lib)?.slots, 16_384);
    Ok(())
}

#[test]
fn history_cross_checks_ordinary_command_and_validates_extension() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let lib = LIB.parse()?;
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    db.execute_batch("CREATE TABLE local_v1_receipts(wrong TEXT)")?;
    assert!(matches!(
        store.commit_local_v1(lib, FRAME),
        Err(StoreError::Corrupt)
    ));
    db.execute_batch("DROP TABLE local_v1_receipts")?;
    let receipt = store.commit_local_v1(lib, FRAME)?;
    for sql in [
        "UPDATE local_v1_receipts SET after=after+1",
        "UPDATE local_v1_receipts SET before=3",
        "UPDATE local_v1_receipts SET frame=x'00'",
        "UPDATE local_v1_receipts SET frame=zeroblob(262145)",
        "UPDATE local_v1_receipts SET digest=x''",
        "UPDATE commands SET receipt=zeroblob(3145729)",
        "UPDATE commands SET command=zeroblob(262145)",
        "UPDATE commands SET command=CAST(replace(CAST(command AS TEXT),'33333333-','33333334-') AS BLOB)",
        "UPDATE commands SET command=x'00'",
        "UPDATE commands SET receipt=x'00'",
        "UPDATE commands SET pending=1",
        "DELETE FROM commands",
        "CREATE TRIGGER mutated AFTER INSERT ON local_v1_receipts BEGIN SELECT 1; END",
    ] {
        let backup = tempfile::tempdir()?;
        let output = backup.path().join("openpaper.sqlite");
        db.execute("VACUUM INTO ?1", [output.to_str().ok_or("path")?])?;
        let different = Store::open(backup.path())?;
        rusqlite::Connection::open(output)?.execute_batch(sql)?;
        assert!(
            matches!(
                different.lookup_local_v1(lib, receipt.operation),
                Err(StoreError::Corrupt)
            ),
            "{sql}"
        );
    }
    Ok(())
}

#[test]
fn frame_byte_capacity_exact_fit_and_one_byte_short() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let lib = LIB.parse()?;
    let store = Store::open(dir.path())?;
    let first = store.commit_local_v1(lib, FRAME)?;
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    let next = next_frame()?;
    let length = i64::try_from(next.len())?;
    // Capacity queries use SQLite BLOB lengths. Build a near-full historical ledger
    // without exercising thousands of unrelated reducer operations in this fixture.
    db.execute("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<255) INSERT INTO local_v1_receipts SELECT ?1,CAST(i AS TEXT),zeroblob(262144),x'',0,1 FROM n",[LIB])?;
    let pad = store.local_v1_capacity(lib)?.bytes - length;
    db.execute(
        "INSERT INTO local_v1_receipts VALUES(?1,'pad',zeroblob(?2),x'',0,1)",
        rusqlite::params![LIB, pad + 1],
    )?;
    assert_eq!(store.local_v1_capacity(lib)?.bytes, length - 1);
    assert!(matches!(
        store.commit_local_v1(lib, &next),
        Err(StoreError::ReceiptCapacity)
    ));
    db.execute(
        "UPDATE local_v1_receipts SET frame=zeroblob(?1) WHERE local_id='pad'",
        [pad],
    )?;
    assert_eq!(store.local_v1_capacity(lib)?.bytes, length);
    store.commit_local_v1(lib, &next)?;
    assert_eq!(store.local_v1_capacity(lib)?.bytes, 0);
    assert_eq!(store.commit_local_v1(lib, FRAME)?, first);
    Ok(())
}

#[test]
fn bound_history_precedes_new_edit_eligibility() -> Result<()> {
    use openpaper_core::wire::{ReplicaBinding, WireMessage, WirePayload};
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let lib = LIB.parse()?;
    let first = store.commit_local_v1(lib, FRAME)?;
    let fixtures = include_str!("../../../tests/fixtures/wire/valid.ndjson");
    let bytes = fixtures
        .lines()
        .find(|l| l.contains("\"Mutation\""))
        .ok_or("fixture")?;
    let WirePayload::Mutation(m) = WireMessage::decode(bytes.as_bytes())?.payload else {
        return Err("mutation".into());
    };
    let id = &m.identity;
    store.bind(&ReplicaBinding {
        local: lib,
        remote: id.destination.clone(),
        epoch: id.epoch,
        device: id.device,
        incarnation: id.incarnation,
        last_sequence: 0,
    })?;
    assert_eq!(store.lookup_local_v1(lib, first.operation)?, Some(first));
    assert_eq!(store.commit_local_v1(lib, FRAME)?, first);
    assert!(matches!(
        store.commit_local_v1(lib, &next_frame()?),
        Err(StoreError::Bound)
    ));
    Ok(())
}

#[test]
fn revision_exhaustion_and_inconsistent_image_reject_atomically() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let lib = LIB.parse()?;
    store.commit_local_v1(lib, FRAME)?;
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    db.execute("UPDATE optimistic SET revision=?1", [i64::MAX])?;
    let next = String::from_utf8(next_frame()?)?.replace("\"1\"", "\"9223372036854775807\"");
    assert!(matches!(
        store.commit_local_v1(lib, next.as_bytes()),
        Err(StoreError::Contract(
            openpaper_core::policy::ContractError::Exhausted
        ))
    ));
    db.execute(
        "UPDATE optimistic SET revision=1,image=zeroblob(67108865)",
        [],
    )?;
    assert!(matches!(
        store.commit_local_v1(lib, &next_frame()?),
        Err(StoreError::Contract(
            openpaper_core::policy::ContractError::TooLarge
        ))
    ));
    db.execute("UPDATE optimistic SET revision=1,image=x'00'", [])?;
    assert!(matches!(
        store.commit_local_v1(lib, &next_frame()?),
        Err(StoreError::Contract(_))
    ));
    assert_eq!(store.local_v1_capacity(lib)?.slots, 16_383);
    Ok(())
}

#[test]
fn ordinary_inverse_replays_after_an_intervening_edit() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let lib = LIB.parse()?;
    store.commit_local_v1(lib, FRAME)?;
    let mut change: serde_json::Value = serde_json::from_slice(&next_frame()?)?;
    change["command"] = serde_json::json!({"command":"SetLifecycle","items":["item:33333333-3333-4333-8333-333333333333"],"lifecycle":"Archived"});
    store.commit_local_v1(lib, &serde_json::to_vec(&change)?)?;
    change["operation"] = serde_json::json!("local-operation:44444444-4444-4444-8444-444444444444");
    change["expected"] = serde_json::json!("2");
    change["command"]["lifecycle"] = serde_json::json!("Inbox");
    let inverse = serde_json::to_vec(&change)?;
    let receipt = store.commit_local_v1(lib, &inverse)?;
    let item = "item:55555555-5555-4555-8555-555555555555".parse()?;
    let later = store.commit_intent(
        lib,
        openpaper_core::library::LibraryCommand::Add { item },
        None,
    )?;
    assert_eq!(later.revision, 4);
    assert_eq!(store.commit_local_v1(lib, &inverse)?, receipt);
    assert_eq!(receipt.after, 3);
    Ok(())
}
