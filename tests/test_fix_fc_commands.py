"""Account command audit regressions; every executed program is a fixture."""
from contextlib import ExitStack
import io
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from tests.registry_isolation import isolated_registry
from unittest.mock import Mock, patch

from tests.test_account_info import load, trusted_fixture_ancestors


@isolated_registry
class CommandFixTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.stack.enter_context(trusted_fixture_ancestors(self.temp))
        self.module = load("account_reader")
        self.af = self.module.af
        self.stack.enter_context(patch.object(self.af, "_local_start_key", return_value="fixture-start"))
        self.bin = self.temp / "bin"
        self.bin.mkdir(mode=0o700)
        self.stack.enter_context(patch.dict(os.environ, {
            "PATH": str(self.bin), "HOME": str(self.temp),
            "LAB_COLLECTOR_HOME": str(self.temp / "collector")}, clear=True))
        self.stack.enter_context(patch.object(self.af, "resolve_command", return_value=str(self.bin / "fixture")))

    def script(self, code):
        path = self.bin / "fixture"
        path.write_text("#!" + sys.executable + "\n" + code + "\n")
        path.chmod(0o700)
        return path

    def test_hub_command_has_account_reader_role_and_own_process_group(self):
        self.script("import os; print(os.getenv('LAB_ROLE')); print(os.getpid() == os.getpgrp())")
        result = self.af.subprocess_runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work")
        self.assertEqual(result, (0, b"account-reader\nTrue\n"))

    def test_hub_caps_stdout_during_read_not_after_collecting_it(self):
        self.script("")
        process = Mock(pid=4321, returncode=None)
        process.stdout.read1.side_effect = lambda count: b"x" * count
        process.wait.return_value = 0
        ready = Mock()
        ready.__enter__ = Mock(return_value=ready)
        ready.__exit__ = Mock(return_value=False)
        ready.select.return_value = [True]
        # The old subprocess.run path exposes its whole buffered output here.
        done = subprocess.CompletedProcess([], 0, stdout=b"x" * (self.af.OUTPUT_CAP * 2))
        with patch.object(subprocess, "run", return_value=done) as buffered, \
                patch.object(subprocess, "Popen", return_value=process) as spawn, \
                patch("selectors.DefaultSelector", return_value=ready), \
                patch.object(os, "killpg") as kill:
            code, out = self.af.subprocess_runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work")
        self.assertEqual((code, len(out)), (0, self.af.OUTPUT_CAP + 1))
        self.assertEqual(buffered.call_count, 0, "stdout buffered before enforcing its cap")
        self.assertEqual(spawn.call_count, 1)
        self.assertEqual(sum(c.args[0] for c in process.stdout.read1.call_args_list), self.af.OUTPUT_CAP + 1)
        kill.assert_called_with(4321, signal.SIGKILL)

    def test_hub_timeout_kills_its_unreaped_process_group(self):
        self.script("")
        process = Mock(pid=4321, returncode=None)
        process.stdout = io.BytesIO()
        process.wait.return_value = 0
        ready = Mock()
        ready.__enter__ = Mock(return_value=ready)
        ready.__exit__ = Mock(return_value=False)
        ready.select.return_value = []
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired([], 2)), \
                patch.object(subprocess, "Popen", return_value=process), \
                patch("selectors.DefaultSelector", return_value=ready), \
                patch.object(os, "killpg") as kill:
            self.assertEqual(self.af.subprocess_runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"), (None, b""))
        kill.assert_called_with(4321, signal.SIGKILL)
        self.assertTrue(process.stdout.closed)

    def test_active_pid_with_initially_missing_start_key_stays_ignored(self):
        runner = self.module.CommandRunner(start_key=lambda pid: "new-key")
        runner.pids[4321] = None
        runner.active[4321] = Mock(pid=4321, returncode=None)
        with patch.object(os, "getpgid", return_value=4321):
            self.assertTrue(runner.ignored(4321))
            self.assertTrue(runner.ignored(4322))
        runner.active.clear()
        self.assertTrue(runner.ignored(4321))
        runner.start_key = lambda pid: "reused-key"
        self.assertFalse(runner.ignored(4321))

    def test_inactive_tracked_pid_keeps_start_key_fallback_when_group_lookup_fails(self):
        runner = self.module.CommandRunner(start_key=lambda pid: "same-key")
        runner.pids[4321] = "same-key"
        runner.active[4322] = Mock(pid=4322, returncode=None)
        with patch.object(os, "getpgid", side_effect=ProcessLookupError()):
            self.assertTrue(runner.ignored(4321))
        runner.start_key = lambda pid: "reused-key"
        with patch.object(os, "getpgid", side_effect=ProcessLookupError()):
            self.assertFalse(runner.ignored(4321))

    def test_child_path_excludes_untrusted_relative_and_parent_entries(self):
        evil = self.temp / "evil"
        evil.mkdir(mode=0o777)
        evil.chmod(0o777)
        (evil / "node").write_text("#!/bin/sh\nprintf evil")
        (evil / "node").chmod(0o700)
        good_node = self.bin / "node"
        good_node.symlink_to("/bin/sh")
        self.script("")
        (self.bin / "fixture").write_text("#!/usr/bin/env node\nprintf trusted")
        inherited = os.pathsep.join((str(evil), ".", "relative", str(self.bin / ".." / "bin"), str(self.bin)))
        with patch.dict(os.environ, {"PATH": inherited}):
            for runner in (self.af.subprocess_runner, self.module.CommandRunner()):
                self.assertEqual(runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"), (0, b"trusted"))
            self.assertEqual(os.environ["PATH"], inherited)

    def test_untrusted_shebang_interpreter_is_refused(self):
        interpreter = self.bin / "node"
        interpreter.write_text("#!/bin/sh\nprintf unsafe")
        interpreter.chmod(0o777)
        for shebang in ("#!/usr/bin/env node\n", "#!" + str(interpreter) + "\n"):
            self.script("").write_text(shebang)
            for runner in (self.af.subprocess_runner, self.module.CommandRunner()):
                with patch.object(subprocess, "Popen", side_effect=AssertionError("unsafe interpreter executed")):
                    self.assertEqual(runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"), (127, b""))


if __name__ == "__main__":
    unittest.main()
