# Openpaper

Openpaper is a read-later app in development. The browser reader can save
plain-text articles to a self-hosted library, download them on another device,
search them offline, remember your place and export articles as EPUB or JSON.

On an ordinary web page in Chrome or Firefox, select a passage if you want
to start reading there later. Open the extension toolbar and choose
**Save visible page text** to save to the extension library. Choose
**Read saved page** to open the offline text copy. It opens at your passage
if the extension captured your selection. The copy stays in this browser
profile on this device. To reopen it, look under **Saved receipts** and
choose the page title, or the source host if the page has no title.

Choose **Jump to passage** if available, or **Read from start**. Very long
articles have **Previous part** and **Next part** where available. The browser
prints only the displayed part, with its part number visible.

To write about a saved passage, choose **Passage note** in the saved copy.
Write your note, choose **Save note**, then **Done** to return to the article.
**Cancel** discards edits since your last save. If another tab changed the note,
choose **Review latest note**, compare it with your draft, and edit your draft
before saving it over the latest version. To delete the saved note, choose
**Remove note**, then **Remove permanently**, or **Keep note** to cancel.
The note stays in this extension profile. The original site, connected library
and other devices cannot see it through this feature.

After reloading the original article, open the extension from the toolbar and
expand **Saved receipts**. If the receipt offers **Select on this page**, it
shows the notice “This site can see your selection.” Clicking the button
selects the passage and scrolls it into view if needed. If you’re on a
different page, the text or spacing has changed, or the page is unsupported,
Openpaper may be unable to select it. For older passages that cross text
elements without a record of the original spacing, only the saved title is
available. Click the title to read the passage offline.

If a saved copy is unavailable because it could not be verified, open another
entry under **Saved receipts** or save the original article again.

Open **Other save options** to save a URL or attach a file.
You can also choose a [registered Linux desktop library](packaging/native-host/README.md).
URL-only saves, saves with an attached file, desktop saves and sends to a
linked reader have no saved-page link in the extension.

To read a page on another device, [link a signed-in reader
tab](docs/self-hosting.md#send-a-page-from-the-extension) and choose **Send page
text to reader**. Leave the linked tab open while sending. On your phone or
computer, sign in to the same library and download the articles in **Settings**.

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
  [Download articles](docs/self-hosting.md#download-articles) in **Settings**
  or enable automatic downloads to pick up new articles while the reader is visible.
- [Archive or restore articles](docs/self-hosting.md#archive-or-restore-an-article)
  and [move them into folders](docs/self-hosting.md#organize-articles-in-folders).
  [Name folders](docs/self-hosting.md#name-a-folder) on the server, then
  search and filter by folder or archive status offline.
  [Organize a selection of articles](docs/self-hosting.md#organize-a-selection-of-articles)
  from the current results in Folio.
- [Move an article to Trash](docs/self-hosting.md#move-an-article-to-trash)
  and restore it to Inbox with its original text and folder.
- [Sync Favorites across devices](docs/self-hosting.md#sync-favorites).
- [Sync reading positions](docs/self-hosting.md#sync-reading-positions)
  to pick up an article on another device.
- [Adjust reading style](docs/self-hosting.md#adjust-reading-style) on each
  device. [Find a phrase](docs/self-hosting.md#find-a-phrase-in-an-article)
  without leaving the article. Open **Export and print** for a printable
  copy, EPUB or JSON.
- [Highlight passages, add notes and download them](docs/self-hosting.md#highlights-and-notes)
  in the local reader.
- [Sync highlights and notes](docs/self-hosting.md#sync-highlights-and-notes)
  for an individual article.
- [Find saved passages from the Notes shelf](docs/self-hosting.md#find-saved-passages-in-notes).
- [Install the web reader](docs/self-hosting.md#install-the-web-reader)
  on a supported phone or computer. Open it once online and download the
  articles you want to read offline.
- [Build the native reader demo](docs/decisions/reader-platform.md#build-and-repeat)
  to exercise Tauri and the synthetic reading workload. The platform notes
  list measured results and outstanding accessibility checks.

See [bootstrap verification](docs/verification/bootstrap.md) for the Rust,
WebAssembly and TypeScript checks.
