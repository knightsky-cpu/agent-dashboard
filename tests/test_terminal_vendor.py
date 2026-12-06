"""Integrity checks for the owner-approved, unmodified terminal dependencies."""

import hashlib
from pathlib import Path
import re
import shutil
import tempfile
import unittest


VENDOR = Path(__file__).resolve().parents[1] / "terminal" / "vendor"
CODE_HASHES = {
    "xterm/xterm.mjs": "b336ec65a086c056d4804b3d4c2347da5663d3f23c3f25be866467bd8857ad59",
    "xterm/xterm.css": "854a7c0fb70e8b1a083c16797ab827299fb18744f5ad34f227b48337e33293c6",
    "addon-fit/addon-fit.mjs": "2d87e1bddc73be9111de8beee5370c3bb7aac9c94e18e6f245f02ca741ef1769",
    "addon-webgl/addon-webgl.mjs": "5ac2cbbb8a861ba99176eda0ee91f10c08de32d091e3488edf699ad111131ebb",
    "addon-unicode11/addon-unicode11.mjs": "37bb2d573c615661c875398be2a3497e02bd21d7202a5d1159f6ab70a8cfc2f2",
}
VENDORED_FILES = set(CODE_HASHES) | {
    "xterm/LICENSE",
    "addon-fit/LICENSE",
    "addon-webgl/LICENSE",
    "addon-unicode11/LICENSE",
}


def check_vendor(root):
    """Reject missing, extra, altered, or repinned vendored files."""
    manifest = root / "SHA256SUMS"
    if not manifest.is_file():
        raise AssertionError("Missing SHA256SUMS")
    entries = []
    for line in manifest.read_text(encoding="utf-8").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  (.+)", line)
        if match is None:
            raise AssertionError("Malformed SHA256SUMS entry")
        digest, name = match.groups()
        entries.append((name, digest))
    names = [name for name, _ in entries]
    if names != sorted(VENDORED_FILES):
        raise AssertionError("SHA256SUMS must list exactly the nine files, sorted by path")
    expected_files = VENDORED_FILES | {"SHA256SUMS", "PINS.md"}
    actual_files = {path.relative_to(root).as_posix() for path in root.rglob("*")
                    if path.is_file()}
    if actual_files != expected_files:
        raise AssertionError("Vendor inventory differs from the approved eleven files")
    for name, expected in entries:
        path = root / name
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        if actual != expected:
            raise AssertionError("SHA-256 mismatch: " + name)
        if name in CODE_HASHES and actual != CODE_HASHES[name]:
            raise AssertionError("Approved code pin mismatch: " + name)


class TerminalVendorTests(unittest.TestCase):
    def test_vendored_files_match_manifest_and_approved_code_pins(self):
        check_vendor(VENDOR)

    def test_one_byte_change_is_rejected_by_same_checker(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "vendor"
            shutil.copytree(VENDOR, root)
            path = root / "xterm" / "xterm.mjs"
            data = path.read_bytes()
            path.write_bytes(bytes([data[0] ^ 1]) + data[1:])
            with self.assertRaisesRegex(AssertionError, "SHA-256 mismatch: xterm/xterm.mjs"):
                check_vendor(root)

    def test_changed_code_with_updated_manifest_is_still_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "vendor"
            shutil.copytree(VENDOR, root)
            path = root / "xterm" / "xterm.css"
            data = path.read_bytes()
            path.write_bytes(bytes([data[0] ^ 1]) + data[1:])
            manifest = root / "SHA256SUMS"
            changed_hash = hashlib.sha256(path.read_bytes()).hexdigest()
            manifest.write_text(manifest.read_text(encoding="utf-8").replace(
                CODE_HASHES["xterm/xterm.css"], changed_hash), encoding="utf-8")
            with self.assertRaisesRegex(AssertionError, "Approved code pin mismatch: xterm/xterm.css"):
                check_vendor(root)

    def test_extra_file_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "vendor"
            shutil.copytree(VENDOR, root)
            (root / "extra.txt").write_text("synthetic extra file", encoding="utf-8")
            with self.assertRaisesRegex(AssertionError, "Vendor inventory differs"):
                check_vendor(root)

    def test_missing_license_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "vendor"
            shutil.copytree(VENDOR, root)
            (root / "addon-fit" / "LICENSE").unlink()
            with self.assertRaisesRegex(AssertionError, "Vendor inventory differs"):
                check_vendor(root)


if __name__ == "__main__":
    unittest.main()
