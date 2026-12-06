"""C4 sampler/config regressions using invented inputs only."""
from contextlib import ExitStack, redirect_stderr
import io
import json
import subprocess
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase
from tests.test_collector_sampler import fake_probe
from tests.test_collector_run import FakeClock


GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


class C4FixTests(CollectorCase):
    def test_sample_interval_requires_finite_number_in_inclusive_bounds(self):
        for value in (True, False, None, "15", [], {}, 0, -1, 0.5, 3601,
                      float("nan"), float("inf"), float("-inf")):
            with self.subTest(value=value):
                self.config(sample_interval=value)
                with self.assertRaises(ValueError):
                    writer = self.spool()
                    writer.close()
        for value in (1, 1.5, 3600, 3600.0):
            with self.subTest(value=value):
                self.config(sample_interval=value)
                writer = self.spool()
                self.assertEqual(writer.config["sample_interval"], value)
                writer.close()

    def test_run_refuses_invalid_sample_interval_before_sampling(self):
        self.config(sample_interval=True)
        clock, err = FakeClock(), io.StringIO()
        with redirect_stderr(err):
            result = self.collector.run(
                self.home, fake_probe(), False, self.home / "claude", self.home / "codex",
                "boot-alpha", lambda pid: None, lambda key: None,
                clock.wall, clock.mono, clock.sleep, max_loops=2, install_signals=False)
        self.assertEqual(result, 1)
        self.assertEqual(err.getvalue(), "collector ValueError\n")
        self.assertEqual(list((self.home / "spool").glob("seg-*.jsonl")), [])

    def test_none_start_value_keeps_pid_and_continues_other_diffs(self):
        self.config()
        writer = self.spool()
        for darwin in (False, True):
            with self.subTest(darwin=darwin):
                writer.state["procs"] = {
                    "101:old": dict(pid=101, start=1001.0, tool="codex", label="lane-1"),
                    "303:gone": dict(pid=303, start=1003.0, tool="codex", label="lane-1")}
                before = writer.state["host_seq"]
                probe = fake_probe([dict(tool="codex", label="lane-1", pids=[101, 202, 404])])
                keys = {101: "changed", 202: "new", 404: "unknown"}
                self.collector.sample_once(writer, probe, darwin, keys.get,
                                           lambda key: 1002.0 if key == "new" else None,
                                           1000.0, 50.0)
                events = [json.loads(line) for path in sorted(writer.folder.glob("seg-*.jsonl"))
                          for line in path.read_bytes().splitlines()]
                events = [event for event in events if event["host_seq"] > before]
                self.assertEqual([event["kind"] for event in events],
                                 ["host.sample", "proc.exit", "proc.start"])
                self.assertEqual([event["data"]["pid"] for event in events[1:]], [303, 202])
                self.assertEqual(writer.state["procs"], {
                    "101:old": dict(pid=101, start=1001.0, tool="codex", label="lane-1"),
                    "202:new": dict(pid=202, start=1002.0, tool="codex", label="lane-1")})
                self.assertEqual(json.loads((self.home / "state.json").read_text())["procs"],
                                 writer.state["procs"])

    def test_subprocess_guard_is_active(self):
        for function in (subprocess.run, subprocess.Popen):
            with self.assertRaisesRegex(AssertionError, "no subprocess"):
                function(["never-executed"])


if __name__ == "__main__":
    unittest.main()
