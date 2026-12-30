use super::*;
use http_body_util::BodyExt as _;
use serde_json::json;
use std::error::Error;

const INDEX: &[u8] = b"<p>Openpaper test reader</p>";
const SCRIPT: &[u8] = b"// Synthetic reader script";

fn entry(path: &str, data: &[u8]) -> Value {
    json!({"path": path, "integrity": format!("sha256-{}", STANDARD.encode(Sha256::digest(data)))})
}

fn write_inventory(root: &Path, value: &Value) -> Result<(), Box<dyn Error>> {
    fs::write(root.join(INVENTORY), serde_json::to_vec(value)?)?;
    Ok(())
}

fn write_package(root: &Path, extra: &[(&str, &[u8])]) -> Result<Value, Box<dyn Error>> {
    let mut entries = Vec::new();
    for (name, body) in [("index.html", INDEX), ("sw.js", SCRIPT)]
        .into_iter()
        .chain(extra.iter().copied())
    {
        fs::write(root.join(name), body)?;
        entries.push(entry(name, body));
    }
    let inventory = json!(entries);
    write_inventory(root, &inventory)?;
    Ok(inventory)
}

#[tokio::test]
async fn verified_memory_snapshot_powers_get_and_head() -> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let kinds = [
        ("reader.css", "text/css; charset=utf-8"),
        ("offline.js", "text/javascript; charset=utf-8"),
        ("openpaper_browser_bg.wasm", "application/wasm"),
        ("reader-dependencies.txt", "text/plain; charset=utf-8"),
        ("manifest.webmanifest", "application/manifest+json"),
        ("apple-touch-icon.png", "image/png"),
        ("icon.svg", "image/svg+xml"),
        ("dm-sans.woff2", "font/woff2"),
        ("newsreader.woff2", "font/woff2"),
    ];
    let extra = kinds.map(|(name, _)| (name, SCRIPT));
    write_package(root, &extra)?;
    fs::write(root.join("unlisted.js"), "synthetic unlisted")?;
    fs::write(root.join("profile.db"), "synthetic database")?;
    let reader = ReaderAssets::load(root)?;
    assert_eq!(reader.files.len(), extra.len() + 2);
    assert!(!format!("{reader:?}").contains("synthetic"));
    fs::write(root.join("index.html"), "replacement")?;
    fs::remove_file(root.join("sw.js"))?;

    for (uri, mime) in [
        ("/", "text/html; charset=utf-8"),
        ("/index.html?cache=1", "text/html; charset=utf-8"),
        ("/sw.js", "text/javascript; charset=utf-8"),
        ("/dm-sans.woff2", "font/woff2"),
        ("/newsreader.woff2", "font/woff2"),
    ] {
        let request = Request::builder().uri(uri).body(Full::new(Bytes::new()))?;
        let reply = reader.response(&request).ok_or("missing asset")?;
        assert_eq!(reply.status(), 200);
        assert_eq!(reply.headers()[CONTENT_TYPE], mime);
        assert_eq!(reply.headers()[CACHE_CONTROL], "no-cache");
        assert_eq!(reply.headers()[X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(
            reply.into_body().collect().await?.to_bytes(),
            if uri.starts_with("/index.html") || uri == "/" {
                INDEX
            } else {
                SCRIPT
            }
        );
    }
    for (name, mime) in kinds {
        let request = Request::builder()
            .method(Method::HEAD)
            .uri(format!("/{name}"))
            .body(Full::new(Bytes::new()))?;
        let reply = reader.response(&request).ok_or("missing asset")?;
        assert_eq!(reply.status(), 200);
        assert_eq!(reply.headers()[CONTENT_TYPE], mime);
        assert_eq!(reply.headers()[CONTENT_LENGTH], SCRIPT.len().to_string());
        assert!(reply.into_body().collect().await?.to_bytes().is_empty());
    }
    for (method, uri, body) in [
        (Method::POST, "/index.html", b"".as_slice()),
        (Method::GET, "/index.html", SCRIPT),
        (Method::GET, "http://example.test/index.html", b""),
        (Method::GET, "example.test:80", b""),
        (Method::GET, "/%69ndex.html", b""),
        (Method::GET, "//index.html", b""),
        (Method::GET, "/other/../index.html", b""),
        (Method::GET, "/unlisted.js", b""),
        (Method::GET, "/profile.db", b""),
        (Method::GET, "/reader-assets.json", b""),
        (Method::GET, "/v1/session", b""),
    ] {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .body(Full::new(Bytes::from_static(body)))?;
        assert!(reader.response(&request).is_none(), "{uri}");
    }
    Ok(())
}

#[test]
fn inventory_must_identify_only_supported_unique_assets() -> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let valid = write_package(root, &[])?;
    for name in [
        "",
        "index",
        ".js",
        "../index.html",
        "nested/script.js",
        "another.html",
        "passwords.txt",
        "other.woff2",
        "nested/dm-sans.woff2",
        "DM-sans.woff2",
        "newsreader.woff",
        "profile.db",
        "reader-assets.json",
        "script.js.map",
        "script%2f.js",
        "UPPER.js",
        "bad name.js",
        "a\\b.js",
        "ä.js",
        &format!("{}.js", "x".repeat(MAX_NAME_BYTES)),
    ] {
        assert!(content_type(name).is_none(), "{name}");
        write_inventory(root, &json!([valid[0], valid[1], entry(name, SCRIPT)]))?;
        assert!(ReaderAssets::load(root).is_err(), "{name}");
    }
    for invalid in [
        json!([]),
        json!([valid[0]]),
        json!([valid[1]]),
        json!([valid[0], valid[1], valid[0]]),
        json!({"assets": valid}),
        json!([valid[0], valid[1], {"path":"other.js", "integrity":4}]),
        json!([valid[0], valid[1], {"path":4, "integrity":"sha256-x"}]),
        json!([valid[0], valid[1], {"path":"other.js"}]),
        json!([valid[0], valid[1], {"path":"other.js", "integrity":"sha256-x", "extra":true}]),
        json!([valid[0], valid[1], null]),
        json!([valid[0], valid[1], entry("missing.js", SCRIPT)]),
        json!([valid[0], entry("sw.js", INDEX)]),
        json!(vec![json!(null); MAX_ASSETS + 1]),
    ] {
        write_inventory(root, &invalid)?;
        assert!(ReaderAssets::load(root).is_err());
    }
    fs::write(root.join(INVENTORY), "[")?;
    assert!(ReaderAssets::load(root).is_err());
    fs::write(root.join(INVENTORY), " ".repeat(MAX_INVENTORY_BYTES + 1))?;
    assert!(ReaderAssets::load(root).is_err());
    assert!(ReaderAssets::load(&root.join("index.html")).is_err());
    Ok(())
}

