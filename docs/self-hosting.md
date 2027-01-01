# Self-host Openpaper

The Rust HTTP service stores accounts, library data and synchronization state
in a SQLite database on your machine. You choose its location. Optional object
storage is planned. SQLite is the currently available server backend.

## Run the reader and API together

[Build the browser reader](#package-the-browser-reader) once, then start
the Rust service from the repository root. Use a private folder outside
the generated package for the database. This example creates that folder
if needed and reuses it on subsequent starts.

```sh
umask 077
data="$HOME/openpaper-data"
mkdir -p -m 700 "$data" &&
  OPENPAPER_WEB_ROOT="$PWD/target/offline-reader" \
  OPENPAPER_DATABASE="$data/service.db" \
  OPENPAPER_MODE=single \
  cargo run --locked -p openpaper-server
```

Open `http://127.0.0.1:8742/` on this computer. Choose **Create account**
to [register locally](#register-your-account) before exposing
the service through a proxy. Return to sign-in when ready. The reader
and the API now share one address. For access from a phone or another
computer, forward an HTTPS origin to the loopback listener as described
in [service identity and ownership](decisions/service-auth.md).

Point `OPENPAPER_WEB_ROOT` at a trusted, complete build. During startup
the service reads `reader-assets.json`, verifies each listed file against
its checksum and keeps the verified contents in memory. A missing or
mismatched file prevents startup. Keep the package stable during startup
and restart the service after replacing the package. The inventory limit
is 64 KiB, with up to 256 public files, 16 MiB per file and 32 MiB total.
Leave the variable unset for an API-only server.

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
  export OPENPAPER_MODE=single &&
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

Complete registration over loopback before adding a TLS front end.

1. Open your local reader while it can reach the service. Choose **Create
   account** beside **Sign in**.
2. Enter a username, a password and the same password again. The username
   can take 1 to 128 UTF-8 bytes and the password 12 to 1,024 UTF-8 bytes.
   Select **Create account** to submit.
3. Save the one-time recovery code offline before leaving the page.
   Acknowledge that you saved it. Sign in with your username and password.

If a name is taken, choose **Create account** again to try a different
one. If registration is closed, use an existing account. A lost response
may mean the server already created the account. Try signing in before
submitting another request. The reader never resends the form on its own.
The service cannot show the same recovery code again.

### Register through the API

If you run the standalone API, you can register from a terminal instead.
Skip this step if you already created your account in the reader.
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
password and recovery code safe. If the registration request disconnects or the
response cannot be saved, the service may already have created your account.
Use the sign-in check below before retrying. A successful sign-in means that
registration committed. If it did, a missing one-time recovery code cannot be
retrieved by repeating registration. Keep your password safe. If sign-in fails,
check the credentials and service status before retrying registration with a
new response filename.
See [service identity and ownership](decisions/service-auth.md) for details.

## Verify account identity

Save this helper in your private data directory. It prompts for credentials,
uses an authenticated session to read the server, account and library IDs, then
signs out. The password, session cookie and CSRF token stay in memory. The
helper prints a status message and can save an identity reference for recovery
checks. Adjust `base` if you changed the local port.

```sh
umask 077
cat > "$data/verify-identity.py" <<'PY'
import getpass
import json
from pathlib import Path
import sys
import urllib.error
import urllib.request

base = "http://127.0.0.1:8742/v1/"
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
credentials = json.dumps({
    "username": input("Username: "),
    "password": getpass.getpass("Password: "),
}).encode()
try:
    login = urllib.request.Request(base + "login", data=credentials,
                                   headers={"Content-Type": "application/json"})
    with opener.open(login, timeout=10) as response:
        cookie = response.headers["Set-Cookie"].split(";", 1)[0]
        csrf = json.load(response)["csrf"]
    try:
        session = urllib.request.Request(base + "session", headers={"Cookie": cookie})
        with opener.open(session, timeout=10) as response:
            info = json.load(response)
        identity = {key: info[key] for key in ("server", "account", "library")}
    finally:
        logout = urllib.request.Request(base + "logout", data=b"{}", headers={
            "Cookie": cookie, "X-CSRF-Token": csrf,
            "Content-Type": "application/json",
        })
        with opener.open(logout, timeout=10):
            pass
except urllib.error.HTTPError as error:
    sys.exit(f"Account check failed (HTTP {error.code}).")

mode = sys.argv[1]
if mode == "record":
    with Path(sys.argv[2]).open("x") as output:
        json.dump(identity, output)
    print("Authenticated identity recorded.")
elif mode == "compare":
    with Path(sys.argv[2]).open() as saved:
        if json.load(saved) != identity:
            sys.exit("Identity differs from the recorded account.")
    print("Authenticated server, account and library match.")
elif mode == "check":
    print("Authenticated account verified.")
else:
    sys.exit("Choose check, record or compare.")
PY
python3 "$data/verify-identity.py" check
```

## Stop and reopen

Press Ctrl+C in the server terminal. To restart later, use the same checkout,
private directory and port. In a new server terminal, reestablish the database
path before launching.

```sh
umask 077
export OPENPAPER_DATABASE="$HOME/openpaper-data/service.db"
export OPENPAPER_MODE=single
cargo run --locked -p openpaper-server
```

The account and library persist in this file across process restarts. Repeat
the authenticated account check above using your existing credentials.

## Back up and restore your server data

The service uses SQLite write-ahead logging (WAL). Committed changes may still
be in the adjacent journal file. Use SQLite's backup command to create a
consistent snapshot. Copying the database file alone can omit those changes.
See [SQLite backup documentation](https://www.sqlite.org/backup.html) and
[WAL documentation](https://www.sqlite.org/wal.html).

Before stopping the API, create a fresh backup directory in the second
terminal. Run the helper to capture the authenticated identity reference in
that directory and keep the helper alongside it. Set `data` to the directory
of your current service database if it differs from the default below.
Repeat these commands for every new backup.

```sh
umask 077
data="$HOME/openpaper-data"
backup_dir=$(mktemp -d "$HOME/openpaper-backup.XXXXXXXX") &&
  python3 "$data/verify-identity.py" record "$backup_dir/identity.json" &&
  cp "$data/verify-identity.py" "$backup_dir/verify-identity.py"
```

Expect `Authenticated identity recorded.` Stop the API with Ctrl+C in the
server terminal. Return to the second terminal and create the database snapshot
in the same backup directory. Keep `data` and `backup_dir` from the previous
commands.

```sh
umask 077
export OPENPAPER_DATABASE="$data/service.db"
test -s "$OPENPAPER_DATABASE" &&
  test -s "$backup_dir/identity.json" &&
  test -s "$backup_dir/verify-identity.py" &&
  test ! -e "$backup_dir/service.db" &&
  (cd "$backup_dir" && sqlite3 "$OPENPAPER_DATABASE" '.backup service.db') &&
  sqlite3 "$backup_dir/service.db" 'PRAGMA integrity_check;'
```

The backup command must succeed and the integrity check must return `ok`.
If either step fails, start another backup in a fresh directory.
Retain backups separately from the original disk in protected storage. They
contain private account and library state. You can now restart normally.

To recover, stop the service and choose an existing backup directory. Restore
into a fresh directory so you can retain the old database and journal files.
In the server terminal, set `backup_dir` to the exact absolute path of your
chosen backup before running the following commands.

```sh
umask 077
test -s "$backup_dir/service.db" &&
  restored=$(mktemp -d "$HOME/openpaper-restored.XXXXXXXX") &&
  (cd "$backup_dir" && sqlite3 "$restored/service.db" '.restore service.db') &&
  sqlite3 "$restored/service.db" 'PRAGMA integrity_check;' &&
  cp "$backup_dir/verify-identity.py" "$restored/verify-identity.py"
```

After successful restore and an `ok` check, start the API from the checkout
against the recovered database. Keep the restored path for subsequent starts.

```sh
export OPENPAPER_DATABASE="$restored/service.db"
export OPENPAPER_MODE=single
cargo run --locked -p openpaper-server
```

In the second terminal, set `backup_dir` to the absolute path of the selected
backup. Sign in with your original account credentials and compare the restored
identity against the reference in the backup.

```sh
python3 "$backup_dir/verify-identity.py" compare "$backup_dir/identity.json"
```

Expect `Authenticated server, account and library match.` Your restored account
and library state reflect the time of that backup. Keep the prior data
directory until you have verified the recovered state.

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
service worker. Opening the package shows the Openpaper library and sign-in
controls. The synthetic reader workload is built separately in
`target/offline-reader-proof/` by `npm --prefix browser/glue run test:web-offline`.
You can [run the reader and API together](#run-the-reader-and-api-together)
or serve the package separately at the root of an HTTPS origin. When using
a separate web server, proxy requests
for `/v1/` and `/v2/` at that same origin to `http://127.0.0.1:8742`. The
browser sign-in uses a Secure, HttpOnly session cookie and same-origin requests.
Use HTTPS for the reader, preserve API paths at the proxy and keep the API
listener on loopback. See [service identity and ownership](decisions/service-auth.md)
for cookie and proxy requirements.

## Install the web reader

Open the reader over HTTPS. For development on this computer, you can use
a loopback address. Opening `index.html` directly from disk will not work.
Serve `manifest.webmanifest` as `application/manifest+json`, the icons as
`image/png` and `sw.js` as JavaScript. Keep the manifest, service worker
and start page together at the root of the reader.

1. Use the browser's **Install** or **Add to Home Screen** command where
   available. You can also keep reading in a regular browser tab.
2. Launch Openpaper from its icon while online. Sign in if prompted.
   The installed app can have separate storage from the browser tab.
3. Open **Settings**, choose **Download articles** and wait for the download
   to finish. Open an article and try reopening it with the network
   disconnected before relying on your offline copy.

Installing the reader does not turn on automatic downloads. The reader
checks for new articles while visible if you turn that option on. To use
the browser extension, keep a signed-in tab open in that browser profile.

## Save an article

While signed in and online, open **Save an article**. Enter a title, paste the
article text and choose **Save to library**. You can include an HTTP or HTTPS
source URL. The reader stores the URL as a reference. It does not fetch the
page. Remove any private query parameters before saving.

The browser keeps one pending article for this account and library until the
server confirms the save. After confirmation the reader starts downloading
updates if a download is not already running. On a different device, sign in
to the same library and choose **Download articles** in **Settings**.

If confirmation fails, keep the browser data intact. After reconnecting,
reload the same reader and choose **Retry save**. This sends the same request
so the server can return the original receipt. Opening the reader alone
does not send a pending save. If another tab has a pending article, follow
the review link to resolve it without leaving your current draft.

To abandon a retry, open **Stop retrying** and choose **Remove pending copy**.
This removes the local pending copy. An article already accepted by the
server stays in the library.

## Send a page from the extension

Build the [reader and extension](../README.md#build-the-reader-and-extensions)
from the same revision. Use a browser profile you control and a reader you
trust.

- In Chrome, open **Manage extensions**, enable **Developer mode**, choose
  **Load unpacked** and select `target/extension/chrome/`.
- In Firefox, open `about:debugging#/runtime/this-firefox`, choose **Load
  Temporary Add-on** and select `target/extension/firefox/manifest.json`.
  Firefox removes temporary add-ons on restart. See the
  [Firefox consent and qualification notes](../tests/platform/extension-capture/firefox-consent.md).

After rebuilding, reload the updated extension in your browser. Updating
the reader alone leaves the previous capture code in place. To keep local
notes private, the extension skips page text and selections on Openpaper
reader tabs. Open the original article in another tab to save its text.
You can still link or disconnect a reader, save an address with **Save URL**
and [download your notes](#highlights-and-notes).

### Save to the extension on this device

Open Openpaper from the toolbar on the article page and choose **Save visible
page text**. The extension saves the title, visible top-frame text and URL,
omitting the query and fragment. Open **Other save options** to enter a
**Page URL** and choose **Save URL**, or use **Attach a file** to include a file.
Leave **Desktop library ID** blank for extension storage. Open **Saved
receipts** to check completed saves. These saves stay in the extension library
on this device. To use a [registered Linux desktop library](../packaging/native-host/README.md),
enter its ID and grant the requested permissions.

### Send to your self-hosted reader

1. Sign in to your reader at its HTTPS address. For local development,
   use a loopback address. In **Settings**, select **Allow extension saves in
   this tab**.
2. In that tab, open the extension and select **Link this reader**. Under
   **Web reader**, check the origin, account and library before choosing
   **Confirm link**. The library code shows the last six characters of the
   library ID. Hover over the code for the full ID, which is also available
   to screen readers. Leave the reader tab open.
3. Open the extension on the article in a different tab. Check the destination
   under **Web reader** and choose where to save this article.
   - **Send page text to reader** saves it to the root Inbox by default. Wait for
     **Saved to your reader**.
   - **Save to Archive** files it directly in Archive. Wait for **Saved to
     Archive**. Choose this for each article you want to archive. When you open
     the popup, the button appears if the linked reader tab's invitation still
     matches and no delivery is pending. When you click it, Openpaper checks
     both conditions again before reading the page.
   - Select **Choose folder** to browse confirmed folders from the linked reader
     tab while its invitation is active. Browsing reads only that tab's folder
     choices. It grants no automatic page access and sends no article.
     In **Folder in your reader**, every folder is numbered in creation order
     across all pages. The number distinguishes duplicate names. The second
     folder appears as `Travel · Folder 2` if named Travel or `Folder 2` if unnamed.
     Use **Next folders** or **Previous folders** to change pages, or **Cancel**
     to leave without saving.
     If a folder is missing or has changed, choose **Download articles** in
     the linked reader tab. Return to the article tab and open **Choose folder**
     again.
     Check the selected folder and the reader identity shown under **Web reader**.
     Choose **Save to folder** for this save only. Wait for **Saved to folder.**
   - Select **Choose tags** to open **Tags in your reader**. It lists confirmed
     tags from the linked reader tab with up to 16 checkboxes per page. Numbers
     distinguish tags with the same name. Use **Next tags** and **Previous tags**
     to select across pages. Review your choices and uncheck any you want to
     remove. If a tag is missing or has been renamed, choose **Download articles**
     in the linked reader tab, then reopen **Choose tags** on the article tab.
     With 1 to 64 tags checked, choose **Save with tags** to send this page to
     the root Inbox. Wait for **Saved with tags.** To leave without saving,
     choose **Cancel**. The selection applies only to this page. Folder and
     Archive saves are separate choices.
4. On your phone or another computer, sign in to the same library. In
   **Settings**, choose **Download articles** or turn on automatic downloads.

All four actions send the title, visible top-frame text and source address
through the linked tab. They omit the URL query and fragment, forms, hidden
or editable content, files and selection annotations. The stored article,
including its metadata, must fit in 256 KiB. Review the page first. Text on
a page you signed in to may contain private information. The reader handles
authentication. Opening Openpaper from the toolbar gives it temporary access
to that tab.

Firefox requests [permission to send page addresses and
content](../tests/platform/extension-capture/firefox-consent.md) when you
choose to share an article or retry a pending delivery. Declining stops a
new send before the extension reads the page and keeps any pending copy
local. Local extension saves need neither sharing permission.

If delivery is unconfirmed, the extension keeps one pending article in this
browser profile. Opening the popup or linking the reader never sends it
automatically. Check the pending title and destination. If the reader tab
closed or reloaded, repeat the linking steps at the same origin with the
same account and library. Choose **Retry send**, **Retry archive** or
**Retry folder save** to resend the original capture with its original
destination, even from a different page. A folder retry keeps the chosen
folder even if it is no longer available. If an older server cannot confirm
folder saves, update it before retrying. The copy stays pending without
falling back to Inbox.
**Original folder save confirmed** means the reader acknowledged the original
save receipt. Any later move stays in effect.

An interrupted tagged save stays pending with the exact tags you selected.
Choose **Retry tagged save** to resend the original article with those tags.
When the reader acknowledges the original receipt, the popup shows
**Original tagged save confirmed.** Later edits stay in effect. If an older
server lacks support for tagged saves, the copy stays pending. The extension
never sends it to Inbox without the selected tags. Upgrade the server before
retrying.

If an older server cannot confirm Archive, the copy stays pending. The
extension never retries it as an Inbox save. Update the server before
choosing **Retry archive**. If the server already saved the article, retrying
confirms the original receipt, even if you have since moved the article to
Inbox or Trash or deleted it. Those changes stay in effect. To discard only
the local copy, open **Stop retrying** and choose **Remove pending copy**.

Choose **Stop receiving extension saves** in the reader to turn off that
tab's invitation. Use **Disconnect** in the extension to forget the reader
once you have resolved any pending send.

## Download articles

Sign in, open **Settings** and choose the matching account under **Saved
account and library**. Select **Download articles** while online. The reader
saves each verified page to browser storage. After you update both the reader
and server, each page can contain up to 64 changes within 1 MiB. Older
servers return up to two changes at a time. The reader may request fewer
changes when approaching local limits or retry a page with fewer changes
when it exceeds the local article or storage limits. Each request, including
a retry, counts toward the 64-request limit per download. If the reader
pauses at that limit, select **Download articles** again to continue. Once
downloaded, articles can be searched, read, printed or saved individually as
JSON or EPUB.

In **Settings**, turn on **Download new articles automatically while this tab is visible**
to receive new articles without pressing the button each time. This preference
starts off and applies to this browser's signed-in device,
account and library. The reader checks immediately, every 30 seconds
after a successful check, and when a connected tab becomes visible again.
An open reader that loses its connection also checks on reconnect.

Automatic checks pause when the tab is hidden or offline. After an error,
the reader gradually increases the delay up to eight minutes. You can still
choose **Download articles** to try sooner. Uncheck the option to stop
automatic checks and leave downloaded articles in place. A browser opened
from an offline cache must first verify its session online.

When the reader opens offline, the saved articles remain available and
**Download articles** stays disabled. After reconnecting, reload the page
so the service can verify the session. Sign in again if prompted.

The current [reader](../crates/browser/src/resources.rs) accepts new
plain-text items, moves between Inbox, Archive and Trash, folder creation and
changes to an article's folder. Downloads also include new tags, tags added
to or removed from articles, and changes to article order. In the installed
Folio reader you can edit tags and
[move an article in Manual order](#move-an-article-in-manual-order).

The reader downloads from the start of the library's change history. A
checkpoint can hold up to 256 articles and 4,096 article events within
4 MiB, including metadata and change records. Each item's serialized body
must fit in 256 KiB. A download can reach the byte limit before the
article count.

The download stops if the change stream has been replaced, a local limit
prevents further progress or the reader encounters an unsupported change
such as a permanent deletion or a text replacement. The last verified page
stays saved. Retrying preserves that checkpoint without skipping changes.
Keep the browser data intact and export any local articles you need to
preserve.

## Browse and search your reading list

Choose **Reading list** (shown as **Library** in the compact layout) for
Inbox articles. Open an article and toggle its star to find it again in
**Favorites**. Choose **Unread** for articles with no recorded
reading progress or **In progress** for unfinished articles with progress.
Stars start local to this browser’s selected account and library. You can
[sync Favorites](#sync-favorites) across devices. Reading list percentages,
your local bookmark, reading pace, colors and font preferences stay in this
browser. You can also share your exact place in an article if you turn on
reading position sync. An installed reader can have separate browser storage.

Choose **Search library** on the compact layout or press `/` while browsing
the library to focus search. Enter your query and press Enter. Search runs on
this device over downloaded articles in the selected list, including **Archive**,
alongside any active list filters. No query goes to an external search service.
**Notes** and **Find in article** use their own search rules.

Separate words with spaces to require every word somewhere in the title or
article text. Matching ignores case and accents. Put a phrase in double quotes
to match consecutive words in order. For example,
`title:"cafe studio" body:雪 domain:EXAMPLE.org` finds “Café studio” in the
title and `雪` in the article text when the saved source is on `example.org`
or a subdomain such as `news.example.org`. A host such as `notexample.org`
falls outside that domain. Articles without a saved URL can match text searches
but are excluded by a domain filter.

Attach `title:` or `body:` directly to the word or quoted phrase it applies to.
To search for an operator as text, quote the whole expression, as in
`"title:blue"`. Use at most one `domain:` with a bare hostname, without a
scheme or path. A search can contain up to 32 terms and 1,024 UTF-8 bytes.
Each phrase word counts separately, and the domain counts as one term.

Open **Search tips** in **Library settings** for examples. If **Invalid search**
appears, edit the query and press Enter again. For example, change an empty
`body:` to `body:kiln`. Choose
**Clear search** in the wide layout or **Cancel search** in the compact
layout to remove the query. Press Escape to clear search in either layout.

Each shelf total counts all articles downloaded in this reader in the selected
library that belong to that shelf. Articles still on the server are counted
only once downloaded. Searching or filtering leaves the totals unchanged.
**Reading list** (**Library** on compact screens) counts Inbox articles.
**Archive** counts archived articles and **Trash** counts trashed articles.
**Favorites** counts starred articles in Inbox and Archive. Its total can stay
blank until the reader confirms which articles are starred.

In the compact Inbox, look below the list for **Folder** when it shows
**All folders**, and for **Show articles**, when those controls are available.
In the installed reader, open **Settings** and check **Condensed list** for
smaller rows without article previews. Uncheck it to restore the usual rows
and previews. This choice stays on this device and can follow you across tabs
for this site in the same browser profile. Article text and print stay the same.

## Sync Favorites

The **Favorite on this device** star works offline. Sync starts unchecked.
In each browser or installation, sign in to the same account and library.
On your phone, use the server’s HTTPS address. In **Settings**, choose
**Download articles** and check **Sync favorites**. This shares existing
stars on downloaded
articles, sends future choices and retrieves shared choices. The star is
now called **Favorite**. Automatic downloads are optional.

Change stars offline, then reconnect. Reload if the reader opened offline.
Sign in again if prompted. If an update is missing, choose **Download
articles** again to continue pending work and check for changes. Older
services without Favorites support keep choices local. Update your service
and reader if needed. The service keeps the newer accepted choice if an
outdated one arrives. After refreshing, choose the star again if desired.

Uncheck **Sync favorites** to keep visible stars and stop future sync here.
Unsent changes may be discarded. Requests already sent may finish. Stars
saved on the server or other devices remain there.

## Sync reading positions

In each browser or installed reader, sign in to the same library. Open
**Settings** and check **Sync reading positions**. The option starts unchecked
and applies independently of Favorites and automatic downloads. Your existing
bookmark stays local when you enable it. Move within an article after enabling
sync to share your new reading place with the library.

Open the same article on another device with sync enabled. The reader checks
for a shared place on opening the article, after a manual or automatic download,
and on reconnect while the article is open. While you read, sending changes
can take up to 15 seconds. If the reader offers a different shared place,
choose **Resume from other device** to go there or **Stay here** to dismiss
the offer for this opening. Neither choice sends an update. The shared place
may be earlier or later in the text.

You can keep reading offline. Reconnect to send movements made while sync
was enabled. Reload if the reader opened offline and sign in again if
prompted. Older services without reading position support keep your place
local. Uncheck **Sync reading positions** to stop syncing on this device.
Your local bookmark and any reading position already saved on the server
remain in place.

## Adjust reading style

Open a downloaded article and expand **Reading style**. Under **Text size**,
choose **Small**, **Standard**, **Slightly larger**, **Large** or **Extra large**.
The reader keeps your place as the text moves.

The **Large type** shortcut switches to **Large** from any smaller size.
It stays active at **Large** and **Extra large**. Press it at either size
to return to **Standard**.

You can also choose a serif, sans-serif or monospace font, adjust line
spacing and width, or justify the text. **Reset reading style** restores
those defaults and leaves your text size unchanged.

These choices apply to this browser profile on this site, including when
offline. If the browser blocks local storage, you can still change how the
current article looks. Other devices keep their own settings.

In the installed reader, open a downloaded article. If your browser supports
and allows full screen, choose **Enter full screen** under **Reading style**.
The panel closes and focus moves to the text at your reading place. To leave,
reopen **Reading style** and choose **Exit full screen**, or use your browser’s
exit control. Full screen works offline. Each article opens with full screen
off until you turn it on. The reader never saves or syncs that choice. If the
browser declines, you can keep reading and try again.

Expand **Export and print** to choose **Save article JSON**, **Save EPUB**
or **Print article**. The display settings leave the saved text and print
layout unchanged.

## Find a phrase in an article

Open **Find in article** and type a word or phrase. Press **Enter** or
choose **Find**. Use **Previous match** and **Next match** to move between
results. Press **Escape** to close the search and keep your reading place.

The search looks for adjacent whole words in the downloaded text. For
example, `cafe lantern` finds “CAFÉ lantern”. The reader uses the same
word boundaries and accent handling as library search. Enter up to 32
words within 1,024 UTF-8 bytes. Punctuation alone does not count as a word.

This search works offline. It never sends the query to your server or
changes the article. Closing the panel clears the query and highlight.
The browser can still remember your reading position.

## Read an article summary

Open a downloaded article and expand **Summary** at the bottom. The reader
ranks sentences by recurring words in the article in a dedicated background
worker on your device. It works offline without an online model or sending
the article anywhere for summarization. There are up to four excerpts, in
ranked order. Each is matched to the exact downloaded article text, including
its original spelling and punctuation.

- Choose **Jump to sentence** to close Summary and move to that source passage.
- Choose **Show in article**, if available, to mark the sentences in the text.
  The marks remain visible when you close Summary. Reopen it and choose
  **Show in article** again to clear them, or leave the article. Browsers
  without support for these marks can still show the excerpts and jump to them.
- Summary offers **Highlight** and **Add note** only when local highlighting
  is available for this exact article. Choose **Highlight** to save a passage
  or **Add note** to open its note editor. A new note is saved only when you
  choose **Save note**. These [highlights and notes](#highlights-and-notes)
  belong to this library, this browser or installation and this exact article
  version. They stay local unless you enable [note sync](#sync-highlights-and-notes)
  for the article. The temporary Summary marks are never saved or synced.

Close Summary or press **Escape** while it is selecting key sentences to
stop the request.
Reopen it to try again. If the summary reports that it is unavailable,
choose **Retry**. The reader cannot summarize articles over 256 KiB of
text or if the required browser worker fails. Short or unpunctuated text
may yield **No key sentences were found in this article.** Incomplete
sentences, standalone links and very long sentences are skipped. You
can still read and use the available article tools in these cases.

## Highlights and notes

Open a downloaded article in the browser or installed reader. Select a
passage with the mouse or your usual text selection controls, then choose
**Highlight selection**. After selecting text with the keyboard, press
**Tab** to reach the button (**Option+Tab** on a Mac if needed), then
**Enter** or **Space** to activate it.

Expand **Highlights and notes** to see saved excerpts and notes.

- Choose **Add note** or **Edit note**, type in **Note** and choose
  **Save note**. Clear the text and choose **Save note** to keep the
  highlight without its note.
- Choose **Jump to passage** to return to the highlighted text.
- Choose **Remove highlight**, then **Confirm removal** to remove the
  highlight and its note.

If a highlight changes in another tab, choose **Refresh highlights**.
Review the latest saved note and any unsaved draft before saving or
confirming removal again. If the highlight was removed, you can copy
your draft or choose **Cancel**.

When the list contains highlights, choose **Notes format** and select
Plain text, Markdown, HTML or JSON. Choose **Export notes** to download
a separate file containing the saved excerpts and notes for this article.
The reader checks the latest saved notes on each attempt. The filenames
are `openpaper-notes.txt`, `openpaper-notes.md`, `openpaper-notes.html`
and `openpaper-notes.json`. If the export fails, try again with the
article open. **Print article** and **Save article JSON** leave out notes.

Your saved highlights and notes work offline and belong to the selected
library, this browser or installation and this exact article version.
They stay in this browser by default. Clearing browser or site storage
removes local notes and highlights. Copies already synced to the server
remain there. Each notes download creates a separate, portable file
that you can keep or share yourself.

## Sync highlights and notes

In both browsers, sign in to the same library and download the same exact
article version. In **Highlights and notes**, open **Note sync** and
choose **Enable note sync** for that article in each browser separately.
The browser must allow Openpaper to record this permission in site storage.
Enabling shares existing and future saved highlights, their selected passages,
notes and removals for this article with the library’s server. Unsaved drafts
and Notes search queries stay local. Favorites and reading position sync
have their own settings.

With note sync enabled, the reader checks for changes when you open the article
online with a verified sign-in, after saving highlights, notes or removals in
that opening and on reconnect while the article is open. Choose **Sync now**
to check manually. If the reader opened from its offline cache, use
**Sync now** or reconnect while the article is open to verify the session
and start syncing. Note sync has no periodic checks or background sync.
You can keep editing and removing highlights offline. Older services
without note sync support still allow local highlights and notes.

If your session expires, unsent changes stay in the old saved copy on this
browser. Signing in again creates a separate local copy. It cannot send
the old copy’s unsent changes or inherit its note sync permission.

1. Copy any drafts. In **Highlights and notes**, choose **Export notes**
   for each affected article. Exports include saved notes and highlights
   only. Make a separate record of any removals. In **Settings**, open
   **Library details** and note the **Local copy** identifier.
2. Reload and sign in to the same account and library in the same browser
   profile or installation. To find the old copy later, open **Settings**.
   Use **Saved account and library** to select it and check the identifier
   in **Library details**. Open the downloaded article to copy or export
   your saved notes. This copy has local tools only.
3. In the new signed-in copy, choose **Download articles** in **Settings**.
   Open the same article version. To sync it, choose **Enable note sync**
   and review the server’s notes. Reapply any unsent edits or removals you
   still want by hand.

Choose **Pause note sync** to stop syncing this article in this browser.
Choose **Resume note sync** to restart sync and share changes made during
the pause, including removals. Pending requests may already have reached
the server. Copies already saved there remain in place.

If the browser cannot record permission, you can still save highlights and
notes locally as long as the library's browser storage remains available.
If the permission alone was lost, sync stops and saved local notes remain.
Allow this site's storage again if blocked, then reopen the article. If
**Pause note sync** is still shown, choose it. Choose **Enable note sync**
or **Resume note sync**, as offered. Keep your stored data intact while
recovering note sync. Clearing all site data can erase local notes and
downloaded articles. Copies already saved on the server remain there.

If the reader reports that the server is limiting requests, your saved
changes and any saved review choice stay in this browser. Wait a minute,
then choose **Sync now**. The reader does not schedule a timed retry.

If you remove a highlight before the server confirms its creation, the reader
may report **No changes to send**. The last sync found no server entry for
that request. Future syncs check for a late copy without resending the
removed text.

If **Note sync** shows **Review changes**, compare the two versions of the
highlight, including any removal. Copy any note text you want to preserve
before making a choice.

- **Keep this browser’s version** shares your saved version with the server.
- **Keep the server’s version** replaces your saved version here.

Either choice replaces the other version, and keeping a removal removes
the highlight and its note. If the displayed versions have changed, choose
**Sync now** and review the latest versions before choosing again. If sync
is interrupted or unavailable, keep your local work and try syncing again
when the connection or service recovers.

## Find saved passages in Notes

1. Return to the library and choose **Notes** in the sidebar or bottom
   navigation. Saved highlights and notes appear grouped by article.
2. Enter words or a double-quoted phrase in **Search notes**, then choose
   **Search**. Results include matches in saved excerpts and note text.
   Choose **Clear** to browse all saved passages again.
3. Choose **Open passage** under a result to open its exact highlighted
   occurrence, even if the same words appear elsewhere in the article.
   Choose **Back to articles** to return to the same Notes results.

Notes searches saved highlights from the selected library and this browser or
installation, for the exact verified article versions available here. Articles
in Trash and unsaved note drafts are excluded. Search works offline when you
have verified downloads. Search queries stay in this browser. Synced notes
appear here once they have been saved locally.

## Read at a steady pace

Open **Paced reading** beside **Find in article**. The panel shows the word at
your current reading place. Choose **Play** to move through the article one
word at a time, or use **Previous word** and **Next word** to move manually.
Choose **Pause** to keep your place, or **Restart** to return to the beginning.

Choose a rate from 100 to 600 words per minute. The browser remembers the
rate locally when storage is available. Playback also works offline and when
local storage is blocked. Closing the panel, leaving the article, switching
away from the tab or printing pauses playback. Reopen the panel and choose
**Play** whenever you want to continue. Press **Escape** to close the panel.

## Archive or restore an article

Open a downloaded article in a signed-in reader while online. Choose
**Archive** to move it out of Inbox. The article stays open, and you can
still read it offline. To bring it back, choose **Move to Inbox**.

When a library contains archived articles, **Show articles** lets you
choose **Inbox**, **Archive** or **All**. Search works inside the selected
view. On another device, download articles or turn on automatic downloads
to see the change. Each browser displays only the changes it has received
from the service.

If a move needs confirmation, the list names the article. Open it in the
same browser and choose **Retry archive** or **Retry move to Inbox**.
The browser reuses the original request, even if a download
already shows the change. Opening an article or downloading again never
resends a pending move. Keep the original sign-in and browser data until
the server confirms it.

## Move an article to Trash

Update the reader on every device before you use Trash. Earlier versions
stop downloading when they reach a Trash event. If this happens, open the
updated reader online and choose **Download articles** to continue.

Open an article in Inbox or Archive and choose **Move to Trash** while
signed in and online. The article stays open. To find it later, open
**Show articles** and choose **Trash**. Inbox, Archive and All exclude it.
You can still search Trash, filter it by folder and read downloaded text
offline.

Choose **Restore to Inbox** to bring back the article with its original
text and folder. Restore it before choosing a different folder or
archiving it. Trash retains the article on the server and in downloaded
copies. It does not erase the data.

If a reply is lost, open the article in the original browser. Select
**All folders** and check Inbox, Archive and Trash if necessary. Choose
**Retry move to Trash** or **Retry move to Inbox** to confirm the original
request. Download articles on your other devices to see the result.

## Manage tags on an article

In the installed Folio reader, open a downloaded article and expand **Tags**
below the text. Offline or in a local-only library, you can see the tags
from the last verified download. To edit tags, go online and sign in to
the matching account and library. Restore an article from Trash before
editing its tags.

- To create a tag, select **New tag** under **Choose a tag**, enter a
  **Tag name** and choose **Create and add**.
- To reuse a tag, select it and choose **Add tag**. Repeat for each tag
  you want on the article. Archiving the article keeps all its tags.
- To give a numbered tag its first name, select it, enter the **Tag name**
  and choose **Save tag name**. The first name saved for your account in
  this library is permanent. You can add the tag with or without a name.
- To remove a tag from this article, select it and choose **Remove tag**.
  The tag stays in the library and on other articles that use it.

If you lose confirmation, go online with the same account and library in
the original browser or installation. Return to the article list. If a
**Waiting for confirmation** notice appears above the articles, choose
**Retry tag change**. This retries only the saved step. Tag changes,
folder changes and article moves share a queue, so finish the pending
change before starting another.

If only the name was unconfirmed after creation, there may be no queued
change. For an unconfirmed name or a stale view, open **Settings** and
choose **Download articles**. Return to the article and check the existing
numbered tag. After an interrupted **Create and add**, use that entry to
avoid creating a duplicate. Choose **Save tag name** if it still needs a
name, then **Add tag** if it is missing from the article.

## Browse by tag and choose article order

In the installed Folio article list, the order menu starts at **Newest
first**. If your downloaded library has tags, the tag menu beside it
starts at **All tags**. On a narrow phone, scroll below the stories to
find these menus.

Choose one tag to see articles with that tag, or **Untagged** to see
articles with no tags. Each tag has a numbered label such as **Tag 1**.
When a name is available, you see it exactly as written, followed by the
number, as in **Recipes · Tag 1**. Use the numbers to tell tags with the
same name apart. The number appears alone when the tag is unnamed or its
name is unavailable on this device.

Offline searches, folder choices and list filters all narrow the results
within the selected tag. Choose **All tags** to clear the tag filter. If
you chose a folder or **No folder**, switch back to **All folders**.

To see the full Inbox again, clear any search with **Clear search** in
the wide layout or **Cancel search** on a narrow phone. Choose **Reading
list** (**Library** on a narrow phone). This resets **Unread** or **In
progress** to **All saves**.

## Move an article in Manual order

In the installed Folio reader, the sort menu controls the view on this
device. **Manual** shows articles in the order they were added, oldest
first, until someone saves a move. A saved move sets the order for the
library.

1. Sign in to the library while online and finish downloading your articles.
   Open a list outside Trash with at least two articles showing. Choose
   **Manual** from the order menu.
2. Choose **Select** beside the order menu, then select just the article
   you want to move. On a narrow screen, scroll below the stories to find
   **Select**. On a touch screen, you can also press and hold a story to
   select it.
3. Above the stories, open the menu showing a number and an article title.
   Look beside **Move here** or, on a narrow phone, just above it. The
   menu's accessible name is **Position in this list**. Pick a different
   position and choose **Move here** to save. To leave without submitting
   the move, choose **Cancel**.

For example, if a tag shows only the first and third articles, moving the
third to the first visible position exchanges those two. Choose **All
tags** and the article the filter hid is still second.

Each device shows the order from its last verified download, even offline.
To see a saved move on another device, sign in to the same library,
choose **Download articles** in **Settings**, then view the list in
**Manual** order. If two devices reorder the same set of articles at the
same time, the later accepted order can replace the earlier one.

If a move is interrupted, keep the original browser data and sign-in.
If you opened Folio offline, reload it after reconnecting so it can
verify your sign-in. Once online, return to the article list for the same
account and library in the original browser or installation. If the list shows
**Manual order change · Waiting for confirmation**, choose **Retry order
change** above the stories.
This sends the original move even if the article is now hidden or already
appears in place. Reopening the reader, reconnecting and downloading do
not send a pending move.

If the server declines the move or Folio says the list changed, choose
**Download articles** in **Settings**. Check the latest order and select
the article again if you still want to move it. If Folio reports that the
order was saved but the list still looks old, download again to see it.

## Organize articles in folders

After you download a library with folders, use **Folder** to show **All
folders**, **No folder** or a particular folder. The list includes empty
folders in creation order. Search and the Inbox, Archive and Trash filters
work inside the selected folder, including offline.

To move an article, sign in and open it. Choose a folder or **No folder**
and press **Move article**. The article stays open, and its Inbox or
Archive status stays the same. Download on another device to see the
change there.

If the connection drops, open the article in the original browser and
choose **Retry folder move**. Use **All folders** if the article has
already moved. The reader resends the original destination and operation
even if a later download changed the article's location.

## Organize a selection of articles

In Folio, sign in while online and download your articles. Open the shelf
or search results you want to organize. Choose **Select** beside the sort
control (below the stories on a phone), or press and hold a story on a touch
screen to select it. Tap or click other stories to add or remove them.

The last story you toggled individually anchors the next range. Hold Shift
while clicking another story or use Shift with Enter or Space. If that
story is unchecked, Folio selects the whole range in displayed order. If
it is checked, Folio clears the range. Both ends are included. Each Shift
action makes its endpoint the anchor for the next range.

**Select all shown** includes only the results of your current search
and filters. **Clear selection** unchecks the stories.
Choose **Cancel** to leave selection mode without sending a change.

Choose up to 256 articles at a time. Selection is unavailable in Notes,
while results or saved article changes are being verified, when no results
are shown or while another article change is being saved or needs
confirmation. Changing the view or sort clears the selection. Downloads
pause the actions while Folio checks the results. Your selection stays
in place if the results are unchanged. Check the selected count before
you apply an action.

- Choose a destination folder or **No folder**, then **Move to folder**.
  Folder moves are available when the library has folders and no selected
  article is in Trash. Moving articles preserves their Inbox or Archive status.
- Choose **Archive** or **Move to Inbox** to change the selected articles'
  reading list status.
- Choose **Move to Trash**, review the count and choose **Confirm move to
  Trash**. Choose **Keep articles** to dismiss the confirmation.
- Open **Trash** (on a phone, open **Archive** first, then choose **Trash**).
  Select the articles and choose **Restore to Inbox** to recover their
  original text and folders. Restore articles before filing or archiving them.

If a group move for two or more articles is waiting for confirmation, return
to the article list in the original browser and sign in to the same account
and library. Check the count and destination in the **Waiting for
confirmation** notice, open **Review articles** to check the titles, then
choose **Retry**.
The saved request remains available even if a download has already moved
all those articles out of view. Downloading never resends it. Keep the
original browser data and sign-in until the server confirms the change.

For a single [archive move](#archive-or-restore-an-article),
[Trash move](#move-an-article-to-trash) or
[folder move](#organize-articles-in-folders), open the article to retry.
For a [Manual order move](#move-an-article-in-manual-order), use
**Retry order change** in the article list.

## Name a folder

In **Library settings**, choose **Create folder**, then **Send pending
folder**. After the download, choose the new numbered folder from the
article list. Enter a **Folder name** and press **Save folder name**.
Names are private to the account. The number stays beside the name so
you can still tell two folders with the same name apart.

You can set the name once. Use up to 128 UTF-8 bytes with no leading or
trailing whitespace or control characters. If the connection drops, choose
**Download articles** to check for the name before trying the same name
again. If two devices choose different names, the server keeps the first
one it accepted.

The reader checks names when the library opens and after a download. You
can read cached names offline. If you use an older service without the
folder name endpoints, you can still filter by numbered folders and move
articles.

## Send a queued folder

If an older folder edit blocks an article move, open **Library settings**
in the browser that created the folder. Sign in to the original account
if needed. Choose **Send pending folder** once for each change you want
to confirm. The reader sends the oldest queued change first. A separate
tab can show an older queue. In that case the first click updates the
entry shown there and you must click again to send it.

If confirmation fails, keep the same browser data and sign-in. You can
safely send the same queued change again. The service recognizes the
original request and returns its existing receipt. Opening the library
or downloading the feed never sends a queued folder. If an earlier
article move or archive action needs confirmation, retry it first.

## Local preferences and storage

The web reader's Appearance control follows the system setting by default.
Choose Light or Dark to keep an explicit appearance in this browser's local
storage for the same origin, including offline. If preference storage is
unavailable, a selection takes effect for the open page. Printed articles use
black text on white. Appearance requires a browser with CSS `light-dark()`
support.

The browser's offline data lives in origin-scoped browser storage, including
its downloaded articles and local work. Changing the HTTPS origin or clearing
browser data affects access to that storage. Server backups cover synchronized
server state. Exporting an article as JSON from the reader creates a separate
portable article file. Preserve local-only work and your desired article
exports separately from the server database backup.
