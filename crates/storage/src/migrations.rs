//! Single-writer schema initialization.
use crate::StoreError;
use rusqlite::{Connection, TransactionBehavior};

pub(super) fn identity(connection: &Connection) -> Result<[u8; 16], StoreError> {
    Ok(connection.query_row(
        "SELECT identity FROM store_identity WHERE singleton=1",
        [],
        |row| row.get(0),
    )?)
}

pub(super) fn verify_identity(
    connection: &Connection,
    expected: Option<[u8; 16]>,
) -> Result<(), StoreError> {
    if let Some(expected) = expected {
        #[cfg(target_os = "linux")]
        {
            let mut moved = 0;
            connection.file_control(
                Some(rusqlite::MAIN_DB),
                rusqlite::FileControl::HasMoved(&mut moved),
            )?;
            if moved != 0 {
                return Err(StoreError::InvalidBlob);
            }
        }
        if identity(connection)? != expected {
            return Err(openpaper_core::policy::ContractError::ForeignLibrary.into());
        }
    }
    Ok(())
}

pub(super) fn open(
    connection: &mut Connection,
    expected: Option<[u8; 16]>,
) -> Result<(), StoreError> {
    verify_identity(connection, expected)?;
    if rusqlite::version_number() < 3_051_003 {
        return Err(StoreError::Unsupported);
    }
    connection.busy_timeout(std::time::Duration::ZERO)?;
    connection.pragma_update(None, "foreign_keys", true)?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    let mode: String = loop {
        match connection.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0)) {
            Err(error)
                if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)
                    && std::time::Instant::now() < deadline =>
            {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            result => break result?,
        }
    };
    if mode != "wal" {
        return Err(StoreError::Unsupported);
    }
    connection.busy_timeout(std::time::Duration::from_secs(3))?;
    connection.pragma_update(None, "synchronous", "FULL")?;
    connection.pragma_update(None, "fullfsync", true)?;
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    verify_identity(&tx, expected)?;
    let version: u32 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
    match version {
        0 => tx.execute_batch(include_str!("../migrations/0001_initial.sql"))?,
        1..=3 => {}
        _ => return Err(StoreError::Unsupported),
    }
    if version < 2 {
        tx.execute_batch(include_str!("../migrations/0002_publication.sql"))?;
    }
    if version < 3 {
        tx.execute_batch(include_str!("../migrations/0003_local_bindings.sql"))?;
    }
    tx.execute_batch("CREATE INDEX IF NOT EXISTS captures_by_library ON captures(library)")?;
    tx.execute_batch(include_str!("../migrations/resource_feed.sql"))?;
    super::resource_overlay::upgrade(&tx)?;
    if !tx.table_exists(None, c"store_identity")? {
        tx.execute_batch(include_str!("../migrations/store_identity.sql"))?;
    }
    identity(&tx)?;
    tx.commit()?;
    Ok(())
}
