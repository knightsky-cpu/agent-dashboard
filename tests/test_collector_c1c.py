"""C1c regressions with synthetic spool files and injected failures only."""
from contextlib import ExitStack
import io
import json
import subprocess
import sys
import unittest
from unittest.mock import patch

from tests import test_collector_read as read_tests
from tests.test_collector_spool import CollectorCase


GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


class C1cTests(CollectorCase):
    read = read_tests.ReadTests.read

    def test_subprocess_guard_is_active(self):
        for function in (subprocess.run, subprocess.Popen):
            with self.assertRaisesRegex(AssertionError, "no subprocess"):
                function(["never-executed"])

    def test_02_post_append_listing_failure_is_best_effort_and_retried(self):
        self.config(max_segment_bytes=1, max_segments=1)
        writer = self.spool()
        writer.emit("heartbeat", {}, 1, 2)
        segments = self.collector._segments
        calls = []

        def fail_cleanup_listing(folder):
            calls.append(folder)
            if len(calls) == 2:
                raise OSError("synthetic listing failure")
            return segments(folder)

        with patch.object(self.collector, "_segments", side_effect=fail_cleanup_listing):
            writer.emit("heartbeat", {}, 1, 2)
        self.assertEqual(len(calls), 2)
        self.assertEqual(writer.state["host_seq"], 2)
        self.assertEqual([first for first, _ in segments(writer.folder)], [1, 2])
        code, objects, err = self.read("read 0")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual([event["host_seq"] for event in objects[1:]], [1, 2])
        writer.emit("heartbeat", {}, 1, 2)
        self.assertEqual([first for first, _ in segments(writer.folder)], [3])
        self.assertEqual(self.read("read 0")[1][-1]["host_seq"], 3)

    def recursive_state(self):
        self.config()
        writer = self.spool()
        writer.emit("heartbeat", {}, 1, 2)
        valid = dict(writer.state)
        writer.close()
        segment = next((self.home / "spool").glob("seg-*.jsonl"))
        with segment.open("ab") as stream:
            stream.write(b"torn")
        depth = sys.getrecursionlimit() * 2
        nested = b"[" * depth + b"0" + b"]" * depth
        state = json.dumps(valid).encode("utf-8")
        content = state[:-1] + b',"extra":' + nested + b"}"
        (self.home / "state.json").write_bytes(content)
        try:
            json.loads(content)
        except RecursionError:
            pass
        else:
            # Newer native scanners accept this depth. Use the stdlib Python
            # scanner there; Python 3.9 exercises its native parser unchanged.
            scanner = patch.object(json.scanner, "make_scanner", json.scanner.py_make_scanner)
            scanner.start()
            self.addCleanup(scanner.stop)
        return valid, segment

    def test_03a_recursive_writer_state_is_unreadable_and_releases_lock(self):
        valid, segment = self.recursive_state()
        before = self.snapshot()
        for attempt in range(2):
            with self.assertRaisesRegex(RuntimeError, "^state unreadable$"):
                self.spool()
            self.assertEqual(self.snapshot(), before)
        (self.home / "state.json").write_text(json.dumps(valid))
        reopened = self.spool()
        self.assertEqual(reopened.state, valid)
        self.assertTrue(segment.read_bytes().endswith(b"\n"))

    def test_03b_recursive_read_state_is_not_initialized_without_mutation(self):
        self.recursive_state()
        before = self.snapshot()
        self.assertEqual(self.read("read 0"), (3, [], "not initialized\n"))
        self.assertEqual(self.snapshot(), before)

    def test_04_deep_nonnumeric_usage_is_dropped_and_recovers_sequence(self):
        self.config()
        writer = self.spool()
        nested = {"finite": 1.25}
        for level in range(360):
            nested = [nested]
        data = {"harness": "codex", "rate_limits": {"primary": {"used_percent": nested}}}
        writer.emit("token.usage", data, 1, 2)
        code, objects, err = self.read("read 0")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual([event["host_seq"] for event in objects[1:]], [1])
        self.assertEqual(objects[1]["data"], {"harness": "codex", "rate_limits": {"primary": {}}})
        writer.state["host_seq"] = 0
        writer.save_state()
        writer.close()
        reopened = self.spool()
        self.assertEqual(reopened.state["host_seq"], 1)
        reopened.emit("heartbeat", {}, 1, 2)
        self.assertEqual([event["host_seq"] for event in self.read("read 0")[1][1:]], [1, 2])

    def test_05_unencodable_lines_are_skipped_in_header_and_utf8_output(self):
        self.config()
        writer = self.spool()
        writer.emit("heartbeat", {}, 1, 2)
        writer.emit("heartbeat", {}, 1, 2)
        writer.close()
        segment = next((self.home / "spool").glob("seg-*.jsonl"))
        good = segment.read_bytes().splitlines(keepends=True)
        # This is JSON ASCII on disk, but decodes to an unencodable string.
        corrupt = (b'{"host_seq":2,"epoch":"' + writer.state["epoch"].encode("ascii") +
                   b'","data":{"name":"\\ud800"}}\n')
        segment.write_bytes(good[0] + corrupt + good[1])
        newest = writer.folder / "seg-000000000003.jsonl"
        newest.write_bytes(corrupt.replace(b'"host_seq":2', b'"host_seq":3'))
        before = self.snapshot()
        for request, expected in ((["read", "0"], [1, 2]), (["read", "1", "1"], [2])):
            with self.subTest(request=request):
                raw = io.BytesIO()
                out = io.TextIOWrapper(raw, encoding="ascii")
                self.addCleanup(out.close)
                err = io.StringIO()
                with ExitStack() as stack:
                    stack.enter_context(patch.object(sys, "stdout", out))
                    stack.enter_context(patch.object(sys, "stderr", err))
                    code = self.collector.main(["x"] + request,
                                               {"LAB_COLLECTOR_HOME": str(self.home)})
                out.flush()
                self.assertEqual((code, err.getvalue()), (0, ""))
                objects = [json.loads(line) for line in raw.getvalue().decode("utf-8").splitlines()]
                self.assertEqual(objects[0]["last_seq"], 2)
                self.assertEqual([event["host_seq"] for event in objects[1:]], expected)
                self.assertTrue(all(event["data"] == {} for event in objects[1:]))
                self.assertEqual(self.snapshot(), before)
        segment.write_bytes(corrupt)
        self.assertEqual(self.read("read 0")[1][0]["last_seq"], writer.state["host_seq"])
        self.assertEqual(self.read("read 0")[1][1:], [])


if __name__ == "__main__":
    unittest.main()
