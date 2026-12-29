use super::*;
use std::error::Error;

#[test]
fn idle_cursor_expires_and_releases_its_read_lock() -> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let owner = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let mut cursor = store.open_capture_pages(owner, Duration::from_millis(25))?;
    std::thread::sleep(Duration::from_millis(50));
    assert!(matches!(
        cursor.next_page(),
        Err(StoreError::SnapshotExpired)
    ));
    store.query(|db| {
        db.execute("CREATE TABLE changed(value INTEGER)", [])?;
        let busy: u32 = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
        assert_eq!(busy, 0);
        Ok(())
    })?;
    Ok(())
}

#[test]
fn page_statement_seeks_without_sorting() -> Result<(), Box<dyn Error>> {
    use rusqlite::StatementStatus;
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    store.query(|db| {
        db.execute_batch(
            "WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<10000)
            INSERT INTO captures (capture,library,manifest,digest,receipt,state)
                SELECT n,'owner',x'', '', x'','queued' FROM ids",
        )?;
        let mut stmt = db.prepare(SELECT_PAGE)?;
        let mut rows = stmt.query(params![
            "owner",
            9970,
            WireMessage::MAX_BYTES.cast_signed(),
            PAGE_SIZE.cast_signed()
        ])?;
        let mut count = 0;
        while rows.next()?.is_some() {
            count += 1;
        }
        assert_eq!(count, 16);
        drop(rows);
        assert_eq!(stmt.get_status(StatementStatus::Run), 1);
        assert_eq!(stmt.get_status(StatementStatus::FullscanStep), 0);
        assert_eq!(stmt.get_status(StatementStatus::Sort), 0);
        Ok(())
    })?;
    Ok(())
}

#[test]
fn disconnected_worker_or_store_returns_an_error() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let id = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    std::fs::rename(
        directory.path().join("openpaper.sqlite"),
        directory.path().join("closed.sqlite"),
    )?;
    assert!(matches!(
        store.capture_pages(id),
        Err(StoreError::Database(_))
    ));

    let (requests, receiver) = sync_channel::<Reply>(0);
    let mut cursor = CapturePages {
        requests,
        exhausted: false,
        deadline: Instant::now() + LIFETIME,
    };
    let worker = std::thread::spawn(move || drop(receiver.recv()));
    assert!(matches!(cursor.next_page(), Err(StoreError::Worker)));
    assert!(worker.join().is_ok());
    assert!(matches!(
        cursor.next_page(),
        Err(StoreError::SnapshotExpired)
    ));
    Ok(())
}

#[test]
fn last_representable_rowid_ends_the_scan() -> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let owner: LibraryId = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    store.query(move |db| {
        db.execute(
            "INSERT INTO captures (rowid, capture,library,manifest,digest,receipt,state)
            VALUES(?1,'bad',?2,x'','',x'','queued')",
            params![i64::MAX, owner.to_string()],
        )?;
        let mut start = Some(i64::MAX);
        assert_eq!(read_page(db, owner, None, &mut start)?.len(), 1);
        assert!(start.is_none());
        assert!(read_page(db, owner, None, &mut start)?.is_empty());
        Ok(())
    })?;
    Ok(())
}
