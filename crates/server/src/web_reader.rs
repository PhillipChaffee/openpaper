//! Immutable public reader assets loaded from an operator-supplied package.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use http_body_util::Full;
use hyper::{
    Method, Request, Response,
    body::{Body, Bytes},
    header::{CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS},
};
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read},
    path::Path,
};

const INVENTORY: &str = "reader-assets.json";
const MAX_INVENTORY_BYTES: usize = 64 * 1024;
const MAX_ASSETS: usize = 256;
const MAX_ASSET_BYTES: usize = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_NAME_BYTES: usize = 128;

struct Asset {
    content_type: &'static str,
    body: Bytes,
}

/// Public files of a built web reader, verified and retained in memory.
pub struct ReaderAssets {
    files: HashMap<String, Asset>,
}

impl std::fmt::Debug for ReaderAssets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReaderAssets")
            .field("count", &self.files.len())
            .finish_non_exhaustive()
    }
}

impl ReaderAssets {
    /// Loads the explicit package inventory, verifying each file's SHA-256 digest.
    ///
    /// The operator must supply a trusted directory that is stable during loading.
    /// Only inventoried flat, regular files with supported public asset types are
    /// read. Both `index.html` and `sw.js` are required. The inventory is limited
    /// to 64 KiB and 256 files, with a 16 MiB per-file and 32 MiB total limit.
    ///
    /// # Errors
    /// Returns an I/O error if any required file cannot be read, the inventory
    /// is invalid, a listed file's digest differs, or a limit is exceeded.
    pub fn load(root: &Path) -> io::Result<Self> {
        if !fs::symlink_metadata(root)?.is_dir() {
            return Err(invalid_package());
        }
        let inventory = read_bounded(&root.join(INVENTORY), MAX_INVENTORY_BYTES)?;
        let entries: Value = serde_json::from_slice(&inventory).map_err(|_| invalid_package())?;
        let entries = entries
            .as_array()
            .filter(|entries| entries.len() <= MAX_ASSETS)
            .ok_or_else(invalid_package)?;
        let mut files = HashMap::new();
        let mut total = 0;
        for entry in entries {
            let entry = entry
                .as_object()
                .filter(|entry| entry.len() == 2)
                .ok_or_else(invalid_package)?;
            let name = entry
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(invalid_package)?;
            let integrity = entry
                .get("integrity")
                .and_then(Value::as_str)
                .ok_or_else(invalid_package)?;
            let content_type = content_type(name).ok_or_else(invalid_package)?;
            if files.contains_key(name) {
                return Err(invalid_package());
            }
            let limit = MAX_ASSET_BYTES.min(MAX_TOTAL_BYTES - total);
            let body = read_bounded(&root.join(name), limit)?;
            if format!("sha256-{}", STANDARD.encode(Sha256::digest(&body))) != integrity {
                return Err(invalid_package());
            }
            total += body.len();
            files.insert(
                name.to_owned(),
                Asset {
                    content_type,
                    body: Bytes::from(body),
                },
            );
        }
        if !files.contains_key("index.html") || !files.contains_key("sw.js") {
            return Err(invalid_package());
        }
        Ok(Self { files })
    }

    pub(crate) fn response<B: Body>(&self, request: &Request<B>) -> Option<Response<Full<Bytes>>> {
        if !matches!(*request.method(), Method::GET | Method::HEAD)
            || request.uri().scheme().is_some()
            || request.uri().authority().is_some()
            || request.body().size_hint().exact() != Some(0)
        {
            return None;
        }
        let name = match request.uri().path() {
            "/" => "index.html",
            path => path.strip_prefix('/')?,
        };
        let asset = self.files.get(name)?;
        let body = if request.method() == Method::HEAD {
            Bytes::new()
        } else {
            asset.body.clone()
        };
        Response::builder()
            .header(CONTENT_TYPE, asset.content_type)
            .header(CONTENT_LENGTH, asset.body.len())
            .header(CACHE_CONTROL, "no-cache")
            .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Full::new(body))
            .ok()
    }
}

fn content_type(name: &str) -> Option<&'static str> {
    if name.len() > MAX_NAME_BYTES {
        return None;
    }
    let (stem, extension) = name.split_once('.')?;
    if stem.is_empty()
        || !stem.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
    {
        return None;
    }
    Some(match extension {
        "html" if name == "index.html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "wasm" => "application/wasm",
        "woff2" if matches!(name, "dm-sans.woff2" | "newsreader.woff2") => "font/woff2",
        "txt" if name == "reader-dependencies.txt" => "text/plain; charset=utf-8",
        "webmanifest" => "application/manifest+json",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

fn invalid_package() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid web reader package")
}

fn read_bounded(path: &Path, limit: usize) -> io::Result<Vec<u8>> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_file() || metadata.len() > limit as u64 {
        return Err(invalid_package());
    }
    let mut bytes = Vec::new();
    let file = File::open(path)?;
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(invalid_package());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests;
