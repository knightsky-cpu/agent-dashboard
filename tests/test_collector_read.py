"""Read protocol tests against invented segments and the shared contract."""
import builtins
import ast
from contextlib import ExitStack
import hashlib
import io
import json
from pathlib import Path
import subprocess
import runpy
import sys
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase, ROOT


GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


class ReadTests(CollectorCase):
    def fixture(self):
        lines = (ROOT / "tests/fixtures/contract/read-v1.jsonl").read_bytes().splitlines(keepends=True)
        self.expected = [json.loads(line) for line in lines]
        self.config()
        header = self.expected[0]
        state = {"epoch": header["epoch"], "boot_id": header["boot_id"], "host_seq": 47,
                 "claude": {}, "codex": {}, "procs": {}}
        (self.home / "state.json").write_text(json.dumps(state))
        (self.home / "spool").mkdir()
        self.segment = self.home / "spool/seg-000000000040.jsonl"
        self.segment.write_bytes(b"".join(lines[1:]))

    def read(self, text):
        out, err = io.StringIO(), io.StringIO()
        code = self.collector.read_command(text, self.home, out, err, 1765000007.5)
        return code, [json.loads(line) for line in out.getvalue().splitlines()], err.getvalue()

    def test_fixture_matches_parsed_objects_in_order(self):
        self.fixture()
        self.assertEqual(self.read("read 39"), (0, self.expected, ""))

    def test_accepted_requests_and_limit(self):
        self.fixture()
        for text in ("read 0", "read 39", "read 5 20000"):
            with self.subTest(text=text):
                self.assertEqual(self.read(text), (0, self.expected, ""))
        code, objects, err = self.read("read 44 2")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(objects, [self.expected[0], self.expected[6], self.expected[7]])

    def test_refused_requests_never_load_home(self):
        requests = ("read", "read -1", "read 01", "read 5;ls", "read 5 0", "read 5 20001",
                    "read 5 99999", "read 5\n", "read  5", "read\t5", "cat x", "",
                    "read 1000000000000000000", "read 5 01", "read 5 ", "read 5 2 3")
        with patch("builtins.open", side_effect=AssertionError("request must be refused first")):
            for text in requests:
                with self.subTest(text=text):
                    self.assertEqual(self.read(text), (2, [], "refused\n"))
        self.assertFalse(self.home.exists())

    def test_not_initialized_does_not_create_home(self):
        self.assertEqual(self.read("read 0"), (3, [], "not initialized\n"))
        self.assertFalse(self.home.exists())
        self.config()
        before = self.snapshot()
        self.assertEqual(self.read("read 0"), (3, [], "not initialized\n"))
        self.assertEqual(self.snapshot(), before)
        (self.home / "state.json").write_bytes(b"{")
        self.assertEqual(self.read("read 0"), (3, [], "not initialized\n"))
        (self.home / "config.json").unlink()
        self.assertEqual(self.read("read 0"), (3, [], "not initialized\n"))

    def test_old_segments_are_never_opened(self):
        self.fixture()
        older = [self.home / "spool/seg-000000000001.jsonl",
                 self.home / "spool/seg-000000000020.jsonl"]
        for path in older:
            path.write_bytes(b"must never be opened\n")
        original = builtins.open
        opened = []
        def record(path, mode="r", *args, **kwargs):
            self.assertEqual(mode, "rb")
            opened.append(Path(path))
            return original(path, mode, *args, **kwargs)

        with patch("builtins.open", side_effect=record):
            code, objects, err = self.read("read 44")
        self.assertEqual((code, err), (0, ""))
        self.assertTrue(all(path not in opened for path in older))
        self.assertEqual(objects[0]["first_seq"], 1)
        self.assertEqual([event["host_seq"] for event in objects[1:]], [45, 46, 47])

    def test_limit_stops_before_opening_later_segments(self):
        self.fixture()
        later = self.home / "spool/seg-000000000048.jsonl"
        later.write_bytes((json.dumps(dict(self.expected[-1], host_seq=48)) + "\n").encode())
        # The newest segment must be read for the header; no other later segment
        # should be opened once the requested number of events is emitted.
        middle = self.home / "spool/seg-000000000045.jsonl"
        middle.write_bytes(b"unneeded\n")
        original = builtins.open
        def record(path, mode="r", *args, **kwargs):
            self.assertNotEqual(Path(path), middle)
            return original(path, mode, *args, **kwargs)

        with patch("builtins.open", side_effect=record):
            code, objects, err = self.read("read 39 1")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual([event["host_seq"] for event in objects[1:]], [40])

    def test_corrupt_middle_foreign_epoch_and_partial_tail_are_skipped(self):
        self.fixture()
        lines = self.segment.read_bytes().splitlines(keepends=True)
        foreign = dict(self.expected[5], epoch="f" * 32)
        self.segment.write_bytes(b"".join(lines[:4]) + b"broken json\n\xff\n" +
                                 (json.dumps(foreign) + "\n").encode() +
                                 b"".join(lines[5:7]) + lines[7].rstrip(b"\n"))
        code, objects, err = self.read("read 39")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(objects[0]["last_seq"], 46)
        self.assertEqual([event["host_seq"] for event in objects[1:]], [40, 41, 42, 43, 45, 46])

    def test_disappearing_segment_is_skipped(self):
        self.fixture()
        disappearing = self.home / "spool/seg-000000000001.jsonl"
        disappearing.write_bytes(b"discarded\n")
        original = builtins.open
        def vanish(path, mode="r", *args, **kwargs):
            if Path(path) == disappearing:
                disappearing.unlink()
            return original(path, mode, *args, **kwargs)

        with patch("builtins.open", side_effect=vanish):
            code, objects, err = self.read("read 0")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(objects[1:], self.expected[1:])

    def test_header_bounds_exclude_lines_appended_during_reply(self):
        self.fixture()
        segment = self.segment
        late = dict(self.expected[-1], host_seq=48)
        class AppendAfterHeader(io.StringIO):
            def write(stream, text):
                result = super().write(text)
                if len(stream.getvalue().splitlines()) == 1:
                    with segment.open("ab") as target:
                        target.write((json.dumps(late) + "\n").encode())
                return result

        out, err = AppendAfterHeader(), io.StringIO()
        code = self.collector.read_command("read 39", self.home, out, err, 1765000007.5)
        self.assertEqual((code, err.getvalue()), (0, ""))
        self.assertEqual([json.loads(line) for line in out.getvalue().splitlines()], self.expected)

    def test_empty_spool_uses_reserved_sequence(self):
        self.fixture()
        self.segment.unlink()
        code, objects, err = self.read("read 0")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(objects, [dict(self.expected[0], first_seq=48)])

    def test_read_does_not_lock_create_or_write(self):
        self.fixture()
        paths = [self.home] + list(self.home.rglob("*"))
        def restore_modes():
            for path in paths:
                path.chmod(0o700 if path.is_dir() else 0o600)
        self.addCleanup(restore_modes)
        for path in paths:
            path.chmod(0o500 if path.is_dir() else 0o400)
        def snapshot():
            return {str(path.relative_to(self.home)): (path.stat().st_size, path.stat().st_mtime_ns,
                    hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None)
                    for path in [self.home] + list(self.home.rglob("*"))}
        before = snapshot()
        with ExitStack() as stack:
            stack.enter_context(patch.object(self.collector.fcntl, "flock", side_effect=AssertionError("no locks")))
            stack.enter_context(patch.object(self.collector, "Spool", side_effect=AssertionError("no writer")))
            self.assertEqual(self.read("read 39"), (0, self.expected, ""))
        self.assertEqual(snapshot(), before)


