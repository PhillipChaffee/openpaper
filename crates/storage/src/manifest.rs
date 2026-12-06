//! Local attachment bindings accompanying an immutable V1 capture.
use crate::{Manifest, StoreError};
use openpaper_content::NetworkRef;
use openpaper_core::{
    policy::ContractError,
    wire::{
        AttachmentDescriptor, CaptureEnvelopeV1, CaptureMessageV1, EncodedRequest, WireMessage,
        WirePayload,
    },
};
use std::collections::BTreeSet;

impl std::ops::Deref for Manifest {
    type Target = CaptureEnvelopeV1;
    fn deref(&self) -> &Self::Target {
        &self.envelope
    }
}

impl Manifest {
    /// Decodes a strict V1 Begin frame.
    pub(crate) fn decode(bytes: &[u8]) -> Result<CaptureEnvelopeV1, StoreError> {
        match WireMessage::decode(bytes)?.payload {
            WirePayload::Capture(CaptureMessageV1::Begin(envelope)) => Ok(envelope),
            _ => Err(ContractError::InvalidPayload.into()),
        }
    }

    pub(crate) fn entries(
        &self,
    ) -> Result<
        impl Iterator<Item = (Option<&NetworkRef>, &AttachmentDescriptor)> + Clone,
        ContractError,
    > {
        Ok(self
            .names
            .as_ref()
            .map_err(|error| *error)?
            .iter()
            .map(Option::as_ref)
            .zip(self.attachments.as_ref()))
    }

    pub(crate) fn proposed(
        raw: &EncodedRequest,
        names: &[Option<&str>],
    ) -> Result<(Self, bool), StoreError> {
        match Self::decode(raw.bytes()) {
            Ok(envelope) => Ok((Self::new(envelope, names)?, false)),
            Err(_) if names.is_empty() => Ok((Self::historical(raw)?, true)),
            Err(error) => Err(error),
        }
    }

    pub(crate) fn new(
        envelope: CaptureEnvelopeV1,
        names: &[Option<&str>],
    ) -> Result<Self, StoreError> {
        let names = Self::validate_names(envelope.attachments.as_ref().len(), names)?;
        Ok(Self {
            envelope,
            names: Ok(names),
        })
    }

    fn validate_names(
        count: usize,
        names: &[Option<&str>],
    ) -> Result<Vec<Option<NetworkRef>>, ContractError> {
        if names.is_empty() {
            return Ok(vec![None; count]);
        }
        if names.len() != count {
            return Err(ContractError::InvalidPayload);
        }
        let mut used = BTreeSet::new();
        names
            .iter()
            .map(|name| {
                name.map(|s| {
                    if s.len() > 8192 {
                        return Err(ContractError::TooLarge);
                    }
                    let url = NetworkRef::parse(s).ok_or(ContractError::InvalidPayload)?;
                    if url.as_str().len() > 8192 {
                        return Err(ContractError::TooLarge);
                    }
                    if !used.insert(url.as_str().to_owned()) {
                        return Err(ContractError::Duplicate);
                    }
                    Ok(url)
                })
                .transpose()
            })
            .collect()
    }

    pub(crate) fn encoded(&self, raw: &EncodedRequest) -> Result<Option<Vec<u8>>, StoreError> {
        let valid = self.names.as_ref().map_err(|error| *error)?;
        if valid.iter().all(Option::is_none) {
            return Ok(None);
        }
        let names: Vec<_> = valid
            .iter()
            .map(|name| name.as_ref().map(NetworkRef::as_str))
            .collect();
        let checksum =
            openpaper_core::ids::PayloadHash::of(&serde_json::to_vec(&(raw.hash(), &names))?);
        Ok(Some(serde_json::to_vec(&(1u8, checksum, names))?))
    }

