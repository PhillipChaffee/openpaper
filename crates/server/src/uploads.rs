//! Bounded staged binary content stored as canonical base64.
use crate::{Failure, Result, field};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use std::fmt::Write as _;

pub(crate) const MAX_BYTES: usize = 16 * 1024 * 1024;
pub(crate) fn stage(body: &Value) -> Result<Value> {
    let encoded = body
        .get("data")
        .and_then(Value::as_str)
        .ok_or(Failure(400))?;
    let bytes = STANDARD.decode(encoded).map_err(|_| Failure(400))?;
    if bytes.len() > MAX_BYTES {
        return Err(Failure(413));
    }
    let checksum = Sha256::digest(&bytes);
    let expected = field(body, "sha256")?;
    let mut hex = String::with_capacity(64);
    for byte in checksum {
        write!(hex, "{byte:02x}").map_err(|_| Failure(500))?;
    }
    if hex != expected {
        return Err(Failure(422));
    }
    Ok(json!({"data":encoded,"sha256":hex,"bytes":bytes.len()}))
}
