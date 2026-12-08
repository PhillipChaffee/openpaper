//! Checksummed, size-limited local records, independent of the network protocol.
use std::io::{self, Write};

use serde::{Serialize, de::DeserializeOwned};

use crate::policy::ContractError;
use sha2::{Digest, Sha256};

const HEADER: usize = 68;
pub(super) const LIBRARY: [u8; 4] = *b"OPL1";
pub(super) const RECEIPT: [u8; 4] = *b"OPR1";
pub(super) const LIBRARY_LIMIT: usize = 64 << 20;
pub(super) const RECEIPT_LIMIT: usize = 3 << 20;

struct LimitedBytes {
    bytes: Vec<u8>,
    limit: usize,
}

impl Write for LimitedBytes {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() > self.limit - self.bytes.len() {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        self.bytes.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn checksum(kind: [u8; 4], body: &[u8]) -> String {
    let digest = Sha256::new()
        .chain_update(kind)
        .chain_update(body)
        .finalize();
    crate::ids::BlobId::from_digest(digest.into()).to_string()
}

pub(super) fn encode<T: Serialize>(
    kind: [u8; 4],
    value: &T,
    limit: usize,
) -> Result<Vec<u8>, ContractError> {
    let mut out = LimitedBytes {
        bytes: vec![0; HEADER],
        limit,
    };
    serde_json::to_writer(&mut out, value).map_err(|_| ContractError::TooLarge)?;
    let digest = checksum(kind, &out.bytes[HEADER..]);
    out.bytes[..4].copy_from_slice(&kind);
    out.bytes[4..HEADER].copy_from_slice(digest.as_bytes());
    Ok(out.bytes)
}

pub(super) fn decode<T: DeserializeOwned>(
    kind: [u8; 4],
    bytes: &[u8],
    limit: usize,
) -> Result<T, ContractError> {
    if bytes.len() > limit {
        return Err(ContractError::TooLarge);
    }
    let (header, payload) = bytes
        .split_at_checked(HEADER)
        .ok_or(ContractError::InvalidPayload)?;
    if header[..4] != kind {
        return Err(ContractError::InvalidPayload);
    }
    if header[4..] != *checksum(kind, payload).as_bytes() {
        return Err(ContractError::ChangedPayload);
    }
    serde_json::from_slice(payload).map_err(|_| ContractError::InvalidPayload)
}

#[cfg(test)]
mod tests {
    use super::{ContractError, HEADER, LIBRARY, encode};

    #[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
    #[cfg_attr(not(target_arch = "wasm32"), test)]
    fn refuses_partial_writes_at_the_exact_encoding_boundary() {
        assert_eq!(
            encode(LIBRARY, &true, HEADER + 3),
            Err(ContractError::TooLarge)
        );
        assert!(encode(LIBRARY, &true, HEADER + 4).is_ok());
    }
}
