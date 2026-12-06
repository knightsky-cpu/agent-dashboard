"""Sampler tests with fake probe readings and synthetic process identities."""
from contextlib import ExitStack, redirect_stderr
import io
import json
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase


GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


def fake_probe(groups=None):
    return SimpleNamespace(
        metrics_linux=lambda: {"ok": True, "cores": 4, "load": [0.2, 0.1, 0.0],
                               "mem_total": 1000, "mem_used": 250, "mem_used_pct": 25.0},
        metrics_darwin=lambda: {"ok": True, "cores": 2, "mem_note": "synthetic"},
        processes=lambda darwin: [] if groups is None else groups,
        system_detail=lambda darwin: {"cpu_pct": 5.0})


class SamplerTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.writer = self.spool()

    def events(self):
        return [json.loads(line) for path in sorted(self.writer.folder.glob("seg-*.jsonl"))
                for line in path.read_bytes().splitlines()]

    def sample(self, probe, keys=None, values=None, darwin=False):
        keys = {} if keys is None else keys
        values = {} if values is None else values
        self.collector.sample_once(self.writer, probe, darwin, lambda pid: keys.get(pid),
                                   lambda key: values.get(key), 1000.25, 50.75)

    def test_host_sample_uses_probe_shape_and_platform_without_calling_main(self):
        probe = fake_probe()
        probe.main = lambda: self.fail("probe main must never be called")
        self.sample(probe)
        event = self.events()[0]
        self.assertEqual(event["kind"], "host.sample")
        self.assertEqual(event["data"], {"ok": True, "cores": 4, "load": [0.2, 0.1, 0.0],
                         "mem_total": 1000, "mem_used": 250, "mem_used_pct": 25.0,
                         "procs": [], "sys": {"cpu_pct": 5.0}})
        self.assertEqual((event["ts"], event["mono"], event["source"]),
                         (1000.25, 50.75, {"adapter": "sampler", "version": "1"}))
        self.sample(probe, darwin=True)
        self.assertEqual(self.events()[-1]["data"], {"ok": True, "cores": 2,
                         "mem_note": "synthetic", "procs": [], "sys": {"cpu_pct": 5.0}})
        self.assertEqual(json.loads((self.home / "state.json").read_text()), self.writer.state)

    def test_shared_raw_keys_remain_distinct_and_unchanged_samples_emit_no_diff(self):
        probe = fake_probe([{"tool": "codex", "label": "lane-1", "pids": [101, 202]}])
        self.sample(probe, {101: "250", 202: "250"}, {"250": 1002.5})
        self.assertEqual(list(self.writer.state["procs"]), ["101:250", "202:250"])
        self.assertEqual([event["kind"] for event in self.events()],
                         ["host.sample", "proc.start", "proc.start"])
        self.assertEqual([event["data"]["pid"] for event in self.events()[1:]], [101, 202])
        self.assertTrue(all(event["source"]["adapter"] == "sampler" for event in self.events()))
        # A changed btime estimate must not change the stored start or identity.
        self.sample(probe, {101: "250", 202: "250"}, {"250": 1003.5})
        self.assertEqual([event["kind"] for event in self.events()][-1:], ["host.sample"])
        self.assertEqual(len(self.events()), 4)
        self.assertEqual(self.writer.state["procs"]["101:250"]["start"], 1002.5)

    def test_pid_reuse_exits_before_start_and_missing_pid_exits(self):
        probe = fake_probe([{"tool": "claude", "label": "lane-1", "pids": [101]}])
        self.sample(probe, {101: "250"}, {"250": 1002.5})
        self.sample(probe, {101: "400"}, {"400": 1004.0})
        events = self.events()
        self.assertEqual([event["kind"] for event in events],
                         ["host.sample", "proc.start", "host.sample", "proc.exit", "proc.start"])
        self.assertEqual(events[3]["data"], {"pid": 101, "start": 1002.5, "tool": "claude", "label": "lane-1"})
        self.assertEqual(events[4]["data"], {"pid": 101, "start": 1004.0, "tool": "claude", "label": "lane-1"})
        self.sample(fake_probe())
        self.assertEqual([event["kind"] for event in self.events()][-2:], ["host.sample", "proc.exit"])
        self.assertEqual(self.writer.state["procs"], {})

    def test_unreadable_start_keeps_prior_pid_and_ignores_unknown_pid(self):
        probe = fake_probe([{"tool": "agy", "label": "lane-1", "pids": [101]}])
        self.sample(probe, {101: "250"}, {"250": 1002.5})
        before = dict(self.writer.state["procs"])
        self.sample(fake_probe([{"tool": "agy", "label": "lane-1", "pids": [101, 202]}]))
        self.assertEqual(self.writer.state["procs"], before)
        self.assertEqual([event["kind"] for event in self.events()], ["host.sample", "proc.start", "host.sample"])

    def test_probe_process_failure_and_nonlists_preserve_diff_state_then_recover(self):
        probe = fake_probe([{"tool": "codex", "label": "lane-1", "pids": [101]}])
        self.sample(probe, {101: "250"}, {"250": 1002.5})
        before = dict(self.writer.state["procs"])
        for broken in (None, {}, "unavailable"):
            probe.processes = lambda darwin: broken
            self.sample(probe)
            self.assertEqual(self.writer.state["procs"], before)
        def fail(darwin):
            raise RuntimeError("private-sentinel")
        probe.processes = fail
        err = io.StringIO()
        with redirect_stderr(err):
            self.sample(probe)
        self.assertEqual(err.getvalue(), "sampler RuntimeError\n")
        self.assertEqual(self.events()[-1]["data"]["procs"], None)
        self.assertEqual(self.writer.state["procs"], before)
        self.assertNotIn("private-sentinel", json.dumps(self.events()) + err.getvalue())
        probe.processes = lambda darwin: []
        self.sample(probe)
        self.assertEqual([event["kind"] for event in self.events()][-2:], ["host.sample", "proc.exit"])

    def test_metrics_and_detail_fail_independently_without_leaking_text(self):
        def fail():
            raise OSError("private-sentinel")
        def fail_detail(darwin):
            raise ValueError("private-sentinel")
        probe = fake_probe()
        probe.metrics_linux, probe.system_detail = fail, fail_detail
        err = io.StringIO()
        with redirect_stderr(err):
            self.sample(probe)
        self.assertEqual(self.events()[0]["data"], {"ok": False, "procs": []})
        self.assertEqual(err.getvalue(), "sampler OSError\nsampler ValueError\n")
        self.assertNotIn("private-sentinel", json.dumps(self.events()) + err.getvalue())

    def test_process_state_is_changed_before_each_reporting_emit_and_saved_at_end(self):
        emit = self.writer.emit
        def inspect(kind, data, *args, **kwargs):
            if kind == "proc.start":
                self.assertEqual(self.writer.state["procs"], {"101:250": data})
            elif kind == "proc.exit":
                self.assertEqual(self.writer.state["procs"], {})
            return emit(kind, data, *args, **kwargs)
        with patch.object(self.writer, "emit", side_effect=inspect):
            self.sample(fake_probe([{"tool": "codex", "label": "lane-1", "pids": [101]}]),
                        {101: "250"}, {"250": 1002.5})
            self.sample(fake_probe())
        with patch.object(self.writer, "emit", return_value=None):
            self.sample(fake_probe([{"tool": "agy", "label": "lane-2", "pids": [202]}]),
                        {202: "400"}, {"400": 1004.0})
        self.assertEqual(json.loads((self.home / "state.json").read_text())["procs"],
                         {"202:400": {"pid": 202, "start": 1004.0, "tool": "agy", "label": "lane-2"}})

    def test_subprocess_guard_is_active(self):
        for function in (subprocess.run, subprocess.Popen):
            with self.assertRaisesRegex(AssertionError, "no subprocess"):
                function(["never-executed"])


if __name__ == "__main__":
    unittest.main()
