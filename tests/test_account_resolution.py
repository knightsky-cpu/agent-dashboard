"""AI3 regression tests: invented meters and fake executable installations only."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests.test_account_info import load, ROOT
from tests.test_collector_syntax import violations


class SessionMeterTests(unittest.TestCase):
    def setUp(self):
        self.af = load("accounts_feed")
        self.raw = (ROOT / "tests/fixtures/p4b/claude-usage-session.jsonl").read_bytes()

    def test_new_shape_session_and_weekly_meters(self):
        parsed = self.af.parse_claude_usage(self.raw)
        self.assertEqual(parsed["status"], "ok")
        self.assertFalse(parsed["has_extra_usage"])
        self.assertEqual(self.af.account_command_meters("claude", parsed["meters"]), [
            dict(group="session", label="all", window="5h", used_percent=23, resets_at=2000000100),
            dict(group="weekly", label="all", window="7d", used_percent=41, resets_at=2000000200),
            dict(group="weekly", label="Model-A", window="7d", used_percent=62, resets_at=2000000300)])

    def test_existing_kinds_and_unknown_kind_refusal(self):
        for kind, window in (("five_hour", "5h"), ("5h", "5h"), ("weekly", "7d"),
                             ("weekly_all", "7d"), ("weekly_scoped", "7d")):
            with self.subTest(kind=kind):
                self.assertEqual(self.af.account_command_meters("claude", [
                    dict(kind=kind, group="weekly", label="Model-A", percent=11)]), [
                    dict(group="weekly", label="Model-A", window=window, used_percent=11)])
        payload = json.loads(self.raw)
        for kind in ("daily", "SESSION", "private-marker", None):
            payload["usage_report"]["rate_limits"]["limits"][0]["kind"] = kind
            parsed = self.af.parse_claude_usage(json.dumps(payload).encode())
            if parsed["status"] == "ok":
                with self.assertRaises(ValueError):
                    self.af.account_command_meters("claude", parsed["meters"])
            else:
                self.assertEqual(parsed, {"status": "unsupported"})

    def test_python39_syntax(self):
        for path in (Path(__file__), ROOT / "skill/scripts/accounts_feed.py",
                     ROOT / "skill/scripts/account_reader.py"):
            self.assertEqual(violations(path.read_text()), [])


class ResolutionTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.home = self.temp / "home"
        self.path = self.temp / "path"
        self.local = self.home / ".local/bin"
        self.brew = self.temp / "brew/bin"
        self.usr_local = self.temp / "usr-local/bin"
        for folder in (self.path, self.local, self.brew, self.usr_local):
            folder.mkdir(parents=True, mode=0o700)
        self.stack.enter_context(patch.dict(os.environ, {
            "HOME": str(self.home), "PATH": str(self.path)}, clear=True))
        self.module = load("account_reader")
        self.af = self.module.af
        # Redirect only the two system fallbacks; never inspect real installations.
        real_path = self.af.Path
        def fake_path(value):
            return real_path({"/opt/homebrew/bin": str(self.brew),
                              "/usr/local/bin": str(self.usr_local)}.get(str(value), value))
        self.stack.enter_context(patch.object(self.af, "Path", side_effect=fake_path))

    def executable(self, folder, name="claude", output="fake"):
        path = folder / name
        path.write_text("#!/bin/sh\nprintf '%s' '" + output + "'\n")
        path.chmod(0o700)
        return path

    def run_both(self, expected, argv=None):
        argv = self.af.CLAUDE_ACCOUNT_ARGV if argv is None else argv
        for name, runner in (("feed", self.af.subprocess_runner),
                             ("reader", self.module.CommandRunner())):
            with self.subTest(runner=name):
                self.assertEqual(runner(argv, 2, self.temp / "work" / name), expected)

    def test_path_match_runs_before_local_fallback(self):
        self.executable(self.path, output="path")
        self.executable(self.local, output="local")
        self.run_both((0, b"path"))

    def test_path_order_relative_entries_and_absolute_launch(self):
        self.executable(self.path, output="first")
        self.executable(self.local, output="second")
        relative = os.path.relpath(self.path)
        with patch.dict(os.environ, {"PATH": relative + os.pathsep + str(self.local)}), \
                patch.object(self.af.subprocess, "Popen", wraps=self.af.subprocess.Popen) as spawn:
            self.run_both((0, b"first"))
        self.assertEqual([call.args[0] for call in spawn.call_args_list],
                         [[str(self.path / "claude"), "auth", "status", "--json"]] * 2)

    def test_local_fallback_precedes_system_fallbacks(self):
        self.executable(self.local, output="local")
        self.executable(self.brew, output="brew")
        self.executable(self.usr_local, output="usr-local")
        self.run_both((0, b"local"))

    def test_local_fallback_with_service_path(self):
        self.executable(self.local, output="local")
        self.run_both((0, b"local"))

    def test_symlink_runs_final_target_by_absolute_path(self):
        target = self.executable(self.brew, name="versioned", output="linked")
        (self.local / "claude").symlink_to(target)
        with patch.object(self.af.subprocess, "Popen", wraps=self.af.subprocess.Popen) as spawn:
            self.run_both((0, b"linked"))
        self.assertEqual([call.args[0] for call in spawn.call_args_list],
                         [[str(target), "auth", "status", "--json"]] * 2)

    def test_fallback_order_and_all_fixed_commands(self):
        for name in ("claude", "agy"):
            self.executable(self.brew, name=name, output="brew")
            self.executable(self.usr_local, name=name, output="usr-local")
        for argv in self.af.FIXED_COMMANDS:
            self.run_both((0, b"brew"), argv)
        for name in ("claude", "agy"):
            (self.brew / name).unlink()
        for argv in self.af.FIXED_COMMANDS:
            self.run_both((0, b"usr-local"), argv)

    def test_foreign_owner_refused_but_root_and_current_user_allowed(self):
        bad = self.executable(self.path, output="candidate")
        self.executable(self.local, output="safe")
        real_stat = Path.stat
        def owner_stat(path, *args, **kwargs):
            info = real_stat(path, *args, **kwargs)
            if path in (bad, self.local / "claude"):
                values = list(info)
                values[4] = owner if path == bad else 12345
                return os.stat_result(values)
            return info
        with patch.object(os, "getuid", return_value=12345), \
                patch.object(Path, "stat", owner_stat):
            for owner, expected in ((12346, b"safe"), (0, b"candidate"), (12345, b"candidate")):
                with self.subTest(owner=owner):
                    self.run_both((0, expected))

    def test_unsafe_targets_are_skipped_for_safe_fallback(self):
        bad = self.executable(self.path, output="unsafe")
        self.executable(self.local, output="safe")
        for mode in (0o720, 0o702, 0o600):
            with self.subTest(mode=oct(mode)):
                bad.chmod(mode)
                self.run_both((0, b"safe"))

    def test_unsafe_containing_directories_are_skipped(self):
        self.executable(self.path, output="unsafe")
        self.executable(self.local, output="safe")
        for mode in (0o720, 0o702):
            with self.subTest(mode=oct(mode)):
                self.path.chmod(mode)
                self.run_both((0, b"safe"))

    def test_symlink_target_permissions_and_parent_are_checked(self):
        target = self.executable(self.brew, name="versioned", output="unsafe")
        (self.path / "claude").symlink_to(target)
        self.executable(self.local, output="safe")
        for mode in (0o720, 0o702):
            with self.subTest(target_mode=oct(mode)):
                target.chmod(mode)
                self.run_both((0, b"safe"))
        target.chmod(0o700)
        self.brew.chmod(0o702)
        self.run_both((0, b"safe"))

    def test_safe_world_readable_installation_is_allowed(self):
        command = self.executable(self.path, output="safe")
        command.chmod(0o755)
        self.path.chmod(0o755)
        self.run_both((0, b"safe"))

    def test_unavailable_candidate_and_symlink_loop_keep_searching(self):
        self.executable(self.local, output="safe")
        bad = self.path / "claude"
        bad.symlink_to(self.path / "missing")
        self.run_both((0, b"safe"))
        bad.unlink()
        bad.symlink_to(bad)
        self.run_both((0, b"safe"))

    def test_stat_and_access_failures_keep_searching(self):
        bad = self.executable(self.path, output="unsafe")
        self.executable(self.local, output="safe")
        real_stat = Path.stat
        def refused_stat(path, *args, **kwargs):
            if path == bad:
                raise PermissionError("synthetic")
            return real_stat(path, *args, **kwargs)
        with patch.object(Path, "stat", refused_stat):
            self.run_both((0, b"safe"))
        real_access = os.access
        with patch.object(os, "access", side_effect=lambda path, mode: False if path == bad else real_access(path, mode)):
            self.run_both((0, b"safe"))

    def test_directory_candidate_is_skipped(self):
        (self.path / "claude").mkdir(mode=0o700)
        self.executable(self.local, output="safe")
        self.run_both((0, b"safe"))

    def test_python39_symlink_loop_error_keeps_searching(self):
        self.executable(self.local, output="safe")
        real_resolve = Path.resolve
        def loop(path, *args, **kwargs):
            if path == self.path / "claude":
                # Python 3.9 reports symlink loops as RuntimeError.
                raise RuntimeError("synthetic symlink loop")
            return real_resolve(path, *args, **kwargs)
        with patch.object(Path, "resolve", loop):
            self.run_both((0, b"safe"))

    def test_no_candidate_returns_missing_without_spawn(self):
        with patch.object(self.af.subprocess, "Popen", side_effect=AssertionError("unexpected spawn")):
            self.run_both((127, b""))
            reader = self.module.Reader(self.temp / "worker", enabled=True, jitter=lambda: 0,
                                        clock=lambda: 100, mono=lambda: 0)
            reader.step(0)
            readings = reader.drain()
            self.assertEqual(len(readings), 2)
            self.assertEqual([row["error"] for row in readings], ["missing", "missing"])

    def test_fixed_commands_remain_the_only_allowed_argv(self):
        self.executable(self.local)
        for argv in ("claude", ["claude"], ["claude", "auth", "logout"],
                     [str(self.local / "claude"), "auth", "status", "--json"],
                     list(self.af.AGY_USAGE_ARGV) + ["--other"]):
            for runner in (self.af.subprocess_runner, self.module.CommandRunner()):
                with self.subTest(argv=argv):
                    with self.assertRaises(ValueError):
                        runner(argv, 2, self.temp / "work")
