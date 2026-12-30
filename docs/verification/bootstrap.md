# Bootstrap verification

Use the Rust toolchain in the root manifest and Node 22 or newer on Linux
x86_64 with Clang available for the Wasm profiling runtime. The browser glue
gates build the decoder with stable Rust and generate its JavaScript bindings
with `wasm-bindgen`. Install the browser prerequisites from the repository
root.

```sh
rustup target add --toolchain 1.98.0 wasm32-unknown-unknown
cargo +1.98.0 install --locked --version 0.2.129 wasm-bindgen-cli
npm --prefix browser/glue ci
./gates tools hygiene
export PATH="${XDG_CACHE_HOME:-$HOME/.cache}/full-lint/tools/bin:$PATH"
```

Run `./browser-gates.sh` in the same shell at the root.
Run the native fixture suite with `cargo test --locked --test bootstrap`.

The root Wasm target declaration adds the same fixture suite to the measured
Rust gates. Install the pinned toolchain as the reusable Rust workflow does.

```sh
rustup toolchain install nightly-2026-06-01 --profile minimal \
  --target wasm32-unknown-unknown --component llvm-tools-preview
```

Full Lint builds its coverage runner from the pinned wasm-bindgen-cli
crate. Run `./gates tools code` at the root, then run `./gates` for all
gates or `./gates wasm-coverage` for Wasm coverage alone. To run inside
headless Chrome, set `WASM_BINDGEN_USE_BROWSER=1` and point `CHROMEDRIVER` at the
driver matching the installed browser.

## Test the packaged browser paths

After installing the browser prerequisites, replace the example path with
your Chromium executable. The browser workflow uses the revision installed
by the locked Playwright package. Run these commands at the repository root.

```sh
export CHROMIUM_PATH=/path/to/chromium
npm ci --prefix tests/platform/reader-proof --ignore-scripts
npm --prefix tests/platform/reader-proof run anchors
npm --prefix browser/glue run test:web-offline
cargo build --locked -p openpaper-server
node tests/platform/web-offline/reader-service.mjs
node tests/platform/web-offline/reader-service.mjs --capture
node tests/platform/web-offline/reader-service.mjs --hosted
node tests/platform/web-offline/reader-service.mjs --multi
node tests/platform/web-offline/reader-service.mjs --form
node tests/platform/web-offline/reader-service.mjs --archive
node tests/platform/web-offline/reader-service.mjs --trash
node tests/platform/web-offline/reader-service.mjs --folders
export OPENPAPER_CHROMIUM="$CHROMIUM_PATH"
npm --prefix browser/glue run test:extension-capture
node tests/platform/extension-capture/installed.mjs
node tests/platform/extension-capture/toolbar.mjs
node tests/platform/web-offline/reader-service.mjs --extension
node tests/platform/web-offline/reader-service.mjs --automatic
```

The offline reader test opens **Export and print** with the keyboard and
checks the JSON, EPUB and print actions. It changes the font, line spacing,
width and alignment, then checks the same text stays in view on a narrow
screen. An offline reload must preserve the choices. Resetting them must
leave **Large type** on.

The same offline test checks **Find in article** against the original
Unicode text. It wraps through repeated matches, finds an accented phrase
near the end at 320 × 480, and verifies that the selection stays in view.
Closing the panel or returning to the list must remove the highlight.
The article must remain a single text node with unchanged contents.

The quote tests compare a selection against its original article after
changes to the page. The reader tests use temporary profiles and a local
service with synthetic data. The `--capture` case sends one snapshot twice
from a separate session and checks for one article after an offline reload.
The `--form` case drops the server's first successful receipt, reloads the
sender, retries through the signed-in form and checks for an identical
request, the same receipt and exactly one article on a second device. It
also checks how two tabs recover from competing saves and a discarded retry.
The extension test checks both packages and runs their shared capture code
in Chromium on a local test page.

