//! Authentication factors, public-client exchanges and revocable grants.
use crate::{Failure, Reply, Request, Result, field, ok};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde_json::json;
use sha2::{Digest as _, Sha256};
use subtle::ConstantTimeEq as _;
pub(crate) fn random() -> Result<String> {
    let mut value = [0; 32];
    getrandom::fill(&mut value).map_err(|_| Failure(500))?;
    Ok(B64.encode(value))
}
pub(crate) fn hash(value: &str) -> String {
    B64.encode(Sha256::digest(value.as_bytes()))
}
pub(crate) fn password(body: &serde_json::Value) -> Result<(String, String)> {
    let password = field(body, "password")?;
    if password.len() < 12 {
        return Err(Failure(400));
    }
    let salt = random()?;
    let verifier = derive(password, &salt)?;
    Ok((salt, B64.encode(verifier)))
}
fn derive(password: &str, salt: &str) -> Result<[u8; 32]> {
    let mut result = [0; 32];
    // Stored verifiers have no parameter header. Keep the original Argon2id v19 format.
    let params = Params::new(19 * 1024, 2, 1, Some(result.len())).map_err(|_| Failure(500))?;
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt.as_bytes(), &mut result)
        .map_err(|_| Failure(500))?;
    Ok(result)
}
pub(crate) fn register(
    db: &Connection,
    req: &Request<'_>,
    single: bool,
    credentials: (String, String),
) -> Result<Reply> {
    if single
        && db.query_row("SELECT EXISTS(SELECT 1 FROM accounts)", [], |r| {
            r.get::<_, bool>(0)
        })?
    {
        return Err(Failure(403));
    }
    let name = field(&req.body, "username")?;
    if name.len() > 128 {
        return Err(Failure(400));
    }
    let (salt, verifier) = credentials;
    let id = crate::identifier("account");
    let recovery = random()?;
    let library = crate::identifier("library");
    let inserted = db.execute(
        "INSERT INTO accounts(id,username,salt,verifier,recovery,library)
         VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(username) DO NOTHING",
        params![id, name, salt, verifier, hash(&recovery), library],
    )?;
    if inserted == 0 {
        return Err(Failure(409));
    }
    db.execute(
        "INSERT INTO objects VALUES (?1,'libraries',?2,?3)",
        params![
            id,
            library,
            json!({"id":library,"name":"Library"}).to_string()
        ],
    )?;
    Ok(ok(
        json!({"owner":id,"library":library,"recovery_code":recovery}),
    ))
}
pub(crate) fn recovery_owner(db: &Connection, req: &Request<'_>) -> Result<String> {
    let factor = hash(field(&req.body, "recovery_code")?);
    let id: String = db
        .query_row("SELECT id FROM accounts WHERE recovery=?1", [factor], |r| {
            r.get(0)
        })
        .optional()?
        .ok_or(Failure(401))?;
    Ok(id)
}
pub(crate) fn recover(
    db: &Connection,
    req: &Request<'_>,
    credentials: (String, String),
) -> Result<Reply> {
    let id = recovery_owner(db, req)?;
    let (salt, verifier) = credentials;
    let recovery = random()?;
    db.execute(
        "UPDATE accounts SET salt=?1,verifier=?2,recovery=?3 WHERE id=?4",
        params![salt, verifier, hash(&recovery), id],
    )?;
    db.execute("DELETE FROM devices WHERE owner=?1", [&id])?;
    db.execute("DELETE FROM codes WHERE owner=?1", [id])?;
    Ok(ok(json!({"recovery_code":recovery})))
}
fn device(db: &Connection, owner: &str) -> Result<String> {
    let id = crate::identifier("device");
    db.execute("INSERT INTO devices VALUES (?1,?2)", params![owner, id])?;
    Ok(id)
}
pub(crate) struct Principal {
    pub owner: String,
    pub device: String,
    pub kind: String,
    pub scope: String,
}
impl Principal {
    pub(crate) fn require(&self, scope: &str) -> Result<()> {
        if self.scope == "all" || self.scope.split_whitespace().any(|v| v == scope) {
            Ok(())
        } else {
            Err(Failure(403))
        }
    }
}
pub(crate) fn authenticate(db: &Connection, req: &Request<'_>, now: i64) -> Result<Principal> {
    let (p,csrf)=db.query_row(
        "SELECT owner,device,kind,scope,csrf FROM grants WHERE hash=?1 AND expiry>?2 AND used=0",
        params![hash(req.credential),now],
        |row|Ok((Principal{owner:row.get(0)?,device:row.get(1)?,kind:row.get(2)?,scope:row.get(3)?},row.get::<_,Option<String>>(4)?)),
    ).optional()?.ok_or(Failure(401))?;
    if !matches!(p.kind.as_str(), "web" | "access" | "personal") || req.cookie != (p.kind == "web")
    {
        return Err(Failure(401));
    }
    if req.cookie && req.method != "GET" && csrf.as_deref() != Some(&hash(req.csrf)) {
        return Err(Failure(403));
    }
    Ok(p)
}
fn grant(
    db: &Connection,
    p: &Principal,
    kind: &str,
    expiry: i64,
    csrf: Option<&str>,
) -> Result<String> {
    let value = random()?;
    db.execute("INSERT INTO grants(hash,owner,device,kind,scope,expiry,csrf) VALUES (?1,?2,?3,?4,?5,?6,?7)",params![hash(&value),p.owner,p.device,kind,p.scope,expiry,csrf])?;
    Ok(value)
}
pub(crate) fn verify(db: &Connection, req: &Request<'_>) -> Result<(String, String)> {
    let name = field(&req.body, "username")?;
    let secret = field(&req.body, "password")?;
    let record: Option<(String, String, String)> = db
        .query_row(
            "SELECT id,salt,verifier FROM accounts WHERE username=?1",
            [name],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let (owner, salt, check) =
        record.unwrap_or_else(|| (String::new(), "unknown-account".into(), B64.encode([0; 32])));
    let expected = B64.decode(&check).map_err(|_| Failure(500))?;
    if !bool::from(derive(secret, &salt)?.as_slice().ct_eq(&expected)) {
        return Err(Failure(401));
    }
    Ok((owner, check))
}
pub(crate) fn login(db: &Connection, identity: (String, String), now: i64) -> Result<Reply> {
    let (owner, verifier) = identity;
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM accounts WHERE id=?1 AND verifier=?2)",
        params![owner, verifier],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(Failure(401));
    }
    let device = device(db, &owner)?;
    let csrf = random()?;
    let p = Principal {
        owner,
        device,
        kind: "web".into(),
        scope: "all".into(),
    };
    let cookie = grant(db, &p, "web", now + 3600, Some(&hash(&csrf)))?;
    let mut reply = ok(json!({"csrf":csrf,"device":p.device}));
    reply.cookie = Some(cookie);
    Ok(reply)
}
pub(crate) fn authorize(
    db: &Connection,
    req: &Request<'_>,
    p: &Principal,
    redirect: &str,
    now: i64,
) -> Result<Reply> {
    p.require("all")?;
    let challenge = field(&req.body, "code_challenge")?;
    let state = field(&req.body, "state")?;
    if p.kind != "web"
        || redirect.is_empty()
        || field(&req.body, "redirect_uri")? != redirect
        || field(&req.body, "code_challenge_method")? != "S256"
        || B64.decode(challenge).map_or(true, |b| b.len() != 32)
        || state.len() < 16
    {
        return Err(Failure(400));
    }
    let scope = explicit_scope(&req.body)?;
    let code = random()?;
    db.execute(
        "INSERT INTO codes VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            hash(&code),
            p.owner,
            p.device,
            scope,
            redirect,
            challenge,
            state,
            now + 120
        ],
    )?;
    Ok(ok(
        json!({"code":code,"state":state,"redirect_uri":redirect}),
    ))
}
fn tokens(
    db: &Connection,
    owner: String,
    device: String,
    scope: String,
    now: i64,
) -> Result<Reply> {
    let p = Principal {
        owner,
        device,
        kind: "access".into(),
        scope,
    };
    Ok(ok(
        json!({"access_token":grant(db,&p,"access",now+600,None)?,"refresh_token":grant(db,&p,"refresh",now+2_592_000,None)?,"expires_in":600,"device":p.device}),
    ))
}
pub(crate) fn exchange(db: &Connection, req: &Request<'_>, now: i64) -> Result<Reply> {
    let verifier = field(&req.body, "code_verifier")?;
    if !(43..=128).contains(&verifier.len())
        || !verifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
    {
        return Err(Failure(400));
    }
    let code = hash(field(&req.body, "code")?);
    let redirect = field(&req.body, "redirect_uri")?;
    let state = field(&req.body, "state")?;
    let (owner,scope):(String,String)=db.query_row(
        "DELETE FROM codes WHERE hash=?1 AND redirect=?2 AND challenge=?3 AND state=?4 AND expiry>?5
         RETURNING owner,scope",
        params![code,redirect,hash(verifier),state,now],
        |row|Ok((row.get(0)?,row.get(1)?)),
    ).optional()?.ok_or(Failure(401))?;
    let device = device(db, &owner)?;
    tokens(db, owner, device, scope, now)
}
pub(crate) fn refresh(db: &Connection, req: &Request<'_>, now: i64) -> Result<Reply> {
    let digest = hash(field(&req.body, "refresh_token")?);
    let (owner, device, used, scope): (String, String, bool, String) = db
        .query_row(
            "SELECT owner,device,used,scope FROM grants WHERE hash=?1 AND kind='refresh' AND expiry>?2",
            params![digest, now],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?
        .ok_or(Failure(401))?;
    if used {
        db.execute(
            "DELETE FROM devices WHERE owner=?1 AND id=?2",
            params![owner, device],
        )?;
        return Ok(Failure(401).reply());
    }
    db.execute("UPDATE grants SET used=1 WHERE hash=?1", [digest])?;
    tokens(db, owner, device, scope, now)
}
pub(crate) fn personal(
    db: &Connection,
    req: &Request<'_>,
    p: &Principal,
    now: i64,
) -> Result<Reply> {
    p.require("all")?;
    let scope = explicit_scope(&req.body)?;
    let pat = Principal {
        owner: p.owner.clone(),
        device: device(db, &p.owner)?,
        kind: "personal".into(),
        scope: scope.into(),
    };
    Ok(ok(
        json!({"token":grant(db,&pat,"personal",now+2_592_000,None)?,"device":pat.device}),
    ))
}

fn explicit_scope(body: &serde_json::Value) -> Result<&str> {
    let scope = field(body, "scope")?;
    if !scope
        .split_whitespace()
        .all(|s| matches!(s, "read" | "write"))
        || scope.trim().is_empty()
    {
        return Err(Failure(400));
    }
    Ok(scope)
}
