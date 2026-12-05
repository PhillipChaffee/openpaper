//! Portable contracts for Openpaper clients.

// Include the coverage runtime when Cargo builds its separate unit-test binary.
#[cfg(all(test, target_arch = "wasm32"))]
use wasm_bindgen_test as _;

/// A half-open interval measured in Unicode scalar values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScalarRange {
    start: u64,
    end: u64,
}

impl ScalarRange {
    /// Reads little-endian endpoints and rejects a backwards interval.
    #[must_use]
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        let ([start, end], []) = bytes.as_chunks::<8>() else {
            return None;
        };
        let start = u64::from_le_bytes(*start);
        let end = u64::from_le_bytes(*end);
        (start <= end).then_some(Self { start, end })
    }

    /// Writes both endpoints without loss of precision in browser transports.
    #[must_use]
    pub fn encode(self) -> [u8; 16] {
        let packed = u128::from(self.start) | (u128::from(self.end) << 64);
        packed.to_le_bytes()
    }
}
