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

fn boundary(
    canonical: &str,
    source_map: &[Mapping],
    point: DomPoint<'_>,
) -> Option<(ScalarOffset, usize)> {
    let mut maps = source_map.iter().enumerate().filter(|(_, map)| {
        map.origins
            .iter()
            .any(|origin| matches!(origin, Origin::ParsedText(path) if path == point.path))
    });
    let (index, map) = maps.next()?;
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
    Some((
        ScalarOffset::new(start.get() + relative_scalar(point.text, point.offset)?),
        index,
    ))
}

// Only a selection with surplus text needs the original parsed DOM. A live
// exclusion flag alone cannot establish that a node existed at acquisition.
fn projected_nodes<'a>(
    prepared: &PreparedRevision,
    mappings: &[Mapping],
    observed: &'a [DomPoint<'a>],
) -> Result<std::borrow::Cow<'a, [DomPoint<'a>]>, MappingError> {
    let mut paths = mappings
        .iter()
        .filter_map(|map| match map.origins.as_slice() {
            [Origin::ParsedText(path)] => Some(path.as_slice()),
            _ => None,
        });
    let expected = paths.clone().count();
    if observed.len() <= expected {
        return Ok(std::borrow::Cow::Borrowed(observed));
    }
    let raw = std::str::from_utf8(&prepared.original().bytes).map_err(|_| MappingError)?;
    let document = dom_query::Document::from(raw);
    let html = document.select("html");
    let mut root = *html.nodes().first().ok_or(MappingError)?;
    for &index in prepared.root_path.as_deref().ok_or(MappingError)? {
        root = root.children_it(false).nth(index).ok_or(MappingError)?;
    }
    let mut projected = Vec::with_capacity(expected);
    let mut next = paths.next();
    for point in observed {
        if next == Some(point.path) {
            projected.push(*point);
            next = paths.next();
            continue;
        }
        let mut node = root;
        for &index in point.path {
            node = node.children_it(false).nth(index).ok_or(MappingError)?;
        }
        if !node
            .ancestors_it(None)
            .any(crate::Node::excluded_from_projection)
            || !node.is_text()
            || node.text().as_ref() != point.text
            || point.offset != Utf16Offset(0)
        {
            return Err(MappingError);
        }
    }
    Ok(std::borrow::Cow::Owned(projected))
}

// Walk the canonical text once. Semantic separators and alternative text do
// not come from DOM text nodes, so only parsed text needs a live observation.
fn check_interior(
    canonical: &str,
    mappings: &[Mapping],
    observed: &[DomPoint<'_>],
) -> Result<(), MappingError> {
    let mut nodes = observed.iter();
    let mut chars = canonical.chars();
    let mut consumed = 0;
    for map in mappings {
        let path = match map.origins.as_slice() {
            [Origin::ParsedText(path)] => path,
            [Origin::Separator | Origin::ParsedAlt(_)] => continue,
            _ => return Err(MappingError),
        };
        let [range] = map.canonical_scalars.as_slice() else {
            return Err(MappingError);
        };
        let node = nodes.next().ok_or(MappingError)?;
        let [left, right] = (*range).into();
        let gap = left.get().checked_sub(consumed).ok_or(MappingError)?;
        let gap = usize::try_from(gap).map_err(|_| MappingError)?;
        let count = usize::try_from(right.get() - left.get()).map_err(|_| MappingError)?;
        if path != node.path
            || node.offset != Utf16Offset(0)
            || chars.by_ref().take(gap).count() != gap
            || !chars.by_ref().take(count).eq(node.text.chars())
        {
            return Err(MappingError);
        }
        consumed = right.get();
    }
    if nodes.next().is_some() {
        return Err(MappingError);
    }
    Ok(())
}

/// Check a complete sequence of observed DOM text nodes in source order.
///
/// Interior points represent whole nonempty text nodes at offset zero.
/// Text excluded from the original projection is skipped only when its
/// document path and decoded content still match the acquisition.
///
/// # Errors
/// Rejects stale paths, altered text, missing or extra nodes and invalid UTF-16 offsets.
pub fn map_observed_range(
    prepared: &PreparedRevision,
    start: DomPoint<'_>,
    interior: &[DomPoint<'_>],
    end: DomPoint<'_>,
) -> Result<ScalarRange, MappingError> {
    let text = prepared.reader().text();
    let maps = prepared.source_map();
    let (left, first) = boundary(text, maps, start).ok_or(MappingError)?;
    let (right, last) = boundary(text, maps, end).ok_or(MappingError)?;
    let between = maps.get(first..last).ok_or(MappingError)?;
    let mappings = between.get(1..).unwrap_or_default();
    if !interior.is_empty()
        && !std::iter::once(start.path)
            .chain(interior.iter().map(|point| point.path))
            .chain(std::iter::once(end.path))
            .is_sorted_by(|left, right| left < right)
    {
        return Err(MappingError);
    }
    let projected = projected_nodes(prepared, mappings, interior)?;
    check_interior(text, mappings, &projected)?;
    ScalarRange::new(left, right).ok_or(MappingError)
}

/// Maps two DOM boundaries with no intervening text nodes, including semantic separators.
///
/// # Errors
/// Rejects reversed or unverifiable spans, including split surrogate pairs.
/// For a selection with intervening text nodes use [`map_observed_range`].
pub fn map_dom_range(
    prepared: &PreparedRevision,
    start: DomPoint<'_>,
    end: DomPoint<'_>,
) -> Result<ScalarRange, MappingError> {
    map_observed_range(prepared, start, &[], end)
}
