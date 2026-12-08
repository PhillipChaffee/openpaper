"""Verify a registered Linux host with real pipes, P07 storage and no running UI."""

import hashlib
import json
import os
from pathlib import Path
import sqlite3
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


def request(kind, data):
    return json.dumps({"version": "v1", "payload": {"Capture": {kind: data}}}).encode()


def send(process, body):
    process.stdin.write(struct.pack("=I", len(body)) + body)
    process.stdin.flush()
    length, = struct.unpack("=I", process.stdout.read(4))
    return json.loads(process.stdout.read(length))


class LinuxReceiver(unittest.TestCase):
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
                    self.assertFalse((store / "openpaper.sqlite").exists())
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
                        self.assertEqual(send(conflicting, request("Status", capture))["status"], "changed-payload")
                        fresh = BEGIN.replace(b"capture:550", b"capture:551")
                        for other in (matching, conflicting):
                            self.assertEqual(send(other, fresh)["status"], "pending")
                            other.stdin.close()
                    with launch() as proc:
                        self.assertEqual(send(proc, request("Status", capture)), saved)
                        self.assertEqual(send(proc, BEGIN), saved)
                        self.assertEqual(send(proc, request("Commit", capture)), saved)
                        self.assertEqual(send(proc, BEGIN + b" ")["status"], "changed-payload")
                        proc.stdin.close()
                    with sqlite3.connect(store / "openpaper.sqlite") as db:
                        self.assertEqual(db.execute("select count(*) from captures").fetchone(), (1,))
                        self.assertEqual(db.execute("select count(*) from commands").fetchone(), (1,))
                    self.assertEqual((store / chunk["blob"]).read_bytes(), b"abc")
                    subprocess.run([*install, "uninstall"], env=env, check=True)
                    self.assertFalse(manifest.exists())
                    self.assertTrue((store / "openpaper.sqlite").is_file())


if __name__ == "__main__":
    unittest.main()
