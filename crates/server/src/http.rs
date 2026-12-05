//! Loopback HTTP service for deployment behind a TLS reverse proxy.
use crate::{Reply, Request, admit, admitted};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{error::Error, io::Read as _};
use tiny_http::{Header, Response};

const MAX_BODY: u64 = 23 * 1024 * 1024;
fn header<'a>(req: &'a tiny_http::Request, name: &str) -> Option<&'a str> {
    let mut values = req
        .headers()
        .iter()
        .filter(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name));
    let value = values.next()?.value.as_str();
    if values.next().is_some() {
        Some("")
    } else {
        Some(value)
    }
}
fn failure(status: u16) -> Reply {
    Reply {
        status,
        body: json!({"status":status}),
        cookie: None,
    }
}
fn dispatch(
    db: &mut Connection,
    req: &mut tiny_http::Request,
    single: bool,
    redirect: &str,
) -> Reply {
    let peer = req
        .remote_addr()
        .map(|a| a.ip().to_string())
        .unwrap_or_default();
    let now = match admit(db, &peer, req.url()) {
        Ok(now) => now,
        Err(error) => return error.reply(),
    };
    let limit = if req.url().starts_with("/v1/blobs/") {
        MAX_BODY
    } else {
        256 * 1024
    };
    if req.body_length().is_some_and(|len| len as u64 > limit) {
        return failure(413);
    }
    let mut bytes = Vec::new();
    if req
        .as_reader()
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return failure(400);
    }
    if bytes.len() as u64 > limit {
        return failure(413);
    }
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        if header(req, "Content-Type").and_then(|v| v.split(';').next()) != Some("application/json")
        {
            return failure(415);
        }
        let Ok(value) = serde_json::from_slice(&bytes) else {
            return failure(400);
        };
        value
    };
    let cookie = header(req, "Cookie").and_then(|v| {
        v.split(';')
            .find_map(|c| c.trim().strip_prefix("__Host-openpaper="))
    });
    let bearer = header(req, "Authorization");
    if cookie.is_some() && bearer.is_some() {
        return failure(400);
    }
    let credential = cookie
        .or_else(|| bearer.and_then(|v| v.strip_prefix("Bearer ")))
        .unwrap_or("");
    admitted(
        db,
        &Request {
            method: req.method().as_str(),
            path: req.url(),
            credential,
            cookie: cookie.is_some(),
            csrf: header(req, "X-CSRF-Token").unwrap_or(""),
            body,
            peer: &peer,
            schema: header(req, "Openpaper-Schema").unwrap_or("1"),
            version: header(req, "Openpaper-Version").unwrap_or("1"),
        },
        single,
        redirect,
        now,
    )
}
/// Serves the incoming HTTP requests on an initialized database.
///
/// # Errors
/// Returns an error if an HTTP response header cannot be constructed.
pub fn serve(
    db: &mut Connection,
    requests: impl Iterator<Item = tiny_http::Request>,
    single: bool,
    redirect: &str,
) -> Result<(), Box<dyn Error + Send + Sync>> {
    for mut req in requests {
        let reply = dispatch(db, &mut req, single, redirect);
        let mut response =
            Response::from_string(reply.body.to_string()).with_status_code(reply.status);
        for (name, value) in [
            ("Content-Type", "application/json"),
            ("Cache-Control", "no-store"),
            ("X-Content-Type-Options", "nosniff"),
        ] {
            response.add_header(
                Header::from_bytes(name, value).map_err(|()| "invalid response header")?,
            );
        }
        if reply.status == 429 {
            response.add_header(
                Header::from_bytes("Retry-After", "60").map_err(|()| "invalid retry header")?,
            );
        }
        if let Some(cookie) = reply.cookie {
            let ttl = if cookie.is_empty() { 0 } else { 3600 };
            let value = format!(
                "__Host-openpaper={cookie}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age={ttl}"
            );
            response.add_header(
                Header::from_bytes("Set-Cookie", value).map_err(|()| "invalid cookie")?,
            );
        }
        let _ = req.respond(response);
    }
    Ok(())
}
