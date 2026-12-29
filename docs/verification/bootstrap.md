# Bootstrap verification

Use the Rust toolchain in the root manifest and Node 22 or newer on Linux
x86_64 with Clang available for the Wasm profiling runtime. The browser glue
gates build the decoder with stable Rust and generate its JavaScript bindings
with `wasm-bindgen`. On macOS, [verify a local Full Lint checkout](#verify-the-full-lint-revision)
before the first gate. Install the browser prerequisites from the repository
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

## Verify the Full Lint revision

Both reusable Rust workflows and the local gate launcher use the full-lint merge
commit `ed75925c3387abc6c40507b1891683d244655c3f`.

On macOS, the launcher's first download requires GNU `mv -T`. To use the
system tools, set `FULL_LINT_DIR` to a local checkout before running the
first gate. The override uses that checkout directly. Verify its revision,
tree and clean working state.

```sh
export FULL_LINT_DIR=/path/to/full-lint
test "$(git -C "$FULL_LINT_DIR" rev-parse HEAD)" = \
  ed75925c3387abc6c40507b1891683d244655c3f
test "$(git -C "$FULL_LINT_DIR" rev-parse 'HEAD^{tree}')" = \
  738af3c6f91fb646e4aed84e4ce8f4ad346b1067
test -z "$(git -C "$FULL_LINT_DIR" status --porcelain)"
```

Openpaper and the generated gate files from full-lint use the MIT license.
