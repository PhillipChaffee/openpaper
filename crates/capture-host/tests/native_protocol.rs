//! Linux registration, native framing and restart proof using the built executable.

#[cfg(target_os = "linux")]
#[test]
fn gui_closed_receiver_returns_the_original_durable_receipt() -> std::io::Result<()> {
    use std::{path::Path, process::Command};
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/platform/native-capture/linux.py");
    let template = tempfile::tempdir()?;
    drop(openpaper_storage::Store::open(template.path()).map_err(std::io::Error::other)?);
    let second = tempfile::tempdir()?;
    drop(openpaper_storage::Store::open(second.path()).map_err(std::io::Error::other)?);
    let status = Command::new("python3")
        .env(
            "OPENPAPER_TEST_SECOND_DATABASE",
            second.path().join("openpaper.sqlite"),
        )
        .arg(script)
        .env(
            "OPENPAPER_TEST_DATABASE",
            template.path().join("openpaper.sqlite"),
        )
        .env(
            "OPENPAPER_TEST_CAPTURE_HOST",
            env!("CARGO_BIN_EXE_openpaper-capture-host"),
        )
        .status()?;
    assert!(status.success());
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn local_session_rejects_connected_receipts_in_same_database()
-> Result<(), Box<dyn std::error::Error>> {
    use openpaper_core::wire::{
        CaptureMessageV1, Destination, EncodedRequest, ReplicaBinding, WireMessage, WirePayload,
    };
    use openpaper_storage::Store;
    use std::{
        fs,
        io::Write,
        os::unix::fs::MetadataExt,
        process::{Command, Stdio},
    };
    let directory = tempfile::tempdir()?;
    let fixtures = include_str!("../../../tests/fixtures/wire/valid.ndjson");
    let frame = |key| {
        fixtures
            .lines()
            .find(|line| line.contains(key))
            .ok_or("missing wire fixture")
    };
    let begin = frame("\"Begin\"")?;
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) =
        WireMessage::decode(begin.as_bytes())?.payload
    else {
        return Err("wrong Begin fixture".into());
    };
    let Destination::Local(local) = manifest.destination else {
        return Err("wrong destination".into());
    };
    let WirePayload::Mutation(mutation) =
        WireMessage::decode(frame("\"Mutation\"")?.as_bytes())?.payload
    else {
        return Err("wrong mutation fixture".into());
    };
    let identity = mutation.identity.clone();
    let store = Store::open(directory.path())?;
    store.bind(&ReplicaBinding {
        local,
        remote: identity.destination.clone(),
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    })?;
    let mut connected: serde_json::Value = serde_json::from_str(begin)?;
    connected["payload"]["Capture"]["Begin"]["destination"] =
        serde_json::to_value(Destination::Connected(identity.destination.clone()))?;
    let staged = store.stage_blob(local, &manifest.payload, &b"abc"[..])?;
    store.commit_capture(
        local,
        EncodedRequest::new(serde_json::to_vec(&connected)?),
        &[staged],
        "item:550e8400-e29b-41d4-a716-446655440002".parse()?,
        Some(identity),
    )?;
    let store_id = store.identity()?;
    drop(store);
    let binary = directory.path().join("host");
    fs::copy(env!("CARGO_BIN_EXE_openpaper-capture-host"), &binary)?;
    let origin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/";
    let db_file = fs::metadata(directory.path().join("openpaper.sqlite"))?;
    let settings = serde_json::json!({"store_id":store_id,"database_id":[db_file.dev(),db_file.ino()],"browser":"chrome","store":directory.path(),"caller":origin,"library":local,"manifest":directory.path().join("manifest.json")});
    fs::write(
        directory.path().join("registration.json"),
        serde_json::to_vec(&settings)?,
    )?;
    for operation in ["Status", "Commit"] {
        let mut child = Command::new(&binary)
            .arg(origin)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let request = serde_json::to_vec(
            &serde_json::json!({"version":"v1","payload":{"Capture":{operation:manifest.capture}}}),
        )?;
        let mut stdin = child.stdin.take().ok_or("missing child stdin")?;
        stdin.write_all(&u32::try_from(request.len())?.to_ne_bytes())?;
        stdin.write_all(&request)?;
        drop(stdin);
        let output = child.wait_with_output()?;
        assert!(output.status.success());
        let (header, body) = output
            .stdout
            .split_at_checked(4)
            .ok_or("missing response")?;
        assert_eq!(
            usize::try_from(u32::from_ne_bytes(header.try_into()?))?,
            body.len()
        );
        let result: serde_json::Value = serde_json::from_slice(body)?;
        assert_eq!(
            result,
            serde_json::json!({"version":"v1","status":"wrong-destination"})
        );
    }
    Ok(())
}

