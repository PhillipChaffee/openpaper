//! Emits the authoritative V1 JSON Schema for browser binding generation.

use std::io;

fn main() -> Result<(), serde_json::Error> {
    let mut schema = schemars::schema_for!(openpaper_core::wire::WireMessage);
    schema.schema.extensions.insert(
        "x-max-frame-bytes".to_owned(),
        openpaper_core::wire::WireMessage::MAX_BYTES.into(),
    );
    serde_json::to_writer(io::stdout().lock(), &schema)
}
