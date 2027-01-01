//! Openpaper local and self-hosted HTTP service.
pub mod api;
pub mod auth;
mod capture;
pub use capture::receive_plaintext;
pub mod feed;
pub mod http;
pub mod lease;
pub mod projection;
pub mod protocol;
pub mod reseed;
pub mod uploads;
pub mod web_reader;

use rusqlite::{Connection, Transaction, TransactionBehavior};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

const COLLECTION_BATCH_LIMIT: usize = 64;

/// Installs the identity and owned resource tables, enabling durable foreign keys.
///
/// # Errors
/// Returns a database error when installation fails.
pub fn initialize(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(include_str!("schema.sql"))?;
    db.execute(
        "INSERT OR IGNORE INTO service VALUES (1,?1,?2)",
        rusqlite::params![identifier("server"), identifier("incarnation")],
    )?;
    Ok(())
}

fn identifier(kind: &str) -> String {
    format!("{kind}:{}", uuid::Uuid::new_v4())
}

/// Incoming request after HTTP framing and size validation.
pub struct Request<'a> {
    /// HTTP method.
    pub method: &'a str,
    /// Versioned path.
    pub path: &'a str,
    /// Bearer or web credential, exclusive at the HTTP boundary.
    pub credential: &'a str,
    /// True for credentials received in the secure session cookie.
    pub cookie: bool,
    /// CSRF header from same-origin web code.
    pub csrf: &'a str,
    /// Request body.
    pub body: Value,
    /// Socket peer address, excluding its ephemeral port.
    pub peer: &'a str,
    /// Requested protocol major version.
    pub version: &'a str,
    /// Requested data schema version.
    pub schema: &'a str,
}

/// Response with optional session cookie value.
pub struct Reply {
    /// HTTP status.
    pub status: u16,
    /// JSON payload.
    pub body: Value,
    /// Cookie set or cleared by an authentication operation.
    pub cookie: Option<String>,
}

type Result<T> = std::result::Result<T, Failure>;
#[derive(Debug)]
struct Failure(u16);
impl From<rusqlite::Error> for Failure {
    fn from(_: rusqlite::Error) -> Self {
        Self(500)
    }
}
fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 1024)
        .ok_or(Failure(400))
}
const fn ok(body: Value) -> Reply {
    Reply {
        status: 200,
        body,
        cookie: None,
    }
}

/// Executes authorization and resource changes in one immediate transaction.
///
/// Single-user mode allows the first account only. Clients supply a registered
/// public redirect URI configured by the operator.
pub fn handle(db: &mut Connection, req: &Request<'_>, single: bool, redirect: &str) -> Reply {
    handle_with_replica(db, req, single, redirect, None)
}

/// Handles an authenticated request with the optional Openpaper-Replica header.
/// Recovered direct-write clients send the incarnation returned by their reseed acknowledgement.
pub fn handle_with_replica(
    db: &mut Connection,
    req: &Request<'_>,
    single: bool,
    redirect: &str,
    incarnation: Option<&str>,
) -> Reply {
    match admit(db, req.peer, req.path) {
        Ok(now) => admitted(db, req, single, redirect, now, None, incarnation),
        Err(e) => e.reply(),
    }
}
impl std::fmt::Debug for Request<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Request").finish_non_exhaustive()
    }
}
impl std::fmt::Debug for Reply {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Reply")
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}
impl Failure {
    fn reply(self) -> Reply {
        let error = match self.0 {
            400 => "invalid_request",
            401 => "invalid_credential",
            403 => "access_denied",
            404 => "not_found",
            405 => "method_not_allowed",
            409 => "conflict",
            413 => "quota_exceeded",
            415 => "unsupported_media_type",
            422 => "digest_mismatch",
            426 => "unsupported_version",
            429 => "rate_limited",
            _ => "service_error",
        };
        let mut body = json!({"status":self.0,"error":error});
        if self.0 == 426 {
            body["protocol"] = json!([1, 1]);
            body["schema"] = json!([1, 1]);
        }
        Reply {
            status: self.0,
            body,
            cookie: None,
        }
    }
}
fn admit(db: &mut Connection, peer: &str, path: &str) -> Result<i64> {
    let now = current_time()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute("DELETE FROM limits WHERE until<=?1", [now])?;
    tx.execute("DELETE FROM grants WHERE expiry<=?1", [now])?;
    tx.execute("DELETE FROM codes WHERE expiry<=?1", [now])?;
    tx.execute("DELETE FROM export_receipts WHERE expiry<=?1", [now])?;
    tx.execute("DELETE FROM devices WHERE NOT EXISTS(SELECT 1 FROM grants WHERE grants.owner=devices.owner AND grants.device=devices.id AND used=0) AND NOT EXISTS(SELECT 1 FROM codes WHERE codes.owner=devices.owner AND codes.device=devices.id)",[])?;
    limit(&tx, &format!("all:{peer}"), now, 120)?;
    if matches!(path, "/v1/login" | "/v1/register" | "/v1/recovery") {
        limit(&tx, &format!("account:{peer}"), now, 15)?;
    }
    tx.commit()?;
    Ok(now)
}
fn admitted(
    db: &mut Connection,
    req: &Request<'_>,
    single: bool,
    redirect: &str,
    now: i64,
    body_bytes: Option<&[u8]>,
    incarnation: Option<&str>,
) -> Reply {
    let result = (|| {
        if (req.version != "1" && !(req.version == "2" && req.path.starts_with("/v2/")))
            || req.schema != "1"
        {
            return Err(Failure(426));
        }
        let prepared = api::Prepared::new(db, req, now, body_bytes)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let reply = api::route(
            &tx,
            req,
            single,
            redirect,
            current_time()?,
            prepared,
            incarnation,
        )?;
        tx.commit()?;
        Ok(reply)
    })();
    result.unwrap_or_else(Failure::reply)
}
fn limit(tx: &Transaction<'_>, peer: &str, now: i64, budget: i64) -> Result<()> {
    let count:i64=tx.query_row("INSERT INTO limits VALUES (?1,1,?2) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count",rusqlite::params![peer,now+60],|row|row.get(0))?;
    if count > budget {
        Err(Failure(429))
    } else {
        Ok(())
    }
}

fn current_time() -> Result<i64> {
    i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Failure(500))?
            .as_secs(),
    )
    .map_err(|_| Failure(500))
}
