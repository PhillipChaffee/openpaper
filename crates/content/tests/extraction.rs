//! Checks the public preparation boundary on native and browser targets.

use openpaper_content::{Policy, Source, prepare};

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test::wasm_bindgen_test_configure!(run_in_browser);

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn extracts_article_without_active_content() {
    let original = include_bytes!("../../../tests/fixtures/html/bee-garden-hostile.html");
    let source = Source::new("text/html", original.to_vec(), "fixture");
    let prepared = prepare(source, Policy::default());
    assert_eq!(
        prepared.reader().text(),
        "Bee garden\nThe lavender attracts workers before midday.\nCount visits along the sheltered border."
    );
    assert_eq!(prepared.original().bytes, original);
    assert_eq!(
        prepared.reader().identity().to_string(),
        "791da8c3f568f93bbcbd0db796c18b9082eeca24d58e32baa27447c9acc0d6aa"
    );
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn preserves_structure_metadata_and_inert_references() {
    use openpaper_content::{Node, Quality, Role};
    let html = r#"<html lang="ar" dir="rtl"><head><title>T</title><meta name="author" content="A"><meta property="og:site_name" content="S"><meta property="article:published_time" content="D"></head><main><h3>🙂</h3><ol><li>item</li></ol><blockquote>quote</blockquote><figure><figcaption>caption</figcaption></figure><table><tr><th>heading<td>value</table><pre><code>x</code></pre><math>m</math><img src="https://example.org/i" alt="image"><a href="https://example.org/a">link</a><a class="thread-reference" href="https://example.org/thread">partial</a><video src="https://example.org/v"></video><br><a href="file:///ignored">literal</a><img alt="fallback"><div hidden>hidden</div><!-- omitted --></main></html>"#;
    let output = prepare(
        Source::new("text/html", html.as_bytes().to_vec(), "fixture"),
        Policy::default(),
    );
    let meta = output.metadata();
    assert_eq!(
        (
            &*meta.title,
            &*meta.author,
            &*meta.site,
            &*meta.date,
            &*meta.language,
            &*meta.direction
        ),
        ("T", "A", "S", "D", "ar", "rtl")
    );
    assert!(matches!(
        output.nodes().first(),
        Some(Node::Group(Role::Heading(3), _))
    ));
    assert!(output.nodes().iter().any(|node| matches!(node, Node::Image(url, alt, _) if url.as_str()=="https://example.org/i" && alt=="image")));
    assert_eq!(
        output.flags(),
        [Quality::PartialThread, Quality::RemoteVideo]
    );
    assert!(output.reader().text().contains("literalfallback"));
    assert!(!output.reader().text().contains("hidden"));
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn preserves_original_on_degradation_and_revision_on_correction() {
    use openpaper_content::Quality;
    for (mime, bytes, limit, flag) in [
        ("text/plain", vec![0xff], 1, Quality::Encoding),
        ("text/plain; charset=utf-16", vec![0], 1, Quality::Encoding),
        ("application/pdf", vec![0], 1, Quality::Unsupported),
        ("text/html", vec![0], 0, Quality::SizeLimit),
    ] {
        let source = Source::new(mime, bytes, "fixture");
        let output = prepare(source.clone(), Policy { byte_limit: limit });
        assert_eq!(output.original(), &source);
        assert_eq!(output.flags(), [flag]);
        assert!(output.source_map().is_empty());
    }
    let original = Source::new(
        "TEXT/PLAIN; charset=UTF-8",
        "🙂e\u{301}\r\n".as_bytes().to_vec(),
        "upload",
    );
    let output = prepare(original.clone(), Policy::default());
    let corrected = output.corrected("edited".into());
    assert_eq!(output.reader().text(), "🙂e\u{301}\r\n");
    assert_eq!(corrected.reader().text(), "edited");
    assert_eq!(corrected.original(), &original);
    assert_ne!(corrected.reader().identity(), output.reader().identity());
    assert!(corrected.source_map().is_empty());
    assert!(
        output
            .reader()
            .contains(output.source_map()[0].canonical_scalars[0])
    );
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn markdown_runs_through_the_same_projection() {
    let markdown = "# Heading\n\n|a|b|\n|-|-|\n|1|2|\n\n`code` and $x$.\n\n<script>discard</script>\n\ntext[^1]\n\n[^1]: footnote";
    let output = prepare(
        Source::new("text/markdown", markdown.as_bytes().to_vec(), "fixture"),
        Policy::default(),
    );
    assert!(output.reader().text().contains("Heading"));
    assert!(output.reader().text().contains("footnote"));
    assert!(!output.reader().text().contains("discard"));
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn limits_nested_subtrees() {
    use openpaper_content::Quality;
    let deep = format!(
        "{}<p>a</p><p>b</p>{}",
        "<div>".repeat(126),
        "</div>".repeat(126)
    );
    let output = prepare(
        Source::new("text/html", deep.into_bytes(), "fixture"),
        Policy::default(),
    );
    assert_eq!(output.flags(), [Quality::DepthLimit]);
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn remote_capture_retains_authorized_text_without_claiming_completeness() -> Result<(), String> {
    use openpaper_content::{NetworkRef, Quality, Reference};
    let url =
        NetworkRef::parse("https://www.youtube.com/watch?v=abc").ok_or("expected valid URL")?;
    let article = Source::new("text/plain", b"authorized transcript".to_vec(), "capture");
    let baseline = prepare(article.clone(), Policy::default());
    for (reference, flag) in [
        (Reference::Video(url.clone()), Quality::RemoteVideo),
        (Reference::Thread(url), Quality::PartialThread),
    ] {
        let mut source = article.clone();
        source.reference = Some(reference);
        let result = prepare(source, Policy::default());
        assert_eq!(result.reader().text(), "authorized transcript");
        assert_ne!(result.reader().identity(), baseline.reader().identity());
        assert_eq!(result.flags(), [flag]);
        assert!(result.asset_requests().is_empty());
    }
    for url in [
        "file:///x",
        "https://user@example.org",
        "https://:password@example.org",
        "relative",
    ] {
        assert!(NetworkRef::parse(url).is_none());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn decodes_entities_and_maps_original_bytes_and_parsed_scalars_separately() {
    use openpaper_content::Origin;
    let html = "<article><p>🙂&amp;<img src='https://example.org/a' alt='A'></p><p>b</p></article>";
    let out = prepare(
        Source::new("text/html", html.as_bytes().to_vec(), "fixture"),
        Policy::default(),
    );
    assert_eq!(out.reader().text(), "🙂&A\nb");
    assert_eq!(out.asset_requests().len(), 1);
    assert_eq!(
        out.source_map()[0].origins,
        [Origin::ParsedText(vec![0, 0])]
    );
    assert_eq!(out.source_map()[1].origins, [Origin::ParsedAlt(vec![0, 1])]);
    assert_eq!(out.source_map()[2].origins, [Origin::Separator]);
    let mut end = 0;
    for mapping in out.source_map() {
        let bytes = mapping.canonical_scalars[0].encode();
        let mut start_bytes = [0; 8];
        start_bytes.copy_from_slice(&bytes[..8]);
        let mut end_bytes = [0; 8];
        end_bytes.copy_from_slice(&bytes[8..]);
        assert_eq!(u64::from_le_bytes(start_bytes), end);
        end = u64::from_le_bytes(end_bytes);
    }
    assert_eq!(end, 5);
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn resolves_relative_assets_and_ignores_excluded_article_ancestors() -> Result<(), String> {
    use openpaper_content::NetworkRef;
    let html = "<nav><article>decoy</article></nav><aside role='doc-footnote'><article>supplement</article></aside><article><img src='../a' alt='A'><img alt=''><span lang='ar'><a href='file:///x'>B</a></span><span dir='rtl'>C</span></article>";
    let mut src = Source::new(
        "text/html; profile=article; charset=utf-8",
        html.as_bytes().to_vec(),
        "browser",
    );
    src.observed_url = Some(NetworkRef::parse("https://example.org/dir/page").ok_or("base")?);
    let output = prepare(src, Policy::default());
    assert_eq!(output.reader().text(), "ABC");
    assert_eq!(output.asset_requests()[0].as_str(), "https://example.org/a");
    let frames = prepare(
        Source::new("text/html", b"<frameset></frameset>".to_vec(), "browser"),
        Policy::default(),
    );
    assert!(frames.nodes().is_empty());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn preserves_visible_html_footnotes_and_their_scalar_origin() -> Result<(), String> {
    use openpaper_content::Origin;
    use openpaper_core::ScalarOffset;

    let html = concat!(
        "<article><p>水<a role='doc-noteref' href='#n'>①</a></p>",
        "<aside>Sidebar</aside><aside role='doc-footnote' hidden>Hidden</aside>",
        "<aside id='n' role='doc-footnote'>🙂e&#x301;<script>discard</script></aside>",
        "<span>After</span><div hidden><aside role='doc-footnote'>Ancestor hidden</aside></div></article>",
    );
    let source = Source::new("text/html", html.as_bytes().to_vec(), "fixture");
    let prepared = prepare(source, Policy::default());
    assert_eq!(prepared.reader().text(), "水①\n🙂e\u{301}\nAfter");
    assert_eq!(
        prepared.reader().identity().to_string(),
        "699e2037c0a4a8373246173e013badfe0b2667649746306119282680ea445ff4"
    );
    let mapping = prepared
        .source_map()
        .iter()
        .find(|mapping| mapping.origins == [Origin::ParsedText(vec![3, 0])])
        .ok_or("missing parsed source location for footnote")?;
    let range = mapping.canonical_scalars[0];
    assert_eq!(
        <[ScalarOffset; 2]>::from(range).map(ScalarOffset::get),
        [3, 6]
    );
    Ok(())
}
