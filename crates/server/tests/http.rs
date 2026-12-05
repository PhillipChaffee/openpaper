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
    let server = tiny_http::Server::http(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let port = server
        .server_addr()
        .to_ip()
        .ok_or("not a TCP address")?
        .port();
    let worker = thread::spawn(move || -> Result<(), Box<dyn Error + Send + Sync>> {
        let mut db = rusqlite::Connection::open_in_memory()?;
        openpaper_server::initialize(&db)?;
        openpaper_server::http::serve(&mut db, server.incoming_requests().take(7), true, "")
    });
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
    worker
        .join()
        .map_err(|_| "server thread failed")?
        .map_err(|e| e.to_string())?;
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
    let server = tiny_http::Server::http(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let port = server
        .server_addr()
        .to_ip()
        .ok_or("missing TCP address")?
        .port();
    let worker = thread::spawn(move || -> Result<(), Box<dyn Error + Send + Sync>> {
        let mut db = rusqlite::Connection::open_in_memory()?;
        openpaper_server::initialize(&db)?;
        openpaper_server::http::serve(&mut db, server.incoming_requests().take(2), true, "")?;
        db.execute("UPDATE limits SET count=120", [])?;
        openpaper_server::http::serve(&mut db, server.incoming_requests().take(1), true, "")
    });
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
    worker
        .join()
        .map_err(|_| "server thread failed")?
        .map_err(|e| e.to_string())?;
    Ok(())
}
