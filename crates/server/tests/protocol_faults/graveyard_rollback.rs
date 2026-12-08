//! Interrupt each database access during mixed-history rotation and retry.
use super::*;
use rusqlite::hooks::AuthAction;
use std::sync::atomic::AtomicBool;

#[test]
fn interrupted_rotation_preserves_the_previous_baseline_until_commit() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let (owner, _) = mixed_history(&mut db)?;
    let original = pull_baseline(&mut db, &owner)?;
    let replacement = pressure('b');
    for stop in 0..512 {
        db.execute("DELETE FROM limits", [])?;
        let rotating = AtomicBool::new(false);
        let seen = AtomicUsize::new(0);
        db.authorizer(Some(move |ctx: AuthContext<'_>| {
            if matches!(
                ctx.action,
                AuthAction::Delete {
                    table_name: "replay_cache"
                }
            ) {
                rotating.store(true, Ordering::Relaxed);
            }
            let access = matches!(
                ctx.action,
                AuthAction::Read { .. }
                    | AuthAction::Insert { .. }
                    | AuthAction::Delete { .. }
                    | AuthAction::Update { .. }
            );
            if access
                && rotating.load(Ordering::Relaxed)
                && seen.fetch_add(1, Ordering::Relaxed) == stop
            {
                Authorization::Deny
            } else {
                Authorization::Allow
            }
        }))?;
        let reply = request(&mut db, "PUT", PRESSURE_PATH, &replacement, TOKEN);
        db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
        if reply.status == 200 {
            assert!(stop > 0, "rotation was never interrupted");
            assert_ne!(pull_baseline(&mut db, &owner)?.stream, original.stream);
            return Ok(());
        }
        assert_eq!(reply.status, 500, "database access {stop}");
        assert_eq!(
            pull_baseline(&mut db, &owner)?,
            original,
            "database access {stop}"
        );
        assert_eq!(
            request(&mut db, "GET", PRESSURE_PATH, &Value::Null, TOKEN).body,
            pressure('a')
        );
    }
    Err("rotation did not complete after fault injection".into())
}
