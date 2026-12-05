"""Synthetic HTTPS origin for the private network namespace integration test."""
import gzip
import os
from pathlib import Path
import ssl
import struct
from http.server import BaseHTTPRequestHandler, HTTPServer
import zlib


def chunk(kind, data):
    return (struct.pack(">I", len(data)) + kind + data
            + struct.pack(">I", zlib.crc32(kind + data)))


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.headers.get("Cookie") or self.headers.get("Authorization"):
            self.send_error(400)
            return
        if self.path == "/article":
            self.send_response(302)
            self.send_header("Location", "/saved/page")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path == "/saved/page":
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Encoding", "gzip")
            body = gzip.compress(b'<article><p>Offline article</p><img src="figure.png" '
                                 b'alt="Diagram"><video src="missing"></video></article>')
        elif self.path == "/saved/figure.png":
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            header = struct.pack(">IIBBBBB", 1, 1, 8, 0, 0, 0, 0)
            body = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
                    + chunk(b"IDAT", zlib.compress(b"\x00\x7f")) + chunk(b"IEND", b""))
        else:
            self.send_error(404)
            return
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


directory = Path(os.environ["OPENPAPER_TEST_ORIGIN_DIRECTORY"])
server = HTTPServer(("93.184.216.34", 18443), Handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(directory / "cert.pem", directory / "key.pem")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.timeout = 0.05
(directory / "ready").touch()
try:
    while not (directory / "stop").exists():
        server.handle_request()
finally:
    server.server_close()
    (directory / "stopped").touch()
