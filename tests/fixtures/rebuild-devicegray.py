"""Rebuild the 20 P04 DeviceGray scans from their pinned source PDFs."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess

SOURCE = "87b95720cd84cd9ff7ebd100d9ec3f5cff32beb4"
ROOT = Path(__file__).resolve().parent
GIT_ROOT = ROOT.parent.parent
FIXTURES = "tests/fixtures"


def source_bytes(path):
    return subprocess.check_output(
        ["git", "cat-file", "blob", f"{SOURCE}:{FIXTURES}/{path}"], cwd=GIT_ROOT
    )


def scan_hashes(manifest):
    return {row[0]: row[1] for row in json.loads(manifest)["files"] if row[2] == "scan"}


def verify_hash(data, expected, label):
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"SHA-256 mismatch for {label}")


def device_gray(pdf):
    # The authenticated source PDFs use a single classic xref with eight objects.
    xref = int(pdf.rsplit(b"startxref\n", 1)[1].splitlines()[0])
    offsets = [
        int(entry[:10]) for entry in pdf[xref:].splitlines()[3:11]
    ]
    objects = []
    for number, (start, end) in enumerate(zip(offsets, offsets[1:] + [xref]), 1):
        marker = f"{number} 0 obj\n".encode()
        objects.append(pdf[start:end].strip().removeprefix(marker).removesuffix(b"\nendobj"))

    # Preserve the producer, image stream and drawing stream. Drop the ICC
    # stream and its color-space object, then renumber the drawing stream.
    page = objects[3].replace(b"/Contents[8 0 R]", b"/Contents[6 0 R]", 1)
    header, stream_marker, stream = objects[4].partition(b"\nstream\n")
    image = header.replace(b"/ColorSpace 7 0 R", b"/ColorSpace/DeviceGray", 1)
    image += stream_marker + stream
    final_objects = [*objects[:3], page, image, objects[7]]

    result = bytearray(pdf[:offsets[0]])
    new_offsets = []
    for number, body in enumerate(final_objects, 1):
        new_offsets.append(len(result))
        result.extend(f"{number} 0 obj\n".encode() + body + b"\nendobj\n\n")

    xref = len(result)
    size = len(final_objects) + 1
    result.extend(f"xref\n0 {size}\n0000000000 65535 f \n".encode())
    for offset in new_offsets:
        result.extend(f"{offset:010d} 00000 n \n".encode())
    result.extend(f"\ntrailer\n<</Size {size}/Root 1 0 R>>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new directory for the 20 generated PDFs")
    output = parser.parse_args().output
    original = scan_hashes(source_bytes("manifest.json"))
    expected = scan_hashes((ROOT / "manifest.json").read_bytes())
    if len(original) != 20 or original.keys() != expected.keys():
        raise ValueError("Expected the same 20 scan paths in both manifests")

    generated = {}
    for relative, original_hash in original.items():
        if not re.fullmatch(r"scan/[a-z-]+-scan\.pdf", relative):
            raise ValueError(f"Invalid scan path: {relative}")
        source = source_bytes(relative)
        verify_hash(source, original_hash, f"source {relative}")
        candidate = device_gray(source)
        verify_hash(candidate, expected[relative], f"generated {relative}")
        generated[Path(relative).name] = candidate

    output.mkdir()
    for name, candidate in generated.items():
        (output / name).write_bytes(candidate)


if __name__ == "__main__":
    main()
