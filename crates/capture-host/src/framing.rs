//! Four-byte native-endian lengths, followed by an exact V1 JSON body.
use openpaper_core::wire::WireMessage;
use std::io::{self, Read, Write};

fn length(size: usize) -> io::Result<u32> {
    if !(1..=WireMessage::MAX_BYTES).contains(&size) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid native frame length",
        ));
    }
    u32::try_from(size).map_err(io::Error::other)
}

/// Reads one bounded frame. An empty stream ends the connection.
///
/// # Errors
/// Returns an error for invalid lengths, partial messages or a failed read.
pub fn read_frame(input: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0; 4];
    loop {
        match input.read(&mut header[..1]) {
            Ok(0) => return Ok(None),
            Ok(_) => break,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => {}
            Err(err) => return Err(err),
        }
    }
    input.read_exact(&mut header[1..])?;
    let size = u32::from_ne_bytes(header) as usize;
    length(size)?;
    let mut body = vec![0; size];
    input.read_exact(&mut body)?;
    Ok(Some(body))
}

/// Emits one bounded native message and flushes the connection.
///
/// # Errors
/// Rejects invalid lengths and propagates write and flush failures.
pub fn write_frame(output: &mut impl Write, body: &[u8]) -> io::Result<()> {
    output.write_all(&length(body.len())?.to_ne_bytes())?;
    output.write_all(body)?;
    output.flush()
}
