//! Independent projection of a parsed tree into inert semantic nodes.

use crate::{NetworkRef, Node, Origin, Quality, Role};
use dom_query::NodeRef;

fn role(tag: &str) -> Option<Role> {
    Some(match tag {
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => Role::Heading(tag.as_bytes()[1] - b'0'),
        "div" | "section" | "aside" => Role::Block,
        "p" => Role::Paragraph,
        "ul" | "ol" => Role::List(tag == "ol"),
        "li" => Role::Item,
        "blockquote" => Role::Quote,
        "figcaption" | "caption" => Role::Caption,
        "table" => Role::Table,
        "tr" => Role::Row,
        "th" | "td" => Role::Cell(tag == "th"),
        "pre" => Role::Pre,
        "code" => Role::Code,
        "math" => Role::Math,
        _ => return None,
    })
}

impl Node {
    /// Supplemental content cannot become the selected article root.
    pub(crate) fn excluded(node: NodeRef<'_>) -> bool {
        node.node_name().as_deref() == Some("aside") || Self::excluded_from_projection(node)
    }

    pub(crate) fn excluded_from_projection(node: NodeRef<'_>) -> bool {
        let name = node.node_name();
        let tag = name.as_deref().unwrap_or("");
        Self::excludes_element(
            tag,
            node.attr("hidden").is_some(),
            node.attr("role").as_deref(),
        )
    }

    pub(crate) fn excludes_element(tag: &str, hidden: bool, role: Option<&str>) -> bool {
        let sidebar = tag == "aside"
            && role
                .is_none_or(|roles| roles.split_ascii_whitespace().next() != Some("doc-footnote"));
        sidebar
            || matches!(
                tag,
                "nav"
                    | "script"
                    | "style"
                    | "iframe"
                    | "template"
                    | "noscript"
                    | "object"
                    | "embed"
                    | "form"
                    | "input"
                    | "svg"
                    | "textarea"
                    | "button"
                    | "select"
                    | "head"
            )
            || hidden
    }

    pub(crate) fn project(
        node: NodeRef<'_>,
        flags: &mut Vec<Quality>,
        path: &mut Vec<usize>,
        base: Option<&NetworkRef>,
    ) -> Vec<Self> {
        let children = Self::project_content(node, flags, path, base);
        if children.is_empty() {
            return children;
        }
        let language = node.attr("lang").unwrap_or_default().to_string();
        let direction = node.attr("dir").unwrap_or_default().to_string();
        if language.is_empty() && direction.is_empty() {
            children
        } else {
            vec![Self::Language(language, direction, children)]
        }
    }

    fn project_content(
        node: NodeRef<'_>,
        flags: &mut Vec<Quality>,
        path: &mut Vec<usize>,
        base: Option<&NetworkRef>,
    ) -> Vec<Self> {
        if path.len() >= 128 {
            if !flags.contains(&Quality::DepthLimit) {
                flags.push(Quality::DepthLimit);
            }
            return Vec::new();
        }
        if node.is_text() {
            return vec![Self::Text(
                node.text().to_string(),
                Origin::ParsedText(path.clone()),
            )];
        }
        let Some(name) = node.node_name() else {
            return Vec::new();
        };
        let tag = name.as_ref();
        if Self::excluded_from_projection(node) {
            return Vec::new();
        }
        let target = |attribute| {
            node.attr(attribute)
                .and_then(|raw| NetworkRef::resolve(&raw, base))
        };
        if tag == "img" {
            let alt = node.attr("alt").unwrap_or_default().to_string();
            return vec![target("src").map_or_else(
                || Self::Text(alt.clone(), Origin::ParsedAlt(path.clone())),
                |url| Self::Image(url, alt.clone(), Origin::ParsedAlt(path.clone())),
            )];
        }
        if tag == "br" {
            return vec![Self::Text("\n".into(), Origin::Separator)];
        }
        let children: Vec<_> = node
            .children_it(false)
            .enumerate()
            .flat_map(|(index, child)| {
                path.push(index);
                let children = Self::project(child, flags, path, base);
                path.pop();
                children
            })
            .collect();
        if tag == "video" {
            flags.push(Quality::RemoteVideo);
            let identifier = target("src").or_else(|| {
                node.children_it(false)
                    .filter(|child| child.node_name().as_deref() == Some("source"))
                    .filter_map(|child| child.attr("src"))
                    .find_map(|raw| NetworkRef::resolve(&raw, base))
            });
            return identifier
                .map(Self::Video)
                .into_iter()
                .chain(children)
                .collect();
        }
        if tag == "a"
            && let Some(url) = target("href")
        {
            if node.has_class("thread-reference") {
                flags.push(Quality::PartialThread);
                return vec![Self::Thread(url, children)];
            }
            return vec![Self::Link(url, children)];
        }
        let structural = role(tag).or_else(|| node.has_class("math").then_some(Role::Math));
        match structural {
            Some(kind) => vec![Self::Group(kind, children)],
            None => children,
        }
    }
}