class DispatchTests(CollectorCase):
    def test_forced_read_cannot_dispatch_run(self):
        out, err = io.StringIO(), io.StringIO()
        with ExitStack() as stack:
            stack.enter_context(patch.object(sys, "stdout", out))
            stack.enter_context(patch.object(sys, "stderr", err))
            code = self.collector.main(["x", "read"],
                                       {"LAB_COLLECTOR_HOME": str(self.home), "SSH_ORIGINAL_COMMAND": "run"})
        self.assertEqual((code, out.getvalue(), err.getvalue()), (2, "", "refused\n"))
        self.assertFalse(self.home.exists())

    def test_run_and_unknown_dispatch_never_read(self):
        probe = object()
        calls = []
        def run(**options):
            calls.append(options)
            return 7
        with ExitStack() as stack:
            stack.enter_context(patch.object(self.collector, "run", side_effect=run, create=True))
            stack.enter_context(patch.object(self.collector, "load_probe", return_value=probe))
            stack.enter_context(patch.object(self.collector, "boot_id", return_value="boot-alpha"))
            stack.enter_context(patch.object(self.collector.os.path, "expanduser", return_value=str(self.home)))
            stack.enter_context(patch.object(self.collector.os, "sysconf", return_value=100))
            stack.enter_context(patch("platform.system", return_value="Linux"))
            stack.enter_context(patch("builtins.open", side_effect=AssertionError("no reads")))
            for request in ("read 0", "run", "unknown"):
                self.assertEqual(self.collector.main(["x", "run"],
                    {"LAB_COLLECTOR_HOME": str(self.home), "SSH_ORIGINAL_COMMAND": request}), 7)
            for argv in (["x"], ["x", "unknown"]):
                self.assertEqual(self.collector.main(argv,
                    {"LAB_COLLECTOR_HOME": str(self.home), "SSH_ORIGINAL_COMMAND": "run"}), 2)
        self.assertEqual(len(calls), 3)
        self.assertTrue(all(call["probe_mod"] is probe and call["home"] == str(self.home) for call in calls))
        self.assertFalse(self.home.exists())

    def test_local_and_forced_request_are_passed_to_reader_without_importing_probe(self):
        self.config()
        spool = self.spool()
        spool.emit("heartbeat", {}, 1, 2)
        original_import = builtins.__import__
        def no_probe(name, *args, **kwargs):
            self.assertNotEqual(name, "probe")
            return original_import(name, *args, **kwargs)
        for argv, original in ((["x", "read", "0", "1"], None),
                               (["x", "read"], "read 0 1")):
            environ = {"LAB_COLLECTOR_HOME": str(self.home)}
            if original is not None:
                environ["SSH_ORIGINAL_COMMAND"] = original
            raw, err = io.BytesIO(), io.StringIO()
            out = io.TextIOWrapper(raw, encoding="utf-8")
            self.addCleanup(out.close)
            with ExitStack() as stack:
                stack.enter_context(patch.object(sys, "stdout", out))
                stack.enter_context(patch.object(sys, "stderr", err))
                stack.enter_context(patch("builtins.__import__", side_effect=no_probe))
                stack.enter_context(patch.object(self.collector.time, "time", return_value=1000.1236))
                self.assertEqual(self.collector.main(argv, environ), 0)
            out.flush()
            objects = [json.loads(line) for line in raw.getvalue().decode("utf-8").splitlines()]
            self.assertEqual(objects[0]["now"], 1000.124)
            self.assertEqual([event["host_seq"] for event in objects[1:]], [1])
            self.assertEqual(err.getvalue(), "")

    def test_script_guard_exits_with_dispatch_result(self):
        path = ROOT / "skill/scripts/collector.py"
        tree = ast.parse(path.read_text())
        expected = ast.parse('if __name__ == "__main__":\n    sys.exit(main(sys.argv, os.environ))').body[0]
        self.assertEqual(ast.dump(tree.body[-1]), ast.dump(expected))
        # Execute the actual guard with the real dispatcher and injected run.
        namespace = runpy.run_path(str(path), run_name="collector_guard")
        namespace = namespace["main"].__globals__
        calls = []
        def run(**options):
            calls.append(options)
            return 7
        with ExitStack() as stack:
            stack.enter_context(patch.dict(namespace, {"__name__": "__main__", "run": run,
                                "load_probe": lambda folder: "fake-probe",
                                "boot_id": lambda *args: "boot-alpha"}))
            stack.enter_context(patch.object(sys, "argv", ["x", "run"]))
            stack.enter_context(patch.dict(self.collector.os.environ,
                                {"LAB_COLLECTOR_HOME": str(self.home), "SSH_ORIGINAL_COMMAND": "read 0"}))
            stack.enter_context(patch.object(self.collector.os.path, "expanduser", return_value=str(self.home)))
            stack.enter_context(patch.object(self.collector.os, "sysconf", return_value=100))
            stack.enter_context(patch("platform.system", return_value="Linux"))
            with self.assertRaises(SystemExit) as raised:
                exec(compile(ast.Module(body=[tree.body[-1]], type_ignores=[]), str(path), "exec"), namespace)
        self.assertEqual(raised.exception.code, 7)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["probe_mod"], "fake-probe")
        self.assertFalse(self.home.exists())


if __name__ == "__main__":
    unittest.main()
