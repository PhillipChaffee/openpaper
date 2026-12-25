//! Shared storage test values, independent image corruption and network fixtures.
use openpaper_core::{
    ids::{InvalidId, PayloadHash},
    wire::{ChangeBatchV1, MutationIdentity, ReplicaBinding, WireMessage, WirePayload},
};
use serde_json::Value;
use std::{error::Error, str::FromStr};

pub(super) type TestResult<T = ()> = Result<T, Box<dyn Error>>;

pub(super) fn id<T: FromStr<Err = InvalidId>>(scope: &str, n: u32) -> Result<T, InvalidId> {
    format!("{scope}:550e8400-e29b-41d4-a716-{n:012x}").parse()
}

pub(super) fn mutation() -> TestResult<MutationIdentity> {
    for raw in include_str!("../fixtures/wire/valid.ndjson").lines() {
        if let WirePayload::Mutation(m) = WireMessage::decode(raw.as_bytes())?.payload {
            return Ok(m.identity.clone());
        }
    }
    Err("missing mutation fixture".into())
}

pub(super) fn binding(identity: &MutationIdentity) -> TestResult<ReplicaBinding> {
    Ok(ReplicaBinding {
        local: id("library", 1)?,
        remote: identity.destination.clone(),
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    })
}

pub(super) fn batch() -> TestResult<Value> {
    for raw in include_str!("../fixtures/wire/valid.ndjson").lines() {
        if let WirePayload::Changes(batch) = WireMessage::decode(raw.as_bytes())?.payload {
            return Ok(serde_json::to_value(batch)?);
        }
    }
    Err("missing change fixture".into())
}

pub(super) fn page(raw: &Value) -> TestResult<ChangeBatchV1> {
    Ok(serde_json::from_value(raw.clone())?)
}

pub(super) fn rewrite(image: &[u8], edit: impl FnOnce(&mut Value)) -> TestResult<Vec<u8>> {
    let mut value: Value = serde_json::from_slice(&image[68..])?;
    edit(&mut value);
    let payload = serde_json::to_vec(&value)?;
    let mut output = image[..4].to_vec();
    output.extend_from_slice(
        PayloadHash::of(&[&image[..4], &payload].concat())
            .to_string()
            .as_bytes(),
    );
    output.extend(payload);
    Ok(output)
}
