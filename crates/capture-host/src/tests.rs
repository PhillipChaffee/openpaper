//! Registration argument and response contracts shared by the stdio loop.
use super::{Browser, Registration, Reply, StoreError, response};
use openpaper_core::policy::ContractError;
use std::{error::Error, ffi::OsString};

#[test]
fn firefox_checks_manifest_argument_and_exact_addon_id() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let mut registration = Registration {
        browser: Browser::Firefox,
        manifest: directory.path().join("manifest.json"),
        store: directory.path().to_owned(),
        library: "library:550e8400-e29b-41d4-a716-446655440000".parse()?,
        caller: "capture@openpaper".to_owned(),
        database_id: [0, 0],
        store_id: [0; 16],
    };
    let manifest = registration.manifest.clone().into_os_string();
    let addon = OsString::from(&registration.caller);
    let args = [manifest.clone(), addon.clone()];
    assert!(registration.accepts(&args));
    assert!(!registration.accepts(std::slice::from_ref(&manifest)));
    assert!(!registration.accepts(&[addon.clone(), manifest.clone()]));
    assert!(!registration.accepts(&[manifest.clone(), OsString::from("other@openpaper")]));
    registration.caller.clear();
    assert!(!registration.accepts(&[manifest, OsString::new()]));
    registration.caller = "capture@openpaper".to_owned();
    registration.store = "relative-store".into();
    assert!(!registration.accepts(&args));
    registration.store = directory.path().to_owned();
    registration.manifest = "relative-manifest".into();
    assert!(!registration.accepts(&[registration.manifest.clone().into_os_string(), addon]));
    Ok(())
}

#[test]
fn replies_distinguish_retriable_storage_failures_from_request_errors() -> Result<(), Box<dyn Error>>
{
    for (result, expected) in [
        (Ok(Reply::Unknown), "unknown"),
        (Err(StoreError::Worker), "store-error"),
        (Err(StoreError::Bound), "wrong-destination"),
        (Err(StoreError::InvalidBlob), "invalid-request"),
        (
            Err(StoreError::Contract(ContractError::InvalidState)),
            "invalid-request",
        ),
    ] {
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&response(result)?)?,
            serde_json::json!({"version":"v1","status":expected})
        );
    }
    Ok(())
}
