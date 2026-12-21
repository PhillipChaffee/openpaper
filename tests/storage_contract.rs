//! Materialized storage contracts for native and browser stores.
#[path = "storage_contract/mod.rs"]
mod storage;
use openpaper_core::{
    ids::LibraryId,
    library::{CommandReceipt, LibraryCommand, LibraryState},
    policy::ContractError,
};

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn local_snapshot_and_receipt_reopen_without_a_journal() -> Result {
    let library: LibraryId = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let foreign = "library:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let item = "item:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let mut state = LibraryState::new(library);
    let receipt = state.apply(&LibraryCommand::Add { item }, None)?;
    let bytes = state.snapshot()?;
    assert_eq!(
        openpaper_core::ids::PayloadHash::of(&bytes).to_string(),
        "a46a5b1f165393ca7ab5852467bb1e70d4d262873367553e434e4dd7a911b303"
    );
    let restored = LibraryState::restore_at(library, 1, None, &bytes)?;
    assert_eq!(restored.order(), &[item]);
    assert_eq!(restored.revision(), 1);
    assert_eq!(restored.snapshot()?, bytes);
    assert_eq!(
        LibraryState::restore(foreign, &bytes).err(),
        Some(ContractError::ForeignLibrary)
    );
    assert!(LibraryState::restore_at(library, 0, None, &bytes).is_err());
    let saved = receipt.snapshot()?;
    assert_eq!(
        openpaper_core::ids::PayloadHash::of(&saved).to_string(),
        "a720fa1e56302e5a7d07f522fb64bf666ed7a56e6d510b5246161c82aa452327"
    );
    assert_eq!(CommandReceipt::restore(library, &saved)?, receipt);
    assert!(CommandReceipt::restore(foreign, &saved).is_err());
    let mut damaged = bytes;
    damaged[0] ^= 1;
    assert!(LibraryState::restore(library, &damaged).is_err());
    Ok(())
}
