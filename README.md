# Openpaper

Openpaper is a read-later app in development. The browser reader can save
plain-text articles to a self-hosted library, download them on another device,
search them offline, remember your place and export articles as EPUB or JSON.

To save a page to your self-hosted library, [link a signed-in reader
tab](docs/self-hosting.md#send-a-page-from-the-extension) and send visible
text from the extension toolbar. This path has been tested in Chromium.
Leave the linked tab open while sending.

The separate **Browser or desktop** controls save visible text or a URL
with an optional attachment. Those saves stay in the extension by default.
You can also choose a [registered Linux desktop library](packaging/native-host/README.md).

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

- [Serve the reader and API together](docs/self-hosting.md#run-the-reader-and-api-together)
  with one Rust process and a local SQLite database. The API can also
  [run on its own](docs/self-hosting.md#start-the-local-api).
- [Register the first account](docs/self-hosting.md#register-your-account)
  in the reader with **Create account**. Keep the one-time recovery code
  offline. Sign in to [save an article](docs/self-hosting.md#save-an-article).
  On another device, sign in to the same library and choose
  [Download articles](docs/self-hosting.md#download-articles) or enable
  automatic downloads to pick up new articles while the reader is visible.
- [Archive or restore articles](docs/self-hosting.md#archive-or-restore-an-article)
  and [move them into folders](docs/self-hosting.md#organize-articles-in-folders).
  [Name folders](docs/self-hosting.md#name-a-folder) on the server, then
  search and filter by folder or archive status offline.
- [Move an article to Trash](docs/self-hosting.md#move-an-article-to-trash)
  and restore it to Inbox with its original text and folder.
- [Adjust reading style](docs/self-hosting.md#adjust-reading-style) on each
  device. [Find a phrase](docs/self-hosting.md#find-a-phrase-in-an-article)
  without leaving the article. Open **Export and print** for a printable
  copy, EPUB or JSON.
- [Install the web reader](docs/self-hosting.md#install-the-web-reader)
  on a supported phone or computer. Open it once online and download the
  articles you want to read offline.
- [Build the native reader demo](docs/decisions/reader-platform.md#build-and-repeat)
  to exercise Tauri and the synthetic reading workload. The platform notes
  list measured results and outstanding accessibility checks.

See [bootstrap verification](docs/verification/bootstrap.md) for the Rust,
WebAssembly and TypeScript checks.
