"""Register the per-user Openpaper native messaging host on Linux."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
from contextlib import closing
import sys
import tempfile
import uuid

HOST = "org.openpaper.capture"


def caller(browser, extension):
    if browser == "chrome" and re.fullmatch("[a-p]{32}", extension):
        return f"chrome-extension://{extension}/"
    if browser == "firefox" and re.fullmatch(r"(?:[\w.+-]+@[\w.-]+|\{[0-9a-fA-F-]{36}\})", extension):
        return extension
    raise ValueError("invalid extension ID")


def encoded(data):
    return (json.dumps(data, indent=2) + "\n").encode()


def replace(path, source, mode):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        temp = Path(output.name)
        try:
            if isinstance(source, bytes):
                output.write(source)
            else:
                with source.open("rb") as stream:
                    shutil.copyfileobj(stream, output)
            output.flush()
            os.fchmod(output.fileno(), mode)
            os.fsync(output.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def initialize_store_identity(db):
    # Execute P07's migration inside the caller's transaction. executescript()
    # would commit before running the SQL, separating store validation and enrollment.
    migration = Path(__file__).resolve().parents[2] / "crates/storage/migrations/store_identity.sql"
    statement = ""
    for line in migration.read_text(encoding="utf-8").splitlines(keepends=True):
        statement += line
        if sqlite3.complete_statement(statement):
            db.execute(statement)
            statement = ""
    if statement.strip():
        raise ValueError("incomplete store identity migration")


def registered_database(store, enroll):
    database = store / "openpaper.sqlite"
    before = database.lstat()
    if not stat.S_ISREG(before.st_mode):
        raise ValueError("registered database must be a regular file")
    mode = "rw" if enroll else "ro"
    with closing(sqlite3.connect(database.as_uri() + "?mode=" + mode, uri=True)) as db:
        db.execute("begin immediate" if enroll else "begin")
        version, = db.execute("pragma user_version").fetchone()
        if version not in (1, 2, 3):
            raise ValueError("store requires an initialized Openpaper database")
        db.execute("select capture,library,manifest,digest,receipt,state from captures limit 0")
        db.execute("select library,revision,command,receipt from commands limit 0")
        if enroll and not db.execute("select 1 from sqlite_schema where name='store_identity'").fetchone():
            initialize_store_identity(db)
        row = db.execute("select identity from store_identity where singleton=1").fetchone()
        if not row or not isinstance(row[0], bytes) or len(row[0]) != 16:
            raise ValueError("invalid persisted store identity")
        if not os.path.samestat(before, database.lstat()):
            raise ValueError("registered database changed during validation")
        db.commit()
    return [before.st_dev, before.st_ino], list(row[0])


def register(args):
    browser = args.browser
    identity = caller(browser, args.extension)
    library = uuid.UUID(args.library.removeprefix("library:"))
    if args.library != f"library:{library}" or library.int in (0, 2**128 - 1):
        raise ValueError("invalid library ID")
    if not args.store.is_absolute():
        raise ValueError("supply an absolute store path")
    if args.action == "install" and (not args.binary or not args.binary.is_file() or not args.store.is_dir()):
        raise ValueError("install needs a built host and an existing store")
    home = Path.home()
    config = Path(os.environ.get("XDG_CONFIG_HOME", home / ".config"))
    if not config.is_absolute():
        config = home / ".config"
    base = config / "Openpaper/native-host" / browser
    executable = base / "openpaper-capture-host"
    settings = base / "registration.json"
    directory = (config / "google-chrome/NativeMessagingHosts" if browser == "chrome"
                 else home / ".mozilla/native-messaging-hosts")
    manifest = directory / (HOST + ".json")
    allowed = "allowed_origins" if browser == "chrome" else "allowed_extensions"
    binding = {"browser": browser, "caller": identity, "manifest": str(manifest),
               "store": str(args.store.resolve()), "library": args.library}
    description = {"name": HOST, "type": "stdio", "description": "Openpaper local capture",
                   "path": str(executable), allowed: [identity]}
    base.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (base.parent / (browser + ".lock")).open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if settings.is_symlink() or manifest.is_symlink():
            raise ValueError("registration cannot follow a symbolic link")
        if manifest.exists() and manifest.read_bytes() != encoded(description):
            raise ValueError("conflicting browser manifest: " + str(manifest))
        if executable.is_symlink() or (executable.exists() and not settings.exists()):
            raise ValueError("existing executable has no matching registration")
        if args.action == "install":
            if settings.exists():
                recorded = json.loads(settings.read_bytes())
                if any(recorded.get(k) != v for k, v in binding.items()) or "store_id" not in recorded:
                    raise ValueError("uninstall the previous binding before registering this store")
            binding["database_id"], binding["store_id"] = registered_database(
                args.store.resolve(), enroll=not settings.exists())
        elif settings.is_file():
            recorded = json.loads(settings.read_bytes())
            for key in ("database_id", "store_id"):
                if key in recorded:
                    binding[key] = recorded[key]
        files = {settings: encoded(binding), manifest: encoded(description)}
        if settings.exists() and settings.read_bytes() != files[settings]:
            raise ValueError("conflicting registration: " + str(settings))
        if args.action == "uninstall":
            for path in (manifest, executable, settings):
                path.unlink(missing_ok=True)
            return
        base.mkdir(mode=0o700, exist_ok=True)
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        replace(settings, files[settings], 0o600)
        replace(executable, args.binary, 0o700)
        replace(manifest, files[manifest], 0o600)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["install", "uninstall"])
    parser.add_argument("--browser", choices=["chrome", "firefox"], required=True)
    parser.add_argument("--extension", required=True)
    parser.add_argument("--library", required=True)
    parser.add_argument("--store", required=True, type=Path)
    parser.add_argument("--binary", type=Path)
    args = parser.parse_args()
    if not sys.platform.startswith("linux"):
        parser.error("this registration adapter requires Linux")
    try:
        register(args)
    except (ValueError, OSError, sqlite3.Error) as error:
        parser.exit(1, str(error) + "\n")


if __name__ == "__main__":
    main()
