"""Verify a registered Linux host with real pipes, P07 storage and no running UI."""

import hashlib
import json
import os
from pathlib import Path
import concurrent.futures
from contextlib import closing
import sqlite3
import threading
import struct
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
INSTALL = ROOT / "packaging/native-host/linux.py"
BINARY = Path(os.environ["OPENPAPER_TEST_CAPTURE_HOST"]).resolve()
BEGIN = next(line for line in (ROOT / "tests/fixtures/wire/valid.ndjson").read_bytes().splitlines()
             if b'"Begin"' in line)
MANIFEST = json.loads(BEGIN)["payload"]["Capture"]["Begin"]


def clone_database(path, template_path=None):
    source = Path(template_path or os.environ["OPENPAPER_TEST_DATABASE"]).as_uri() + "?mode=ro"
    with closing(sqlite3.connect(source, uri=True)) as template, closing(sqlite3.connect(path)) as copy:
        template.backup(copy)


def request(kind, data):
    return json.dumps({"version": "v1", "payload": {"Capture": {kind: data}}}).encode()


def send(process, body):
    process.stdin.write(struct.pack("=I", len(body)) + body)
    process.stdin.flush()
    length, = struct.unpack("=I", process.stdout.read(4))
    return json.loads(process.stdout.read(length))


def simultaneous_commit(ports, capture):
    barrier = threading.Barrier(len(ports))
    def commit(port):
        barrier.wait(timeout=8)
        return send(port, request("Commit", capture))
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(ports)) as pool:
        return list(pool.map(commit, ports))


