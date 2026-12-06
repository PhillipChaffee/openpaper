//! Recovery of original, receipted schema-v2 captures that could never publish.
use openpaper_content::{AcquisitionBudget, Policy, Source, prepare, publish};
use openpaper_core::{
    ids::{BlobId, LibraryId},
    wire::{CaptureReceiptV1, EncodedRequest},
};
use openpaper_storage::{CaptureMetadata, OriginalAvailability, PublicationFiles, Store};
use rusqlite::{Connection, params};
use std::{error::Error, io::Read, path::Path};
type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn restore_v2(
    root: &Path,
    owner: LibraryId,
    raw: &EncodedRequest,
    receipt: &CaptureReceiptV1,
    receipt_bytes: &[u8],
) -> Result<()> {
    let db = Connection::open(root.join("openpaper.sqlite"))?;
    db.execute_batch(include_str!("../migrations/0001_initial.sql"))?;
    db.execute_batch(include_str!("../migrations/0002_publication.sql"))?;
    db.execute(
        "INSERT INTO captures VALUES(?1,?2,?3,?4,?5,'queued')",
        params![
            receipt.capture.to_string(),
            owner.to_string(),
            raw.bytes(),
            raw.hash().to_string(),
            receipt_bytes
        ],
    )?;
    for content in [b"source".as_slice(), b"first", b"second"] {
        let blob = BlobId::of(content).to_string();
        std::fs::write(root.join(&blob), content)?;
        db.execute(
            "INSERT INTO capture_blobs VALUES(?1,?2,?3)",
            params![
                receipt.capture.to_string(),
                blob,
                u32::try_from(content.len())?
            ],
        )?;
    }
    Ok(())
}

fn require_intact_recovery(
    store: &Store,
    root: &Path,
    owner: LibraryId,
    raw: &EncodedRequest,
    receipt: &CaptureReceiptV1,
) -> Result<()> {
    let db = Connection::open(root.join("openpaper.sqlite"))?;
    assert!(matches!(
        store.capture_pages(owner)?.next_page()?.as_slice(),
        [CaptureMetadata::Committed { receipt: listed, availability: OriginalAvailability::Unknown, .. }]
            if listed == receipt
    ));
    let mut damaged = receipt.clone();
    damaged.payload_hash = openpaper_core::ids::PayloadHash::of(b"changed receipt");
    db.execute(
        "UPDATE captures SET receipt=?1",
        [serde_json::to_vec(&damaged)?],
    )?;
    assert!(matches!(
        store.capture_pages(owner)?.next_page()?.as_slice(),
        [CaptureMetadata::Damaged { capture: Some(id) }] if *id == receipt.capture
    ));
    assert!(store.capture(owner, receipt.capture).is_err());
    assert!(
        store
            .commit_capture(owner, raw.clone(), &[], receipt.item, None)
            .is_err()
    );
    db.execute(
        "UPDATE captures SET receipt=?1",
        [serde_json::to_vec(receipt)?],
    )?;
    assert_eq!(
        store.commit_capture(owner, raw.clone(), &[], receipt.item, None)?,
        *receipt
    );
    std::fs::remove_file(root.join(BlobId::of(b"source").to_string()))?;
    assert!(store.capture(owner, receipt.capture).is_err());
    assert!(
        store
            .commit_capture(owner, raw.clone(), &[], receipt.item, None)
            .is_err()
    );
    Ok(())
}

#[test]
fn receipted_v2_conflicts_replay_exact_bytes_and_recover_original() -> Result<()> {
    let owner = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let foreign = "library:650e8400-e29b-41d4-a716-446655440000".parse()?;
    // Each pair is the original Begin and receipt emitted by version 65b4273.
    let pairs = include_str!("fixtures/receipted-v2-bindings.ndjson")
        .lines()
        .collect::<Vec<_>>();
    assert_eq!(pairs.len(), 4);
    for &[begin, receipt_json] in pairs.as_chunks::<2>().0 {
        let raw = EncodedRequest::new(begin.as_bytes().to_vec());
        let receipt: CaptureReceiptV1 = serde_json::from_str(receipt_json)?;
        assert_eq!(receipt.payload_hash, raw.hash());
        let root = tempfile::tempdir()?;
        restore_v2(root.path(), owner, &raw, &receipt, receipt_json.as_bytes())?;
        let store = Store::open(root.path())?;
        let id = receipt.capture;
        let actual = store
            .capture(owner, id)?
            .ok_or("missing persisted capture")?;
        assert_eq!(actual.original, raw);
        assert_eq!(actual.receipt, receipt);
        assert!(store.capture_pages(foreign)?.next_page()?.is_empty());
        assert_eq!(
            store.commit_capture(owner, raw.clone(), &[], receipt.item, None)?,
            receipt
        );
        let mut bytes = Vec::new();
        store
            .open_blob(owner, id, BlobId::of(b"source"))?
            .read_to_end(&mut bytes)?;
        assert_eq!(bytes, b"source");
        assert!(store.capture(foreign, id)?.is_none());
        assert!(
            store
                .commit_capture(foreign, raw.clone(), &[], receipt.item, None)
                .is_err()
        );
        let mut different = raw.bytes().to_vec();
        different.push(b' ');
        assert!(
            store
                .commit_capture(
                    owner,
                    EncodedRequest::new(different),
                    &[],
                    receipt.item,
                    None
                )
                .is_err()
        );
        let fresh = tempfile::tempdir()?;
        assert!(matches!(
            Store::open(fresh.path())?.commit_capture(owner, raw.clone(), &[], receipt.item, None),
            Err(openpaper_storage::StoreError::Contract(
                openpaper_core::policy::ContractError::InvalidPayload
            ))
        ));
        let frame: serde_json::Value = serde_json::from_slice(raw.bytes())?;
        let payload =
            serde_json::from_value(frame["payload"]["Capture"]["Begin"]["payload"].clone())?;
        let proof = store.stage_blob(owner, &payload, bytes.as_slice())?;
        let prepared = prepare(
            Source::new("text/html", bytes, "browser"),
            Policy::default(),
        );
        assert!(
            publish(
                &prepared,
                PublicationFiles {
                    store: &store,
                    owner,
                    capture: id,
                    source: &proof,
                    resources: &[]
                }
            )
            .is_err()
        );
        assert!(
            store
                .acquire_local(owner, id, AcquisitionBudget::default())
                .is_err()
        );
        let db = Connection::open(root.path().join("openpaper.sqlite"))?;
        assert_eq!(
            db.query_row("SELECT count(*) FROM reader_revisions", [], |row| row
                .get::<_, u32>(0))?,
            0
        );
        assert_eq!(
            store
                .capture(owner, id)?
                .ok_or("missing after blocked publication")?
                .receipt,
            receipt
        );
        require_intact_recovery(&store, root.path(), owner, &raw, &receipt)?;
    }
    Ok(())
}
