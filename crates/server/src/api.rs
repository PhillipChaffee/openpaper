//! Versioned routing.
#[path = "article_annotations.rs"]
mod article_annotations;
#[path = "article_scope.rs"]
mod article_scope;
#[path = "collection_names.rs"]
mod collection_names;
#[path = "favorites.rs"]
mod favorites;
#[path = "reading_positions.rs"]
mod reading_positions;
use crate::{Failure, Reply, Request, Result, auth, ok, uploads};
use collection_names::Collection::{Folder, Tag};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde_json::{Value, json};

pub(crate) enum Prepared {
    Register((String, String)),
    Login((String, String)),
    Recovery((String, String)),
    Upload(String),
    Mutation(Box<crate::protocol::PreparedMutation>),
    Ready,
}
impl Prepared {
    pub(crate) fn new(
        db: &Connection,
        req: &Request<'_>,
        now: i64,
        bytes: Option<&[u8]>,
    ) -> Result<Self> {
        match (req.method, req.path) {
            ("POST", "/v1/register") => Ok(Self::Register(auth::password(&req.body)?)),
            ("POST", "/v1/login") => Ok(Self::Login(auth::verify(db, req)?)),
            ("POST", "/v1/recovery") => {
                auth::recovery_owner(db, req)?;
                Ok(Self::Recovery(auth::password(&req.body)?))
            }
            ("POST", "/v1/mutations" | "/v2/mutations") => {
                auth::authenticate(db, req, now)?.require("write")?;
                Ok(Self::Mutation(Box::new(crate::protocol::prepare(
                    &req.body,
                    bytes,
                    req.path == "/v2/mutations",
                )?)))
            }
            (
                "POST",
                "/v1/captures"
                | "/v2/captures"
                | "/v2/reading-position/get"
                | "/v2/reading-position/set"
                | "/v2/article-annotations/changes"
                | "/v2/article-annotations/set",
            ) => {
                if let Some(raw) = bytes {
                    article_scope::verify_transport(&req.body, raw)?;
                }
                Ok(Self::Ready)
            }
            ("PUT", path) if path.starts_with("/v1/blobs/") => {
                auth::authenticate(db, req, now)?.require("write")?;
                Ok(Self::Upload(uploads::stage(&req.body)?.to_string()))
            }
            _ => Ok(Self::Ready),
        }
    }
}
pub(crate) fn route(
    db: &Connection,
    req: &Request<'_>,
    single: bool,
    redirect: &str,
    now: i64,
    prepared: Prepared,
    incarnation: Option<&str>,
) -> Result<Reply> {
    match prepared {
        Prepared::Register(credentials) => return auth::register(db, req, single, credentials),
        Prepared::Login(identity) => return auth::login(db, identity, now),
        Prepared::Recovery(credentials) => return auth::recover(db, req, credentials),
        Prepared::Mutation(mutation) => {
            let p = auth::authenticate(db, req, now)?;
            p.require("write")?;
            return crate::protocol::mutate(db, &p, &mutation, now);
        }
        Prepared::Upload(value) => {
            let p = auth::authenticate(db, req, now)?;
            p.require("write")?;
            let (kind, id) = resource_id(req.path)?;
            let (_, epoch, _) = crate::protocol::identity(db, &p)?;
            if let Some(reply) = crate::lease::direct_fence(db, &p, &epoch, now, incarnation)? {
                return Ok(reply);
            }
            crate::feed::ensure(db, &p.owner, &epoch)?;
            crate::feed::freeze(db, &p.owner, &epoch, kind, id)?;
            store(db, &p.owner, kind, id, &value)?;
            crate::feed::resource(db, &p.owner, &epoch, kind, id, true)?;
            crate::feed::barrier(db, &p.owner, &epoch)?;
            crate::protocol::account_capacity(db, &p.owner)?;
            crate::lease::contact(db, &p, &epoch, now)?;
            return Ok(ok(json!({"id":id})));
        }
        Prepared::Ready => {}
    }
    match (req.method, req.path) {
        ("POST", "/v1/token") => return auth::exchange(db, req, now),
        ("POST", "/v1/refresh") => return auth::refresh(db, req, now),
        _ => {}
    }
    let p = auth::authenticate(db, req, now)?;
    match (req.method, req.path) {
        ("POST", "/v2/reseed/page") => crate::reseed::page(db, &p, &req.body, now),
        ("POST", "/v2/reseed/ack") => crate::reseed::ack(db, &p, &req.body, now),
        ("POST", "/v2/changes") => crate::feed::pull(db, &p, &req.body, now),
        ("POST", "/v2/folders/name") => Folder.assign(db, &p, &req.body, now, incarnation),
        ("POST", "/v2/folders/names") => Folder.lookup(db, &p, &req.body),
        ("POST", "/v2/tags/name") => Tag.assign(db, &p, &req.body, now, incarnation),
        ("POST", "/v2/tags/names") => Tag.lookup(db, &p, &req.body),
        ("POST", "/v2/favorites/set") => favorites::set(db, &p, &req.body, now, incarnation),
        ("POST", "/v2/favorites/changes") => favorites::changes(db, &p, &req.body),
        ("POST", "/v2/article-annotations/changes") => {
            article_annotations::changes(db, &p, &req.body)
        }
        ("POST", "/v2/article-annotations/set") => {
            article_annotations::set(db, &p, &req.body, now, incarnation)
        }
        ("POST", "/v2/reading-position/get") => reading_positions::get(db, &p, &req.body),
        ("POST", "/v2/reading-position/set") => {
            reading_positions::set(db, &p, &req.body, now, incarnation)
        }
        ("POST", "/v1/captures" | "/v2/captures") => req.publish_capture(db, &p, now, incarnation),
        ("POST", "/v1/changes") => crate::protocol::pull(db, &p, &req.body, now),
        ("GET", "/v1/session") => {
            if !req.cookie {
                return Err(Failure(403));
            }
            let (server, epoch, library) = crate::protocol::identity(db, &p)?;
            Ok(ok(
                json!({"server":server,"account":p.owner,"library":library,"epoch":epoch,"device":p.device}),
            ))
        }
        ("GET", "/v1/capabilities") => capabilities(db, &p.owner),
        ("GET", "/v1/devices") => {
            p.require("all")?;
            let mut stmt = db.prepare("SELECT id FROM devices WHERE owner=?1 ORDER BY id")?;
            let ids = stmt
                .query_map([&p.owner], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(ok(json!({"devices":ids})))
        }
        ("POST", "/v1/devices/authorize") => auth::authorize(db, req, &p, redirect, now),
        ("POST", "/v1/personal-tokens") => auth::personal(db, req, &p, now),
        ("POST", "/v1/logout") => {
            revoke(db, &p.owner, &p.device)?;
            let mut reply = ok(json!({}));
            if req.cookie {
                reply.cookie = Some(String::new());
            }
            Ok(reply)
        }
        ("GET" | "POST", "/v1/account/export") => export(db, req, &p, now),
        ("DELETE", "/v1/account") => delete_account(db, req, &p, now),
        _ => resource(db, req, &p, now, incarnation),
    }
}
fn revoke(db: &Connection, owner: &str, device: &str) -> Result<()> {
    if db.execute(
        "DELETE FROM devices WHERE owner=?1 AND id=?2",
        params![owner, device],
    )? == 0
    {
        return Err(Failure(404));
    }
    Ok(())
}
fn decode(data: &str) -> Result<Value> {
    serde_json::from_str(data).map_err(|_| Failure(500))
}
fn resource(
    db: &Connection,
    req: &Request<'_>,
    p: &auth::Principal,
    now: i64,
    incarnation: Option<&str>,
) -> Result<Reply> {
    let (kind, id) = resource_id(req.path)?;
    if kind == "devices" && req.method == "DELETE" {
        p.require("all")?;
        revoke(db, &p.owner, id)?;
        return Ok(ok(json!({})));
    }
    if !matches!(
        kind,
        "libraries" | "items" | "annotations" | "blobs" | "jobs" | "cursors"
    ) {
        return Err(Failure(404));
    }
    let key = params![p.owner, kind, id];
    match req.method {
        "GET" => {
            p.require("read")?;
            crate::projection::open_direct(db, p, kind, id, true)?;
            let data: String = db
                .query_row(
                    "SELECT body FROM objects WHERE owner=?1 AND kind=?2 AND id=?3",
                    key,
                    |r| r.get(0),
                )
                .optional()?
                .ok_or(Failure(404))?;
            Ok(ok(decode(&data)?))
        }
        "PUT" | "DELETE" if !matches!(kind, "jobs" | "cursors") => {
            write_resource(db, req, p, now, incarnation, (kind, id), &[])
        }
        _ => Err(Failure(405)),
    }
}

pub(crate) fn write_resource(
    db: &Connection,
    req: &Request<'_>,
    p: &auth::Principal,
    now: i64,
    incarnation: Option<&str>,
    (kind, id): (&str, &str),
    tags: &[openpaper_core::ids::TagId],
) -> Result<Reply> {
    p.require("write")?;
    if kind == "libraries" {
        validate_library_write(db, req, &p.owner, id)?;
    }
    let (_, current_epoch, _) = crate::protocol::identity(db, p)?;
    if let Some(reply) = crate::lease::direct_fence(db, p, &current_epoch, now, incarnation)? {
        return Ok(reply);
    }
    crate::feed::ensure(db, &p.owner, &current_epoch)?;
    let bare = kind == "items"
        && id.parse::<openpaper_core::ids::ItemId>().is_ok()
        && req.method == "PUT"
        && req.body == json!({"id":id})
        && crate::feed::head(db, &p.owner, &current_epoch, kind, id)?.is_none();
    if !bare {
        crate::feed::barrier(db, &p.owner, &current_epoch)?;
    }
    crate::feed::freeze(db, &p.owner, &current_epoch, kind, id)?;
    if req.method == "DELETE" {
        change(db, req, &p.owner, kind, id)?;
    }
    let projection = crate::projection::open_direct(db, p, kind, id, false)?;
    if req.method == "PUT" {
        change(db, req, &p.owner, kind, id)?;
    }
    crate::feed::resource(
        db,
        &p.owner,
        &current_epoch,
        kind,
        id,
        req.method != "DELETE",
    )?;
    if let Some((item, epoch, library)) = projection {
        crate::projection::direct(
            db,
            &p.owner,
            &epoch,
            library,
            item,
            req.method == "DELETE",
            tags,
        )?;
    }
    crate::protocol::account_capacity(db, &p.owner)?;
    crate::lease::contact(db, p, &current_epoch, now)?;
    Ok(ok(json!({"id":id})))
}

fn validate_library_write(db: &Connection, req: &Request<'_>, owner: &str, id: &str) -> Result<()> {
    let primary: String =
        db.query_row("SELECT library FROM accounts WHERE id=?1", [owner], |row| {
            row.get(0)
        })?;
    match (req.method, primary == id) {
        ("DELETE", true) => Err(Failure(409)),
        ("PUT", false) => Err(Failure(404)),
        ("PUT", true) if req.body.get("id").and_then(Value::as_str) != Some(id) => {
            Err(Failure(400))
        }
        _ => Ok(()),
    }
}

fn change(db: &Connection, req: &Request<'_>, owner: &str, kind: &str, id: &str) -> Result<()> {
    if req.method == "DELETE" {
        if db.execute(
            "DELETE FROM objects WHERE owner=?1 AND kind=?2 AND id=?3",
            params![owner, kind, id],
        )? == 0
        {
            return Err(Failure(404));
        }
    } else {
        if !req.body.is_object()
            || req.body.get("owner").is_some()
            || req.body.get("id").is_some_and(|v| v.as_str() != Some(id))
        {
            return Err(Failure(400));
        }
        store(db, owner, kind, id, &req.body.to_string())?;
    }
    Ok(())
}
fn store(db: &Connection, owner: &str, kind: &str, id: &str, serialized: &str) -> Result<()> {
    let changed=db.execute(
        "INSERT INTO objects VALUES (?1,?2,?3,?4) ON CONFLICT(owner,kind,id)
         DO UPDATE SET body=excluded.body WHERE excluded.kind!='blobs' OR excluded.body=objects.body",
        params![owner,kind,id,serialized],
    )?;
    if changed == 0 {
        return Err(Failure(409));
    }
    Ok(())
}
fn capabilities(db: &Connection, owner: &str) -> Result<Reply> {
    let (server, epoch, library): (String, String, String) = db.query_row(
        "SELECT s.id,s.epoch,a.library FROM service s,accounts a WHERE s.singleton=1 AND a.id=?1",
        [owner],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let value = json!({"version":"v1","server":server,"epoch":epoch,"library":library,"protocol":[1,1],"schema":[1,1],"features":["staged_blobs","ordered_mutations","paged_changes","resource_changes_v2","generation_mutations_v2","plaintext_capture_v1","capture_archive_v1","capture_folder_v1","capture_tags_v1","favorites_v1","reading_positions_v1","article_annotations_v1",format!("capture_request_bytes={}",crate::http::CAPTURE_BYTES),format!("resource_mutation_request_bytes={}",4*openpaper_core::wire::WireMessage::MAX_BYTES),format!("mutation_frame_bytes={}",openpaper_core::wire::WireMessage::MAX_BYTES),format!("blob_payload_bytes={}",uploads::MAX_BYTES),format!("blob_request_bytes={}",crate::http::MAX_BODY),format!("metadata_request_bytes={}",crate::http::METADATA_BYTES)],"max_bytes":openpaper_core::wire::WireMessage::MAX_BYTES,"retention_floor":0});
    let caps: openpaper_core::wire::CapabilitiesV1 =
        serde_json::from_value(value).map_err(|_| Failure(500))?;
    Ok(ok(json!(caps)))
}

fn resource_id(path: &str) -> Result<(&str, &str)> {
    let (kind, id) = path
        .strip_prefix("/v1/")
        .and_then(|path| path.split_once('/'))
        .ok_or(Failure(404))?;
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_:-".contains(&b))
    {
        return Err(Failure(404));
    }
    Ok((kind, id))
}
fn export(db: &Connection, req: &Request<'_>, p: &auth::Principal, now: i64) -> Result<Reply> {
    p.require("all")?;
    let mut statement =
        db.prepare("SELECT kind,id,body FROM objects WHERE owner=?1 ORDER BY kind,id")?;
    let mut rows = statement.query([&p.owner])?;
    let mut objects = Vec::new();
    while let Some(row) = rows.next()? {
        let body = decode(&row.get::<_, String>(2)?)?;
        objects
            .push(json!({"kind":row.get::<_,String>(0)?,"id":row.get::<_,String>(1)?,"body":body}));
    }
    let mut changes = db.prepare(
        "SELECT epoch,record FROM mutation_changes WHERE owner=?1 ORDER BY epoch,position",
    )?;
    let mut rows = changes.query([&p.owner])?;
    let mut history = Vec::new();
    while let Some(row) = rows.next()? {
        history.push(
            json!({"epoch":row.get::<_,String>(0)?,"change":decode(&row.get::<_,String>(1)?)?}),
        );
    }
    let mut result = json!({"owner":p.owner,"objects":objects,"changes":history});
    for (collection, key) in [(Folder, "folder_names"), (Tag, "tag_names")] {
        let names = collection.export(db, &p.owner)?;
        if !names.is_empty() {
            result[key] = Value::Array(names);
        }
    }
    let favorites = favorites::export(db, &p.owner)?;
    if !favorites.is_empty() {
        result["favorites"] = Value::Array(favorites);
    }
    let positions = reading_positions::export(db, &p.owner)?;
    if !positions.is_empty() {
        result["reading_positions"] = Value::Array(positions);
    }
    let annotations = article_annotations::export(db, &p.owner)?;
    if !annotations.is_empty() {
        result["article_annotations"] = Value::Array(annotations);
    }
    if req.method == "POST" {
        let receipt = auth::random()?;
        db.execute("INSERT OR REPLACE INTO export_receipts SELECT owner,?2,revision,?3,?4 FROM export_versions WHERE owner=?1",params![p.owner,p.device,auth::hash(&receipt),now+600])?;
        result["receipt"] = json!(receipt);
    }
    Ok(ok(result))
}
fn delete_account(
    db: &Connection,
    req: &Request<'_>,
    p: &auth::Principal,
    now: i64,
) -> Result<Reply> {
    p.require("all")?;
    let token = req
        .body
        .get("receipt")
        .and_then(Value::as_str)
        .ok_or(Failure(409))?;
    let removed = db.execute(
        "DELETE FROM accounts WHERE id=?1 AND EXISTS (
        SELECT 1 FROM export_receipts r JOIN export_versions v USING(owner,revision)
        WHERE owner=?1 AND device=?2 AND digest=?3 AND expiry>?4)",
        params![p.owner, p.device, auth::hash(token), now],
    )?;
    if removed == 0 {
        return Err(Failure(409));
    }
    Ok(ok(json!({})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest as _, Sha256};

    #[test]
    fn duplicate_filing_cannot_hide_an_invalid_choice() -> rusqlite::Result<()> {
        let db = Connection::open_in_memory()?;
        let raw = br#"{"epoch":"e","frame":"f","data":"d","filing":"inbox","filing":"archive"}"#;
        let req = Request {
            method: "POST",
            path: "/v2/captures",
            credential: "",
            cookie: false,
            csrf: "",
            peer: "local",
            version: "1",
            schema: "1",
            body: json!({"epoch":"e","frame":"f","data":"d","filing":"archive"}),
        };
        assert!(matches!(
            Prepared::new(&db, &req, 1, Some(raw)),
            Err(Failure(400))
        ));
        let valid = req.body.to_string();
        assert!(Prepared::new(&db, &req, 1, Some(valid.as_bytes())).is_ok());
        Ok(())
    }

    #[test]
    fn revocation_after_validated_stage_prevents_commit() -> rusqlite::Result<()> {
        let mut db = Connection::open_in_memory()?;
        crate::initialize(&db)?;
        db.execute_batch("INSERT INTO accounts(id,library,username,salt,verifier,recovery) VALUES ('owner','library','owner','s','v','r'); INSERT INTO devices VALUES ('owner','device');")?;
        let hash = URL_SAFE_NO_PAD.encode(Sha256::digest(b"synthetic-token"));
        db.execute("INSERT INTO grants(hash,owner,device,kind,scope,expiry) VALUES (?1,'owner','device','personal','write',100)",[hash])?;
        let req = Request {
            method: "PUT",
            path: "/v1/blobs/ready",
            credential: "synthetic-token",
            cookie: false,
            csrf: "",
            peer: "local",
            version: "1",
            schema: "1",
            body: json!({"data":"","sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}),
        };
        let Ok(prepared) = Prepared::new(&db, &req, 1, None) else {
            return Err(rusqlite::Error::InvalidQuery);
        };
        db.execute("DELETE FROM devices WHERE owner='owner'", [])?;
        let tx = db.transaction()?;
        assert!(matches!(
            route(&tx, &req, true, "", 1, prepared, None),
            Err(Failure(401))
        ));
        assert_eq!(
            tx.query_row("SELECT count(*) FROM objects", [], |r| r.get::<_, i64>(0))?,
            0
        );
        Ok(())
    }
}
