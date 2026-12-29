//! Browser-launched native messaging host for a registered local P07 library.
use openpaper_capture_host::{framing, receiver};

use openpaper_core::{
    ids::LibraryId,
    policy::{ContractError, SchemaVersion},
    wire::{WireMessage, WirePayload},
};
use openpaper_storage::{Store, StoreError};
use receiver::{Receiver, Reply};
use serde::Deserialize;
use std::{
    ffi::OsString,
    fs::File,
    io::{self, Read},
    path::PathBuf,
    process::ExitCode,
};

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Browser {
    Chrome,
    Firefox,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    browser: Browser,
    caller: String,
    manifest: PathBuf,
    store: PathBuf,
    database_id: [u64; 2],
    store_id: [u8; 16],
    library: LibraryId,
}

impl Registration {
    fn load() -> io::Result<Self> {
        let config = std::env::current_exe()?.with_file_name("registration.json");
        let mut bytes = Vec::new();
        File::open(config)?.take(16_385).read_to_end(&mut bytes)?;
        if bytes.len() > 16_384 {
            return Err(io::Error::other("oversized registration"));
        }
        serde_json::from_slice(&bytes).map_err(io::Error::other)
    }
    #[cfg(unix)]
    fn verify_database(&self) -> io::Result<()> {
        use std::os::unix::fs::MetadataExt;
        let file = self.store.join("openpaper.sqlite").symlink_metadata()?;
        if !file.is_file() || self.database_id != [file.dev(), file.ino()] {
            return Err(io::Error::other("registered database changed"));
        }
        Ok(())
    }

    #[cfg(not(unix))]
    fn verify_database(&self) -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "unsupported registration platform",
        ))
    }

    fn accepts(&self, args: &[OsString]) -> bool {
        let caller = match (&self.browser, args) {
            (Browser::Chrome, [origin]) => origin.to_str(),
            (Browser::Firefox, [manifest, id]) if manifest == self.manifest.as_os_str() => {
                id.to_str()
            }
            _ => None,
        };
        self.store.is_absolute()
            && self.manifest.is_absolute()
            && !self.caller.is_empty()
            && caller == Some(&self.caller)
    }
}

fn response(result: Result<Reply, StoreError>) -> io::Result<Vec<u8>> {
    let status = match result {
        Ok(Reply::Committed(receipt)) => {
            return serde_json::to_vec(&WireMessage {
                version: SchemaVersion::V1,
                payload: WirePayload::Receipt(receipt),
            })
            .map_err(io::Error::other);
        }
        Ok(Reply::Pending) => "pending",
        Ok(Reply::Unknown) => "unknown",
        Err(StoreError::Contract(ContractError::ChangedPayload)) => "changed-payload",
        Err(StoreError::Contract(ContractError::ForeignLibrary) | StoreError::Bound) => {
            "wrong-destination"
        }
        Err(StoreError::Contract(_) | StoreError::InvalidBlob) => "invalid-request",
        Err(_) => "store-error",
    };
    serde_json::to_vec(&serde_json::json!({"version":"v1","status":status}))
        .map_err(io::Error::other)
}

fn run() -> io::Result<()> {
    let registration = Registration::load()?;
    if !registration.accepts(&std::env::args_os().skip(1).collect::<Vec<_>>()) {
        return Err(io::Error::other("unregistered caller"));
    }
    registration.verify_database()?;
    let store = Store::open_registered(&registration.store, registration.store_id)
        .map_err(io::Error::other)?;
    store
        .verify_registered_file(registration.database_id)
        .map_err(io::Error::other)?;
    let mut receiver = Receiver::new(&store, registration.library);
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    while let Some(body) = framing::read_frame(&mut input)? {
        registration.verify_database()?;
        store
            .verify_registered_file(registration.database_id)
            .map_err(io::Error::other)?;
        if store.identity().map_err(io::Error::other)? != registration.store_id {
            return Err(io::Error::other("registered store identity changed"));
        }
        framing::write_frame(&mut output, &response(receiver.receive(&body))?)?;
    }
    Ok(())
}

fn main() -> ExitCode {
    if run().is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests;
