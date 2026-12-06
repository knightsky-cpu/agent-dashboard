"""Injected process identity readers and isolated fake-probe loading."""
from contextlib import ExitStack
import json
import os
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase, ROOT


REAL_RUN, REAL_POPEN = subprocess.run, subprocess.Popen
GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


class IdentityTests(CollectorCase):
    def forbidden(self, *args, **kwargs):
        self.fail("wrong system reader")

    def test_load_fake_probe_with_isolated_interpreter(self):
        folder = self.home / "bin"
        folder.mkdir(parents=True)
        (folder / "probe.py").write_text('MARKER = "fake-probe"\nif __name__ == "__main__":\n    raise AssertionError("no main")\n')
        script = '''import importlib.util, sys
spec = importlib.util.spec_from_file_location("collector_test", sys.argv[1])
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
probe = collector.load_probe(sys.argv[2])
assert probe.__name__ == "probe"
assert sys.argv[2] not in sys.path
print(probe.MARKER)
'''
        # The brief permits only this deliberate sys.executable child.
        with ExitStack() as stack:
            stack.enter_context(patch.object(subprocess, "run", REAL_RUN))
            stack.enter_context(patch.object(subprocess, "Popen", REAL_POPEN))
            child = subprocess.run([sys.executable, "-I", "-B", "-c", script,
                                    str(ROOT / "skill/scripts/collector.py"), str(folder)],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30,
                                   env=dict(os.environ, LAB_COLLECTOR_HOME=str(self.home)))
        self.assertEqual(child.returncode, 0, child.stderr.decode())
        self.assertEqual(child.stdout, b"fake-probe\n")
        self.assertEqual(child.stderr, b"")
        self.assertFalse((folder / "__pycache__").exists())

    def test_linux_raw_identity_handles_parentheses_and_ignores_btime(self):
        # After the final ') ', field 3 is index 0 and starttime is index 19.
        stat = "101 (worker ) (child)) " + " ".join(["S"] + ["0"] * 18 + ["250", "0"])
        seen = []
        def read_file(path):
            seen.append(path)
            self.assertEqual(path, "/proc/101/stat")
            return stat
        for boot in (1000, 1001):
            key = self.collector.proc_start_key(101, False, read_file, self.forbidden)
            self.assertEqual(key, "250")
            self.assertEqual(self.collector.start_epoch(key, False,
                             lambda path: "cpu 0 0\nbtime %d\n" % boot if path == "/proc/stat" else "", 100),
                             boot + 2.5)
        self.assertEqual(seen, ["/proc/101/stat", "/proc/101/stat"])

    def test_darwin_lstart_is_stripped_and_locale_fixed(self):
        key = "Mon Jan  5 12:34:56 2026"
        def run_cmd(argv, **kwargs):
            self.assertEqual(argv, ["ps", "-o", "lstart=", "-p", "101"])
            self.assertEqual(kwargs, {"env": {"LC_ALL": "C"}})
            return key + "   \n"
        self.assertEqual(self.collector.proc_start_key(101, True, self.forbidden, run_cmd), key)
        self.assertEqual(self.collector.start_epoch(key, True, self.forbidden, None),
                         float(time.mktime(time.strptime(key, "%a %b %d %H:%M:%S %Y"))))

    def test_absent_or_invalid_identity_and_epoch_are_none(self):
        def unreadable(*args, **kwargs):
            raise OSError("synthetic-unreadable")
        for darwin in (False, True):
            self.assertIsNone(self.collector.proc_start_key(101, darwin, unreadable, unreadable))
            self.assertIsNone(self.collector.start_epoch(None, darwin, self.forbidden, 100))
            self.assertIsNone(self.collector.start_epoch("invalid", darwin, unreadable, 100))
        self.assertIsNone(self.collector.proc_start_key(101, False, lambda path: "short", self.forbidden))
        self.assertIsNone(self.collector.proc_start_key(101, True, self.forbidden, lambda *a, **k: "  \n"))
        self.assertIsNone(self.collector.start_epoch("250", False, lambda path: "cpu 0 0\n", 100))

    def test_subprocess_guard_is_active(self):
        for function in (subprocess.run, subprocess.Popen):
            with self.assertRaisesRegex(AssertionError, "no subprocess"):
                function(["never-executed"])


if __name__ == "__main__":
    unittest.main()
