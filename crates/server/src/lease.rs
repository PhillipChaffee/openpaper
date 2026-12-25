//! Durable inactivity leases for authenticated sync devices.
use crate::auth::Principal;
use rusqlite::{Connection, OptionalExtension as _, params};
use std::num::NonZeroU32;

/// Persists the operator's replica inactivity interval in seconds.
///
/// Existing devices use the new interval on their next sync contact. Devices
/// already marked expired remain quarantined across configuration changes.
///
/// # Errors
/// Returns a database error if the configuration cannot be stored.
pub fn configure(db: &Connection, seconds: NonZeroU32) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE sync_lease_policy SET seconds=?1 WHERE singleton=1",
        [seconds.get()],
    )?;
    Ok(())
}

/// Records an authenticated, owner-checked sync contact using the server clock.
/// An expired lease stays expired even if the clock moves backwards or a pull succeeds.
pub(crate) fn contact(
    db: &Connection,
    p: &Principal,
    epoch: &str,
    now: i64,
) -> rusqlite::Result<bool> {
    db.query_row(
        "INSERT INTO sync_leases(owner,epoch,device,last_seen,expired) VALUES (?1,?2,?3,?4,0)
         ON CONFLICT(owner,epoch,device) DO UPDATE SET
           expired=expired OR excluded.last_seen-last_seen >= (SELECT seconds FROM sync_lease_policy),
           last_seen=max(last_seen,excluded.last_seen)
         RETURNING NOT expired",
        params![p.owner, epoch, p.device, now],
        |row| row.get(0),
    )
}

/// Checks admission before making side effects. Invalid writes do not count as activity.
pub(crate) fn expired(
    db: &Connection,
    p: &Principal,
    epoch: &str,
    now: i64,
) -> rusqlite::Result<bool> {
    let marked = db.execute(
        "UPDATE sync_leases SET expired=1 WHERE owner=?1 AND epoch=?2 AND device=?3
         AND (expired OR ?4-last_seen >= (SELECT seconds FROM sync_lease_policy))",
        params![p.owner, epoch, p.device, now],
    )?;
    Ok(marked != 0)
}

pub(crate) fn recovery() -> crate::Reply {
    let mut reply = crate::feed::recovery("device_lease_expired", &serde_json::Value::Null);
    reply.body["recover"] = serde_json::json!("/v2/reseed/page");
    reply
}

pub(crate) fn direct_fence(
    db: &Connection,
    p: &Principal,
    epoch: &str,
    now: i64,
    incarnation: Option<&str>,
) -> crate::Result<Option<crate::Reply>> {
    if expired(db, p, epoch, now)? {
        return Ok(Some(recovery()));
    }
    let current: Option<String> = db
        .query_row(
            "SELECT incarnation FROM sync_write_fences WHERE owner=?1 AND epoch=?2 AND device=?3",
            params![p.owner, epoch, p.device],
            |r| r.get(0),
        )
        .optional()?;
    Ok((current.as_deref() != incarnation)
        .then(|| crate::feed::recovery("incarnation_mismatch", &serde_json::Value::Null)))
}

#[cfg(test)]
mod tests;
