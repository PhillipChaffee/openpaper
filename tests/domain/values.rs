//! Identity, immutable text, retry and schema boundaries.
use openpaper_core::{
    ScalarOffset, ScalarRange,
    annotation::TextAnchor,
    document::ReaderRevision,
    ids::{AnnotationId, BlobId, CaptureId, InvalidId, PayloadHash, RevisionId},
    policy::{BoundedList, BoundedText, ContractError},
    wire::{EncodedRequest, WireMessage},
};

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn immutable_revisions_and_selections() -> Result {
    let inputs = RevisionId::of(b"processor=1");
    let revision = ReaderRevision::new(inputs, "é🎨".to_owned());
    assert_eq!(revision.text(), "é🎨");
    assert_ne!(
        revision.identity(),
        ReaderRevision::new(RevisionId::of(b"processor=2"), revision.text().to_owned()).identity()
    );
    let range = ScalarRange::new(ScalarOffset::new(0), ScalarOffset::new(2)).ok_or(InvalidId)?;
    let anchor = TextAnchor::bind(&revision, range).ok_or(InvalidId)?;
    assert_eq!(anchor.revision, revision.identity());
    let outside =
        ScalarRange::new(ScalarOffset::new(1), ScalarOffset::new(u64::MAX)).ok_or(InvalidId)?;
    assert_eq!(TextAnchor::bind(&revision, outside), None);
    let invalid_offsets = ["+1", "01", "-1", "18446744073709551616"];
    for offset in invalid_offsets {
        assert!(offset.parse::<ScalarOffset>().is_err());
    }
    assert_eq!(
        u64::MAX.to_string().parse::<ScalarOffset>()?,
        ScalarOffset::new(u64::MAX)
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn identifiers_require_canonical_scoped_values() -> Result {
    let annotation: AnnotationId = "annotation:550e8400-e29b-41d4-a716-446655440000".parse()?;
    assert_eq!(
        serde_json::from_slice::<AnnotationId>(&serde_json::to_vec(&annotation)?)?,
        annotation
    );
    for bad in [
        "capture:nope",
        "capture:ffffffff-ffff-ffff-ffff-ffffffffffff",
        "capture:550E8400-E29B-41D4-A716-446655440000",
        "item:550e8400-e29b-41d4-a716-446655440000",
    ] {
        assert_eq!(bad.parse::<CaptureId>(), Err(InvalidId));
    }
    let hash = BlobId::of(b"abc");
    assert_eq!(hash.to_string().parse::<BlobId>()?, hash);
    for bad in [
        "xyz".to_owned(),
        "g".repeat(64),
        hash.to_string().to_uppercase(),
    ] {
        assert_eq!(bad.parse::<BlobId>(), Err(InvalidId));
    }
    assert_eq!(InvalidId.to_string(), "invalid Openpaper identifier");
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn restored_outbox_retains_exact_bytes() -> Result {
    let bytes = b"{ \"a\" : 1 }";
    let identity = PayloadHash::of(bytes);
    let restored = EncodedRequest::restore(bytes.to_vec(), identity)?;
    restored.check_retry(bytes)?;
    assert_eq!(
        restored.check_retry(b"{\"a\":1}"),
        Err(ContractError::ChangedPayload)
    );
    assert_eq!(
        EncodedRequest::restore(b"{\"a\":1}".to_vec(), identity),
        Err(ContractError::ChangedPayload)
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn schema_and_limits_cover_transport_values() -> Result {
    let schema = schemars::schema_for!(WireMessage);
    assert!(schema.definitions.contains_key("CaptureEnvelopeV1"));
    assert!(schema.definitions.contains_key("ScalarRange"));
    let mut annotation = schemars::schema_for!(AnnotationId);
    assert_eq!(
        annotation.schema.metadata().title.as_deref(),
        Some("AnnotationId")
    );
    let text: BoundedText<1> = "🎨".to_owned().try_into()?;
    assert_eq!(text.as_ref(), "🎨");
    assert!(BoundedText::<1>::try_from("🎨a".to_owned()).is_err());
    assert!(BoundedList::<u32, 1>::try_from(vec![1, 2]).is_err());
    assert_eq!(ContractError::ForeignLibrary.to_string(), "ForeignLibrary");
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn command_digest_and_exact_transport_digest_have_distinct_inputs() -> Result {
    use openpaper_core::wire::{MutationEnvelopeV1, WirePayload};
    for line in include_str!("../fixtures/wire/valid.ndjson").lines() {
        let raw = EncodedRequest::new(line.as_bytes().to_vec());
        if let WirePayload::Mutation(envelope) = WireMessage::decode(raw.bytes())?.payload {
            let command_bytes = serde_json::to_vec(&envelope.command)?;
            assert_eq!(PayloadHash::of(&command_bytes), envelope.payload_hash);
            assert_ne!(raw.hash(), envelope.payload_hash);
            let spaced = format!(" {line}");
            assert_eq!(
                WireMessage::decode(spaced.as_bytes())?.payload,
                WirePayload::Mutation(envelope.clone())
            );
            assert_eq!(
                raw.check_retry(spaced.as_bytes()),
                Err(ContractError::ChangedPayload)
            );
            let mut tampered = serde_json::to_value(&envelope)?;
            tampered["payload_hash"] = serde_json::to_value(PayloadHash::of(b"different"))?;
            assert!(serde_json::from_value::<MutationEnvelopeV1>(tampered).is_err());
            return Ok(());
        }
    }
    Err("missing mutation frame".into())
}
