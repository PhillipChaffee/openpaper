//! Decode the same article and destination choices before I/O and during reservation.
use super::{
    ARTICLE_LIMIT, DownloadedSelection, DownloadedTarget, ItemId, MAX_SELECTION_BYTES, OperationId,
    Value, error_text,
};
use openpaper_core::policy::BoundedList;
use wasm_bindgen::prelude::*;

pub(super) fn articles(ids: Value) -> Result<DownloadedSelection, String> {
    match ids {
        Value::String(item) => Ok(DownloadedSelection::single(
            item.parse().map_err(error_text)?,
        )),
        ids => {
            let items: BoundedList<ItemId, ARTICLE_LIMIT> =
                serde_json::from_value(ids).map_err(error_text)?;
            DownloadedSelection::group(items.into()).map_err(error_text)
        }
    }
}

pub(super) fn target(value: &str) -> Result<DownloadedTarget, String> {
    Ok(match value {
        "Inbox" => DownloadedTarget::Inbox,
        "Archived" => DownloadedTarget::Archived,
        "Trashed" => DownloadedTarget::Trashed,
        "Root" => DownloadedTarget::Folder(None),
        _ => DownloadedTarget::Folder(Some(value.parse().map_err(error_text)?)),
    })
}

/// Check an explicit choice before session verification or a database read.
///
/// Supply a JSON tuple of the single item or ordered group, destination and nullable
/// retry operation. Confirmed membership and generation are checked during reservation.
///
/// # Errors
/// Rejects oversized or malformed tuples, invalid identifiers, invalid destinations
/// and groups outside the supported bounds or containing duplicate items.
#[wasm_bindgen]
pub fn validate_article_choice(choice_json: &str) -> Result<(), String> {
    if choice_json.len() > MAX_SELECTION_BYTES {
        return Err("Oversized article selection".into());
    }
    let (ids, destination, _operation): (Value, &str, Option<OperationId>) =
        serde_json::from_str(choice_json).map_err(error_text)?;
    articles(ids)?;
    target(destination)?;
    Ok(())
}