#[test]
fn inventory_and_assets_must_be_bounded_regular_files() -> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let valid = write_package(root, &[])?;
    fs::create_dir(root.join("folder.js"))?;
    write_inventory(
        root,
        &json!([valid[0], valid[1], entry("folder.js", SCRIPT)]),
    )?;
    assert!(ReaderAssets::load(root).is_err());

    let oversized = File::create(root.join("oversized.wasm"))?;
    oversized.set_len(MAX_ASSET_BYTES as u64 + 1)?;
    write_inventory(
        root,
        &json!([valid[0], valid[1], entry("oversized.wasm", SCRIPT)]),
    )?;
    assert!(ReaderAssets::load(root).is_err());

    let zeros = vec![0; MAX_ASSET_BYTES];
    let data = [entry("a.wasm", &zeros), entry("b.wasm", &zeros)];
    for name in ["a.wasm", "b.wasm"] {
        File::create(root.join(name))?.set_len(MAX_ASSET_BYTES as u64)?;
    }
    write_inventory(root, &json!([data[0], data[1], valid[0], valid[1]]))?;
    assert!(ReaderAssets::load(root).is_err());
    Ok(())
}

#[cfg(unix)]
#[test]
fn rejects_symlink_root_inventory_and_assets() -> Result<(), Box<dyn Error>> {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("pkg");
    fs::create_dir(&root)?;
    write_package(&root, &[])?;
    let alias = dir.path().join("alias");
    symlink(&root, &alias)?;
    assert!(ReaderAssets::load(&alias).is_err());
    symlink(&alias, root.join("unlisted"))?;
    assert!(ReaderAssets::load(&root).is_ok());

    let inventory = root.join(INVENTORY);
    let moved = root.join("other-inventory.json");
    fs::rename(&inventory, &moved)?;
    symlink(&moved, &inventory)?;
    assert!(ReaderAssets::load(&root).is_err());
    fs::remove_file(&inventory)?;
    fs::rename(&moved, &inventory)?;

    let asset = root.join("index.html");
    let moved = root.join("other-index.html");
    fs::rename(&asset, &moved)?;
    symlink(&moved, &asset)?;
    assert!(ReaderAssets::load(&root).is_err());
    Ok(())
}
