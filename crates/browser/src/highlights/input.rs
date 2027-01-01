//! Exact JSON shape and immutable replica/article identity checks.
use super::{Checked, INVALID, SCOPE_LIMIT};
use crate::members;
use openpaper_core::{
    ids::{AnnotationId, BlobId, ItemId},
    wire::ReplicaBinding,
};
use serde_json::{Value, json};

pub(super) fn decode(raw: &str, limit: usize) -> Checked<Value> {
    if raw.len() > limit {
        return Err(INVALID);
    }
    serde_json::from_str(raw).map_err(|_| INVALID)
}

pub(super) fn exact(value: &Value, raw: &str, count: usize) -> Checked<()> {
    if value.as_object().is_none() || members(raw.as_bytes()) != count {
        return Err(INVALID);
    }
    Ok(())
}

pub(super) fn number(value: &Value) -> Checked<u32> {
    value
        .as_u64()
        .and_then(|number| u32::try_from(number).ok())
        .ok_or(INVALID)
}

pub(super) fn positive(value: &Value) -> Checked<u32> {
    let number = number(value)?;
    if number == 0 {
        return Err(INVALID);
    }
    Ok(number)
}

pub(super) fn annotation(value: &Value) -> Checked<AnnotationId> {
    value.as_str().ok_or(INVALID)?.parse().map_err(|_| INVALID)
}

pub(super) fn binding(raw: &str) -> Checked<ReplicaBinding> {
    let value = decode(raw, SCOPE_LIMIT)?;
    exact(&value, raw, 9)?;
    if !value["remote"].is_object() {
        return Err(INVALID);
    }
    serde_json::from_value(value).map_err(|_| INVALID)
}

pub(super) struct ArticleReference {
    pub(super) item: ItemId,
    pub(super) generation: u32,
    pub(super) digest: BlobId,
}

impl ArticleReference {
    pub(super) fn parse(raw: &str, text: &str) -> Checked<Self> {
        let reference = decode(raw, SCOPE_LIMIT)?;
        exact(&reference, raw, 3)?;
        let item = reference["item"]
            .as_str()
            .ok_or(INVALID)?
            .parse()
            .map_err(|_| INVALID)?;
        let digest = reference["digest"]
            .as_str()
            .ok_or(INVALID)?
            .parse()
            .map_err(|_| INVALID)?;
        if digest != BlobId::of(text.as_bytes()) {
            return Err(INVALID);
        }
        Ok(Self {
            item,
            generation: positive(&reference["generation"])?,
            digest,
        })
    }

    pub(super) fn value(&self) -> Value {
        json!({"item":self.item,"generation":self.generation,"digest":self.digest})
    }
}

pub(super) struct Scope {
    pub(super) saved: Value,
    pub(super) article: Value,
}

pub(super) fn scope(binding_raw: &str, reference_raw: &str, text: &str) -> Checked<Scope> {
    let binding = binding(binding_raw)?;
    let reference = ArticleReference::parse(reference_raw, text)?;
    let saved = json!([
        binding.local,
        binding.remote.server,
        binding.remote.account,
        binding.remote.library,
        binding.epoch,
        binding.device,
        binding.incarnation,
        reference.item,
        reference.generation,
        reference.digest
    ]);
    Ok(Scope {
        saved,
        article: reference.value(),
    })
}
