//! Transaction-boundary fault fixtures.
use crate::{Store, StoreError};
use openpaper_core::ids::LibraryId;
use std::{error::Error, path::Path, process::Command};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const FRAME: &[u8] = include_bytes!("../../../tests/fixtures/local_v1_add.json");
const LIBRARY: &str = "library:11111111-1111-4111-8111-111111111111";

#[test]
fn crash_worker() -> Result<()> {
    let Some(root) = std::env::var_os("OPENPAPER_CAS_CRASH_STORE") else {
        return Ok(());
    };
    let store = Store::open(Path::new(&root))?;
    if std::env::var_os("OPENPAPER_CAS_BEFORE_COMMIT").is_some() {
        store.query(|db| {
            db.commit_hook(Some(|| std::process::exit(91)))?;
            Ok(())
        })?;
    }
    store.commit_local_v1(LIBRARY.parse()?, FRAME)?;
    std::process::exit(92);
}

#[test]
fn process_exit_at_commit_boundary_preserves_zero_or_one_pair() -> Result<()> {
    for before in [true, false] {
        let dir = tempfile::tempdir()?;
        let mut child = Command::new(std::env::current_exe()?);
        child
            .args(["--exact", "sqlite::tests::local_cas::crash_worker"])
            .env("OPENPAPER_CAS_CRASH_STORE", dir.path());
        if before {
            child.env("OPENPAPER_CAS_BEFORE_COMMIT", "1");
        }
        assert_eq!(child.status()?.code(), Some(if before { 91 } else { 92 }));
        let recovered = Store::open(dir.path())?;
        let lib: LibraryId = LIBRARY.parse()?;
        let image = recovered.library_state(lib)?;
        let item = "item:33333333-3333-4333-8333-333333333333".parse()?;
        assert_eq!(image.revision(), u64::from(!before));
        if before {
            assert!(image.order().is_empty());
        } else {
            assert_eq!(image.order(), &[item]);
        }
        let op = "local-operation:22222222-2222-4222-8222-222222222222".parse()?;
        assert_eq!(recovered.lookup_local_v1(lib, op)?.is_none(), before);
        assert_eq!(recovered.commit_local_v1(lib, FRAME)?.after, 1);
    }
    Ok(())
}

#[test]
fn disk_full_prevents_receipt_and_effect() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    store.query(|db| {
        let pages: i64 = db.pragma_query_value(None, "page_count", |r| r.get(0))?;
        db.pragma_update(None, "max_page_count", pages)?;
        Ok(())
    })?;
    let lib = LIBRARY.parse()?;
    let Err(StoreError::Database(error)) = store.commit_local_v1(lib, FRAME) else {
        return Err("expected database full".into());
    };
    assert_eq!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DiskFull)
    );
    drop(store);
    let recovered = Store::open(dir.path())?;
    assert_eq!(recovered.local_v1_capacity(lib)?.slots, 16_384);
    assert_eq!(recovered.commit_local_v1(lib, FRAME)?.after, 1);
    Ok(())
}

#[test]
fn failed_database_authorization_never_acknowledges_or_spends_an_identity() -> Result<()> {
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization, TransactionOperation};
    for denied in [
        AuthAction::Transaction {
            operation: TransactionOperation::Begin,
        },
        AuthAction::Read {
            table_name: "bindings",
            column_name: "mapping",
        },
        AuthAction::Read {
            table_name: "sqlite_master",
            column_name: "sql",
        },
        AuthAction::Read {
            table_name: "commands",
            column_name: "receipt",
        },
        AuthAction::Read {
            table_name: "optimistic",
            column_name: "revision",
        },
        AuthAction::Read {
            table_name: "optimistic",
            column_name: "image",
        },
        AuthAction::Function {
            function_name: "sum",
        },
        AuthAction::Insert {
            table_name: "local_v1_receipts",
        },
        AuthAction::Transaction {
            operation: TransactionOperation::Unknown,
        },
    ] {
        let dir = tempfile::tempdir()?;
        let store = Store::open(dir.path())?;
        store.query(move |db| {
            db.authorizer(Some(move |ctx: AuthContext<'_>| {
                if ctx.action == denied {
                    Authorization::Deny
                } else {
                    Authorization::Allow
                }
            }))?;
            Ok(())
        })?;
        let lib = LIBRARY.parse()?;
        assert!(
            matches!(
                store.commit_local_v1(lib, FRAME),
                Err(StoreError::Database(_))
            ),
            "{denied:?}"
        );
        drop(store);
        let reopened = Store::open(dir.path())?;
        assert_eq!(reopened.local_v1_capacity(lib)?.slots, 16_384);
        assert_eq!(reopened.commit_local_v1(lib, FRAME)?.after, 1);
    }
    Ok(())
}

#[test]
fn corrupt_scope_blocks_all_history_including_absent_keys_and_capacity() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let lib = LIBRARY.parse()?;
    let history = store.commit_local_v1(lib, FRAME)?;
    store.query(|db| {
        db.execute("INSERT INTO bindings VALUES(?1,x'00',0)", [LIBRARY])?;
        Ok(())
    })?;
    assert!(store.lookup_local_v1(lib, history.operation).is_err());
    assert!(
        store
            .lookup_local_v1(
                lib,
                "local-operation:44444444-4444-4444-8444-444444444444".parse()?
            )
            .is_err()
    );
    assert!(store.local_v1_capacity(lib).is_err());
    assert!(store.commit_local_v1(lib, FRAME).is_err());
    Ok(())
}
