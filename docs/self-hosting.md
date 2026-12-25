# Self-host Openpaper

The Rust HTTP service stores accounts, library data and synchronization state
in a SQLite database on your machine. You choose its location. Optional object
storage is planned. SQLite is the currently available server backend.

## Start the local API

From a checkout of this repository, you need Rust 1.98.0 (the pinned toolchain
in `rust-toolchain.toml`), a C compiler and linker for bundled SQLite, and a
shell on macOS or Linux. The following checks use `curl`, Python 3 and the
`sqlite3` command-line tool. With Rustup installed, Cargo selects the pinned
Rust toolchain automatically.

Run from the repository root. Choose a new directory on a local disk with
space for your data and SQLite's journal files. Change the path below to use
another location that only your operating-system account can access.

```sh
umask 077
data="$HOME/openpaper-data"
mkdir -m 700 "$data" &&
  export OPENPAPER_DATABASE="$data/service.db" &&
  cargo run --locked -p openpaper-server
```

The service creates the database and initializes its schema. It listens on
`127.0.0.1:8742` by default and runs in single-user mode. Set `OPENPAPER_PORT`
to use a different port. Single-user mode allows one account and closes
registration after that account is created. Keep this default for personal use.

In another terminal, check that the server answers the protected capabilities
route. The expected status without a session is `401`.

```sh
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' \
  http://127.0.0.1:8742/v1/capabilities
```

## Register your account

Complete registration over loopback before adding a TLS front end. The
packaged browser reader has a sign-in form. Initial registration uses the API.
In the second terminal, set `data` to the same directory you chose above.
The script prompts for a username and a password of at least 12 bytes. It saves
registration's one-time recovery response in a new private file and prints
only the HTTP status. If you changed the port, update the URL in the script.

```sh
umask 077
data="$HOME/openpaper-data"
python3 -c '
import getpass
import json
import sys
import urllib.request

username = input("Username: ")
password = getpass.getpass("Password: ")
body = json.dumps({"username": username, "password": password}).encode()
request = urllib.request.Request(
    "http://127.0.0.1:8742/v1/register", data=body,
    headers={"Content-Type": "application/json"},
)
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
with open(sys.argv[1], "xb") as output:
    with opener.open(request) as response:
        output.write(response.read())
        print("HTTP", response.status)
' "$data/registration.json"
```

Expect `HTTP 200`. The response JSON contains `recovery_code`. Save it in a
protected offline location and remove the temporary response file once you
have verified the saved code. The service does not send email. Keep your
password and recovery code safe. If registration fails before completing, the
script may leave an empty response file. Check the result before retrying.
See [service identity and ownership](decisions/service-auth.md) for details.

## Stop and reopen

Press Ctrl+C in the server terminal. To restart later, use the same checkout,
private directory and port. In a new server terminal, reestablish the database
path before launching.

```sh
umask 077
export OPENPAPER_DATABASE="$HOME/openpaper-data/service.db"
cargo run --locked -p openpaper-server
```

The account and library persist in this file across process restarts. Repeat
the capabilities status check. If you later sign in through your reader, use
your existing account credentials.

## Back up and restore your server data

The service uses SQLite write-ahead logging (WAL). Committed changes may still
be in the adjacent journal file. Use SQLite's backup command to create a
consistent snapshot. Copying the database file alone can omit those changes.
See [SQLite backup documentation](https://www.sqlite.org/backup.html) and
[WAL documentation](https://www.sqlite.org/wal.html).

Stop the API with Ctrl+C and make the backup from its server terminal with
`OPENPAPER_DATABASE` still set. Create a fresh directory for each backup.

```sh
umask 077
test -s "$OPENPAPER_DATABASE" &&
  backup_dir=$(mktemp -d "$HOME/openpaper-backup.XXXXXXXX") &&
  (cd "$backup_dir" && sqlite3 "$OPENPAPER_DATABASE" '.backup service.db') &&
  sqlite3 "$backup_dir/service.db" 'PRAGMA integrity_check;'
```

The backup command must succeed and the integrity check must return `ok`.
Retain backups separately from the original disk in protected storage. They
contain private account and library state. You can now restart normally.

To recover, stop the service and choose an existing backup directory. Restore
into a fresh directory so you can retain the old database and journal files.
In the following commands, replace `backup_dir` with the exact absolute path
of your chosen backup if it is no longer set.

```sh
umask 077
test -s "$backup_dir/service.db" &&
  restored=$(mktemp -d "$HOME/openpaper-restored.XXXXXXXX") &&
  (cd "$backup_dir" && sqlite3 "$restored/service.db" '.restore service.db') &&
  sqlite3 "$restored/service.db" 'PRAGMA integrity_check;'
```

After successful restore and an `ok` check, start the API from the checkout
against the recovered database. Keep the restored path for subsequent starts.

```sh
export OPENPAPER_DATABASE="$restored/service.db"
cargo run --locked -p openpaper-server
```

Your restored account and library state reflect the time of that backup.
Keep the prior data directory until you have verified the recovered state.

## Package the browser reader

For the offline-capable reader, install Node.js 22.18 or newer, npm, the
`wasm32-unknown-unknown` Rust target and `wasm-bindgen-cli` 0.2.129. From the
repository root, run the package build.

```sh
rustup target add wasm32-unknown-unknown
cargo install --locked wasm-bindgen-cli --version 0.2.129
npm ci --prefix browser/glue
npm --prefix browser/glue run build:offline
```

The deployable static reader is in `target/offline-reader/`, including its
service worker. The Rust API only provides HTTP endpoints. Serve the package
with a separate web server from the root of an HTTPS origin and proxy requests
for `/v1/` and `/v2/` at that same origin to `http://127.0.0.1:8742`. The
browser sign-in uses a Secure, HttpOnly session cookie and same-origin requests.
Use HTTPS for the reader, preserve API paths at the proxy and keep the API
listener on loopback. See [service identity and ownership](decisions/service-auth.md)
for cookie and proxy requirements. This is the package and API arrangement for
self-hosting. The quick start above checks the standalone API.

The browser's offline data lives in origin-scoped browser storage, including
its downloaded articles and local work. Changing the HTTPS origin or clearing
browser data affects access to that storage. Server backups cover synchronized
server state. Exporting an article as JSON from the reader creates a separate
portable article file. Preserve local-only work and your desired article
exports separately from the server database backup.
