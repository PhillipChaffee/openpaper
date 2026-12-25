use super::*;
use std::{
    error::Error,
    io::{BufRead, BufReader, Write},
    net::{Ipv4Addr, Ipv6Addr, TcpListener},
};
type ResultTest<T> = Result<T, Box<dyn Error>>;
#[test]
fn controlled_socket_returns_curl_peer_headers_and_bounded_body() -> ResultTest<()> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let physical = listener.local_addr()?;
    let url = Url::parse(&format!("http://fixture.test:{}/text", physical.port()))?;
    let server = std::thread::spawn(move || -> std::io::Result<()> {
        for attempt in 0..3 {
            let (mut client, _) = listener.accept()?;
            let mut headers = String::new();
            let mut reader = BufReader::new(client.try_clone()?);
            while !headers.ends_with("\r\n\r\n") {
                if reader.read_line(&mut headers)? == 0 {
                    break;
                }
            }
            assert!(!headers.contains("Authorization:"));
            assert!(!headers.contains("Cookie:"));
            if attempt == 2 {
                client.write_all(b"invalid response")?;
                continue;
            }
            client.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 4\r\nConnection: close\r\n\r\nread")?;
        }
        Ok(())
    });
    let reply = retrieve(physical.ip(), &url, Duration::from_secs(2), 1024)?;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.peer, physical.ip());
    assert!(reply.authenticated_host.is_none());
    assert_eq!(reply.body, b"read");
    assert!(reply.header_bytes > 0);
    assert!(retrieve(physical.ip(), &url, Duration::from_secs(2), 8).is_err());
    assert!(retrieve(physical.ip(), &url, Duration::from_secs(2), 1024).is_err());
    server.join().map_err(|_| "server")??;
    Ok(())
}

#[test]
fn system_resolution_and_metadata_fail_closed() -> ResultTest<()> {
    let timeout = Duration::from_secs(2);
    for raw in ["http://127.0.0.1", "http://[::1]", "http://localhost"] {
        let url = NetworkRef::parse(raw).ok_or("reference")?;
        assert!(!Curl.resolve(&url, timeout)?.is_empty());
    }
    let url = Url::parse("https://fixture.test")?;
    let command = command(IpAddr::V6(Ipv6Addr::LOCALHOST), &url, timeout, 10)?;
    assert!(command.get_args().any(|arg| arg == "::[::1]:443"));
    let parsed=parse(br#"{"size_header":0,"remote_ip":"127.0.0.1","response_code":200,"ssl_verify_result":0,"redirect_url":"/new"} {"content-encoding":["gzip"]}"#,&url,Vec::new())?;
    assert_eq!(parsed.encoding, "gzip");
    assert_eq!(parsed.authenticated_host.as_deref(), Some("fixture.test"));
    for bad in [
        "",
        "{}",
        "{} {}",
        "invalid {}",
        r#"{"size_header":5} {}"#,
        r#"{"size_header":0} {}"#,
        r#"{"size_header":0,"remote_ip":"127.0.0.1"} {}"#,
        "{} invalid",
        "invalid",
        r#"{"size_header":0,"remote_ip":"invalid"} {}"#,
        r#"{"size_header":0,"remote_ip":"127.0.0.1","response_code":90000} {}"#,
        r#"{"size_header":0,"remote_ip":"127.0.0.1","response_code":200} {"content-encoding":["gzip","gzip"]}"#,
    ] {
        assert!(parse(bad.as_bytes(), &url, Vec::new()).is_err());
    }
    let peer: IpAddr = "93.184.216.34".parse()?;
    let reference = NetworkRef::parse("https://fixture.test").ok_or("reference")?;
    let pin = openpaper_content::pin_destination(&reference, &[peer]).ok_or("pin")?;
    assert!(Curl.request(&pin, timeout, 0).is_err());
    Ok(())
}
