"""DV1 fingerprints: only invented files and a fake collector loop."""
import ast
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests import test_collector_run as loops
from tests.test_collector_spool import CollectorCase


SCRIPTS = Path(__file__).resolve().parents[1] / "skill" / "scripts"


class FingerprintTests(unittest.TestCase):
    def helper(self):
        path = SCRIPTS / "deploy_code.py"
        self.assertTrue(path.is_file(), "DV1 needs the shared fingerprint helper")
        spec = importlib.util.spec_from_file_location("deploy_code_test", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_fixed_vector_sorted_names_byte_lengths_and_twelve_lowercase_hex(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "a.py").write_bytes(b"x\0y")
            (root / "z.py").write_bytes("é".encode("utf-8"))
            # SHA-256 of a.py\0 + 3\0 + x\0y + z.py\0 + 2\0 + UTF-8 é.
            self.assertEqual(module.collector_code(root, ("z.py", "a.py")), "965f96673732")
            self.assertEqual(module.collector_code(root, ("a.py", "z.py")), "965f96673732")
            (root / "b.py").write_bytes(b"x\0y")
            self.assertNotEqual(module.collector_code(root, ("b.py", "z.py")), "965f96673732")
            (root / "a.py").write_bytes(b"x\0y\0")
            self.assertNotEqual(module.collector_code(root, ("a.py", "z.py")), "965f96673732")

    def test_missing_and_unreadable_file_make_whole_fingerprint_unknown(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            self.assertEqual(module.collector_code(root, ("missing.py",)), "unknown")
            with patch.object(Path, "read_bytes", side_effect=PermissionError("invented")):
                self.assertEqual(module.collector_code(root, ("a.py",)), "unknown")

    def test_exact_runtime_set_includes_shared_helper_and_every_local_dependency(self):
        module = self.helper()
        self.assertEqual(set(module.COLLECTOR_FILES), {"collector.py", "account_reader.py", "accounts_feed.py",
                                                     "lab_address.py", "probe.py", "deploy_code.py"})
        # Each pinned dependency matters, and unrelated files do not.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for name in module.COLLECTOR_FILES:
                (root / name).write_bytes(name.encode("ascii"))
            original = module.collector_code(root)
            self.assertRegex(original, r"^[0-9a-f]{12}$")
            (root / "unrelated.py").write_bytes(b"ignored")
            self.assertEqual(module.collector_code(root), original)
            for name in module.COLLECTOR_FILES:
                with self.subTest(name=name):
                    (root / name).write_bytes(b"changed")
                    self.assertNotEqual(module.collector_code(root), original)
                    (root / name).write_bytes(name.encode("ascii"))
        ast.parse((SCRIPTS / "deploy_code.py").read_text(), feature_version=(3, 9))


class CollectorDeployTests(unittest.TestCase):
    # RunTests.setUp uses super(), so use a contained fixture instead.
    def setUp(self):
        self.case = loops.RunTests()
        self.case.setUp()
        self.addCleanup(self.case.doCleanups)

    def test_start_emits_shared_fingerprint_from_own_scripts(self):
        collector = self.case.collector
        self.assertTrue(hasattr(collector, "collector_code"), "collector must emit its code fingerprint")
        for code in ("abcdef012345", "unknown"):
            with self.subTest(code=code):
                with patch.object(collector, "collector_code", return_value=code) as fingerprint:
                    self.assertEqual(self.case.run_loop(max_loops=0), 0)
                fingerprint.assert_called_once_with(Path(collector.__file__).resolve().parent)
                self.assertEqual(self.case.events()[-1]["data"]["version"], code)


class CollectorVersionBoundaryTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.writer = self.spool()

    def test_spool_refuses_invalid_or_redacted_versions_before_sequence_reservation(self):
        invalid = ("", "012345abcde", "012345abcdef0", "ABCDEF012345", "012345abcdeg",
                   "012345abcdef\n", " 012345abcdef", "unknown\n", "Unknown", "11",
                   1, None, True, "worker@example.invalid", "203.0.113.9", "fixture-user")
        with patch.object(self.collector, "USER_NAMES", {"fixture-user"}):
            for version in invalid:
                with self.subTest(version=version):
                    before = self.snapshot()
                    with self.assertRaises(self.collector.EventRefused):
                        self.writer.emit("collector.start", dict(version=version, python="3.9", os="Linux"), 100, 1)
                    self.assertEqual(self.snapshot(), before)
                    self.assertEqual(self.writer.state["host_seq"], 0)
        # Even a structurally valid fingerprint must not bypass privacy redaction.
        for version in ("abcdef012345", "unknown"):
            with self.subTest(redacted=version), patch.object(self.collector, "USER_NAMES", {version}):
                before = self.snapshot()
                with self.assertRaises(self.collector.EventRefused):
                    self.writer.emit("collector.start", dict(version=version, python="3.9", os="Linux"), 100, 1)
                self.assertEqual(self.snapshot(), before)

    def test_spool_version_forms_remain_compatible_with_hub(self):
        for version in ("012345abcdef", "abcdef012345", "000000000000", "unknown", "1"):
            with self.subTest(version=version):
                self.writer.emit("collector.start", dict(version=version, python="3.9", os="Linux"), 100, 1)
                self.assertEqual(loops.RunTests.events(self)[-1]["data"]["version"], version)
