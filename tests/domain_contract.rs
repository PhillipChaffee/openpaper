//! Domain contracts shared by native and browser runtimes.

#[path = "domain/library.rs"]
mod library;
#[path = "domain/library_reads.rs"]
mod library_reads;

#[path = "domain/values.rs"]
mod values;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn local_bulk_edits_are_atomic() -> Result<(), openpaper_core::ids::InvalidId> {
    use openpaper_core::library::{LibraryCommand, LibraryState, Lifecycle};
    use openpaper_core::policy::ContractError;

    let mut state = LibraryState::new("library:550e8400-e29b-41d4-a716-446655440000".parse()?);
    let item = "item:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let missing = "item:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let saved = state.apply(&LibraryCommand::Add { item }, None);
    assert!(saved.is_ok_and(|receipt| receipt.mutation().is_none()
        && receipt.encoded_request().is_none()
        && receipt.revision == 1));
    let archive = LibraryCommand::SetLifecycle {
        items: vec![item, missing],
        lifecycle: Lifecycle::Archived,
    };
    assert_eq!(
        state.apply(&archive, None),
        Err(ContractError::UnknownEntity)
    );
    assert_eq!(state.lifecycle(item), Some(Lifecycle::Inbox));
    Ok(())
}

use openpaper_core::{ScalarOffset, ScalarRange};

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn shared_frames_are_byte_stable() -> Result<(), Box<dyn std::error::Error>> {
    use openpaper_core::wire::WireMessage;
    for frame in include_str!("fixtures/wire/valid.ndjson").lines() {
        assert_eq!(
            openpaper_core::wire::decode_frame_json(frame.as_bytes()).as_deref(),
            Some(frame)
        );
        let decoded = WireMessage::decode(frame.as_bytes()).map_err(|e| format!("{e:?}"))?;
        assert_eq!(serde_json::to_vec(&decoded)?, frame.as_bytes());
    }
    for frame in include_str!("fixtures/wire/invalid.ndjson").lines() {
        assert!(WireMessage::decode(frame.as_bytes()).is_err());
        assert!(openpaper_core::wire::decode_frame_json(frame.as_bytes()).is_none());
    }
    assert!(WireMessage::decode(&vec![b' '; WireMessage::MAX_BYTES + 1]).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn selection_bounds_count_unicode_scalars() {
    let document = "a😀é";
    let range = ScalarRange::new(ScalarOffset::new(1), ScalarOffset::new(3));
    assert!(range.is_some_and(|selection| selection.fits(document)));
    let outside = ScalarRange::new(ScalarOffset::new(3), ScalarOffset::new(4));
    assert!(outside.is_some_and(|selection| !selection.fits(document)));
    assert!(ScalarRange::new(ScalarOffset::new(2), ScalarOffset::new(1)).is_none());
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn scoped_ids_and_exact_retries() -> Result<(), openpaper_core::ids::InvalidId> {
    use openpaper_core::ids::{CaptureId, ItemId, PayloadHash};
    use openpaper_core::wire::EncodedRequest;

    let capture = "capture:550e8400-e29b-41d4-a716-446655440000";
    assert_eq!(capture.parse::<CaptureId>()?.to_string(), capture);
    assert!(capture.parse::<ItemId>().is_err());
    assert!(
        "capture:00000000-0000-0000-0000-000000000000"
            .parse::<CaptureId>()
            .is_err()
    );
    let original = EncodedRequest::new(Vec::from(*b"abc"));
    assert_eq!(original.bytes(), b"abc");
    assert_eq!(
        original.hash().to_string(),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_ne!(original.hash(), PayloadHash::of(b"abc "));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn confirmed_commands_distinguish_already_satisfied_edits() -> Result<(), Box<dyn std::error::Error>>
{
    use openpaper_core::{
        library::{LibraryCommand, LibraryState},
        policy::ContractError,
        wire::{WireMessage, WirePayload},
    };
    let mut state = LibraryState::new("library:550e8400-e29b-41d4-a716-446655440000".parse()?);
    for frame in include_str!("fixtures/wire/valid.ndjson").lines() {
        if let WirePayload::Mutation(mutation) = WireMessage::decode(frame.as_bytes())?.payload {
            let was_already_ordered = matches!(mutation.command, LibraryCommand::Reorder { .. });
            assert_eq!(
                state.apply_confirmed_command(&mutation.command)?,
                !was_already_ordered
            );
            let revision = state.revision();
            assert!(!state.apply_confirmed_command(&mutation.command)?);
            assert_eq!(state.revision(), revision);
        }
    }
    let item = "item:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let missing = "folder:550e8400-e29b-41d4-a716-000000000005".parse()?;
    assert_eq!(
        state.apply_confirmed_command(&LibraryCommand::Move {
            items: vec![item],
            folder: Some(missing)
        }),
        Err(ContractError::UnknownEntity)
    );
    Ok(())
}
