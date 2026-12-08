//! HTTP framing and secure web-session behavior over loopback.
use std::{
    error::Error,
    io::{Read as _, Write as _},
    net::{Shutdown, TcpStream},
    thread,
    time::Duration,
};
fn send(port: u16, method: &str, path: &str, headers: &str, body: &str) -> std::io::Result<String> {
    let mut socket = TcpStream::connect(("127.0.0.1", port))?;
    socket.set_read_timeout(Some(Duration::from_secs(8)))?;
    write!(
        socket,
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",
        body.len()
    )?;
    socket.shutdown(Shutdown::Write)?;
    let mut response = String::new();
    socket.read_to_string(&mut response)?;
    Ok(response)
}
#[test]
fn session_cookie_headers_and_input_boundaries() -> Result<(), Box<dyn Error>> {
    let server = Running::start(0)?;
    let port = server.port;
    let sample = r#"{"username":"synthetic-http","password":"synthetic passphrase"}"#;
    let content = "Content-Type: application/json\r\n";
    assert!(send(port, "POST", "/v1/register", "", sample)?.starts_with("HTTP/1.1 415"));
    assert!(send(port, "POST", "/v1/register", content, "?")?.starts_with("HTTP/1.1 400"));
    assert!(send(port, "POST", "/v1/register", content, sample)?.starts_with("HTTP/1.1 200"));
    let reply = send(port, "POST", "/v1/login", content, sample)?;
    let header = reply
        .lines()
        .find(|l| l.starts_with("Set-Cookie: "))
        .ok_or("cookie absent")?;
    assert!(header.contains("Secure; HttpOnly; SameSite=Strict"));
    let session = header
        .strip_prefix("Set-Cookie: ")
        .and_then(|v| v.split(';').next())
        .ok_or("cookie absent")?;
    let body: serde_json::Value =
        serde_json::from_str(reply.split_once("\r\n\r\n").ok_or("body absent")?.1)?;
    let csrf = body["csrf"].as_str().ok_or("csrf absent")?;
    assert!(send(port, "GET", "/v1/session", "", "")?.starts_with("HTTP/1.1 401"));
    let info = send(
        port,
        "GET",
        "/v1/session",
        &format!("Cookie: {session}\r\n"),
        "",
    )?;
    let identity: serde_json::Value =
        serde_json::from_str(info.split_once("\r\n\r\n").ok_or("identity absent")?.1)?;
    assert_eq!(identity["device"], body["device"]);
    assert!(
        identity["account"]
            .as_str()
            .is_some_and(|id| id.starts_with("account:"))
    );
    assert!(
        send(
            port,
            "POST",
            "/v1/logout",
            &format!("Cookie: {session}\r\n"),
            ""
        )?
        .starts_with("HTTP/1.1 403")
    );
    assert!(
        send(
            port,
            "GET",
            "/v1/capabilities",
            &format!("Cookie: {session}\r\n"),
            ""
        )?
        .starts_with("HTTP/1.1 200")
    );
    assert!(
        send(
            port,
            "POST",
            "/v1/logout",
            &format!("Cookie: {session}\r\nAuthorization: Bearer synthetic\r\n"),
            ""
        )?
        .starts_with("HTTP/1.1 400")
    );
    let result = send(
        port,
        "POST",
        "/v1/logout",
        &format!("Cookie: {session}\r\nX-CSRF-Token: {csrf}\r\n"),
        "",
    )?;
    assert!(result.starts_with("HTTP/1.1 200"));
    assert!(result.contains("Max-Age=0"));
    server.stop()?;
    Ok(())
}

#[test]
fn process_rejects_bad_configuration_and_occupied_listener() -> Result<(), Box<dyn Error>> {
    let tmp = tempfile::tempdir()?;
    let occupied = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    let port = occupied.local_addr()?.port();
    for (mode, port) in [
        ("single", port.to_string()),
        ("multi", port.to_string()),
        ("invalid", port.to_string()),
        ("single", "bad port".into()),
    ] {
        let result = std::process::Command::new(env!("CARGO_BIN_EXE_openpaper-server"))
            .env("OPENPAPER_DATABASE", tmp.path().join("service.db"))
            .env("OPENPAPER_PORT", port)
            .env("OPENPAPER_MODE", mode)
            .output()?;
        assert!(!result.status.success());
        assert!(result.stdout.is_empty());
    }
    Ok(())
}

#[test]
fn rejected_http_requests_receive_bounded_redacted_responses() -> Result<(), Box<dyn Error>> {
    let server = Running::start(118)?;
    let port = server.port;
    let big = "x".repeat(256 * 1024 + 1);
    assert!(
        send(
            port,
            "PUT",
            "/v1/items/a",
            "Content-Type: application/json\r\n",
            &big
        )?
        .starts_with("HTTP/1.1 413")
    );
    let duplicate = "Openpaper-Version: 1\r\nOpenpaper-Version: 2\r\n";
    assert!(send(port, "GET", "/v1/capabilities", duplicate, "")?.starts_with("HTTP/1.1 426"));
    let result = send(
        port,
        "GET",
        "/v1/capabilities",
        "Authorization: Bearer synthetic-private-value\r\n",
        "",
    )?;
    assert!(result.starts_with("HTTP/1.1 429"));
    assert!(result.contains("Retry-After: 60"));
    assert!(!result.contains("synthetic-private-value"));
    server.stop()?;
    Ok(())
}

