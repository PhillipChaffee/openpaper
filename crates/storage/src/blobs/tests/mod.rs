use super::*;
use openpaper_core::wire::{CaptureMessageV1, Destination, WireMessage, WirePayload};
use std::error::Error;

#[test]
#[ignore = "the parent test starts this process at each filesystem boundary"]
fn stage_and_exit() -> Result<(), Box<dyn Error>> {
    let root = std::env::current_dir()?;
    let stop = std::fs::read_to_string(root.join("checkpoint"))?;
    let source = include_str!("../../../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find(|line| line.contains("\"Begin\""))
        .ok_or("missing Begin")?;
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) =
        WireMessage::decode(source.as_bytes())?.payload
    else {
        return Err("wrong fixture".into());
    };
    let Destination::Local(owner) = manifest.destination else {
        return Err("wrong owner".into());
    };
    let store = Store::open(&root)?;
    store.stage(owner, &manifest.payload, &b"abc"[..], |point| {
        if format!("{point:?}") == stop {
            std::process::exit(80);
        }
        Ok(())
    })?;
    Err("process missed requested checkpoint".into())
}

#[test]
fn process_exit_at_each_stage_never_creates_a_reference() -> Result<(), Box<dyn Error>> {
    for point in [
        Stage::Created,
        Stage::Written,
        Stage::Flushed,
        Stage::Published,
    ] {
        let directory = tempfile::tempdir()?;
        let root = directory.path();
        std::fs::write(root.join("checkpoint"), format!("{point:?}"))?;
        let child = std::process::Command::new(std::env::current_exe()?)
            .args(["--ignored", "--exact", "blobs::tests::stage_and_exit"])
            .current_dir(root)
            .status()?;
        assert_eq!(child.code(), Some(80));
        let db = rusqlite::Connection::open(root.join("openpaper.sqlite"))?;
        assert_eq!(
            db.query_row("SELECT count(*) FROM capture_blobs", [], |r| r
                .get::<_, u32>(0))?,
            0
        );
        let path = root.join(BlobId::of(b"abc").to_string());
        assert_eq!(path.exists(), point == Stage::Published);
        if path.exists() {
            assert_eq!(std::fs::read(path)?, b"abc");
        }
    }
    Ok(())
}

#[test]
fn reported_filesystem_failures_propagate_at_each_publication_boundary()
-> Result<(), Box<dyn Error>> {
    let raw = include_str!("../../../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find(|line| line.contains("\"Begin\""))
        .ok_or("missing fixture")?;
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) =
        WireMessage::decode(raw.as_bytes())?.payload
    else {
        return Err("wrong fixture".into());
    };
    let Destination::Local(owner) = manifest.destination else {
        return Err("wrong owner".into());
    };
    for stop in [
        Stage::Created,
        Stage::Written,
        Stage::Flushed,
        Stage::Published,
    ] {
        let dir = tempfile::tempdir()?;
        let store = Store::open(dir.path())?;
        let result = store.stage(owner, &manifest.payload, &b"abc"[..], |stage| {
            if stage == stop {
                Err(io::ErrorKind::StorageFull.into())
            } else {
                Ok(())
            }
        });
        assert!(
            matches!(result,Err(StoreError::File(err)) if err.kind()==io::ErrorKind::StorageFull)
        );
        assert_eq!(
            dir.path().join(manifest.payload.blob.to_string()).exists(),
            stop == Stage::Published
        );
    }
    for stop in [Stage::Flushed, Stage::Published] {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("live");
        let moved = dir.path().join("moved");
        std::fs::create_dir(&root)?;
        let store = Store::open(&root)?;
        let failed = store.stage(owner, &manifest.payload, &b"abc"[..], |stage| {
            if stage == stop {
                std::fs::rename(&root, &moved)?;
            }
            Ok(())
        });
        assert!(matches!(failed, Err(StoreError::File(_))));
        assert!(
            store
                .stage_blob(owner, &manifest.payload, &b"abc"[..])
                .is_err()
        );
    }
    Ok(())
}

#[test]
fn destination_write_error_is_reported_before_a_hash_can_be_published() {
    struct NoSpace;
    impl Write for NoSpace {
        fn write(&mut self, _: &[u8]) -> io::Result<usize> {
            Err(io::ErrorKind::StorageFull.into())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    assert!(
        matches!(transfer(&mut &b"abc"[..],&mut NoSpace,BlobId::of(b"abc"),3),Err(StoreError::File(e)) if e.kind()==io::ErrorKind::StorageFull)
    );
}
