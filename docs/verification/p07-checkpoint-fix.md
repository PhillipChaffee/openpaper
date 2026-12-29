# P07 confirmed checkpoint fix

## Cloud and revisions

- Provider: Cloud, Linux x86-64, overlayfs.
- Environment ID: `ccarenv_b64_Y2NhcmVudl8zMGU3NTc5ZGI1Njg4MTkxYTNlN2UyMDJmNDI4NWNmYg`.
  The status response supplied no saved environment name, source configuration,
  or published version. The user authorized this verified Cloud instance and
  matching repository origin.
- Origin: <https://github.com/PhillipChaffee/openpaper>.
- Base: `openpaper-native-storage` at
  `489e6b4dac8da1fbe6dfe1e1fb5d199debf3f413`. Its parent is
  `e1d12c6cf9390329db59cea6aa89f4a94d9e2ea9` and its tree is
  `453245239adcbc54de6cb3423bd47a397a6b5ad5`.
- Head: the commit containing this report on
  `openpaper-p07-confirmed-checkpoint`. Resolve its exact SHA with
  `git log -1 --format=%H -- docs/verification/p07-checkpoint-fix.md`.
  The linked worktree started at the exact base. The integration branch was
  outside this fix.
- Toolchain: Rust 1.98.0 and the checkout of full-lint at
  `99fd5562da923b3550b652f5c64c7888bf100c0b` via `FULL_LINT_DIR`.
  `./gates tools code` and `./gates tools hygiene` exited 0.

## Scope and regression

`Store::confirmed_checkpoint(ReplicaBinding)` returns a
`ConfirmedCheckpoint` containing the checked projection and its opaque
resume cursor from one database read transaction. A correctly bound replica
before its first page returns an empty projection and `None`. An unbound
or foreign replica receives `ForeignLibrary`. The existing
`Store::confirmed_state` delegates to this read and returns the projection.
The API reads the existing cursor rows and uses the existing write path.

The integration test reopens the store and uses its returned cursor to apply
the second nonempty page. It checks that the first record position is below
the page high-water mark and that the next page creates no local outbox
entries. An injected SQLite trigger aborts the cursor write after the change
insert. The API returns the original cursor and projection after the failure
and the page succeeds on retry. The cursor edge-case test also verifies empty
page advancement without a position or projection change.

Run the focused regression with:

```sh
cargo test --locked -p openpaper-storage --test capture_durability receipt_and_page_are_owner_bound_and_atomic -- --exact
```

- RED: exit 101 on the exact candidate after adding the test, with Rust
  `E0599` for the absent method.
- GREEN: exit 0 after implementing the API, with one test passed. The final
  storage suite also passed both updated integration tests.

## Storage verification

```sh
cargo test --locked -p openpaper-storage
cargo clippy --locked -p openpaper-storage --all-targets -- -D warnings
RUSTDOCFLAGS="-D warnings" cargo doc --locked -p openpaper-storage --no-deps
cargo llvm-cov --locked -p openpaper-storage --fail-under-lines 95 --fail-under-regions 95 --fail-under-functions 95
```

All four commands exited 0 on the final Rust changes. The storage suite had
31 passing top-level tests and three child entry points ignored by the
top-level harness and invoked by their parent tests. Strict Clippy initially
flagged the length of an expanded test. Moving initialization cases into the
existing edge-case test resolved it.

| Axis | Covered | Coverage |
| --- | ---: | ---: |
| Lines | 802 / 812 | 98.77% |
| Regions | 1,333 / 1,401 | 95.15% |
| Functions | 88 / 88 | 100% |

The stable host build emitted no branch counters.

## Workspace verification

```sh
./gates format lint doc tests coverage cognitive file-length hygiene
./gates tests coverage
```

The initial command exited 1. Format, Clippy, Rustdoc, cognitive complexity,
file length, and 15 hygiene gates passed. The initial host tests and coverage
failed to link the native package because the user-local Debian development
packages had dangling links to GTK and related runtime libraries. Adding
scratch links to the existing Cloud libraries let both gates build. The
desktop lifecycle test then failed because WebKit expected its subprocesses
at a system path. A private mount overlay mapped the extracted helpers at
that path, and scratch XDG directories let the native app and window manager
start. The final `./gates tests coverage` exited 0, including the desktop
lifecycle test. The Cloud system install was outside this setup.

The link check could not connect to the Instapaper reference URL and received
HTTP 403 for the existing HTTP Mozilla MPL link. The online advisory and
license gates reached the Cargo and npm inventories, then failed on Cloud
network denials at OSV and deps.dev. The Cargo deny advisory, license and ban
gates passed. The project used its pinned configurations for all gates. In total, 22 of
25 selected gates passed after retrying the native setup. Three gates remain
unresolved due to network errors.

`cargo llvm-cov --locked --workspace --no-run` exited 0 and printed
the following totals from the final run's existing profiles.

| Axis | Covered | Coverage |
| --- | ---: | ---: |
| Lines | 1,780 / 1,800 | 98.89% |
| Regions | 2,711 / 2,814 | 96.34% |
| Functions | 230 / 232 | 99.14% |

## Platform limits

This run used Cloud Linux overlayfs. Earlier APFS and real Chrome runs are
candidate evidence. This round did not rerun browser, Wasm, or mobile suites.
Native NTFS, native ext4 and physical power loss are unqualified. Independent
Cloud review remains pending.
