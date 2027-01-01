//! Response framing for loopback HTTP fixtures.
use std::io::{self, BufReader, Read as _};

use super::read_response;

struct Reset;
impl io::Read for Reset {
    fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
        Err(io::ErrorKind::ConnectionReset.into())
    }
}

#[test]
fn complete_multibyte_reply_does_not_require_peer_eof() -> io::Result<()> {
    for response in [
        "HTTP/1.1 200 OK\r\ncontent-length: 7\r\n\r\n雪😀",
        "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n",
    ] {
        let reader = BufReader::new(response.as_bytes().chain(Reset));
        assert_eq!(read_response(reader, "GET")?, response);
    }
    Ok(())
}

#[test]
fn incomplete_or_ambiguous_reply_framing_fails() {
    for (response, kind) in [
        ("HTTP/1.1 200 OK\r\n", io::ErrorKind::UnexpectedEof),
        ("HTTP/1.1 200 OK\r\n\r\n", io::ErrorKind::InvalidData),
        (
            "HTTP/1.1 200 OK\r\nContent-Length: x\r\n\r\n",
            io::ErrorKind::InvalidData,
        ),
        (
            "HTTP/1.1 200 OK\r\nContent-Length: +1\r\n\r\nx",
            io::ErrorKind::InvalidData,
        ),
        (
            "HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 1\r\n\r\nx",
            io::ErrorKind::InvalidData,
        ),
        (
            "HTTP/1.1 200 OK\r\nContent-Length: 1\r\ncontent-length: 2\r\n\r\nxy",
            io::ErrorKind::InvalidData,
        ),
        (
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nx",
            io::ErrorKind::UnexpectedEof,
        ),
    ] {
        assert_eq!(
            read_response(BufReader::new(response.as_bytes()), "GET").map_err(|error| error.kind()),
            Err(kind)
        );
    }
    let truncated = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nx";
    let reader = BufReader::new(truncated.as_slice().chain(Reset));
    assert_eq!(
        read_response(reader, "GET").map_err(|error| error.kind()),
        Err(io::ErrorKind::ConnectionReset)
    );
}

#[test]
fn excessive_or_transfer_encoded_reply_framing_fails() {
    for response in [
        "HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nxy",
        "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\nx",
        "HTTP/1.1 200 OK\r\nContent-Length: 1\r\ntransfer-encoding: chunked\r\n\r\nx",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
    ] {
        let reader = BufReader::new(response.as_bytes().chain(Reset));
        assert_eq!(
            read_response(reader, "GET").map_err(|error| error.kind()),
            Err(io::ErrorKind::InvalidData)
        );
    }
    let head = b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n";
    assert_eq!(
        read_response(BufReader::new(head.as_slice()), "HEAD").map_err(|error| error.kind()),
        Err(io::ErrorKind::InvalidData)
    );
}
