use super::*;
use openpaper_core::wire::{CaptureMessageV1, WireMessage, WirePayload};
use std::error::Error;

#[test]
#[ignore = "parent starts the native process at the database commit boundary"]
fn exit_during_commit() -> Result<(), Box<dyn Error>> {
    let root = std::env::current_dir()?;
    let store = Store::open(&root)?;
    let owner = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let item = "item:550e8400-e29b-41d4-a716-446655440000".parse()?;
    store.query(|db| {
        db.commit_hook(Some(|| std::process::exit(81)))?;
        Ok(())
    })?;
    store.commit_intent(owner, LibraryCommand::Add { item }, None)?;
    Err("commit checkpoint was not observed".into())
}

#[test]
fn process_loss_during_commit_recovers_without_partial_edit() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let root = directory.path();
    let child = std::process::Command::new(std::env::current_exe()?)
        .args(["--ignored", "--exact", "sqlite::tests::exit_during_commit"])
        .current_dir(root)
        .status()?;
    assert_eq!(child.code(), Some(81));
    let store = Store::open(root)?;
    let owner = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    assert_eq!(store.library_state(owner)?.revision(), 0);
    let item = "item:550e8400-e29b-41d4-a716-446655440000".parse()?;
    assert_eq!(
        store
            .commit_intent(owner, LibraryCommand::Add { item }, None)?
            .revision,
        1
    );
    Ok(())
}

fn pause_at_begin(
    store: &Store,
) -> Result<(std::sync::mpsc::Receiver<()>, SyncSender<()>), StoreError> {
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization, TransactionOperation};
    let (arrived, waiting) = sync_channel(1);
    let (resume, release) = sync_channel(1);
    store.query(move |db| {
        let mut armed = Some((arrived, release));
        db.authorizer(Some(move |ctx: AuthContext<'_>| {
            if matches!(
                ctx.action,
                AuthAction::Transaction {
                    operation: TransactionOperation::Begin
                }
            ) && let Some((arrived, release)) = armed.take()
            {
                let _ = arrived.send(());
                if release
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .is_err()
                {
                    return Authorization::Deny;
                }
            }
            Authorization::Allow
        }))?;
        Ok(())
    })?;
    Ok((waiting, resume))
}

#[test]
fn concurrent_binding_and_cursor_writes_cannot_publish_a_stale_snapshot()
-> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let first = Store::open(directory.path())?;
    let second = Store::open(directory.path())?;
    let WirePayload::Mutation(mutation) = fixture("Mutation")? else {
        return Err("missing mutation".into());
    };
    let id = mutation.identity.clone();
    let local = id.destination.library;
    let owner = ReplicaBinding {
        local,
        remote: id.destination,
        epoch: id.epoch,
        device: id.device,
        incarnation: id.incarnation,
        last_sequence: 0,
    };
    let (waiting, resume) = pause_at_begin(&first)?;
    let author = first.clone();
    let mapping = owner.clone();
    let loser = std::thread::spawn(move || author.bind(&mapping));
    waiting.recv_timeout(std::time::Duration::from_secs(5))?;
    let item = "item:850e8400-e29b-41d4-a716-446655440000".parse()?;
    second.commit_intent(local, LibraryCommand::Add { item }, None)?;
    resume.send(())?;
    assert!(matches!(loser.join(), Ok(Err(StoreError::Concurrent))));
    second.bind(&owner)?;
    let WirePayload::Changes(page) = fixture("Changes")? else {
        return Err("missing changes".into());
    };
    let (waiting, resume) = pause_at_begin(&first)?;
    let mapping = owner.clone();
    let competing = page.clone();
    let loser =
        std::thread::spawn(move || first.apply_changes_and_cursor(mapping, None, competing));
    waiting.recv_timeout(std::time::Duration::from_secs(5))?;
    second.apply_changes_and_cursor(owner.clone(), None, page)?;
    resume.send(())?;
    assert!(matches!(loser.join(), Ok(Err(StoreError::Concurrent))));
    assert_eq!(second.confirmed_state(owner)?.position(), 1);
    Ok(())
}

#[test]
fn stopped_worker_propagates_an_unavailable_error() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let failure =
        store.query::<()>(|_| std::panic::resume_unwind(Box::new("injected worker termination")));
    assert!(matches!(failure, Err(StoreError::Worker)));
    assert!(matches!(store.settings(), Err(StoreError::Worker)));
    Ok(())
}

