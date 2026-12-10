"""SP4A controls use invented pids, start keys, and register files only."""
from contextlib import ExitStack
import json
import os
import subprocess
import tempfile
import unittest
from tests.registry_isolation import isolated_registry
from unittest.mock import Mock, patch

from tests.test_account_info import load
from tests.test_collector_run import FakeClock
from tests.test_collector_sampler import fake_probe
from tests.test_collector_spool import CollectorCase


@isolated_registry
class RememberedCheckTests(unittest.TestCase):
    def setUp(self):
        self.af = load("accounts_feed")
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        home = self.stack.enter_context(tempfile.TemporaryDirectory())
        self.stack.enter_context(patch.dict(os.environ, {"LAB_COLLECTOR_HOME": home}))
        self.clock = self.stack.enter_context(patch.object(self.af.time, "monotonic", return_value=50.0))
        self.group = self.stack.enter_context(patch.object(os, "getpgid", return_value=4100))
        for name in ("run", "Popen"):
            self.stack.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))
        self.keys = {4100: "leader-a", 4102: "grandchild-a"}
        self.runner = self.af.CommandRunner(start_key=self.keys.get)
        self.runner.active[4100] = Mock(pid=4100, returncode=None)

    def end_group(self):
        self.runner.active.clear()
        self.group.side_effect = ProcessLookupError()

    def test_group_grandchild_is_remembered_after_group_ends(self):
        self.assertTrue(self.runner.ignored(4102))
        self.end_group()
        self.assertTrue(self.runner.ignored(4102))

    def test_reused_grandchild_pid_with_another_start_key_is_not_ignored(self):
        self.assertTrue(self.runner.ignored(4102))
        self.end_group()
        self.assertTrue(self.runner.ignored(4102))
        self.keys[4102] = "grandchild-b"
        self.assertFalse(self.runner.ignored(4102))

    def test_missing_key_while_active_is_never_remembered(self):
        self.keys[4102] = None
        self.assertTrue(self.runner.ignored(4102))
        self.end_group()
        self.assertFalse(self.runner.ignored(4102))
        self.keys[4102] = "grandchild-b"
        self.assertFalse(self.runner.ignored(4102))

    def test_only_256_group_members_are_remembered_oldest_is_evicted(self):
        for pid in range(5000, 5256):
            self.keys[pid] = "member-a"
            self.assertTrue(self.runner.ignored(pid))
        self.end_group()
        self.assertTrue(self.runner.ignored(5000))
        self.assertTrue(self.runner.ignored(5255))
        self.runner.active[4100] = Mock(pid=4100, returncode=None)
        self.group.side_effect = None
        self.keys[5256] = "member-a"
        self.assertTrue(self.runner.ignored(5256))
        self.end_group()
        self.assertFalse(self.runner.ignored(5000))
        self.assertTrue(self.runner.ignored(5001))
        self.assertTrue(self.runner.ignored(5256))

    def test_memory_expires_at_15_minutes_without_read_refresh(self):
        with patch.object(self.af.time, "time", side_effect=AssertionError("use monotonic time")):
            self.assertTrue(self.runner.ignored(4102))
            self.end_group()
            self.clock.return_value = 949.999
            self.assertTrue(self.runner.ignored(4102))
            self.clock.return_value = 950.0
            self.assertFalse(self.runner.ignored(4102))


class RegisterLivenessTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config(sample_interval=15)
        self.sessions = self.home / "register"
        self.sessions.mkdir()
        self.clock = FakeClock()
        self.keys = {4102: "grandchild-a"}
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        for name in ("run", "Popen"):
            self.stack.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))
        self.group = self.stack.enter_context(patch.object(os, "getpgid", side_effect=ProcessLookupError()))
        self.stack.enter_context(patch.object(os, "killpg", side_effect=AssertionError("no real signals")))

    def register(self, **overrides):
        value = dict(pid=4102, sessionId="synthetic-a", procStart="start-a", status="idle")
        value.update(overrides)
        path = self.sessions / "4102.json"
        path.write_text(json.dumps(value))
        return path

    def session_events(self):
        return [value for path in sorted((self.home / "spool").glob("seg-*.jsonl"))
                for value in map(json.loads, path.read_bytes().splitlines())
                if value["kind"].startswith("session.")]

    def run_loop(self, **overrides):
        options = dict(home=self.home, probe_mod=fake_probe(), darwin=False,
                       claude_dir=self.sessions, codex_root=self.home / "rollouts",
                       boot_id_value="boot-alpha", start_key=self.keys.get,
                       start_value=lambda key: None, clock=self.clock.wall,
                       mono=self.clock.mono, sleep=self.clock.sleep,
                       max_loops=1, install_signals=False)
        options.update(overrides)
        self.assertEqual(self.collector.run(**options), 0)

    def test_dead_at_first_sight_never_starts_or_ends_a_session(self):
        path = self.register()
        self.keys.clear()
        self.run_loop(max_loops=2)
        self.assertEqual(self.session_events(), [])
        path.unlink()
        self.run_loop()
        self.assertEqual(self.session_events(), [])

    def test_running_first_sight_keeps_updates_after_exit_and_ends_on_removal(self):
        path = self.register()
        stages = iter(("exit", "rename", "remove"))

        def advance(seconds):
            self.clock.sleep(seconds)
            stage = next(stages)
            if stage == "exit":
                self.keys.clear()
                self.register(status="busy")
            elif stage == "rename":
                self.register(status="busy", name="lane-2")
            else:
                path.unlink()

        self.run_loop(max_loops=4, sleep=advance)
        self.assertEqual([event["kind"] for event in self.session_events()],
                         ["session.start", "session.update", "session.update", "session.end"])

    def test_account_grandchild_register_stays_silent_after_group_ends(self):
        self.check_group_register(reused=False)

    def test_reused_grandchild_pid_is_reported_normally(self):
        self.check_group_register(reused=True)

    def check_group_register(self, reused):
        path = self.register()
        runner = self.collector.ar.CommandRunner(start_key=self.keys.get)
        runner.active[4100] = Mock(pid=4100, returncode=None)
        self.group.side_effect = None
        self.group.return_value = 4100
        reader_type = self.collector.ar.Reader

        def reader(*args, **kwargs):
            return reader_type(*args, runner=runner, **kwargs)

        def advance(seconds):
            self.clock.sleep(seconds)
            runner.active.clear()
            self.group.side_effect = ProcessLookupError()
            if self.clock.elapsed == 2.0:
                if reused:
                    self.keys[4102] = "grandchild-b"
            else:
                path.unlink()

        with patch.object(self.collector.ar, "Reader", side_effect=reader):
            self.run_loop(max_loops=3, sleep=advance)
        self.assertEqual([event["kind"] for event in self.session_events()],
                         ["session.start", "session.end"] if reused else [])


if __name__ == "__main__":
    unittest.main()
