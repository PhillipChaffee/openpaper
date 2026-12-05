# Bootstrap verification

Use the Rust toolchain in the root manifest and Node 22 or newer on Linux
x86_64 with Clang available for the Wasm profiling runtime. Install npm
dependencies with `npm --prefix browser/glue ci`.
Run `./gates tools`, `./gates` and `./browser-gates.sh` at the root.
Run the native fixture suite with `cargo test --locked --test bootstrap`.

The root Wasm target declaration adds the same fixture suite to the measured
Rust gates. Install the pinned toolchain and test runner as the reusable Rust
workflow does:

```sh
rustup toolchain install nightly-2026-06-01 --profile minimal \
  --target wasm32-unknown-unknown --component llvm-tools-preview
cargo +1.98.0 install --locked --version 0.2.129 wasm-bindgen-cli
```

Run `./gates wasm-coverage` for that gate alone. To run inside headless
Chrome, set `WASM_BINDGEN_USE_BROWSER=1` and point `CHROMEDRIVER` at the
driver matching the installed browser.

Both installer profiles come from full-lint revision
`45ed09c14ad9fab891c2dcbbd2f956f63d8712e6`. Until that revision is
published, set `FULL_LINT_DIR` to a clean checkout at this commit.
Check the source before running the installer or the gates:

```sh
test "$(git -C "$FULL_LINT_DIR" rev-parse HEAD)" = \
  45ed09c14ad9fab891c2dcbbd2f956f63d8712e6
test -z "$(git -C "$FULL_LINT_DIR" status --porcelain)"
```

The generated CI callers require that commit on the upstream forge.

The original Openpaper code uses the proposed MIT license, pending owner
confirmation before publication. Generated gate files come from full-lint
under its MIT license.
