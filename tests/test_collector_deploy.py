"""DV1 fingerprints: only invented files and a fake collector loop."""
import ast
import hashlib
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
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
            with patch.object(os, "open", side_effect=PermissionError("invented")):
                self.assertEqual(module.collector_code(root, ("a.py",)), "unknown")

    def test_later_missing_or_unreadable_file_invalidates_whole_fingerprint(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "a.py").write_bytes(b"invented first file")
            self.assertEqual(module.collector_code(root, ("a.py", "z.py")), "unknown")
            (root / "z.py").write_bytes(b"invented later file")
            real_open = os.open
            def guarded_open(path, *args, **kwargs):
                if path == "z.py":
                    raise PermissionError("invented")
                return real_open(path, *args, **kwargs)
            with patch.object(os, "open", side_effect=guarded_open):
                self.assertEqual(module.collector_code(root, ("a.py", "z.py")), "unknown")

    def test_nonregular_read_failure_and_changing_size_are_unknown_and_close_descriptors(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "a.py").write_bytes(b"invented")
            real_close = os.close
            failures = (("fstat", OSError("invented stat failure")),
                        ("read", OSError("invented read failure")))
            for call, failure in failures:
                with self.subTest(call=call), patch.object(os, call, side_effect=failure):
                    with patch.object(os, "close", wraps=real_close) as closed:
                        self.assertEqual(module.collector_code(root, ("a.py",)), "unknown")
                    self.assertEqual(closed.call_count, 2)
            for chunks in ([b""], [b"invented-growth"]):
                with self.subTest(chunks=chunks), patch.object(os, "read", side_effect=chunks):
                    self.assertEqual(module.collector_code(root, ("a.py",)), "unknown")
            with patch.object(module.stat, "S_ISREG", return_value=False):
                self.assertEqual(module.collector_code(root, ("a.py",)), "unknown")

    def test_symlink_outside_folder_is_unknown(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "bin").mkdir()
            (root / "outside.py").write_bytes(b"invented outside content")
            (root / "bin" / "probe.py").symlink_to("../outside.py")
            self.assertEqual(module.collector_code(root / "bin", ("probe.py",)), "unknown")

    def test_fifo_is_unknown_without_blocking(self):
        with tempfile.TemporaryDirectory() as folder:
            os.mkfifo(Path(folder) / "probe.py")
            script = ("import importlib.util, sys; "
                      "s=importlib.util.spec_from_file_location('fingerprint', sys.argv[1]); "
                      "m=importlib.util.module_from_spec(s); s.loader.exec_module(m); "
                      "print(m.collector_code(sys.argv[2], ('probe.py',)))")
            try:
                result = subprocess.run([sys.executable, "-I", "-c", script,
                                         str(SCRIPTS / "deploy_code.py"), folder],
                                        capture_output=True, text=True, timeout=2)
            except subprocess.TimeoutExpired:
                self.fail("fingerprinting a FIFO blocked instead of returning unknown")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), "unknown")

    def test_symlink_to_device_is_unknown(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            # The null device keeps the unfixed reproduction bounded too.
            (root / "probe.py").symlink_to(os.devnull)
            self.assertEqual(module.collector_code(root, ("probe.py",)), "unknown")

    def test_oversized_sparse_file_is_unknown(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            with (root / "probe.py").open("wb") as stream:
                stream.truncate(25 * 1024 * 1024)
            self.assertEqual(module.collector_code(root, ("probe.py",)), "unknown")

    def test_traversal_and_absolute_names_are_unknown(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "bin").mkdir()
            (root / "outside.py").write_bytes(b"invented outside content")
            for name in ("../outside.py", str(root / "outside.py")):
                with self.subTest(name=name):
                    self.assertEqual(module.collector_code(root / "bin", (name,)), "unknown")

    def test_only_plain_encodable_names_are_opened(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "sub").mkdir()
            (root / "sub" / "a.py").write_bytes(b"invented")
            for name in ("..name.py", "back\\name.py"):
                (root / name).write_bytes(b"invented")
            # APFS cannot create the surrogate name; validation must reject it before opening.
            for name in ("sub/a.py", "..name.py", "back\\name.py", "\udcff.py", "", ".", "nul\0.py"):
                with self.subTest(name=repr(name)):
                    with patch.object(os, "open", wraps=os.open) as opened:
                        self.assertEqual(module.collector_code(root, (name,)), "unknown")
                    opened.assert_not_called()

    def test_total_limit_and_exact_file_limit(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            names = tuple("part%d.py" % i for i in range(9))
            for name in names:
                with (root / name).open("wb") as stream:
                    stream.truncate(1024 * 1024)
            self.assertRegex(module.collector_code(root, names[:8]), r"^[0-9a-f]{12}$")
            self.assertEqual(module.collector_code(root, names), "unknown")
            with (root / names[0]).open("ab") as stream:
                stream.write(b"x")
            self.assertEqual(module.collector_code(root, names[:1]), "unknown")

    def test_reads_are_nonblocking_nofollow_cloexec_and_digest_is_streamed(self):
        module = self.helper()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            content = b"x" * (200 * 1024)
            (root / "a.py").write_bytes(content)
            digest = hashlib.sha256()
            updates = []
            class StreamingDigest:
                def update(self, data):
                    updates.append(data)
                    digest.update(data)
                def hexdigest(self):
                    return digest.hexdigest()
            real_open = os.open
            with patch.object(os, "open", wraps=real_open) as opened:
                with patch.object(module.hashlib, "sha256", return_value=StreamingDigest()):
                    result = module.collector_code(root, ("a.py",))
            self.assertEqual(result, hashlib.sha256(b"a.py\0" + str(len(content)).encode("ascii")
                                                   + b"\0" + content).hexdigest()[:12])
            self.assertTrue(opened.call_args_list, "files must use os.open safety flags")
            file_calls = [call for call in opened.call_args_list if str(call.args[0]).endswith("a.py")]
            self.assertEqual(len(file_calls), 1)
            for flag in (os.O_NOFOLLOW, os.O_NONBLOCK, os.O_CLOEXEC):
                self.assertTrue(file_calls[0].args[1] & flag)
            self.assertLess(max(map(len, updates)), len(content), "do not buffer a whole file into the digest")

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

    def test_symlinked_collector_uses_real_install_folder(self):
        collector = self.case.collector
        root = self.case.home / "install"
        root.mkdir(parents=True)
        script = root / "collector.py"
        script.write_bytes(b"invented script")
        link = self.case.home / "collector-link.py"
        link.symlink_to(script)
        with patch.object(collector, "__file__", str(link)):
            with patch.object(collector, "collector_code", return_value="abcdef012345") as code:
                self.assertEqual(self.case.run_loop(max_loops=0), 0)
        code.assert_called_once_with(root.resolve())


class CollectorVersionBoundaryTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.writer = self.spool()

    def test_spool_refuses_invalid_or_redacted_versions_before_sequence_reservation(self):
        invalid = ("", "012345abcde", "012345abcdef0", "ABCDEF012345", "012345abcdeg",
                   "012345abcdef\n", " 012345abcdef", "unknown\n", "Unknown", "11",
                   "٠١٢٣٤٥abcdef", 1, None, True, "worker@example.invalid", "203.0.113.9", "fixture-user")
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

    def test_direct_filtered_validation_requires_full_ascii_version(self):
        for version in ("012345abcdef\n", "٠١٢٣٤٥abcdef"):
            with self.subTest(version=version), self.assertRaises(ValueError):
                self.collector._validate_filtered_data("collector.start",
                    dict(version=version, python="3.9", os="Linux"))
