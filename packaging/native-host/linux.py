"""Register the per-user Openpaper native messaging host on Linux."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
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
    files = {
        settings: encoded({"browser": browser, "caller": identity, "manifest": str(manifest),
                           "store": str(args.store.resolve()), "library": args.library}),
        manifest: encoded({"name": HOST, "type": "stdio", "description": "Openpaper local capture",
                           "path": str(executable), allowed: [identity]}),
    }
    base.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (base.parent / (browser + ".lock")).open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for path, data in files.items():
            if path.is_symlink() or (path.exists() and path.read_bytes() != data):
                raise ValueError("conflicting registration: " + str(path))
        if executable.is_symlink() or (executable.exists() and not settings.exists()):
            raise ValueError("existing executable has no matching registration")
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
    except (ValueError, OSError) as error:
        parser.exit(1, str(error) + "\n")


if __name__ == "__main__":
    main()