#[test]
fn full_database_rolls_back_capture_and_remains_retryable() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let source = include_str!("../../../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find(|line| line.contains("\"Begin\""))
        .ok_or("missing Begin")?;
    let raw = EncodedRequest::new(source.as_bytes().to_vec());
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) =
        WireMessage::decode(raw.bytes())?.payload
    else {
        return Err("wrong fixture".into());
    };
    let Destination::Local(owner) = manifest.destination else {
        return Err("wrong owner".into());
    };
    let item = "item:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let staged = [store.stage_blob(owner, &manifest.payload, &b"abc"[..])?];
    store.query(|db|{
        db.execute_batch("CREATE TABLE quota_fill(data BLOB); CREATE TRIGGER allocate_after_insert AFTER INSERT ON captures BEGIN INSERT INTO quota_fill VALUES(zeroblob(1000000)); END;")?;
        let used:u32=db.pragma_query_value(None,"page_count",|r|r.get(0))?;
        db.pragma_update(None,"max_page_count",used)?;
        Ok(())
    })?;
    let result = store.commit_capture(owner, raw.clone(), &staged, item, None);
    assert!(
        matches!(result,Err(StoreError::Database(e)) if e.sqlite_error_code()==Some(rusqlite::ErrorCode::DiskFull))
    );
    assert!(store.capture(owner, manifest.capture)?.is_none());
    store.query(|db| {
        db.execute_batch("DROP TRIGGER allocate_after_insert")?;
        Ok(())
    })?;
    store.commit_capture(owner, raw, &staged, item, None)?;
    Ok(())
}
fn inventory(db: &Connection) -> Result<String, StoreError> {
    Ok(db.query_row(
        "SELECT printf('%d/%d/%d/%d/%d/%d/%d/%d/%d/%d/%d/%d/%d/%d/%d/%d',
            (SELECT count(*) FROM bindings),(SELECT total(sequence) FROM bindings),
            (SELECT count(*) FROM commands),(SELECT total(pending) FROM commands),
            (SELECT count(*) FROM captures),(SELECT count(*) FROM capture_blobs),
            (SELECT total(revision) FROM optimistic),(SELECT total(position) FROM cursors),
            (SELECT count(*) FROM resource_requests),(SELECT count(*) FROM resource_documents),
            (SELECT count(*) FROM resource_checkpoints),(SELECT count(*) FROM resource_outcomes),
            (SELECT count(*) FROM resource_images),(SELECT count(*) FROM resource_active),
            (SELECT count(*) FROM resource_receipt_projections),(SELECT count(*) FROM resource_retired))",
        [],
        |row| row.get(0),
    )?)
}

fn exercise_statement_failures<T>(
    store: &Store,
    operation: impl Fn() -> Result<T, StoreError>,
) -> Result<T, Box<dyn Error>> {
    use rusqlite::hooks::{AuthContext, Authorization};
    use std::sync::atomic::{AtomicUsize, Ordering};
    let before = store.query(|db| inventory(db))?;
    // Each attempted SQLite statement is prepared against the actual on-disk schema.
    for stop in 0..512 {
        store.query(move |db| {
            let count = AtomicUsize::new(0);
            db.authorizer(Some(move |_: AuthContext<'_>| {
                if count.fetch_add(1, Ordering::Relaxed) == stop {
                    Authorization::Deny
                } else {
                    Authorization::Allow
                }
            }))?;
            Ok(())
        })?;
        let outcome = operation();
        store.query(|db| {
            db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
            Ok(())
        })?;
        match outcome {
            Ok(value) => return Ok(value),
            Err(StoreError::Database(_)) => {
                assert_eq!(store.query(|db| inventory(db))?, before);
            }
            Err(error) => return Err(error.into()),
        }
    }
    Err("database fault sweep did not reach a complete commit".into())
}

