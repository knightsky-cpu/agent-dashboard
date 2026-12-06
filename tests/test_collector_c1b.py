"""C1b regressions using synthetic files and injected failures only."""
from contextlib import ExitStack
import io
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

from tests import test_collector_read as read_tests
from tests import test_collector_syntax as syntax_tests
from tests.test_collector_spool import CollectorCase


GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


class C1bTests(CollectorCase):
    fixture = read_tests.ReadTests.fixture
    read = read_tests.ReadTests.read

    def test_subprocess_guard_is_active(self):
        for function in (subprocess.run, subprocess.Popen):
            with self.assertRaisesRegex(AssertionError, "no subprocess"):
                function(["never-executed"])

    def test_13_syntax_guard_covers_collector_tests_and_requires_collector(self):
        root = self.home
        (root / "skill/scripts").mkdir(parents=True)
        (root / "tests").mkdir()
        (root / "skill/scripts/probe.py").write_text("x = 1\n")
        collector = root / "skill/scripts/collector.py"
        collector.write_text("x = 1\n")
        (root / "tests/test_collector_invented.py").write_text("x: int | str = 1\n")
        def check():
            result = unittest.TestResult()
            syntax_tests.SyntaxTests("test_lane_sources_obey_python39_style").run(result)
            return result
        with patch.object(syntax_tests, "ROOT", root):
            with self.subTest(case="collector test syntax"):
                result = check()
                self.assertEqual((len(result.failures), len(result.errors)), (1, 0))
                self.assertIn("union annotation", result.failures[0][1])
            (root / "tests/test_collector_invented.py").write_text("x = 1\n")
            collector.unlink()
            with self.subTest(case="missing collector"):
                result = check()
                self.assertEqual((len(result.failures), len(result.errors)), (1, 0))
                self.assertIn("collector.py", result.failures[0][1])

    def test_12_tuple_data_obeys_string_depth_and_size_limits(self):
        self.config()
        writer = self.spool()
        data = {"sys": ({"nested": ("雪" * 201,)},)}
        writer.emit("host.sample", data, 1, 2)
        event = self.read("read 0")[1][1]
        self.assertEqual(event["data"], {"sys": [{"nested": ["雪" * 200]}]})
        self.assertEqual(data["sys"][0]["nested"][0], "雪" * 201)
        capped = {"sys": ("x" * 70000,)}
        writer.emit("host.sample", capped, 1, 2)
        self.assertEqual(self.read("read 0")[1][-1]["data"], {"sys": ["x" * 200]})
        boundary = "x"
        for index in range(5):
            boundary = (boundary,)
        writer.emit("host.sample", {"sys": boundary}, 1, 2)
        before = self.snapshot()
        for invalid in ({"sys": (boundary,)}, {"sys": tuple("x" * 200 for _ in range(400))}):
            with self.subTest(case="depth" if len(invalid["sys"]) == 1 else "size"):
                with self.assertRaises(ValueError):
                    writer.emit("host.sample", invalid, 1, 2)
                self.assertEqual(self.snapshot(), before)

    def test_11_unsupported_reason_uses_fixed_vocabulary(self):
        self.config()
        writer = self.spool()
        before = self.snapshot()
        for reason in ("PRIVATE_SENTINEL", "line too long extra", None, [], 3):
            with self.subTest(reason=reason):
                with self.assertRaises(ValueError):
                    writer.emit("adapter.unsupported", {"adapter": "codex-rollout", "reason": reason}, 1, 2)
                self.assertEqual(self.snapshot(), before)
                self.assertEqual(writer.state["host_seq"], 0)
        with self.assertRaises(ValueError):
            writer.emit("adapter.unsupported", {"adapter": "codex-rollout"}, 1, 2)
        reasons = ("missing or mistyped field", "first line not session_meta", "line too long")
        for reason in reasons:
            writer.emit("adapter.unsupported", {"adapter": "codex-rollout", "reason": reason}, 1, 2)
        self.assertEqual([event["data"]["reason"] for event in self.read("read 0")[1][1:]], list(reasons))

    def test_10_config_limits_require_positive_nonbool_integers(self):
        self.config()
        writer = self.spool()
        writer.emit("heartbeat", {}, 1, 2)
        writer.close()
        for key in ("max_segments", "max_segment_bytes"):
            for value in (True, False, 0, -1, "2", 2.0, None, [], {}):
                self.config(**{key: value})
                before = self.snapshot()
                with self.subTest(key=key, value=value):
                    unexpected = None
                    try:
                        with self.assertRaises(ValueError):
                            unexpected = self.spool()
                    finally:
                        if unexpected is not None:
                            unexpected.close()
                    self.assertEqual(self.snapshot(), before)
            for value in (1, 2):
                self.config(**{key: value})
                accepted = self.spool()
                self.assertEqual(accepted.config[key], value)
                accepted.close()

    def test_09_prune_failure_does_not_fail_append_and_is_retried(self):
        self.config(max_segment_bytes=1)
        writer = self.spool()
        for index in range(3):
            writer.emit("heartbeat", {}, 1, 2)
        writer.config["max_segments"] = 1
        oldest = self.home / "spool/seg-000000000001.jsonl"
        unlink = Path.unlink
        attempted = []
        def fail_oldest(path, *args, **kwargs):
            if path.parent == writer.folder:
                attempted.append(path.name)
            if path == oldest:
                raise OSError("synthetic prune failure")
            return unlink(path, *args, **kwargs)
        with patch.object(Path, "unlink", fail_oldest):
            writer.emit("heartbeat", {}, 1, 2)
        self.assertEqual(attempted, ["seg-000000000001.jsonl"])
        self.assertEqual(sorted(path.name for path in writer.folder.iterdir()),
                         ["seg-000000000001.jsonl", "seg-000000000002.jsonl",
                          "seg-000000000003.jsonl", "seg-000000000004.jsonl"])
        code, objects, err = self.read("read 0")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(objects[0]["first_seq"], 1)
        self.assertEqual([event["host_seq"] for event in objects[1:]], [1, 2, 3, 4])
        writer.emit("heartbeat", {}, 1, 2)
        self.assertEqual([path.name for path in writer.folder.iterdir()], ["seg-000000000005.jsonl"])
        self.assertEqual(self.read("read 0")[1][-1]["host_seq"], 5)

    def test_08_failed_rollback_blocks_emits_until_reopen(self):
        self.config()
        writer = self.spool()
        writer.emit("heartbeat", {}, 1, 2)
        write = self.collector.os.write
        def partial(descriptor, content):
            write(descriptor, content[:13])
            raise OSError("synthetic append failure")
        with ExitStack() as stack:
            stack.enter_context(patch.object(self.collector.os, "write", side_effect=partial))
            stack.enter_context(patch.object(self.collector.os, "ftruncate", side_effect=OSError("synthetic rollback failure")))
            with self.assertRaises(OSError):
                writer.emit("heartbeat", {}, 1, 2)
        before, state = self.snapshot(), dict(writer.state)
        for attempt in range(2):
            with self.assertRaisesRegex(RuntimeError, "^spool damaged$"):
                writer.emit("heartbeat", {}, 1, 2)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(writer.state, state)
        writer.close()
        reopened = self.spool()
        reopened.emit("heartbeat", {}, 1, 2)
        self.assertEqual([item["host_seq"] for item in self.read("read 0")[1][1:]], [1, 3])

    def test_07_nonfinite_parsed_values_are_skipped(self):
        self.fixture()
        good = (json.dumps(self.expected[1]) + "\n").encode()
        bad = dict(self.expected[-1], data={"nested": [1, {"overflow": "OVERFLOW"}]})
        nested = (json.dumps(bad).replace('"OVERFLOW"', '1e400') + "\n").encode()
        timestamp = (json.dumps(dict(self.expected[-1], ts="OVERFLOW"))
                     .replace('"OVERFLOW"', '-1e400') + "\n").encode()
        self.segment.write_bytes(nested + good + timestamp)
        code, objects, err = self.read("read 39")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(objects[0]["last_seq"], 40)
        self.assertEqual(objects[1:], [self.expected[1]])

    def test_06_read_contains_unexpected_errors_and_skips_recursive_lines(self):
        self.config()
        writer = self.spool()
        writer.emit("heartbeat", {}, 1, 2)
        writer.close()
        folder = self.home / "spool"
        segment = next(folder.glob("seg-*.jsonl"))
        event = segment.read_bytes()
        segment.unlink()
        folder.rmdir()
        folder.write_bytes(b"synthetic spool failure")
        with self.subTest(case="regular file"):
            self.assertEqual(self.read("read 0"), (1, [], "read failed\n"))
        folder.unlink()
        folder.mkdir()
        depth = sys.getrecursionlimit() * 2
        segment.write_bytes(b'{"host_seq":2,"data":' + b"[" * depth + b"0" +
                            b"]" * depth + b"}\n" + event)
        with self.subTest(case="recursive line"):
            code, objects, err = self.read("read 0")
            self.assertEqual((code, err), (0, ""))
            self.assertEqual([item["host_seq"] for item in objects[1:]], [1])
        loads = self.collector.json.loads
        def recursive_parser(line, **kwargs):
            if isinstance(line, bytes) and line.startswith(b'{"host_seq":2,"data":'):
                raise RecursionError("PRIVATE_SENTINEL")
            return loads(line, **kwargs)
        with self.subTest(case="parser recursion"), patch.object(self.collector.json, "loads", side_effect=recursive_parser):
            code, objects, err = self.read("read 0")
            self.assertEqual((code, err), (0, ""))
            self.assertEqual([item["host_seq"] for item in objects[1:]], [1])
        for target in ("_load_json", "_segments"):
            with self.subTest(target=target):
                with patch.object(self.collector, target, side_effect=RuntimeError("PRIVATE_SENTINEL")):
                    self.assertEqual(self.read("read 0"), (1, [], "read failed\n"))
        with patch.object(self.collector, "_segments", side_effect=KeyboardInterrupt()):
            with self.assertRaises(KeyboardInterrupt):
                self.read("read 0")

    def test_05_main_writes_utf8_bytes_under_latin1_stdout(self):
        self.config()
        writer = self.spool()
        writer.emit("host.sample", {"mem_note": "雪"}, 1, 2)
        raw = io.BytesIO()
        out = io.TextIOWrapper(raw, encoding="latin-1")
        self.addCleanup(out.close)
        err = io.StringIO()
        with ExitStack() as stack:
            stack.enter_context(patch.object(sys, "stdout", out))
            stack.enter_context(patch.object(sys, "stderr", err))
            code = self.collector.main(["x", "read", "0"], {"LAB_COLLECTOR_HOME": str(self.home)})
        out.flush()
        self.assertEqual((code, err.getvalue()), (0, ""))
        objects = [json.loads(line) for line in raw.getvalue().decode("utf-8").splitlines()]
        self.assertEqual(objects[1]["data"]["mem_note"], "雪")
        self.assertIn("雪".encode("utf-8"), raw.getvalue())

    def test_04_malformed_state_is_unreadable_without_mutation(self):
        self.config()
        writer = self.spool()
        writer.emit("heartbeat", {}, 1, 2)
        valid = dict(writer.state)
        writer.close()
        segment = next((self.home / "spool").glob("seg-*.jsonl"))
        with segment.open("ab") as stream:
            stream.write(b"torn")
        malformed = [{}, [], dict(valid, host_seq="1"), dict(valid, host_seq=True),
                     dict(valid, host_seq=-1), dict(valid, epoch="bad"),
                     dict(valid, boot_id=1)]
        for key in ("claude", "codex", "procs"):
            malformed.extend((dict(valid, **{key: []}),
                              {name: value for name, value in valid.items() if name != key}))
        for state in malformed:
            with self.subTest(state=state):
                (self.home / "state.json").write_text(json.dumps(state))
                before = self.snapshot()
                for attempt in range(2):
                    unexpected = None
                    try:
                        with self.assertRaisesRegex(RuntimeError, "^state unreadable$"):
                            unexpected = self.spool()
                    finally:
                        if unexpected is not None:
                            unexpected.close()
                    self.assertEqual(self.snapshot(), before)
                self.assertEqual(self.read("read 0"), (3, [], "not initialized\n"))
                self.assertEqual(self.snapshot(), before)
        (self.home / "state.json").write_text(json.dumps(valid))
        reopened = self.spool()
        self.assertEqual(reopened.state["host_seq"], 1)
        self.assertTrue(segment.read_bytes().endswith(b"\n"))

    def test_03_boot_reader_exceptions_are_empty_but_not_baseexceptions(self):
        failures = (subprocess.CalledProcessError(1, ["synthetic"]),
                    subprocess.TimeoutExpired(["synthetic"], 1),
                    UnicodeDecodeError("utf-8", b"\xff", 0, 1, "synthetic"),
                    RuntimeError("synthetic"))
        class Undecodable(str):
            def strip(self):
                raise failures[2]
        for darwin in (False, True):
            for failure in failures:
                with self.subTest(darwin=darwin, failure=type(failure).__name__):
                    def fail(_):
                        raise failure
                    self.assertEqual(self.collector.boot_id(darwin, fail, fail), "")
            self.assertEqual(self.collector.boot_id(darwin, lambda _: Undecodable("x"),
                                                    lambda _: Undecodable("x")), "")
            for failure in (KeyboardInterrupt(), SystemExit()):
                def interrupt(_):
                    raise failure
                with self.assertRaises(type(failure)):
                    self.collector.boot_id(darwin, interrupt, interrupt)

    def test_02_boot_identifier_is_shared_and_bounded(self):
        self.config()
        for value in ("x" * 65, 7, None, b"boot"):
            with self.subTest(value=value):
                unexpected = None
                try:
                    with self.assertRaises(ValueError):
                        unexpected = self.collector.Spool(self.home, value)
                finally:
                    if unexpected is not None:
                        unexpected.close()
                self.assertFalse((self.home / "state.json").exists())
                for darwin in (False, True):
                    self.assertEqual(self.collector.boot_id(darwin, lambda _: value, lambda _: value), "")
        for value in ("", "x" * 64):
            writer = self.collector.Spool(self.home, value)
            writer.close()
            self.assertEqual(self.read("read 0")[1][0]["boot_id"], value)
        state_path = self.home / "state.json"
        state = json.loads(state_path.read_bytes())
        state["boot_id"] = "x" * 65
        state_path.write_text(json.dumps(state))
        self.assertEqual(self.read("read 0"), (3, [], "not initialized\n"))

    def test_01_header_finds_newest_complete_event_across_segments(self):
        self.fixture()
        state = json.loads((self.home / "state.json").read_bytes())
        state["host_seq"] = 90
        (self.home / "state.json").write_text(json.dumps(state))
        newest = self.home / "spool/seg-000000000048.jsonl"
        for tail in (b"", b'{"host_seq":48', b'broken\n',
                     (json.dumps(dict(self.expected[-1], epoch="f" * 32)) + "\n").encode()):
            with self.subTest(tail=tail):
                newest.write_bytes(tail)
                for request in ("read 39 1", "read 89 1"):
                    code, objects, err = self.read(request)
                    self.assertEqual((code, err), (0, ""))
                    self.assertEqual(objects[0]["last_seq"], 47)
        self.segment.write_bytes(b"broken\n")
        newest.write_bytes(b"")
        self.assertEqual(self.read("read 0")[1][0]["last_seq"], 90)


if __name__ == "__main__":
    unittest.main()