class LinuxReceiver(unittest.TestCase):
    def test_legacy_store_enrollment_is_atomic_and_shared(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = root / "legacy"
            store.mkdir()
            database = store / "openpaper.sqlite"
            clone_database(database)
            with closing(sqlite3.connect(database)) as db:
                db.execute("drop table if exists store_identity")
                db.execute("create trigger store_identity_no_update before update on captures "
                           "begin select 1; end")
                db.commit()
            def install(browser):
                home = root / browser
                home.mkdir(exist_ok=True)
                extension = "abcdefghijklmnopabcdefghijklmnop" if browser == "chrome" else "capture@example.test"
                env = {**os.environ, "HOME": str(home), "XDG_CONFIG_HOME": str(home)}
                args = [sys.executable, str(INSTALL), "install", "--binary", str(BINARY),
                        "--browser", browser, "--extension", extension,
                        "--library", MANIFEST["destination"]["Local"], "--store", str(store)]
                return subprocess.run(args, env=env, capture_output=True, check=False)
            self.assertNotEqual(install("chrome").returncode, 0)
            with closing(sqlite3.connect(database)) as db:
                self.assertIsNone(db.execute("select name from sqlite_schema where name='store_identity'").fetchone())
                db.execute("drop trigger store_identity_no_update")
                db.commit()
            self.assertFalse((root / "chrome/Openpaper/native-host/chrome/registration.json").exists())
            browsers = ["firefox", "chrome"]
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                for result in pool.map(install, browsers):
                    self.assertEqual(result.returncode, 0, result.stderr)
            with closing(sqlite3.connect(database)) as db:
                identity, = db.execute("select identity from store_identity").fetchone()
                self.assertEqual(len(identity), 16)
                for sql in ("update store_identity set identity=randomblob(16)",
                            "delete from store_identity", "replace into store_identity values (1,randomblob(16))"):
                    with self.assertRaises(sqlite3.IntegrityError):
                        db.execute(sql)
                self.assertEqual(db.execute("select identity from store_identity").fetchone(), (identity,))
            for browser in browsers:
                path = root / browser / "Openpaper/native-host" / browser / "registration.json"
                self.assertEqual(bytes(json.loads(path.read_bytes())["store_id"]), identity)

    def test_replacing_database_in_place_rejects_new_and_open_ports(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stores = [root / "registered", root / "other"]
            extension = "capture@example.test"
            for index, store in enumerate(stores):
                store.mkdir()
                clone_database(store / "openpaper.sqlite",
                               os.environ.get("OPENPAPER_TEST_SECOND_DATABASE") if index else None)
                env = {**os.environ, "HOME": str(store), "XDG_CONFIG_HOME": str(store)}
                install = [sys.executable, str(INSTALL), "--browser", "firefox", "--extension", extension,
                           "--library", MANIFEST["destination"]["Local"], "--store", str(store),
                           "install", "--binary", str(BINARY)]
                subprocess.run(install, env=env, check=True)
            original = stores[0] / "openpaper.sqlite"
            other = stores[1] / "openpaper.sqlite"
            manifest = stores[0] / ".mozilla/native-messaging-hosts/org.openpaper.capture.json"
            launcher = [json.loads(manifest.read_bytes())["path"], str(manifest), extension]
            with subprocess.Popen(launcher, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as live:
                self.assertEqual(send(live, BEGIN)["status"], "pending")
                inode = original.stat().st_ino
                clone_database(original, other)
                self.assertEqual(inode, original.stat().st_ino)
                result = subprocess.run(launcher, input=b"", capture_output=True, check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(result.stdout)
                frame = request("Status", MANIFEST["capture"])
                stdout, _ = live.communicate(struct.pack("=I", len(frame)) + frame, timeout=8)
                self.assertNotEqual(live.returncode, 0)
                self.assertFalse(stdout)
            with closing(sqlite3.connect(original)) as db:
                self.assertEqual(db.execute("select count(*) from captures").fetchone(), (0,))

    def test_missing_or_relocated_destination_is_never_created(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = {**os.environ, "HOME": tmp, "XDG_CONFIG_HOME": tmp}
            store = root / "store"
            store.mkdir()
            database = store / "openpaper.sqlite"
            manifest = root / ".mozilla/native-messaging-hosts/org.openpaper.capture.json"
            ext = "capture@example.test"
            command = [sys.executable, str(INSTALL), "--browser", "firefox", "--extension", ext,
                       "--store", str(store), "--library", MANIFEST["destination"]["Local"]]
            def install():
                return subprocess.run([*command, "install", "--binary", str(BINARY)], env=env,
                                      capture_output=True, check=False)
            self.assertNotEqual(install().returncode, 0)
            self.assertFalse(database.exists())
            self.assertFalse(manifest.exists())
            with sqlite3.connect(database) as db:
                db.execute("create table unrelated (n integer)")
            self.assertNotEqual(install().returncode, 0)
            database.unlink()
            clone_database(database)
            self.assertEqual(install().returncode, 0)
            binary = json.loads(manifest.read_bytes())["path"]
            def rejected():
                result = subprocess.run([binary, str(manifest), ext], env=env, input=b"",
                                        capture_output=True, check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(result.stdout)
            database.rename(root / "relocated.sqlite")
            rejected()
            self.assertFalse(database.exists())
            clone_database(database)
            rejected()
            self.assertNotEqual(install().returncode, 0)
            database.unlink()
            (root / "relocated.sqlite").rename(database)
            result = subprocess.run([binary, str(manifest), ext], env=env, input=b"",
                                    capture_output=True, check=False)
            self.assertEqual(result.returncode, 0)
            settings = Path(binary).with_name("registration.json")
            legacy = json.loads(settings.read_bytes())
            del legacy["database_id"]
            settings.write_text(json.dumps(legacy, indent=2) + "\n")
            self.assertNotEqual(install().returncode, 0)
            subprocess.run([*command, "uninstall"], env=env, check=True)
            self.assertFalse(manifest.exists())

    def test_durable_named_receipt(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = {**os.environ, "HOME": tmp, "XDG_CONFIG_HOME": tmp}
            for browser, extension, directory in (
                    ("chrome", "abcdefghijklmnopabcdefghijklmnop", "google-chrome/NativeMessagingHosts"),
                    ("firefox", "capture@example.test", ".mozilla/native-messaging-hosts")):
                with self.subTest(browser=browser):
                    store = root / browser
                    store.mkdir()
                    database = store / "openpaper.sqlite"
                    clone_database(database)
                    install = [sys.executable, str(INSTALL), "--browser", browser,
                               "--extension", extension, "--library", MANIFEST["destination"]["Local"],
                               "--store", str(store)]
                    subprocess.run([*install, "install", "--binary", str(BINARY)], env=env, check=True)
                    manifest = root / directory / "org.openpaper.capture.json"
                    binary = json.loads(manifest.read_bytes())["path"]
                    caller = ([f"chrome-extension://{extension}/"] if browser == "chrome"
                              else [str(manifest), extension])
                    def launch():
                        return subprocess.Popen([binary, *caller], env=env, stdin=subprocess.PIPE,
                                                stdout=subprocess.PIPE)
                    foreign = subprocess.run([binary, *caller[:-1], "other"], input=b"", env=env,
                                             capture_output=True, check=False)
                    self.assertNotEqual(foreign.returncode, 0)
                    self.assertTrue(database.is_file())
                    for damaged in (b"\x01", struct.pack("=I", 0), struct.pack("=I", 1_048_577)):
                        malformed = subprocess.run([binary, *caller], input=damaged, capture_output=True,
                                                   env=env, check=False)
                        self.assertNotEqual(malformed.returncode, 0)
                        self.assertFalse(malformed.stdout)
                    capture = MANIFEST["capture"]
                    chunk = {"capture": capture, "blob": MANIFEST["payload"]["blob"],
                             "index": 0, "bytes": list(b"abc")}
                    with launch() as proc:
                        self.assertEqual(send(proc, BEGIN)["status"], "pending")
                        self.assertEqual(send(proc, request("Chunk", {**chunk, "index": 1}))["status"], "invalid-request")
                        self.assertEqual(send(proc, request("Chunk", {**chunk, "bytes": list(b"bad")}))["status"], "pending")
                        self.assertEqual(send(proc, request("Commit", capture))["status"], "invalid-request")
                        proc.kill()
                    with launch() as proc, launch() as matching, launch() as conflicting:
                        for other, body in ((matching, BEGIN), (conflicting, BEGIN + b" ")):
                            self.assertEqual(send(other, body)["status"], "pending")
                        self.assertEqual(send(proc, request("Status", capture))["status"], "unknown")
                        self.assertEqual(send(proc, BEGIN)["status"], "pending")
                        for _ in range(2):
                            self.assertEqual(send(proc, request("Chunk", chunk))["status"], "pending")
                        saved = send(proc, request("Commit", capture))
                        receipt = saved["payload"]["Receipt"]
                        self.assertEqual(receipt["capture"], capture)
                        self.assertEqual(receipt["destination"], MANIFEST["destination"])
                        self.assertEqual(receipt["payload_hash"], hashlib.sha256(BEGIN).hexdigest())
                        proc.kill()
                        self.assertEqual(send(matching, request("Status", capture)), saved)
                        for operation in ("Status", "Status", "Commit", "Commit"):
                            self.assertEqual(send(conflicting, request(operation, capture)),
                                             {"version": "v1", "status": "changed-payload"})
                        fresh = BEGIN.replace(b"capture:550", b"capture:551")
                        for other in (matching, conflicting):
                            self.assertEqual(send(other, fresh)["status"], "pending")
                            self.assertEqual(send(other, request("Chunk", {**chunk, "capture": capture.replace("550", "551", 1)}))["status"], "pending")
                        receipts = simultaneous_commit((matching, conflicting), capture.replace("550", "551", 1))
                        self.assertIn("Receipt", receipts[0]["payload"])
                        self.assertEqual(receipts[0], receipts[1])
                        self.assertEqual(send(conflicting, request("Status", capture))["status"], "changed-payload")
                        for other in (matching, conflicting):
                            other.stdin.close()
                    with launch() as proc:
                        self.assertEqual(send(proc, request("Status", capture)), saved)
                        self.assertEqual(send(proc, BEGIN), saved)
                        self.assertEqual(send(proc, request("Commit", capture)), saved)
                        self.assertEqual(send(proc, BEGIN + b" ")["status"], "changed-payload")
                        proc.stdin.close()
                    race_id = capture.replace("550", "552", 1)
                    first = BEGIN.replace(b"capture:550", b"capture:552")
                    with launch() as left, launch() as right:
                        ports = [left, right]
                        intents = [first, first + b" "]
                        for port, intent in zip(ports, intents):
                            self.assertEqual(send(port, intent)["status"], "pending")
                            self.assertEqual(send(port, request("Chunk", {**chunk, "capture": race_id}))["status"], "pending")
                        results = simultaneous_commit(ports, race_id)
                        winners = [i for i, result in enumerate(results) if "payload" in result]
                        self.assertEqual(len(winners), 1)
                        winner, = winners
                        loser = 1 - winner
                        self.assertEqual(results[winner]["payload"]["Receipt"]["payload_hash"],
                                         hashlib.sha256(intents[winner]).hexdigest())
                        self.assertEqual(results[loser]["status"], "changed-payload")
                        for operation in ["Status", "Commit"]:
                            self.assertEqual(send(ports[loser], request(operation, race_id))["status"], "changed-payload")
                            self.assertEqual(send(ports[winner], request(operation, race_id)), results[winner])
                        for port in ports:
                            port.stdin.close()
                    with sqlite3.connect(store / "openpaper.sqlite") as db:
                        self.assertEqual(db.execute("select count(*) from captures").fetchone(), (3,))
                        self.assertEqual(db.execute("select count(*) from commands").fetchone(), (3,))
                    self.assertEqual((store / chunk["blob"]).read_bytes(), b"abc")
                    subprocess.run([*install, "uninstall"], env=env, check=True)
                    self.assertFalse(manifest.exists())
                    self.assertTrue((store / "openpaper.sqlite").is_file())


if __name__ == "__main__":
    unittest.main()