#[test]
fn existing_only_open_preserves_absent_and_uninitialized_databases() -> std::io::Result<()> {
    use openpaper_storage::Store;
    let directory = tempfile::tempdir()?;
    let db = directory.path().join("openpaper.sqlite");
    assert!(Store::open_existing(directory.path()).is_err());
    assert!(!db.exists());
    std::fs::File::create(&db)?;
    assert!(Store::open_existing(directory.path()).is_err());
    assert_eq!(db.metadata()?.len(), 0);
    assert!(!directory.path().join("openpaper.sqlite-wal").exists());
    Ok(())
}

#[test]
fn concurrent_store_migrations_persist_one_independent_identity()
-> Result<(), Box<dyn std::error::Error>> {
    use openpaper_storage::Store;
    use std::{sync::Barrier, thread};
    let directory = tempfile::tempdir()?;
    let barrier = Barrier::new(2);
    let open = || {
        barrier.wait();
        Store::open(directory.path())?.identity()
    };
    let first = thread::scope(|scope| {
        let other = scope.spawn(open);
        let identity = open()?;
        let concurrent = other.join().map_err(|_| "store worker panicked")??;
        assert_eq!(concurrent, identity);
        Ok::<_, Box<dyn std::error::Error>>(identity)
    })?;
    assert_eq!(
        Store::open_registered(directory.path(), first)?.identity()?,
        first
    );
    let second = tempfile::tempdir()?;
    assert_ne!(Store::open(second.path())?.identity()?, first);
    assert!(Store::open_registered(second.path(), first).is_err());
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn exchanged_store_directory_cannot_receive_staged_bytes_or_a_receipt()
-> Result<(), Box<dyn std::error::Error>> {
    use openpaper_capture_host::receiver::{Receiver, Reply};
    use openpaper_core::wire::{CaptureMessageV1, Destination, WireMessage, WirePayload};
    use openpaper_storage::Store;
    use std::fs;

    let directory = tempfile::tempdir()?;
    let registered = directory.path().join("registered");
    let other = directory.path().join("other");
    let detached = directory.path().join("detached");
    fs::create_dir(&registered)?;
    fs::create_dir(&other)?;
    let identity = Store::open(&registered)?.identity()?;
    let replacement = Store::open(&other)?;
    assert_ne!(identity, replacement.identity()?);
    let store = Store::open_registered(&registered, identity)?;
    let (mut port, manifest, library) = {
        let begin = include_str!("../../../tests/fixtures/wire/valid.ndjson")
            .lines()
            .find(|line| line.contains("\"Begin\""))
            .ok_or("missing Begin")?;
        let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) =
            WireMessage::decode(begin.as_bytes())?.payload
        else {
            return Err("invalid fixture".into());
        };
        let Destination::Local(library) = manifest.destination else {
            return Err("wrong destination".into());
        };
        let mut receiver = Receiver::new(&store, library);
        assert!(matches!(
            receiver.receive(begin.as_bytes())?,
            Reply::Pending
        ));
        let chunk = serde_json::json!({"version":"v1","payload":{"Capture":{"Chunk":{"capture":manifest.capture,"blob":manifest.payload.blob,"index":0,"bytes":[97,98,99]}}}});
        assert!(matches!(
            receiver.receive(&serde_json::to_vec(&chunk)?)?,
            Reply::Pending
        ));
        (receiver, manifest, library)
    };
    // The launcher's identity checks have finished; Commit now enters staging.
    fs::rename(&registered, &detached)?;
    fs::rename(&other, &registered)?;
    let commit =
        serde_json::json!({"version":"v1","payload":{"Capture":{"Commit":manifest.capture}}});
    let result = port.receive(&serde_json::to_vec(&commit)?);
    assert!(!registered.join(manifest.payload.blob.to_string()).exists());
    assert!(replacement.capture(library, manifest.capture)?.is_none());
    assert!(result.is_err());
    drop(port);
    drop(store);
    drop(replacement);
    let reopened = Store::open_existing(&registered)?;
    assert!(reopened.capture(library, manifest.capture)?.is_none());
    assert!(!registered.join(manifest.payload.blob.to_string()).exists());
    assert!(
        Store::open(&detached)?
            .capture(library, manifest.capture)?
            .is_none()
    );
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn staging_and_publication_stay_in_the_opened_directory() -> Result<(), Box<dyn std::error::Error>>
{
    use openpaper_core::wire::{CaptureMessageV1, Destination, WireMessage, WirePayload};
    use openpaper_storage::Store;
    use std::{
        fs,
        io::{self, Read},
    };

    struct Source<F> {
        bytes: &'static [u8],
        before_read: Option<F>,
    }
    impl<F: FnOnce() -> io::Result<()>> Read for Source<F> {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if let Some(action) = self.before_read.take() {
                action()?;
            }
            self.bytes.read(buffer)
        }
    }

    let begin = include_str!("../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find(|line| line.contains("\"Begin\""))
        .ok_or("missing Begin")?;
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) =
        WireMessage::decode(begin.as_bytes())?.payload
    else {
        return Err("invalid fixture".into());
    };
    let Destination::Local(library) = manifest.destination else {
        return Err("wrong destination".into());
    };
    for swap_before_staging in [true, false] {
        let temporary = tempfile::tempdir()?;
        let root = temporary.path().join("registered");
        let detached = temporary.path().join("detached");
        let other = temporary.path().join("replacement");
        fs::create_dir(&root)?;
        fs::create_dir(&other)?;
        let identity = Store::open(&root)?.identity()?;
        let store = Store::open_registered(&root, identity)?;
        let swap = || -> io::Result<()> {
            fs::rename(&root, &detached)?;
            fs::rename(&other, &root)
        };
        if swap_before_staging {
            swap()?;
        }
        let input = Source {
            bytes: b"abc",
            before_read: Some(|| -> io::Result<()> {
                if !swap_before_staging {
                    swap()?;
                }
                assert!(fs::read_dir(&root)?.next().is_none());
                Ok(())
            }),
        };
        store.stage_blob(library, &manifest.payload, input)?;
        assert_eq!(
            fs::read(detached.join(manifest.payload.blob.to_string()))?,
            b"abc"
        );
        assert!(fs::read_dir(&root)?.next().is_none());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn registered_file_check_requires_a_pinned_regular_database_with_matching_identity()
-> Result<(), Box<dyn std::error::Error>> {
    use openpaper_storage::{Store, StoreError};
    use std::os::unix::fs::{MetadataExt, symlink};
    let root = tempfile::tempdir()?;
    let db = root.path().join("openpaper.sqlite");
    let ordinary = Store::open(root.path())?;
    let id = ordinary.identity()?;
    let meta = db.metadata()?;
    let file = [meta.dev(), meta.ino()];
    assert!(matches!(
        ordinary.verify_registered_file(file),
        Err(StoreError::InvalidBlob)
    ));
    drop(ordinary);
    let registered = Store::open_registered(root.path(), id)?;
    registered.verify_registered_file(file)?;
    assert!(matches!(
        registered.verify_registered_file([file[0], file[1] ^ 1]),
        Err(StoreError::InvalidBlob)
    ));
    let moved = root.path().join("renamed.sqlite");
    std::fs::rename(&db, &moved)?;
    assert!(
        matches!(registered.verify_registered_file(file), Err(StoreError::File(err)) if err.kind() == std::io::ErrorKind::NotFound)
    );
    symlink(&moved, &db)?;
    assert!(matches!(
        registered.verify_registered_file(file),
        Err(StoreError::InvalidBlob)
    ));
    Ok(())
}
