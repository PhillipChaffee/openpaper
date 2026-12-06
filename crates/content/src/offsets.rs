//! Convert DOM text-node boundaries through the version-one parsed source map.
use crate::{Mapping, Origin, PreparedRevision};

#[cfg(test)]
mod tests;
use openpaper_core::{ScalarOffset, ScalarRange};

/// Number of UTF-16 code units within one DOM text node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Utf16Offset(pub u32);

/// Byte position in a validated UTF-8 string.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Utf8Offset(pub usize);

impl Utf8Offset {
    /// Returns the UTF-8 byte boundary for a canonical scalar position.
    #[must_use]
    pub fn from_scalar(text: &str, offset: ScalarOffset) -> Option<Self> {
        let count = usize::try_from(offset.get()).ok()?;
        let mut chars = text.chars();
        if count > 0 {
            chars.nth(count - 1)?;
        }
        Some(Self(text.len() - chars.as_str().len()))
    }
}

/// Path relative to the parser's selected root, decoded node text and native DOM offset.
#[derive(Debug, Clone, Copy)]
pub struct DomPoint<'a> {
    /// Child indices, counting text and comment siblings as the DOM does.
    pub path: &'a [usize],
    /// Complete decoded source-node text observed with the selection.
    pub text: &'a str,
    /// DOM Range boundary in UTF-16 units.
    pub offset: Utf16Offset,
}

/// A missing, stale, ambiguous or invalid boundary cannot establish a canonical selection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MappingError;

fn relative_scalar(text: &str, offset: Utf16Offset) -> Option<u64> {
    let mut remaining = u64::from(offset.0);
    let mut scalars = 0;
    for c in text.chars() {
        if remaining == 0 {
            break;
        }
        remaining = remaining.checked_sub(c.len_utf16() as u64)?;
        scalars += 1;
    }
    (remaining == 0).then_some(scalars)
}

fn boundary(canonical: &str, source_map: &[Mapping], point: DomPoint<'_>) -> Option<ScalarOffset> {
    let mut maps = source_map.iter().filter(|map| {
        map.origins
            .iter()
            .any(|origin| matches!(origin, Origin::ParsedText(path) if path == point.path))
    });
    let map = maps.next()?;
    let [range] = map.canonical_scalars.as_slice() else {
        return None;
    };
    if maps.next().is_some() || map.origins.len() != 1 {
        return None;
    }
    let [start, end] = (*range).into();
    let left = Utf8Offset::from_scalar(canonical, start)?;
    let right = Utf8Offset::from_scalar(canonical, end)?;
    if canonical.get(left.0..right.0)? != point.text {
        return None;
    }
    Some(ScalarOffset::new(
        start.get() + relative_scalar(point.text, point.offset)?,
    ))
}

/// Maps ordered DOM boundaries through the prepared source provenance, including semantic separators.
///
/// # Errors
/// Returns an error for reversed or unverifiable spans, including split surrogate pairs.
/// Interior positions have no implied correspondence across a many-to-many normalization.
pub fn map_dom_range(
    prepared: &PreparedRevision,
    start: DomPoint<'_>,
    end: DomPoint<'_>,
) -> Result<ScalarRange, MappingError> {
    let start =
        boundary(prepared.reader().text(), prepared.source_map(), start).ok_or(MappingError)?;
    let end = boundary(prepared.reader().text(), prepared.source_map(), end).ok_or(MappingError)?;
    ScalarRange::new(start, end).ok_or(MappingError)
}
