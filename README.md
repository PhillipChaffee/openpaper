# Openpaper

Openpaper is a read-later app in development. The browser reader can save
plain-text articles to a self-hosted library, download them on another device,
search them offline, remember your place and export articles as EPUB or JSON.

The Chrome and Firefox extensions can save visible page text or a URL with
an optional attachment. A save stays in the extension's own library by default. You can
also send it to a [registered Linux desktop library](packaging/native-host/README.md).
Neither destination automatically uploads the save to the web reader.

## Build the reader and extensions

From the repository root, use Rust 1.98.0 and Node.js 22.18 or newer.

```sh
rustup target add wasm32-unknown-unknown
cargo install --locked wasm-bindgen-cli --version 0.2.129
npm ci --prefix browser/glue
npm --prefix browser/glue run build:offline
npm --prefix browser/glue run build:extension
```

The builds replace the contents of these generated directories.

| Package | Output |
| --- | --- |
| Browser reader | `target/offline-reader/` |
| Chrome extension | `target/extension/chrome/` |
| Firefox extension | `target/extension/firefox/` |

## Run Openpaper

- [Start the Rust API](docs/self-hosting.md#start-the-local-api) with a local
  SQLite database and register the first account.
- [Serve the reader](docs/self-hosting.md#package-the-browser-reader) and
  proxy the API under the same HTTPS origin. Sign in to
  [save an article](docs/self-hosting.md#save-an-article).
  On another device, sign in to the same library and choose
  [Download articles](docs/self-hosting.md#download-articles).
- [Build the native reader demo](docs/decisions/reader-platform.md#build-and-repeat)
  to exercise Tauri and the synthetic reading workload. The platform notes
  list measured results and outstanding accessibility checks.

See [bootstrap verification](docs/verification/bootstrap.md) for the Rust,
WebAssembly and TypeScript checks.
