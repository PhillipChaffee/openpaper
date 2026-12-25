//! Checked local account discovery and bounded confirmed-library reads.

use openpaper_core::{
    ids::LibraryId,
    library::{ConfirmedProjection, ItemFilter, ReadPageSize},
    wire::ReplicaBinding,
};
use wasm_bindgen::prelude::*;

/// Whether a saved record names a complete binding for this exact local replica.
#[wasm_bindgen]
#[must_use]
pub fn valid_replica(local: &str, saved: &str) -> bool {
    let Ok(local) = local.parse::<LibraryId>() else {
        return false;
    };
    serde_json::from_str::<ReplicaBinding>(saved).is_ok_and(|binding| binding.local == local)
}

/// Read up to 256 item identities from a verified confirmed projection, in manual order.
///
/// # Errors
/// Rejects foreign bindings, corrupt images or inconsistent checkpoints.
#[wasm_bindgen]
pub fn confirmed_items(
    saved: &str,
    revision: u64,
    position: u32,
    image: &[u8],
) -> Result<Vec<String>, String> {
    let mut binding: ReplicaBinding = serde_json::from_str(saved).map_err(crate::error_text)?;
    binding.last_sequence = 0;
    let view = ConfirmedProjection::restore_at(binding.local, revision, &binding, position, image)
        .map_err(crate::error_text)?;
    let size = ReadPageSize::new(ReadPageSize::MAX).ok_or("Invalid item window")?;
    Ok(view
        .state()
        .item_page(ItemFilter::default(), 0, size)
        .items
        .into_iter()
        .map(|item| item.id.to_string())
        .collect())
}