    pub(crate) fn restore(raw: &EncodedRequest, local: Option<&[u8]>) -> Result<Self, StoreError> {
        match Self::decode(raw.bytes()) {
            Ok(envelope) => {
                let Some(bytes) = local else {
                    return Self::new(envelope, &[]);
                };
                let (version, hash, names): (
                    u8,
                    openpaper_core::ids::PayloadHash,
                    Vec<Option<String>>,
                ) = serde_json::from_slice(bytes)?;
                let checksum = openpaper_core::ids::PayloadHash::of(&serde_json::to_vec(&(
                    raw.hash(),
                    &names,
                ))?);
                if version != 1 || hash != checksum {
                    return Err(StoreError::Corrupt);
                }
                Self::new(
                    envelope,
                    &names.iter().map(Option::as_deref).collect::<Vec<_>>(),
                )
            }
            Err(error) if raw.bytes().len() > WireMessage::MAX_BYTES || local.is_some() => {
                Err(error)
            }
            Err(_) => Self::historical(raw),
        }
    }

    // Only original bytes already accepted by the prior native storage implementation
    // may use its nonstandard descriptor shape. Never transmit this projection.
    pub(crate) fn historical(raw: &EncodedRequest) -> Result<Self, StoreError> {
        if raw.bytes().len() > WireMessage::MAX_BYTES {
            return Err(ContractError::TooLarge.into());
        }
        let mut frame: serde_json::Value = serde_json::from_slice(raw.bytes())?;
        let begin = frame
            .pointer_mut("/payload/Capture/Begin")
            .ok_or(ContractError::InvalidPayload)?;
        let payload = begin
            .get_mut("payload")
            .and_then(serde_json::Value::as_object_mut)
            .ok_or(ContractError::InvalidPayload)?;
        let mut extended = payload.remove("source_url").is_some();
        let entries = begin
            .get_mut("attachments")
            .and_then(serde_json::Value::as_array_mut)
            .ok_or(ContractError::InvalidPayload)?;
        let mut names = Vec::with_capacity(entries.len());
        for entry in entries {
            let name = entry
                .as_object_mut()
                .ok_or(ContractError::InvalidPayload)?
                .remove("source_url");
            extended |= name.is_some();
            names.push(
                name.map(serde_json::from_value::<Option<String>>)
                    .transpose()?
                    .flatten(),
            );
        }
        if !extended {
            return Err(ContractError::InvalidPayload.into());
        }
        let envelope = Self::decode(&serde_json::to_vec(&frame)?)?;
        // Prior receipts authenticated the original bytes before binding checks existed.
        // Preserve that envelope, but carry the association error to every resource consumer.
        let names = Self::validate_names(
            envelope.attachments.as_ref().len(),
            &names.iter().map(Option::as_deref).collect::<Vec<_>>(),
        );
        Ok(Self { envelope, names })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::error::Error;

    #[test]
    fn bounded_historical_decoder_is_separate_from_new_bindings() -> Result<(), Box<dyn Error>> {
        let original = include_str!("../../../tests/fixtures/wire/valid.ndjson")
            .lines()
            .next()
            .ok_or("fixture")?;
        let mut frame: serde_json::Value = serde_json::from_str(original)?;
        let payload = &mut frame["payload"]["Capture"]["Begin"]["payload"];
        payload["source_url"] = serde_json::Value::Null;
        let old = EncodedRequest::new(serde_json::to_vec(&frame)?);
        assert!(Manifest::restore(&old, None).is_ok());
        assert!(Manifest::restore(&old, Some(b"[]")).is_err());
        assert!(Manifest::proposed(&old, &[None]).is_err());
        frame["payload"]["Capture"]["Begin"]["attachments"] = serde_json::json!([42]);
        assert!(Manifest::historical(&EncodedRequest::new(serde_json::to_vec(&frame)?)).is_err());
        let oversized = EncodedRequest::new(vec![0; WireMessage::MAX_BYTES + 1]);
        assert!(Manifest::restore(&oversized, None).is_err());
        assert!(Manifest::historical(&oversized).is_err());
        Ok(())
    }
}
