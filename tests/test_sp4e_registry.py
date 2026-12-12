"""Shared account-check controls: invented identities and temporary homes only."""
from contextlib import ExitStack
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from tests.registry_isolation import isolated_registry
from unittest.mock import Mock, patch

from tests.test_account_info import load


@isolated_registry
class RegistryTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.home = self.temp / "home"
        self.registry = self.home / "run/account-checks"
        self.stack.enter_context(patch.dict(os.environ, {
            "HOME": str(self.temp / "fallback"), "LAB_COLLECTOR_HOME": str(self.home)}, clear=True))
        self.af = load("accounts_feed")
        self.keys = {4100: "leader-a", 4102: "member-a"}
        self.groups = {4100: 4100, 4102: 4100}
        self.clock = self.stack.enter_context(patch.object(self.af.time, "monotonic", return_value=50.0))
        def group(pid):
            if pid not in self.groups:
                raise ProcessLookupError()
            return self.groups[pid]
        self.stack.enter_context(patch.object(os, "getpgid", side_effect=group))
        self.stack.enter_context(patch.object(os, "killpg", side_effect=AssertionError("no real signals")))
        for name in ("run", "Popen"):
            self.stack.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no real process")))
        self.server = self.af.CommandRunner(start_key=self.keys.get)
        self.collector = self.af.CommandRunner(start_key=self.keys.get)

    def entry(self, name="4100", content=b"leader-a"):
        self.registry.mkdir(parents=True, mode=0o700, exist_ok=True)
        path = self.registry / name
        path.write_bytes(content)
        path.chmod(0o600)
        return path

    def run_check(self, during, runner=None, outcome="normal"):
        runner = runner or self.server
        process = Mock(pid=4100, returncode=None, stdout=io.BytesIO(b""))

        def wait(timeout):
            process.returncode = 0
            return 0

        process.wait.side_effect = wait
        selector = Mock()
        selector.__enter__ = Mock(return_value=selector)
        selector.__exit__ = Mock(return_value=False)

        def select(remaining):
            during()
            if outcome == "timeout":
                return []
            if outcome == "error":
                raise OSError("synthetic read error")
            return [True]

        selector.select.side_effect = select
        with patch.object(self.af, "resolve_command", return_value="/synthetic/command"), \
                patch.object(self.af, "command_environment", return_value={}), \
                patch.object(self.af, "_command_execution", return_value=("/synthetic/command", ["fixture"])), \
                patch.object(subprocess, "Popen", return_value=process), \
                patch.object(self.af.selectors, "DefaultSelector", return_value=selector), \
                patch.object(os, "killpg"):
            return runner(self.af.CLAUDE_USAGE_ARGV, 30, self.temp / "work")

    def test_second_runner_check_is_ignored_and_remembered(self):
        self.run_check(lambda: self.assertTrue(self.collector.ignored(4102)))
        self.assertFalse((self.registry / "4100").exists())
        self.groups.clear()
        with patch.object(os, "getpgid", side_effect=ProcessLookupError()):
            self.assertTrue(self.collector.ignored(4102))
            self.keys[4102] = "member-b"
            self.assertFalse(self.collector.ignored(4102))

    def test_register_emits_nothing_for_second_runner_even_after_group_ends(self):
        self.register_scenario(reused=False)

    def test_register_reports_reused_member_pid(self):
        self.register_scenario(reused=True)

    def register_scenario(self, reused):
        module = load("collector")
        sessions = self.temp / "sessions"
        sessions.mkdir()
        path = sessions / "4102.json"
        path.write_text(json.dumps(dict(pid=4102, sessionId="synthetic-a", status="idle")))
        spool = Mock(state={"claude": {}})
        register = module.ClaudeRegister(sessions, ignored=self.collector.ignored, start_key=self.keys.get)
        self.run_check(lambda: register.poll(spool, 100))
        self.groups.clear()
        with patch.object(os, "getpgid", side_effect=ProcessLookupError()):
            if reused:
                self.keys[4102] = "member-b"
            register.poll(spool, 101)
            path.unlink()
            register.poll(spool, 102)
        self.assertEqual([call.args[0] for call in spool.emit.call_args_list],
                         ["session.start", "session.end"] if reused else [])

    def test_creation_modes_content_and_normal_reap_cleanup(self):
        def during():
            for path in (self.home, self.home / "run", self.registry):
                self.assertTrue(path.is_dir())
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700)
            path = self.registry / "4100"
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(path.read_bytes(), b"leader-a")
        self.assertEqual(self.run_check(during), (0, b""))
        self.assertFalse((self.registry / "4100").exists())

    def test_default_home_uses_collector_directory(self):
        del os.environ["LAB_COLLECTOR_HOME"]
        expected = self.temp / "fallback/.lab-collector/run/account-checks/4100"
        def during():
            self.assertTrue(expected.is_file())
            self.assertEqual(expected.read_bytes(), b"leader-a")
        self.run_check(during)
        self.assertFalse(expected.exists())

    def test_explicit_home_never_expands_the_login_home(self):
        with patch.object(os.path, "expanduser", side_effect=AssertionError("no fallback lookup")):
            self.run_check(lambda: self.assertTrue((self.registry / "4100").is_file()))

    def test_unavailable_login_home_does_not_break_command(self):
        del os.environ["LAB_COLLECTOR_HOME"]
        with patch.object(os.path, "expanduser", side_effect=ValueError("synthetic login lookup")):
            self.assertEqual(self.run_check(lambda: None), (0, b""))

    def test_128_byte_keys_are_registered_and_recognised(self):
        self.keys[4100] = "k" * 128
        def during():
            self.assertEqual((self.registry / "4100").read_bytes(), b"k" * 128)
            self.assertTrue(self.collector.ignored(4102))
        self.run_check(during)

    def test_default_reader_uses_linux_stat_start_key(self):
        # Field 22 follows state and eighteen other fields after the comm.
        text = "4100 (fixture name) S " + "0 " * 18 + "8123 0"
        reads = []
        def read(path, **kwargs):
            reads.append(str(path))
            return text
        with patch.object(self.af.sys, "platform", "linux"), patch.object(Path, "read_text", read):
            self.assertEqual(self.af.CommandRunner().start_key(4100), "8123")
        self.assertEqual(reads, ["/proc/4100/stat"])

    def test_default_reader_uses_darwin_start_key_with_locale_and_timeout(self):
        with patch.object(self.af.sys, "platform", "darwin"), \
                patch.object(subprocess, "run", return_value=Mock(returncode=0, stdout=" fake-start \n")) as run:
            self.assertEqual(self.af.CommandRunner().start_key(4100), "fake-start")
        args, kwargs = run.call_args
        self.assertEqual(args[0], ["ps", "-o", "lstart=", "-p", "4100"])
        self.assertEqual(kwargs["env"], {"LC_ALL": "C"})
        self.assertGreater(kwargs["timeout"], 0)

    def test_default_runner_registers_without_an_injected_reader(self):
        runner = self.af.CommandRunner()
        text = "4100 (fixture) S " + "0 " * 18 + "8123 0"
        def during():
            self.assertTrue((self.registry / "4100").is_file())
            self.assertEqual((self.registry / "4100").read_bytes(), b"8123")
        with patch.object(self.af.sys, "platform", "linux"), patch.object(Path, "read_text", return_value=text):
            self.run_check(during, runner)

    def test_symlinked_registry_and_each_parent_are_refused_for_read_and_write(self):
        for relative in (".", "run", "run/account-checks"):
            with self.subTest(relative=relative), tempfile.TemporaryDirectory() as folder:
                home = Path(folder) / "home"
                link = home if relative == "." else home / relative
                link.parent.mkdir(parents=True, exist_ok=True)
                target = Path(folder) / "target"
                target.mkdir()
                link.symlink_to(target, target_is_directory=True)
                registry = target / "run/account-checks" if relative == "." else (
                    target / "account-checks" if relative == "run" else target)
                registry.mkdir(parents=True, exist_ok=True)
                entry = registry / "4100"
                entry.write_bytes(b"leader-a")
                entry.chmod(0o600)
                before = entry.read_bytes()
                with patch.dict(os.environ, {"LAB_COLLECTOR_HOME": str(home)}):
                    reader = self.af.CommandRunner(start_key=self.keys.get)
                    self.assertFalse(reader.ignored(4102))
                    self.run_check(lambda: None, self.af.CommandRunner(start_key=self.keys.get))
                self.assertEqual(entry.read_bytes(), before)

    def test_symlinked_entry_is_never_read_overwritten_or_removed(self):
        target = self.temp / "target"
        target.write_bytes(b"leader-a")
        target.chmod(0o600)
        self.registry.mkdir(parents=True)
        entry = self.registry / "4100"
        entry.symlink_to(target)
        self.assertFalse(self.collector.ignored(4102))
        self.run_check(lambda: None)
        self.server.close()
        self.assertTrue(entry.is_symlink())
        self.assertEqual(target.read_bytes(), b"leader-a")

    def test_bad_contents_do_not_exclude_processes(self):
        for value in (b"", b"leader-a\n", b"leader-a\x00", b"\xff", b"x" * 129):
            with self.subTest(value=value):
                self.keys[4100] = value.decode("latin1")
                self.entry(content=value)
                self.assertFalse(self.af.CommandRunner(start_key=self.keys.get).ignored(4102))

    def test_bad_names_are_ignored_without_key_lookups_or_removal(self):
        names = ("-1", "0", "4100x", "4.1", "\u0664\u0661\u0660\u0660", "x" * 40)
        paths = [self.entry(name) for name in names]
        checked = []
        def key(pid):
            checked.append(pid)
            return self.keys.get(pid)
        runner = self.af.CommandRunner(start_key=key)
        self.assertFalse(runner.ignored(4102))
        self.assertEqual(checked, [])
        self.assertTrue(all(path.exists() for path in paths))

    def test_nonregular_entries_are_refused_without_blocking(self):
        self.registry.mkdir(parents=True)
        entry = self.registry / "4100"
        entry.mkdir()
        self.assertFalse(self.collector.ignored(4102))
        entry.rmdir()
        os.mkfifo(entry, 0o600)
        self.assertFalse(self.collector.ignored(4102))

    def test_leader_must_be_running_with_the_recorded_key(self):
        # A live leader whose key reads None is kept (HZ SP4e-F7); a dead one is removed.
        for key, alive, removed in (("leader-b", True, True), (None, True, False), (None, False, True)):
            with self.subTest(key=key, alive=alive):
                path = self.entry()
                self.keys[4100] = key
                if not alive:
                    self.groups.pop(4100)
                self.assertFalse(self.af.CommandRunner(start_key=self.keys.get).ignored(4102))
                self.assertEqual(path.exists(), not removed)
                path.unlink(missing_ok=True)
                self.groups[4100] = 4100
                self.clock.return_value += 60

    def test_new_check_replaces_stale_entry_for_its_own_reused_group(self):
        path = self.entry(content=b"leader-old")
        def during():
            self.assertEqual(path.read_bytes(), b"leader-a")
            self.assertTrue(self.collector.ignored(4102))
        self.run_check(during)
        self.assertFalse(path.exists())

    def test_stale_sweep_is_at_most_once_a_minute_but_lookup_always_validates(self):
        self.entry()
        self.keys[4102] = None  # Keep this about registry validation, not remembrance.
        self.assertTrue(self.collector.ignored(4102))
        stale = self.entry("4200", b"old-key")
        self.clock.return_value = 109.999
        self.assertTrue(self.collector.ignored(4102))
        self.assertTrue(stale.exists())
        self.keys[4100] = "leader-b"
        self.assertFalse(self.collector.ignored(4102))
        self.assertTrue((self.registry / "4100").exists())
        self.clock.return_value = 110.0
        self.assertFalse(self.collector.ignored(4102))
        self.assertFalse(stale.exists())
        self.assertFalse((self.registry / "4100").exists())

    def test_shared_remembrance_expires_and_does_not_refresh(self):
        entry = self.entry()
        self.assertTrue(self.collector.ignored(4102))
        self.clock.return_value = 100
        self.assertTrue(self.collector.ignored(4102))
        entry.unlink()
        self.clock.return_value = 949.999
        self.assertTrue(self.collector.ignored(4102))
        self.clock.return_value = 950
        self.assertFalse(self.collector.ignored(4102))

    def test_shared_remembrance_caps_at_256(self):
        entry = self.entry()
        for pid in range(5000, 5257):
            self.groups[pid] = 4100
            self.keys[pid] = "member-a"
            self.assertTrue(self.collector.ignored(pid))
        entry.unlink()
        self.assertFalse(self.collector.ignored(5000))
        self.assertTrue(self.collector.ignored(5001))
        self.assertTrue(self.collector.ignored(5256))

    def test_shared_missing_member_key_is_not_remembered(self):
        entry = self.entry()
        self.keys.pop(4102)
        self.assertTrue(self.collector.ignored(4102))
        entry.unlink()
        self.keys[4102] = "member-b"
        self.assertFalse(self.collector.ignored(4102))

    def test_remembered_direct_pid_with_missing_current_key_keeps_sp4a_rule(self):
        self.server.pids[4100] = "leader-a"
        self.server.active[4100] = Mock(pid=4100, returncode=None)
        self.assertTrue(self.server.ignored(4100))
        self.server.active.clear()
        self.keys[4100] = None
        self.assertFalse(self.server.ignored(4100))

    def test_failed_entry_write_leaves_no_partial_file(self):
        original = os.fdopen
        def fdopen(descriptor, mode):
            stream = original(descriptor, mode)
            if mode != "wb":
                return stream
            proxy = Mock(wraps=stream)
            proxy.__enter__ = Mock(return_value=proxy)
            proxy.__exit__ = Mock(side_effect=lambda *args: stream.close())
            proxy.write.side_effect = OSError("synthetic write failure")
            return proxy
        def during():
            self.assertFalse((self.registry / "4100").exists())
        with patch.object(os, "fdopen", side_effect=fdopen):
            self.assertEqual(self.run_check(during), (0, b""))
        self.server.close()
        self.assertFalse((self.registry / "4100").exists())

    def test_timeout_and_error_remove_own_entries(self):
        for outcome in ("timeout", "error"):
            with self.subTest(outcome=outcome):
                self.run_check(lambda: self.assertTrue((self.registry / "4100").is_file()), outcome=outcome)
                self.assertFalse((self.registry / "4100").exists())

    def test_shutdown_removes_only_owned_entries(self):
        other = self.entry("4200", b"other-key")
        self.keys[4200] = "other-key"
        def during():
            self.assertTrue((self.registry / "4100").exists())
            self.server.close()
            self.assertFalse((self.registry / "4100").exists())
            self.assertTrue(other.exists())
        self.run_check(during)
        self.assertTrue(other.exists())

    def test_cleanup_does_not_remove_replacement_entry(self):
        def during():
            path = self.registry / "4100"
            self.assertTrue(path.exists())
            replacement = self.registry / "replacement"
            replacement.write_bytes(b"leader-b")
            replacement.replace(path)
            self.server.close()
            self.assertEqual(path.read_bytes(), b"leader-b")
        self.run_check(during)
        self.assertEqual((self.registry / "4100").read_bytes(), b"leader-b")


if __name__ == "__main__":
    unittest.main()
