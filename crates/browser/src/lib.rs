//! Browser store transitions prepared outside short-lived database transactions.

mod store;
pub use store::{PreparedEdit, PreparedPage, prepare_edit, prepare_page};
mod transport;
pub use transport::CapturePlan;

fn error_text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

// After JSON decoding, count object members in the original valid input.
// Value collapses duplicate keys; exact cardinality rejects those as well as
// extra fields when all required keys and their values have been verified.
fn members(bytes: &[u8]) -> usize {
    let (mut quoted, mut escaped, mut count) = (false, false, 0);
    for byte in bytes {
        if escaped {
            escaped = false;
        } else {
            match *byte {
                b'\\' if quoted => escaped = true,
                b'"' => quoted = !quoted,
                b':' if !quoted => count += 1,
                _ => {}
            }
        }
    }
    count
}

// Private preference protocols use the same authenticated capabilities document.
fn supports_feature(
    binding: &openpaper_core::wire::ReplicaBinding,
    bytes: &[u8],
    feature_name: &str,
) -> Result<bool, String> {
    use serde_json::{Value, json};
    const INVALID: &str = "Invalid server capabilities";
    let value: Value = serde_json::from_slice(bytes).map_err(error_text)?;
    // Unknown capability members are forward compatible, but a duplicate key
    // collapses during decoding and reduces the total number of members.
    let normalized = serde_json::to_vec(&value).map_err(error_text)?;
    if members(bytes) != members(&normalized)
        || value.get("version") != Some(&json!("v1"))
        || value.get("server") != Some(&json!(binding.remote.server))
        || value.get("library") != Some(&json!(binding.remote.library))
        || value.get("epoch") != Some(&json!(binding.epoch))
    {
        return Err(INVALID.into());
    }
    let features = value
        .get("features")
        .and_then(Value::as_array)
        .ok_or(INVALID)?;
    if features.iter().any(|feature| !feature.is_string()) {
        return Err(INVALID.into());
    }
    Ok(features
        .iter()
        .any(|feature| feature.as_str() == Some(feature_name)))
}

const CAPTURE_BODY_LIMIT: usize = 256 * 1024;

#[cfg(all(test, target_arch = "wasm32"))]
use wasm_bindgen_test as _;

mod source_digest;
pub use source_digest::SourceDigest;

mod replica;
pub use replica::{confirmed_items, valid_replica};

mod resources;
pub use resources::{
    PreparedResources, ResourceSearch, ResourceSummary, article_display_title, article_title_order,
    article_title_present, move_visible_order, prepare_article_request, prepare_resources,
    reserve_article_edit, reserve_order_edit, reserve_tag_edit, resource_poll, restore_resources,
    search_resources, validate_article_choice, validate_article_group_outcome,
    validate_article_outcome, validate_order_choice, validate_order_outcome, validate_tag_choice,
    validate_tag_outcome, verify_article_retry, verify_order_retry, verify_tag_retry,
};

mod epub;
pub use epub::article_epub;

mod article_find;
pub use article_find::article_phrase_ranges;

mod article_summary;
pub use article_summary::article_summary_ranges;

mod reading_time;
pub use reading_time::{PacedArticle, article_word_ends};

mod private_names;
pub use private_names::{
    folder_names_request, tag_names_request, verify_folder_names_reply, verify_tag_names_reply,
};

mod folder_recovery;
pub use folder_recovery::{VerifiedFolder, verify_folder_retry};

mod favorites;
pub use favorites::{
    favorite_transition, favorites_request, verify_favorites_reply, verify_obsolete_favorite,
};

mod favorite_capabilities;
pub use favorite_capabilities::supports_favorites;

mod reading_positions;
pub use reading_positions::{
    reading_position_request, reading_position_transition, supports_reading_positions,
    verify_reading_position_reply,
};

mod highlights;
pub use highlights::{
    ArticleAnnotationPull, HighlightSearch, article_annotation_local, article_annotation_reconcile,
    article_annotations_request, article_highlight_export, article_highlights,
    prepare_annotation_pull, prepare_highlight_search, supports_article_annotations,
    verify_article_annotations_reply,
};
