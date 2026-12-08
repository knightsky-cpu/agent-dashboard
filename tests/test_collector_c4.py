"""C4 sampler/config regressions using invented inputs only."""
from contextlib import ExitStack, redirect_stderr
import io
import json
import os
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
    def test_malformed_codex_records_are_dropped_at_load_and_valid_records_kept(self):
        self.config()
        writer = self.spool()
        state = dict(writer.state)
        writer.close()
        valid = dict(offset=0, session_id=None, version="", unsupported=False,
                     last_usage_ts=None, pending_usage=None)
        invalid = [None, [], "wrong", 1, dict(valid, extra=1)]
        invalid.extend({key: value for key, value in valid.items() if key != missing}
                       for missing in valid)
        for key, values in (
            ("offset", (-1, True, 1.5, "0", None)),
            ("session_id", (1, False, [], {})),
            ("version", (None, 1, False, [], {})),
            ("unsupported", (None, True, 0, [], {})),
            ("last_usage_ts", (True, "0", [], {})),
            ("pending_usage", (True, 0, "wrong", [])),
        ):
            invalid.extend(dict(valid, **{key: value}) for value in values)
        good = {"valid-%s" % index: entry for index, entry in enumerate((
            valid, dict(valid, offset=10, session_id="synthetic-a", version="0.synthetic",
                        last_usage_ts=1000, pending_usage=dict(harness="codex", session_id="synthetic-a", _observed_at=None)),
            dict(valid, unsupported="line too long", last_usage_ts=1000.5)))}
        state["codex"] = dict(good, **{"invalid-%s" % index: entry for index, entry in enumerate(invalid)})
        (self.home / "state.json").write_text(json.dumps(state))
        reopened = self.spool()
        self.assertEqual(reopened.state["codex"], good)
        self.assertEqual(reopened.state["epoch"], state["epoch"])
        self.assertEqual(json.loads((self.home / "state.json").read_text())["codex"], good)

    def test_missing_codex_record_keys_are_retracked_without_keyerror(self):
        self.config()
        root = self.home / "rollouts"
        path = root / "2026/01/01/rollout-a.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(dict(type="session_meta", payload=dict(
                        id="synthetic-a", cli_version="0.synthetic"))) + "\n")
        os.utime(path, (1000, 1000))
        writer = self.spool()
        name = path.relative_to(root).as_posix()
        writer.state["codex"][name] = {"offset": path.stat().st_size}
        writer.save_state()
        epoch = writer.state["epoch"]
        writer.close()
        reopened = self.spool()
        self.collector.CodexRollouts(root, mono=lambda: 50).poll(reopened, 1000)
        events = [json.loads(raw) for segment in reopened.folder.glob("seg-*.jsonl")
                  for raw in segment.read_bytes().splitlines()]
        self.assertEqual([event["kind"] for event in events], ["session.start"])
        self.assertEqual(events[0]["data"]["session_id"], "synthetic-a")
        self.assertEqual(reopened.state["codex"][name]["offset"], path.stat().st_size)
        self.assertEqual(reopened.state["epoch"], epoch)
        self.assertEqual(json.loads((self.home / "state.json").read_text()), reopened.state)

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
