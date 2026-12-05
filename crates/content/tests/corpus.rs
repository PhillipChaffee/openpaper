//! Compares supported corpus documents to their independent reading-order labels.
#![cfg(not(target_arch = "wasm32"))]

use openpaper_content::{Node, Policy, Role, Source, prepare};
use serde_json::Value;
use std::{error::Error, path::Path};

#[test]
fn supported_corpus_matches_labelled_tokens() -> Result<(), Box<dyn Error>> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures");
    let manifest: Value =
        serde_json::from_str(include_str!("../../../tests/fixtures/manifest.json"))?;
    let mut tested = 0;
    for entry in manifest["files"].as_array().ok_or("missing files")? {
        let path = entry[0].as_str().ok_or("missing path")?;
        let Some(mime) = (match path.split('/').next() {
            Some("html") => Some("text/html"),
            Some("markdown") => Some("text/markdown"),
            Some("plain") => Some("text/plain"),
            _ => None,
        }) else {
            continue;
        };
        let expected: Vec<&str> = entry[4]
            .as_array()
            .ok_or("missing label")?
            .iter()
            .filter_map(Value::as_u64)
            .filter_map(|id| manifest["blocks"][usize::try_from(id).ok()?][1].as_str())
            .flat_map(str::split_whitespace)
            .collect();
        let prepared = prepare(
            Source::new(mime, std::fs::read(root.join(path))?, path),
            Policy::default(),
        );
        assert_eq!(
            prepared
                .reader()
                .text()
                .split_whitespace()
                .collect::<Vec<_>>(),
            expected,
            "{path}"
        );
        if mime != "text/plain" {
            let mut actual = Vec::new();
            roles(prepared.nodes(), &mut actual);
            let expected: Vec<_> = entry[4]
                .as_array()
                .ok_or("missing labels")?
                .iter()
                .filter_map(Value::as_u64)
                .filter_map(|id| manifest["blocks"][usize::try_from(id).ok()?][0].as_str())
                .collect();
            assert_eq!(actual, expected, "{path}");
        }
        tested += 1;
    }
    assert_eq!(tested, 240);
    Ok(())
}

fn roles(nodes: &[Node], result: &mut Vec<&str>) {
    for node in nodes {
        match node {
            Node::Group(role, children) => {
                if let Some(label) = label(*role) {
                    result.push(label);
                }
                roles(children, result);
            }
            Node::Language(_, _, children) => roles(children, result),
            _ => {}
        }
    }
}

const fn label(role: Role) -> Option<&'static str> {
    Some(match role {
        Role::Heading(1) => "h1",
        Role::Heading(2) => "h2",
        Role::Paragraph => "p",
        Role::Item => "li",
        Role::Quote => "blockquote",
        Role::Caption => "figcaption",
        Role::Cell(true) => "th",
        Role::Cell(false) => "td",
        _ => return None,
    })
}
