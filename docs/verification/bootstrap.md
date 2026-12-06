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

Both reusable Rust workflows and the local gate launcher use full-lint revision
`86d4cbc73b139ffe6922c021d3c390236895f56b`. For a local checkout, set
`FULL_LINT_DIR` to a clean checkout at this commit. Check the source before
running the gates:

```sh
test "$(git -C "$FULL_LINT_DIR" rev-parse HEAD)" = \
  86d4cbc73b139ffe6922c021d3c390236895f56b
test "$(git -C "$FULL_LINT_DIR" rev-parse 'HEAD^{tree}')" = \
  8a7e37aaedda2190d42255a1f30c2dc55d75544b
test -z "$(git -C "$FULL_LINT_DIR" status --porcelain)"
```

The generated CI callers require that commit on the upstream forge.

The original Openpaper code uses the proposed MIT license, pending owner
confirmation before publication. Generated gate files come from full-lint
under its MIT license.
