"""Bounded collector loops, fake clocks, and intercepted signals only."""
from contextlib import ExitStack, redirect_stderr
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase
from tests.test_collector_sampler import fake_probe


GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


class FakeClock:
    def __init__(self):
        self.elapsed = 0.0
        self.sleeps = []

    def wall(self):
        return 1000.0 + self.elapsed

    def mono(self):
        return 50.0 + self.elapsed

    def sleep(self, seconds):
        if seconds <= 0:
            raise AssertionError("loop must not spin")
        self.sleeps.append(seconds)
        self.elapsed += seconds


class RunTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config(sample_interval=15)
        self.clock = FakeClock()

    def run_loop(self, probe=None, **overrides):
        options = dict(home=self.home, probe_mod=fake_probe() if probe is None else probe,
                       darwin=False, claude_dir=self.home / "claude", codex_root=self.home / "codex",
                       boot_id_value="boot-alpha", start_key=lambda pid: "250",
                       start_value=lambda key: 1002.5, clock=self.clock.wall, mono=self.clock.mono,
                       sleep=self.clock.sleep, max_loops=3, install_signals=False)
        options.update(overrides)
        return self.collector.run(**options)

    def events(self):
        return [json.loads(line) for path in sorted((self.home / "spool").glob("seg-*.jsonl"))
                for line in path.read_bytes().splitlines()]

    def test_default_samples_arrive_every_five_seconds(self):
        self.config()
        self.assertEqual(self.run_loop(max_loops=11), 0)
        self.assertEqual([e["ts"] for e in self.events() if e["kind"] == "host.sample"],
                         [1000.0, 1005.0, 1010.0, 1015.0])
        writer = self.spool()
        self.assertEqual(writer.config["adapter_interval"], 2)
        self.assertEqual(writer.config["vitals_interval"], 10)

    def test_three_loops_order_intervals_and_lock_released(self):
        probe = fake_probe([{"tool": "codex", "label": "lane-1", "pids": [101]}])
        with patch.object(signal, "signal", side_effect=AssertionError("signals disabled")):
            self.assertEqual(self.run_loop(probe, max_loops=17), 0)
        events = self.events()
        self.assertEqual([event["kind"] for event in events],
                         ["collector.start", "host.sample", "proc.start", "host.sample", "host.sample", "heartbeat"])
        self.assertEqual([event["ts"] for event in events], [1000.0, 1000.0, 1000.0, 1015.0, 1030.0, 1030.0])
        self.assertEqual(self.clock.sleeps, [2.0] * 7 + [1.0, 1.0] + [2.0] * 7)
        self.assertEqual(events[0]["data"]["os"], "Linux")
        self.assertEqual(events[0]["data"]["version"],
                         self.collector.collector_code(Path(self.collector.__file__).resolve().parent))
        self.assertRegex(events[0]["data"]["python"], r"^3\.[0-9]+$")
        self.assertEqual(events[-1]["source"], {"adapter": "collector", "version": "1"})
        reopened = self.spool()
        self.assertEqual(reopened.state["host_seq"], 6)

    def test_heartbeat_deadline_independent_of_sample_interval_and_wall_clock(self):
        self.config(sample_interval=20)
        self.assertEqual(self.run_loop(clock=lambda: 1000.0 - self.clock.elapsed, max_loops=16), 0)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["collector.start", "host.sample", "host.sample", "heartbeat"])
        self.assertEqual([event["mono"] for event in self.events()], [50.0, 50.0, 70.0, 80.0])
        self.assertEqual(self.clock.sleeps, [2.0] * 15)

    def test_sampler_failure_is_sanitized_and_next_sample_runs(self):
        probe = fake_probe()
        good = probe.metrics_linux
        attempts = []
        def flaky():
            attempts.append(1)
            if len(attempts) == 1:
                raise RuntimeError("private-sentinel")
            return good()
        probe.metrics_linux = flaky
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(self.run_loop(probe, max_loops=17), 0)
        self.assertEqual(len(attempts), 3)
        self.assertEqual([event["kind"] for event in self.events()],
                         ["collector.start", "host.sample", "host.sample", "heartbeat"])
        self.assertEqual(err.getvalue(), "sampler RuntimeError\n")
        self.assertNotIn("private-sentinel", json.dumps(self.events()) + err.getvalue())

    def test_start_and_heartbeat_write_failures_do_not_stop_sampling(self):
        emit = self.collector.Spool.emit
        def flaky(spool, kind, *args, **kwargs):
            if kind in ("collector.start", "heartbeat"):
                raise OSError("private-sentinel")
            return emit(spool, kind, *args, **kwargs)
        err = io.StringIO()
        with ExitStack() as stack:
            stack.enter_context(redirect_stderr(err))
            stack.enter_context(patch.object(self.collector.Spool, "emit", flaky))
            self.assertEqual(self.run_loop(max_loops=25), 0)
        self.assertEqual([event["kind"] for event in self.events()], ["host.sample"] * 4)
        self.assertEqual(err.getvalue(), "collector OSError\ncollector OSError\n")
        self.assertNotIn("private-sentinel", json.dumps(self.events()) + err.getvalue())

    def test_sigterm_and_sigint_stop_cleanly_restore_handlers_and_unlock(self):
        for signum in (signal.SIGTERM, signal.SIGINT):
            with self.subTest(signum=signum):
                handlers, restored = {}, []
                previous = {signal.SIGTERM: object(), signal.SIGINT: object()}
                def install(which, handler):
                    if handler is previous[which]:
                        restored.append(which)
                    else:
                        handlers[which] = handler
                def stop_after_sleep(seconds):
                    self.clock.sleep(seconds)
                    handlers[signum](signum, None)
                before = len(self.events())
                with ExitStack() as stack:
                    stack.enter_context(patch.object(signal, "getsignal", side_effect=previous.__getitem__))
                    stack.enter_context(patch.object(signal, "signal", side_effect=install))
                    self.assertEqual(self.run_loop(sleep=stop_after_sleep, install_signals=True, max_loops=None), 0)
                self.assertEqual(set(restored), {signal.SIGTERM, signal.SIGINT})
                self.assertEqual([event["kind"] for event in self.events()[before:]], ["collector.start", "host.sample"])
                self.spool().close()

    def test_startup_lock_failure_is_sanitized_and_preserves_open_spool(self):
        writer = self.spool()
        before = self.snapshot()
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(self.run_loop(), 1)
        self.assertEqual(err.getvalue(), "collector RuntimeError\n")
        self.assertEqual(self.snapshot(), before)
        writer.emit("heartbeat", {}, 1, 2)

    def test_invalid_adapter_intervals_raise_value_error(self):
        invalid = (True, False, None, "2", [], {}, 0, -1, 0.5, 3600.1,
                   float("inf"), float("-inf"), float("nan"), 10 ** 300)
        for value in invalid:
            with self.subTest(value=value):
                self.config(adapter_interval=value)
                with self.assertRaises(ValueError):
                    self.spool().close()

    def test_invalid_adapter_interval_stops_run_before_events_or_loop(self):
        self.config(adapter_interval=True)
        err = io.StringIO()
        with ExitStack() as stack:
            stack.enter_context(redirect_stderr(err))
            sampler = stack.enter_context(patch.object(self.collector, "sample_once"))
            adapter = stack.enter_context(patch.object(self.collector, "ClaudeRegister"))
            self.assertEqual(self.run_loop(max_loops=1), 1)
        sampler.assert_not_called()
        adapter.assert_not_called()
        self.assertEqual(self.events(), [])
        self.assertEqual(self.clock.sleeps, [])
        self.assertEqual(err.getvalue(), "collector ValueError\n")
        self.assertFalse((self.home / "state.json").exists())
        self.config(adapter_interval=2)
        self.spool().close()

    def test_valid_adapter_interval_boundaries_and_fractional_values(self):
        for value in (1, 1.0, 1.5, 3600, 3600.0):
            with self.subTest(value=value):
                self.config(adapter_interval=value)
                writer = self.spool()
                self.assertEqual(writer.config["adapter_interval"], value)
                writer.close()

    def test_main_wires_only_run_to_real_loop_with_all_system_readers_injected(self):
        loop = self.collector.run
        probe = fake_probe([{"tool": "agy", "label": "lane-1", "pids": [101]}])
        seen = []
        def bounded(**options):
            self.assertEqual(options["home"], str(self.home))
            self.assertIs(options["probe_mod"], probe)
            self.assertFalse(options["darwin"])
            self.assertEqual(options["boot_id_value"], "boot-alpha")
            self.assertEqual(options["start_key"](101), "250")
            self.assertEqual(options["start_value"]("250"), 1002.5)
            self.assertEqual(options["claude_dir"], str(self.home / "claude"))
            self.assertEqual(options["codex_root"], str(self.home / "codex"))
            options.update(max_loops=17, install_signals=False)
            return loop(**options)
        def expand(path):
            return str(self.home / {"~/.claude/sessions": "claude", "~/.codex/sessions": "codex"}[path])
        def key(pid, darwin, reader, runner):
            seen.append(pid)
            return "250"
        with ExitStack() as stack:
            stack.enter_context(patch.object(self.collector, "run", side_effect=bounded))
            stack.enter_context(patch.object(self.collector, "load_probe", return_value=probe))
            stack.enter_context(patch.object(self.collector, "boot_id", return_value="boot-alpha"))
            stack.enter_context(patch.object(self.collector, "proc_start_key", side_effect=key))
            stack.enter_context(patch.object(self.collector, "start_epoch", return_value=1002.5))
            stack.enter_context(patch.object(self.collector.os.path, "expanduser", side_effect=expand))
            stack.enter_context(patch.object(self.collector.os, "sysconf", return_value=100))
            stack.enter_context(patch.object(self.collector.time, "time", self.clock.wall))
            stack.enter_context(patch.object(self.collector.time, "monotonic", self.clock.mono))
            stack.enter_context(patch.object(self.collector.time, "sleep", self.clock.sleep))
            stack.enter_context(patch("platform.system", return_value="Linux"))
            stack.enter_context(patch.object(self.collector, "read_command", side_effect=AssertionError("run must not read")))
            code = self.collector.main(["x", "run"], {"LAB_COLLECTOR_HOME": str(self.home),
                                                     "SSH_ORIGINAL_COMMAND": "read 0"})
        self.assertEqual(code, 0)
        self.assertEqual(seen, [101, 101, 101, 101])
        self.assertEqual([event["kind"] for event in self.events()],
                         ["collector.start", "host.sample", "proc.start", "host.sample", "host.sample", "heartbeat"])

    def test_subprocess_guard_is_active(self):
        for function in (subprocess.run, subprocess.Popen):
            with self.assertRaisesRegex(AssertionError, "no subprocess"):
                function(["never-executed"])


if __name__ == "__main__":
    unittest.main()
