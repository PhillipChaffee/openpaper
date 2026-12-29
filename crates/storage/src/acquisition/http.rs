//! System resolver and an isolated curl process for a single pinned HTTP hop.
use super::{
    NetworkRef, PinnedDestination, Response, StoreError, Transport, bounded_read, invalid, large,
    rejected,
};
use std::{
    io::Seek,
    net::{IpAddr, ToSocketAddrs},
    process::{Command, Stdio},
    sync::{OnceLock, mpsc},
    time::Duration,
};
use url::{Host, Url};

pub(super) struct Curl;
type Lookup = (String, mpsc::SyncSender<std::io::Result<Vec<IpAddr>>>);
static RESOLVER: OnceLock<mpsc::SyncSender<Lookup>> = OnceLock::new();

fn resolve_host(host: &str, timeout: Duration) -> Result<Vec<IpAddr>, StoreError> {
    // One worker and one queue slot keep timed-out system lookups bounded.
    let resolver = RESOLVER.get_or_init(|| {
        let (send, receive) = mpsc::sync_channel::<Lookup>(1);
        std::thread::spawn(move || {
            while let Ok((host, reply)) = receive.recv() {
                let answer = (host.as_str(), 0)
                    .to_socket_addrs()
                    .map(|addresses| addresses.map(|addr| addr.ip()).collect());
                let _ = reply.send(answer);
            }
        });
        send
    });
    let (send, receive) = mpsc::sync_channel(1);
    resolver
        .try_send((host.to_owned(), send))
        .map_err(|_| StoreError::Worker)?;
    Ok(receive
        .recv_timeout(timeout)
        .map_err(|_| StoreError::Worker)??)
}

#[cfg(windows)]
const CURL: &str = r"C:\Windows\System32\curl.exe";
#[cfg(not(windows))]
const CURL: &str = "/usr/bin/curl";

fn command(
    address: IpAddr,
    url: &Url,
    timeout: Duration,
    wire: u64,
) -> Result<Command, StoreError> {
    let port = url.port_or_known_default().ok_or_else(invalid)?;
    let address = match address {
        IpAddr::V4(ip) => ip.to_string(),
        IpAddr::V6(ip) => format!("[{ip}]"),
    };
    let mut command = Command::new(CURL);
    command.env_clear().args([
        "--disable",
        "--silent",
        "--globoff",
        "--include",
        "--http1.1",
        "--noproxy",
        "*",
        "--no-netrc",
        "--disallow-username-in-url",
        "--proto",
        "=http,https",
        "--max-redirs",
        "0",
        "--header",
        "Accept-Encoding: identity",
        "--connect-to",
        &format!("::{address}:{port}"),
        "--max-filesize",
        &wire.to_string(),
        "--max-time",
        &format!("{:.3}", timeout.max(Duration::from_millis(1)).as_secs_f64()),
        "--write-out",
        "%{stderr}%{json}\n%{header_json}",
        "--url",
        url.as_str(),
    ]);
    Ok(command)
}

impl Transport for Curl {
    fn resolve(
        &mut self,
        reference: &NetworkRef,
        timeout: Duration,
    ) -> Result<Vec<IpAddr>, StoreError> {
        let url = Url::parse(reference.as_str()).map_err(rejected)?;
        match url.host().ok_or_else(invalid)? {
            Host::Ipv4(ip) => Ok(vec![IpAddr::V4(ip)]),
            Host::Ipv6(ip) => Ok(vec![IpAddr::V6(ip)]),
            Host::Domain(host) => resolve_host(host, timeout),
        }
    }

    fn request(
        &mut self,
        target: &PinnedDestination,
        timeout: Duration,
        wire: u64,
    ) -> Result<Response, StoreError> {
        if wire == 0 {
            return Err(large());
        }
        let url = Url::parse(target.reference().as_str()).map_err(rejected)?;
        retrieve(target.address(), &url, timeout, wire)
    }
}

fn retrieve(
    address: IpAddr,
    url: &Url,
    timeout: Duration,
    wire: u64,
) -> Result<Response, StoreError> {
    let work = tempfile::tempdir()?;
    let mut metadata = tempfile::tempfile_in(work.path())?;
    let mut child = command(address, url, timeout, wire)?
        .current_dir(work.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(metadata.try_clone()?)
        .spawn()?;
    let body = bounded_read(child.stdout.take().ok_or(StoreError::Worker)?, wire);
    if body.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    let body = body?;
    if !status.success() {
        return Err(invalid());
    }
    metadata.rewind()?;
    let records = bounded_read(metadata, 512 * 1024)?;
    parse(&records, url, body)
}

fn parse(records: &[u8], url: &Url, mut body: Vec<u8>) -> Result<Response, StoreError> {
    let mut values = serde_json::Deserializer::from_slice(records).into_iter::<serde_json::Value>();
    let info = values.next().ok_or_else(invalid)??;
    let headers = values.next().ok_or_else(invalid)??;
    let header_bytes = info["size_header"].as_u64().ok_or_else(invalid)?;
    let header_length = usize::try_from(header_bytes).map_err(rejected)?;
    if header_length > body.len() {
        return Err(invalid());
    }
    body.drain(..header_length);
    let peer = info["remote_ip"]
        .as_str()
        .ok_or_else(invalid)?
        .parse()
        .map_err(rejected)?;
    let status =
        u16::try_from(info["response_code"].as_u64().ok_or_else(invalid)?).map_err(rejected)?;
    let authenticated_host =
        if url.scheme() == "https" && info["ssl_verify_result"].as_i64() == Some(0) {
            url.host_str().map(str::to_owned)
        } else {
            None
        };
    let encodings = headers["content-encoding"].as_array();
    if encodings.is_some_and(|values| values.len() != 1) {
        return Err(invalid());
    }
    let encoding = encodings
        .and_then(|values| values[0].as_str())
        .unwrap_or("")
        .to_owned();
    Ok(Response {
        status,
        header_bytes,
        peer,
        authenticated_host,
        location: info["redirect_url"]
            .as_str()
            .filter(|url| !url.is_empty())
            .map(str::to_owned),
        mime: info["content_type"]
            .as_str()
            .unwrap_or("application/octet-stream")
            .to_owned(),
        encoding,
        body,
    })
}

#[cfg(test)]
mod tests;