struct Running {
    port: u16,
    stop: tokio::sync::oneshot::Sender<()>,
    worker: thread::JoinHandle<Result<(), Box<dyn Error + Send + Sync>>>,
}
impl Running {
    fn start(budget: i64) -> Result<Self, Box<dyn Error>> {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let worker = thread::spawn(move || {
            let db = rusqlite::Connection::open_in_memory()?;
            openpaper_server::initialize(&db)?;
            db.execute(
                "INSERT INTO limits VALUES ('all:127.0.0.1',?1,unixepoch()+600)",
                [budget],
            )?;
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?;
            rt.block_on(async {
                let listener = tokio::net::TcpListener::from_std(listener)?;
                openpaper_server::http::serve(db, listener, true, "".into(), async {
                    let _ = stopped.await;
                })
                .await
            })?;
            Ok(())
        });
        Ok(Self { port, stop, worker })
    }
    fn stop(self) -> Result<(), Box<dyn Error>> {
        let _ = self.stop.send(());
        self.worker
            .join()
            .map_err(|_| "server worker failed")?
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[test]
fn mutation_retries_bind_original_http_bytes() -> Result<(), Box<dyn Error>> {
    let server = Running::start(0)?;
    let port = server.port;
    let account = r#"{"username":"mutation-http","password":"synthetic passphrase"}"#;
    let content = "Content-Type: application/json\r\n";
    let payload = |reply: &str| -> Result<serde_json::Value, Box<dyn Error>> {
        Ok(serde_json::from_str(
            reply.split_once("\r\n\r\n").ok_or("body absent")?.1,
        )?)
    };
    let registered = payload(&send(port, "POST", "/v1/register", content, account)?)?;
    let login = send(port, "POST", "/v1/login", content, account)?;
    let session = login
        .lines()
        .find_map(|line| line.strip_prefix("Set-Cookie: "))
        .and_then(|cookie| cookie.split(';').next())
        .ok_or("cookie absent")?;
    let login = payload(&login)?;
    let headers = format!(
        "{content}Cookie: {session}\r\nX-CSRF-Token: {}\r\n",
        login["csrf"].as_str().ok_or("csrf absent")?
    );
    let caps = payload(&send(port, "GET", "/v1/capabilities", &headers, "")?)?;
    let encoded = include_str!("../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find(|line| line.contains("\"Mutation\""))
        .ok_or("mutation absent")?;
    let mut frame: serde_json::Value = serde_json::from_str(encoded)?;
    let identity = &mut frame["payload"]["Mutation"]["identity"];
    identity["destination"] = serde_json::json!({"server":caps["server"],"account":registered["owner"],"library":caps["library"]});
    identity["epoch"] = caps["epoch"].clone();
    identity["device"] = login["device"].clone();
    let authored = serde_json::to_string_pretty(&frame)?;
    let first = payload(&send(port, "POST", "/v1/mutations", &headers, &authored)?)?;
    assert_eq!(first["result"], "Accepted");
    assert_eq!(
        payload(&send(port, "POST", "/v1/mutations", &headers, &authored)?)?,
        first
    );
    let changed = payload(&send(
        port,
        "POST",
        "/v1/mutations",
        &headers,
        &frame.to_string(),
    )?)?;
    assert_eq!(changed["error"], "changed_payload");
    server.stop()?;
    Ok(())
}

#[test]
fn service_startup_only_persists_a_valid_replica_lease_interval() -> Result<(), Box<dyn Error>> {
    // An occupied listener lets the real entry point finish after validating its configuration.
    let directory = tempfile::tempdir()?;
    let database = directory.path().join("service.db");
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port().to_string();
    let run = |value: &std::ffi::OsStr| {
        std::process::Command::new(env!("CARGO_BIN_EXE_openpaper-server"))
            .env("OPENPAPER_DATABASE", &database)
            .env("OPENPAPER_PORT", &port)
            .env("OPENPAPER_MODE", "multi")
            .env("OPENPAPER_DEVICE_LEASE_SECONDS", value)
            .output()
    };
    let occupied = run("17".as_ref())?;
    assert!(!occupied.status.success());
    let db = rusqlite::Connection::open(&database)?;
    let seconds = || {
        db.query_row(
            "SELECT seconds FROM sync_lease_policy WHERE singleton=1",
            [],
            |r| r.get::<_, u32>(0),
        )
    };
    assert_eq!(seconds()?, 17);
    for invalid in ["0", "-1", "4294967296", "tomorrow"] {
        let rejected = run(invalid.as_ref())?;
        assert!(!rejected.status.success());
        assert_ne!(rejected.stderr, occupied.stderr);
        assert_eq!(seconds()?, 17);
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt as _;
        let rejected = run(std::ffi::OsStr::from_bytes(&[0xff]))?;
        assert!(!rejected.status.success());
        assert!(
            String::from_utf8(rejected.stderr)?.contains("invalid OPENPAPER_DEVICE_LEASE_SECONDS")
        );
        assert_eq!(seconds()?, 17);
    }
    db.execute_batch("CREATE TRIGGER stop_policy BEFORE UPDATE ON sync_lease_policy BEGIN SELECT RAISE(ABORT,'lease policy unavailable'); END")?;
    let rejected = run("29".as_ref())?;
    assert!(!rejected.status.success());
    assert!(String::from_utf8(rejected.stderr)?.contains("lease policy unavailable"));
    assert_eq!(seconds()?, 17);
    Ok(())
}
