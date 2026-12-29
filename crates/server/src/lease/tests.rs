use super::*;
use std::error::Error;

#[test]
fn inactivity_uses_server_clock_and_persists_expiry_across_restart() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let database = directory.path().join("service.sqlite");
    let db = Connection::open(&database)?;
    crate::initialize(&db)?;
    db.execute(
        "INSERT INTO accounts VALUES ('owner','library','a','s','v','r')",
        [],
    )?;
    configure(&db, 10u32.try_into()?)?;
    let p = Principal {
        owner: "owner".into(),
        device: "phone".into(),
        scope: "read write".into(),
        kind: "personal".into(),
    };
    assert!(contact(&db, &p, "epoch", 100)?);
    assert!(contact(&db, &p, "epoch", 109)?);
    assert!(contact(&db, &p, "epoch", 103)?);
    drop(db);
    let db = Connection::open(database)?;
    crate::initialize(&db)?;
    assert!(!contact(&db, &p, "epoch", 119)?);
    configure(&db, 100u32.try_into()?)?;
    assert!(!contact(&db, &p, "epoch", 105)?);
    assert!(contact(&db, &p, "new epoch", 119)?);
    Ok(())
}
