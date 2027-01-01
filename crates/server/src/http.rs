//! Bounded loopback HTTP/1 transport for a TLS reverse proxy.
use crate::{Failure, Reply, Request, admit, admitted, web_reader::ReaderAssets};
use http_body_util::{BodyExt as _, Full, Limited};
use hyper::{
    Request as HttpRequest, Response,
    body::{Bytes, Incoming},
    header::HeaderMap,
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use rusqlite::Connection;
use serde_json::Value;
use std::{convert::Infallible, future::Future, io, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::Mutex, task::JoinSet, time::timeout};

const CONNECTIONS: usize = 16;
const DEADLINE: Duration = Duration::from_secs(30);
pub(crate) const METADATA_BYTES: usize = 256 * 1024;
// Match the V2 frame envelope budget for JSON escaping plus base64 source bytes.
pub(crate) const CAPTURE_BYTES: usize = 4 * openpaper_core::wire::WireMessage::MAX_BYTES;
pub(crate) const MAX_BODY: usize = 23 * 1024 * 1024;
type Database = Arc<Mutex<Connection>>;

fn header<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    let mut values = headers.get_all(key).iter();
    let first = values.next()?;
    if values.next().is_some() {
        return Some("");
    }
    Some(first.to_str().unwrap_or(""))
}
async fn database<T: Send + 'static>(
    db: &Database,
    work: impl FnOnce(&mut Connection) -> T + Send + 'static,
) -> Result<T, Failure> {
    let mut guard = Arc::clone(db).lock_owned().await;
    tokio::task::spawn_blocking(move || work(&mut guard))
        .await
        .map_err(|_| Failure(500))
}
fn body_limit(path: &str) -> usize {
    match path {
        "/v2/folders/name"
        | "/v2/folders/names"
        | "/v2/tags/name"
        | "/v2/tags/names"
        | "/v2/favorites/set"
        | "/v2/favorites/changes"
        | "/v2/reading-position/get"
        | "/v2/reading-position/set" => 32 * 1024,
        "/v2/article-annotations/changes" | "/v2/article-annotations/set" => 128 * 1024,
        "/v1/captures" | "/v2/captures" => CAPTURE_BYTES,
        "/v2/mutations" => 4 * openpaper_core::wire::WireMessage::MAX_BYTES,
        "/v1/mutations" => openpaper_core::wire::WireMessage::MAX_BYTES,
        _ if path.starts_with("/v1/blobs/") => MAX_BODY,
        _ => METADATA_BYTES,
    }
}
async fn dispatch(
    db: Database,
    incoming: HttpRequest<Incoming>,
    peer: String,
    single: bool,
    redirect: Arc<str>,
) -> Result<Reply, Failure> {
    let (parts, body) = incoming.into_parts();
    let route = parts.uri.to_string();
    let admission_peer = peer.clone();
    let now = database(&db, move |db| admit(db, &admission_peer, &route)).await??;
    let limit = body_limit(parts.uri.path());
    if header(&parts.headers, "content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .is_some_and(|len| len > limit)
    {
        return Err(Failure(413));
    }
    let bytes = Limited::new(body, limit)
        .collect()
        .await
        .map_err(|error| {
            if error.is::<http_body_util::LengthLimitError>() {
                Failure(413)
            } else {
                Failure(400)
            }
        })?
        .to_bytes();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        if header(&parts.headers, "content-type").and_then(|v| v.split(';').next())
            != Some("application/json")
        {
            return Err(Failure(415));
        }
        serde_json::from_slice(&bytes).map_err(|_| Failure(400))?
    };
    database(&db, move |db| {
        let cookie = header(&parts.headers, "cookie").and_then(|v| {
            v.split(';')
                .find_map(|c| c.trim().strip_prefix("__Host-openpaper="))
        });
        let bearer = header(&parts.headers, "authorization");
        if cookie.is_some() && bearer.is_some() {
            return Failure(400).reply();
        }
        let credential = cookie
            .or_else(|| bearer.and_then(|v| v.strip_prefix("Bearer ")))
            .unwrap_or("");
        let path = parts.uri.to_string();
        let default = if path == "/v2/captures" { "" } else { "1" };
        admitted(
            db,
            &Request {
                method: parts.method.as_str(),
                path: &path,
                credential,
                cookie: cookie.is_some(),
                csrf: header(&parts.headers, "x-csrf-token").unwrap_or(""),
                body: value,
                peer: &peer,
                schema: header(&parts.headers, "openpaper-schema").unwrap_or(default),
                version: header(&parts.headers, "openpaper-version").unwrap_or(default),
            },
            single,
            &redirect,
            now,
            Some(&bytes),
            header(&parts.headers, "openpaper-replica"),
        )
    })
    .await
}
fn response(reply: Reply) -> Response<Full<Bytes>> {
    let mut response = Response::builder()
        .status(reply.status)
        .header("Content-Type", "application/json")
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff");
    if reply.status == 429 {
        response = response.header("Retry-After", "60");
    }
    if let Some(cookie) = reply.cookie {
        let ttl = if cookie.is_empty() { 0 } else { 3600 };
        response=response.header("Set-Cookie",format!("__Host-openpaper={cookie}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age={ttl}"));
    }
    response
        .body(Full::new(Bytes::from(reply.body.to_string())))
        .unwrap_or_default()
}
/// Serves up to sixteen concurrent HTTP/1 connections with a thirty-second absolute
/// deadline for reading requests and delivering responses.
///
/// SQLite work runs on blocking workers with one transaction owner at a time.
/// A write already executing at disconnect or timeout can still commit.
/// Clients must check the resulting state before retrying a mutation.
///
/// # Errors
/// Returns listener errors. Individual disconnected or timed-out requests release
/// their connection slots. On shutdown, admitted connections drain within their deadline.
pub async fn serve(
    db: Connection,
    listener: TcpListener,
    single: bool,
    redirect: Arc<str>,
    stop: impl Future<Output = ()>,
) -> io::Result<()> {
    serve_with_reader(db, listener, single, redirect, None, stop).await
}

