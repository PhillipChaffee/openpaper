# Reader platform feasibility

Use Tauri 2.13.0 with Leptos 0.8.23 as the reader candidate. The same
WebAssembly build renders the standalone browser reader and the native app.
This is a feasibility decision. Minimum supported OS and engine versions
remain open until boundary devices, assistive technologies and all desktop
platforms have passed the same scenarios.

## What the fixture tests

The P04 clay-kiln mixed and hostile HTML fixtures supply the English sentence,
Arabic measurement and literal source excerpt. The proof adds CJK, a combining
accent and an emoji. Each of 100 sections repeats a seven-word sentence 72
times, for 50,400 body words before the introduction. Each section references
a distinct generated 32 × 32 RGB glaze swatch. Decode is verified for every
image. These small local images measure article layout and resource count;
they do not model 100 full-resolution photographs.

Rust inserts saved strings into text nodes. The reader derives local image
paths from integer asset indices. The local window can invoke one read-only
command, `host_capabilities`, whose response contains the boolean
`nativeReader`. The release CSP permits local assets, Wasm and native IPC.
Remote originals, navigation to saved URLs and arbitrary commands are outside
this shell. A frame is unnecessary for rendering saved content.

## Measured runs

All times are milliseconds. The useful-content mark is the first animation
frame after mounting the article. The browser runner reloads once before the
measurement. The native runner uses bundled assets. Selection latency is
the 95th percentile of 30 selections cycling through the mixed-script
introduction and identical sentences in the first and last article sections.
After each animation frame, the probe verifies both endpoint nodes, both
offsets and the exact text. Manual handle dragging and clipboard integration
still require device checks.

| Runtime and device | Observed result | Useful | Selection p95 |
| --- | --- | ---: | ---: |
| Chrome 158.0.8127.108, macOS 26.6.1 arm64 | Exact selection, 200% type without horizontal overflow at 320 px, 100 decoded images, no external request | 49.3 | 17.4 |
| Tauri / WKWebView, macOS 26.6.1 arm64 | Bundled article, exact selection, 200% type, permitted typed query, rejected unknown command | 285 | 7 |
| Android 15 API 35 emulator, WebView 124.0.6367.219 | Installed debug APK, bundled article and all native probe checks | 182.9 | 19.7 |
| iPhone 17 Pro simulator, iOS 26.5 | Installed app showed heading, mixed-language passage and large-type button | Pending | Pending |
| Windows / WebView2 | Runtime pending | Pending | Pending |
| Ubuntu 24.04 amd64 container / WebKitGTK 2.52.6, virtual display | Bundled article and all native probe checks | 1,760 | 55 |
| Safari and Firefox web | Runtime pending | Pending | Pending |
| Physical iPhone, iPad and Android | Runtime pending | Pending | Pending |

The host was a Mac15,8 with an Apple M3 Max, 16 CPU cores and 64 GiB RAM.
Docker Desktop exposed 16 CPUs and 12,528,717,824 bytes RAM to its Linux VM.
The amd64 container used that VM without further CPU or RAM caps. The Android
emulator reported four CPUs and 2,531,992 KiB guest RAM. The iPhone simulator
shared the host resources. The Android selection rerun used the installed
page and retained its original useful-content mark. Runtime floors remain
open. macOS native timing came from the packaged-origin diagnostic runner. Its click toggles the same control used by the separate Chrome keyboard
test. The simulator screenshot establishes visual rendering only.

## Build and repeat

Install Rust 1.98.0 with the wasm32-unknown-unknown target, wasm-bindgen CLI
0.2.129, Node 22.18 or newer, and Tauri CLI 2.13.0. Run from the repository
root unless a step specifies a different directory.

```sh
node tests/platform/reader-proof/build.mts
python3 -m http.server 41827 --bind 127.0.0.1 --directory crates/ui/dist
```

In another terminal, install the proof-only driver and exercise the real
browser. Set CHROMIUM_PATH to an installed Chrome executable, or install
Playwright's matching Chromium browser before running the proof.

```sh
npm --prefix tests/platform/reader-proof ci
npm --prefix tests/platform/reader-proof run proof -- http://127.0.0.1:41827
cargo run --locked -p openpaper-native --features custom-protocol --example reader_probe
```

The native probe is a separate development executable. It uses the real host
configuration, embedded frontend and command dispatcher. It reads results
from the WebView after completing the scenario. Production builds do not
register a diagnostic command. Third-party notices and exact source archive
links are packaged in the frontend.

From `crates/native`, generate the native projects using
`cargo tauri ios init --ci` or `cargo tauri android init --ci`. Platform SDKs,
Android NDK 29 and CocoaPods/XcodeGen on macOS are required as appropriate.
Then use `cargo tauri ios build --target aarch64-sim --debug --no-sign --archive-only`
or `cargo tauri android build --target aarch64 --debug --apk`.
The official generators recreate their platform projects from the committed
configuration. Repeating both initializations in a clean scratch directory
preserved the hashes of the native manifest, build script, Tauri permissions
configuration and Rust source files. No Swift or Kotlin product rules were
added.

## Assistive technology qualification

Repeat on VoiceOver with Safari, macOS WKWebView and iOS; TalkBack with
Android; NVDA with WebView2; and Orca with WebKitGTK. No screen-reader pass
has been recorded.

1. Read the page title and navigate by headings to “Clay kiln”.
2. Navigate to the large-type button and activate it. Check the announced
   pressed state and verify that text remains readable at 200%.
3. Read from the English introduction into Arabic, CJK and the emoji. Select
   across the paragraphs, copy, and compare with the fixture's exact text.
4. Move past an image by its alternate text, then read the literal markup
   excerpt. Verify that the source text exposes no interactive controls.