fn fixture(key: &str) -> Result<WirePayload, Box<dyn Error>> {
    let key = format!("\"{key}\":");
    let raw = include_str!("../../../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find(|line| line.contains(&key))
        .ok_or("missing fixture")?;
    Ok(WireMessage::decode(raw.as_bytes())?.payload)
}

#[test]
fn every_denied_database_statement_leaves_intake_and_sync_atomic() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let WirePayload::Mutation(mutation) = fixture("Mutation")? else {
        return Err("wrong fixture".into());
    };
    let id = mutation.identity.clone();
    let local = id.destination.library;
    let owner = ReplicaBinding {
        local,
        remote: id.destination.clone(),
        epoch: id.epoch,
        device: id.device,
        incarnation: id.incarnation,
        last_sequence: 0,
    };
    exercise_statement_failures(&store, || store.settings())?;
    exercise_statement_failures(&store, || store.bind(&owner))?;
    exercise_statement_failures(&store, || store.library_state(local))?;
    assert!(store.bind(&owner).is_err());
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) = fixture("Begin")? else {
        return Err("wrong manifest".into());
    };
    let mut begin = serde_json::to_value(&manifest)?;
    begin["destination"] = serde_json::to_value(Destination::Connected(id.destination.clone()))?;
    let frame = WireMessage {
        version: manifest.version,
        payload: WirePayload::Capture(CaptureMessageV1::Begin(serde_json::from_value(begin)?)),
    }
    .encode()?;
    let item = "item:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let staged = [store.stage_blob(local, &manifest.payload, &b"abc"[..])?];
    exercise_statement_failures(&store, || {
        store.commit_capture(local, frame.clone(), &staged, item, Some(id.clone()))
    })?;
    exercise_statement_failures(&store, || {
        store.commit_intent(local, LibraryCommand::Add { item }, Some(id.clone()))
    })?;
    exercise_statement_failures(&store, || store.capture(local, manifest.capture))?;
    exercise_statement_failures(&store, || {
        store.set_capture_state(local, manifest.capture, CaptureState::Processing)
    })?;
    exercise_statement_failures(&store, || {
        store.open_blob(local, manifest.capture, manifest.payload.blob)
    })?;
    exercise_statement_failures(&store, || store.pending_requests(owner.clone(), 1))?;
    let WirePayload::Changes(page) = fixture("Changes")? else {
        return Err("wrong changes".into());
    };
    exercise_statement_failures(&store, || {
        store.apply_changes_and_cursor(owner.clone(), None, page.clone())
    })?;
    exercise_statement_failures(&store, || store.confirmed_state(owner.clone()))?;
    let WirePayload::Outcome(outcome) = fixture("Outcome")? else {
        return Err("wrong outcome".into());
    };
    exercise_statement_failures(&store, || {
        store.apply_receipts(owner.clone(), std::slice::from_ref(&outcome))
    })?;
    Ok(())
}

#[test]
fn interrupted_migration_never_advances_a_partial_schema() -> Result<(), Box<dyn Error>> {
    use rusqlite::hooks::{AuthContext, Authorization};
    use std::sync::atomic::{AtomicUsize, Ordering};
    assert!(matches!(
        migrations::open(&mut Connection::open_in_memory()?, None),
        Err(StoreError::Unsupported)
    ));
    let root = tempfile::tempdir()?;
    for stop in 0..1024 {
        let file = root.path().join(stop.to_string());
        let mut db = Connection::open(file)?;
        let count = AtomicUsize::new(0);
        db.authorizer(Some(move |_: AuthContext<'_>| {
            if count.fetch_add(1, Ordering::Relaxed) == stop {
                Authorization::Deny
            } else {
                Authorization::Allow
            }
        }))?;
        let result = migrations::open(&mut db, None);
        db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
        let version: u32 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if result.is_ok() {
            assert_eq!(version, 3);
            return Ok(());
        }
        assert_eq!(version, 0);
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM sqlite_schema WHERE name='captures'",
                [],
                |r| r.get::<_, u32>(0)
            )?,
            0
        );
    }
    Err("migration sweep did not reach a successful commit".into())
}

#[test]
fn stale_prepared_edit_cannot_overwrite_another_native_host() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let first = Store::open(directory.path())?;
    let second = Store::open(directory.path())?;
    let local = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let old = "item:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let winner = "item:850e8400-e29b-41d4-a716-446655440000".parse()?;
    let proposal = first
        .query(move |db| Prepared::new(db, local, &LibraryCommand::Add { item: old }, None))?;
    second.commit_intent(local, LibraryCommand::Add { item: winner }, None)?;
    let result = first.query(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        proposal.save(&tx)?;
        tx.commit()?;
        Ok(())
    });
    assert!(matches!(result, Err(StoreError::Concurrent)));
    assert_eq!(first.library_state(local)?.order(), &[winner]);
    Ok(())
}

mod capture_pages;

mod local_cas;

mod resource_faults;

mod reader_binding;
