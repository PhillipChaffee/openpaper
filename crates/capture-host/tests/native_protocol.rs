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
