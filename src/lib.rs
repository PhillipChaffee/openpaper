//! Portable contracts for Openpaper clients.

// Include the coverage runtime when Cargo builds its separate unit-test binary.
#[cfg(all(test, target_arch = "wasm32"))]
use wasm_bindgen_test as _;

pub mod annotation;
pub mod document;
pub mod highlight;
pub mod ids;
pub mod library;
pub mod policy;
pub mod resource_feed;
pub mod wire;
pub use ids::{ScalarOffset, ScalarRange};