/// Serves the normal API and an optional verified reader package on one listener.
///
/// The public assets bypass database admission and authentication. API requests
/// retain their existing admission policy and response handling. The same
/// transport connection and deadline limits apply to both.
///
/// # Errors
/// Returns listener errors. On shutdown, admitted connections drain within their deadline.
pub async fn serve_with_reader(
    db: Connection,
    listener: TcpListener,
    single: bool,
    redirect: Arc<str>,
    reader: Option<ReaderAssets>,
    stop: impl Future<Output = ()>,
) -> io::Result<()> {
    let db = Arc::new(Mutex::new(db));
    let reader = reader.map(Arc::new);
    run_connections(
        || async {
            let (socket, address) = listener.accept().await?;
            let db = Arc::clone(&db);
            let redirect = Arc::clone(&redirect);
            let reader = reader.clone();
            Ok(async move {
                let service = service_fn(move |request| {
                    let asset = reader.as_ref().and_then(|reader| reader.response(&request));
                    let result = dispatch(
                        Arc::clone(&db),
                        request,
                        address.ip().to_string(),
                        single,
                        Arc::clone(&redirect),
                    );
                    async move {
                        if let Some(asset) = asset {
                            return Ok::<_, Infallible>(asset);
                        }
                        Ok::<_, Infallible>(response(result.await.unwrap_or_else(Failure::reply)))
                    }
                });
                let mut builder = http1::Builder::new();
                builder
                    .keep_alive(false)
                    .half_close(true)
                    .title_case_headers(true);
                let _ = builder
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            })
        },
        stop,
    )
    .await
}

async fn run_connections<F, W>(
    mut accept: impl FnMut() -> F,
    stop: impl Future<Output = ()>,
) -> io::Result<()>
where
    F: Future<Output = io::Result<W>>,
    W: Future<Output = ()> + Send + 'static,
{
    let mut connections = JoinSet::new();
    tokio::pin!(stop);
    loop {
        tokio::select! {
            biased;
            ()=&mut stop=>break,
            _=connections.join_next(),if !connections.is_empty()=>{},
            result=accept(),if connections.len()<CONNECTIONS=>{
                connections.spawn(within_deadline(result?));
            }
        }
    }
    while connections.join_next().await.is_some() {}
    Ok(())
}

async fn within_deadline(work: impl Future) {
    let _ = timeout(DEADLINE, work).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_envelope_does_not_raise_other_metadata_limits() {
        for path in ["/v1/captures", "/v2/captures"] {
            assert_eq!(body_limit(path), 4 * 1024 * 1024);
            assert_eq!(body_limit(&format!("{path}/other")), METADATA_BYTES);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn waiting_for_io_has_an_absolute_deadline() {
        let start = tokio::time::Instant::now();
        let waiting = tokio::spawn(within_deadline(std::future::pending::<()>()));
        let completed = tokio::spawn(within_deadline(std::future::ready(())));
        assert!(completed.await.is_ok());
        assert!(!waiting.is_finished());
        tokio::time::advance(DEADLINE).await;
        assert!(waiting.await.is_ok());
        assert_eq!(start.elapsed(), DEADLINE);
    }
    #[tokio::test(start_paused = true)]
    async fn occupied_transport_slots_allow_independent_progress() -> io::Result<()> {
        let (began, mut started) = tokio::sync::mpsc::unbounded_channel();
        let permits = Arc::new(tokio::sync::Semaphore::new(0));
        let consume = Arc::clone(&permits);
        let (finish, finished) = tokio::sync::oneshot::channel();
        let runner = tokio::spawn(async move {
            run_connections(
                move || {
                    let began = began.clone();
                    let consume = Arc::clone(&consume);
                    std::future::ready(Ok(async move {
                        let _ = began.send(());
                        if let Ok(permit) = consume.acquire().await {
                            permit.forget();
                        }
                    }))
                },
                async {
                    let _ = finished.await;
                },
            )
            .await
        });
        for _ in 0..CONNECTIONS {
            assert_eq!(started.recv().await, Some(()));
        }
        assert!(started.try_recv().is_err());
        permits.add_permits(1);
        assert_eq!(started.recv().await, Some(()));
        let _ = finish.send(());
        tokio::time::advance(DEADLINE).await;
        runner.await.map_err(io::Error::other)?
    }
}
