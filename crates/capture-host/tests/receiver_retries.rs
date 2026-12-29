//! Receiver behavior for partial uploads, duplicate objects and replayed requests.
use openpaper_capture_host::receiver::{Receiver, Reply};
use openpaper_core::policy::ContractError;
use openpaper_storage::{Store, StoreError};
use serde_json::{Value, json};
use std::error::Error;

const FRAMES: &str = include_str!("../../../tests/fixtures/wire/valid.ndjson");
const ID: &str = "capture:550e8400-e29b-41d4-a716-446655440000";
const NEXT: &str = "capture:550e8400-e29b-41d4-a716-446655440001";
const LIBRARY: &str = "library:550e8400-e29b-41d4-a716-446655440000";
const EMPTY: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

fn fixture(n: usize) -> Result<Value, Box<dyn Error>> {
    Ok(serde_json::from_str(
        FRAMES.lines().nth(n).ok_or("missing fixture")?,
    )?)
}

fn send(receiver: &mut Receiver<'_>, message: &Value) -> Result<Reply, StoreError> {
    receiver.receive(message.to_string().as_bytes())
}

fn request(op: &str, value: &Value) -> Value {
    json!({"version":"v1","payload":{"Capture":{op:value}}})
}

#[test]
fn a_partial_transfer_accepts_exact_chunk_retries_and_preserves_the_original_begin()
-> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let mut receiver = Receiver::new(&store, LIBRARY.parse()?);
    let mut begin = fixture(0)?;
    let manifest = &mut begin["payload"]["Capture"]["Begin"];
    manifest["payload"]["chunk_size"] = json!(2);
    let blob = manifest["payload"]["blob"].clone();
    let chunk = |index: u32, bytes: &[u8]| {
        request(
            "Chunk",
            &json!({"capture":ID,"blob":blob,"index":index,"bytes":bytes}),
        )
    };
    let status = request("Status", &json!(ID));
    let commit = request("Commit", &json!(ID));
    assert!(matches!(send(&mut receiver, &status)?, Reply::Unknown));
    assert!(matches!(
        send(&mut receiver, &chunk(0, b"ab")),
        Err(StoreError::Contract(ContractError::InvalidState))
    ));
    assert!(matches!(send(&mut receiver, &begin)?, Reply::Pending));
    assert!(matches!(send(&mut receiver, &begin)?, Reply::Pending));
    assert!(matches!(send(&mut receiver, &status)?, Reply::Pending));
    let mut another = begin.clone();
    another["payload"]["Capture"]["Begin"]["capture"] = json!(NEXT);
    assert!(matches!(
        send(&mut receiver, &another),
        Err(StoreError::Contract(ContractError::ChangedPayload))
    ));
    for malformed in [
        chunk(1, b"c"),
        chunk(0, b""),
        chunk(0, b"a"),
        chunk(2, b"x"),
        chunk(u32::MAX, b"x"),
    ] {
        assert!(matches!(
            send(&mut receiver, &malformed),
            Err(StoreError::InvalidBlob)
        ));
    }
    let mut unlisted = chunk(0, b"ab");
    unlisted["payload"]["Capture"]["Chunk"]["blob"] = json!(EMPTY);
    assert!(matches!(
        send(&mut receiver, &unlisted),
        Err(StoreError::InvalidBlob)
    ));
    for _ in 0..2 {
        assert!(matches!(
            send(&mut receiver, &chunk(0, b"ab"))?,
            Reply::Pending
        ));
    }
    assert!(matches!(
        send(&mut receiver, &chunk(0, b"zz")),
        Err(StoreError::InvalidBlob)
    ));
    assert!(matches!(
        send(&mut receiver, &commit),
        Err(StoreError::InvalidBlob)
    ));
    assert!(matches!(
        send(&mut receiver, &chunk(1, b"c"))?,
        Reply::Pending
    ));
    let Reply::Committed(receipt) = send(&mut receiver, &commit)? else {
        return Err("missing receipt".into());
    };
    for message in [&status, &commit, &begin] {
        let Reply::Committed(saved) = send(&mut receiver, message)? else {
            return Err("missing retry receipt".into());
        };
        assert_eq!(saved, receipt);
    }
    Ok(())
}

#[test]
fn attachment_policy_rejects_unusable_primary_and_commits_duplicate_empty_assets()
-> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let mut receiver = Receiver::new(&store, LIBRARY.parse()?);
    assert!(matches!(
        send(&mut receiver, &fixture(4)?),
        Err(StoreError::Contract(ContractError::InvalidPayload))
    ));
    let mut begin = fixture(0)?;
    let path = "/payload/Capture/Begin/payload";
    let mut asset = begin.pointer(path).ok_or("missing payload")?.clone();
    for (length, chunk, status) in [(3, 3, "Missing"), (65537, 65537, "Required")] {
        asset["length"] = json!(length);
        asset["chunk_size"] = json!(chunk);
        asset["status"] = json!(status);
        *begin.pointer_mut(path).ok_or("missing payload")? = asset.clone();
        assert!(matches!(
            send(&mut receiver, &begin),
            Err(StoreError::InvalidBlob)
        ));
    }
    asset["length"] = json!(0);
    asset["blob"] = json!(EMPTY);
    *begin.pointer_mut(path).ok_or("missing payload")? = asset.clone();
    let mut missing = fixture(0)?["payload"]["Capture"]["Begin"]["payload"].clone();
    missing["status"] = json!("Missing");
    begin["payload"]["Capture"]["Begin"]["attachments"] = json!([asset, missing]);
    assert!(matches!(send(&mut receiver, &begin)?, Reply::Pending));
    assert!(matches!(
        send(&mut receiver, &request("Commit", &json!(ID)))?,
        Reply::Committed(_)
    ));
    assert_eq!(dir.path().join(EMPTY).metadata()?.len(), 0);
    Ok(())
}

#[test]
fn failed_commit_keeps_the_capture_pending_without_publishing_wrong_bytes()
-> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let mut receiver = Receiver::new(&store, LIBRARY.parse()?);
    let begin = fixture(0)?;
    let mut foreign = begin.clone();
    foreign["payload"]["Capture"]["Begin"]["destination"]["Local"] =
        json!("library:550e8400-e29b-41d4-a716-446655440001");
    assert!(matches!(
        send(&mut receiver, &foreign),
        Err(StoreError::Contract(ContractError::ForeignLibrary))
    ));
    assert!(matches!(send(&mut receiver, &begin)?, Reply::Pending));
    let commit = request("Commit", &json!(ID));
    assert!(matches!(
        send(&mut receiver, &commit),
        Err(StoreError::InvalidBlob)
    ));
    let mut chunk = fixture(1)?;
    chunk["payload"]["Capture"]["Chunk"]["bytes"] = json!([1, 2, 3]);
    assert!(matches!(send(&mut receiver, &chunk)?, Reply::Pending));
    assert!(matches!(
        send(&mut receiver, &commit),
        Err(StoreError::InvalidBlob)
    ));
    let blob = begin["payload"]["Capture"]["Begin"]["payload"]["blob"]
        .as_str()
        .ok_or("missing digest")?;
    assert!(!dir.path().join(blob).exists());
    assert!(store.capture(LIBRARY.parse()?, ID.parse()?)?.is_none());
    assert!(matches!(
        send(&mut receiver, &request("Status", &json!(ID)))?,
        Reply::Pending
    ));
    Ok(())
}
