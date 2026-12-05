//! Literal text and its original acquisition byte range.
use crate::{Node, Origin};
impl Node {
    pub(crate) fn plain(text: &str) -> Self {
        Self::Text(text.to_owned(), Origin::OriginalBytes(0..text.len()))
    }
}