The `--trash` case creates a folder and files an article using the reader.
The Rust service commits the Trash move but the test proxy drops its reply.
The browser must send identical bytes only after an explicit retry. A fresh
device and an offline reload must find the text in Trash under the same
folder. After the second device restores the article, the first must see
one copy in Inbox with the original text and folder.

The `--archive` case drops a successful archive response after the Rust
service commits it. A second browser must see the article in Archive before
the first retries. Reloading the first browser and downloading the feed
must leave the retry under user control. The explicit retry must send
identical bytes and return the original receipt. The second browser moves
the article back to Inbox. The first must see the change with the article
open, then read the original text offline.

The `--folders` case queues two real folder frames with IDs that sort in
reverse order. It loses the first receipt, reopens the page and checks the
retry bytes and device order. A stale button in a second tab cannot send
the next change. The feed must contain each creation once. Archiving and
restoring the article must then use the next two device sequences.
The first reader moves the article into the second folder, assigns a
Unicode name and verifies the assignment receipt. A separate profile
checks all four folder filters and the name on both selectors, reloads
from its own service worker offline and verifies the name and full
article. Offline readers cannot assign names. The second reader reconnects and
moves the article to **No folder**. The first reader must show the new
location after downloading without closing the article. Finally, an
expired session during a folder name lookup must remove the second
profile's library and leave the first profile's open article alone.

The `--hosted` case starts the Rust binary with `OPENPAPER_WEB_ROOT`
pointing to the packaged reader. It checks the root GET and HEAD responses,
confirms the inventory stays private and opens the app directly on the API
port. Chromium creates the first account at a width of 320 pixels, checks
that the recovery code is cleared on acknowledgement and verifies that
single-user registration closes. The `--multi` case drops a successful
registration response, verifies that signing in works without resubmission
and checks that a taken name allows another choice. Both runs verify the
installable manifest, sign in, download one article from two identical
submissions and reopen the article and icons offline.

Use the full pinned Chromium build for the [installed extension
tests](../../tests/platform/extension-capture/README.md). The `--extension`
case links a signed-in tab using the toolbar, captures a separate loopback
page and loses the first successful response. A retry from another tab must
send the same bytes and receive the original receipt. The second browser
profile downloads one copy, then reopens it offline. Stopping the reader
must prevent the next send from reaching the server.

The `--automatic` case takes the second reader offline before the toolbar
save. It checks automatic delivery on reconnect, reading through the next
scheduled update and persisted opt-out. A separate fault rejects a feed
request and stalls the follow-up session response. The reader must return
to sign-in without displaying the previous account.

The automatic case also verifies every public file against
`reader-assets.json`, checks that Chromium parses the manifest without
installability errors and decodes all four reader icons offline.
It stops short of installing an app on the host operating system.

After editing [the vector artwork](../../browser/glue/icons/openpaper.svg),
use the pinned Chromium executable in `CHROMIUM_PATH` to regenerate the
reader and extension icons. Review the PNGs and rebuild both packages.

```sh
node tests/platform/web-offline/render-icons.mjs
npm --prefix browser/glue run build:offline
npm --prefix browser/glue run build:extension
```

## Verify the Full Lint revision

Both reusable Rust workflows and the local gate launcher use the full-lint merge
commit `5cb959929f23fb3eaab486c5a80c5ddce35349f5`.

Run `./gates version` to fetch the pinned checkout into the local cache and
print the revision. Run `./gates sync --check` to verify the managed files.

To use a local checkout instead, set `FULL_LINT_DIR`. The launcher uses that
checkout directly. Verify its revision, tree and clean working state.

```sh
export FULL_LINT_DIR=/path/to/full-lint
test "$(git -C "$FULL_LINT_DIR" rev-parse HEAD)" = \
  5cb959929f23fb3eaab486c5a80c5ddce35349f5
test "$(git -C "$FULL_LINT_DIR" rev-parse 'HEAD^{tree}')" = \
  c8de206338a7ee75c254b939f1d4037485a53fa7
test -z "$(git -C "$FULL_LINT_DIR" status --porcelain)"
```

Openpaper and the generated gate files from full-lint use the MIT license.
