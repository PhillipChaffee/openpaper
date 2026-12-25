//! HTML5 parsing, article selection and safe semantic projection.

use crate::{Metadata, NetworkRef, Node, Quality};
use dom_query::Document;

impl Metadata {
    pub(crate) fn extract(
        raw: &str,
        flags: &mut Vec<Quality>,
        base: Option<&NetworkRef>,
        root_path: &mut Option<Vec<usize>>,
    ) -> (Vec<Node>, Self) {
        let document = Document::from(raw);
        let attr = |sel, name| {
            document
                .select(sel)
                .attr(name)
                .unwrap_or_default()
                .to_string()
        };
        let meta = Self {
            title: document.select("title").first().text().to_string(),
            author: attr("meta[name=author]", "content"),
            site: attr("meta[property='og:site_name']", "content"),
            date: attr("meta[property='article:published_time']", "content"),
            language: attr("html", "lang"),
            direction: attr("html", "dir"),
        };
        for selector in ["article", "main", "body"] {
            let selection = document.select(selector);
            if let Some(root) = selection
                .nodes()
                .iter()
                .find(|root| !root.ancestors_it(None).any(Node::excluded))
            {
                let mut path = Vec::new();
                let mut elem = *root;
                while elem.node_name().as_deref() != Some("html") {
                    let Some(parent) = elem.parent() else {
                        break;
                    };
                    let siblings = std::iter::successors(
                        elem.prev_sibling(),
                        dom_query::NodeRef::prev_sibling,
                    );
                    path.push(siblings.count());
                    elem = parent;
                }
                path.reverse();
                *root_path = Some(path);
                return (Node::project(*root, flags, &mut Vec::new(), base), meta);
            }
        }
        (Vec::new(), meta)
    }
}
