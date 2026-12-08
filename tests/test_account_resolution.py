"""AI3 regression tests: invented meters and fake executable installations only."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import pwd
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

from tests.test_account_info import load, ROOT, trusted_fixture_ancestors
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
        self.stack.enter_context(trusted_fixture_ancestors(self.temp))
        self.home = self.temp / "home"
        self.path = self.temp / "path"
        self.local = self.home / ".local/bin"
        self.brew = self.temp / "brew/bin"
        self.usr_local = self.temp / "usr-local/bin"
        for folder in (self.path, self.local, self.brew, self.usr_local):
            folder.mkdir(parents=True, mode=0o700)
            for parent in folder.parents:
                if parent == self.temp:
                    break
                parent.chmod(0o755)
        self.stack.enter_context(patch.dict(os.environ, {
            "HOME": str(self.home), "PATH": str(self.path)}, clear=True))
        self.module = load("account_reader")
        self.af = self.module.af
        self.stack.enter_context(patch.object(pwd, "getpwuid",
            return_value=SimpleNamespace(pw_dir=str(self.home))))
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

    def test_path_order_skips_relative_entries_and_launches_absolute(self):
        self.executable(self.path, output="first")
        self.executable(self.local, output="second")
        relative = os.path.relpath(self.path)
        with patch.dict(os.environ, {"PATH": relative + os.pathsep + str(self.local)}), \
                patch.object(self.af.subprocess, "Popen", wraps=self.af.subprocess.Popen) as spawn:
            self.run_both((0, b"second"))
        self.assertEqual([call.args[0] for call in spawn.call_args_list],
                         [[str(self.local / "claude"), "auth", "status", "--json"]] * 2)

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
        real_stat = Path.lstat
        def owner_stat(path, *args, **kwargs):
            info = real_stat(path, *args, **kwargs)
            values = list(info)
            values[4] = owner if path == bad else 12345
            return os.stat_result(values)
        with patch.object(os, "getuid", return_value=12345), \
                patch.object(Path, "lstat", owner_stat):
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
        real_stat = Path.lstat
        def refused_stat(path, *args, **kwargs):
            if path == bad:
                raise PermissionError("synthetic")
            return real_stat(path, *args, **kwargs)
        with patch.object(Path, "lstat", refused_stat):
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
        real_resolve = Path.lstat
        def loop(path, *args, **kwargs):
            if path == self.path / "claude":
                # A path implementation may report a loop as RuntimeError.
                raise RuntimeError("synthetic symlink loop")
            return real_resolve(path, *args, **kwargs)
        with patch.object(Path, "lstat", loop):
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

    def test_bad_path_shapes_never_execute_cwd_plants(self):
        self.executable(self.temp, output="planted")
        for suffix in ("relative", "~/bin"):
            (self.temp / suffix).mkdir(parents=True)
            self.executable(self.temp / suffix, output="planted")
        self.executable(self.local, output="safe")
        old_cwd = os.getcwd()
        try:
            os.chdir(self.temp)
            for value in ("", ":" + str(self.path), str(self.path) + ":",
                          str(self.path) + "::" + str(self.path), ".", "./",
                          "relative", "~/bin", str(self.path) + "/.",
                          str(self.path) + "/../path"):
                with self.subTest(path=value), patch.dict(os.environ, {"PATH": value}):
                    self.run_both((0, b"safe"))
        finally:
            os.chdir(old_cwd)

    def test_pwd_home_ignores_all_environment_home_shapes(self):
        self.executable(self.local, output="pwd-home")
        decoy = self.temp / "decoy/.local/bin"
        decoy.mkdir(parents=True)
        self.executable(decoy, output="planted")
        for home in ("", "~", "relative", str(self.temp / "decoy"), None):
            with self.subTest(home=home), patch.dict(os.environ):
                if home is None:
                    os.environ.pop("HOME", None)
                else:
                    os.environ["HOME"] = home
                self.run_both((0, b"pwd-home"))

    def test_pwd_home_uses_current_uid_only(self):
        passwd = {}
        targets = {}
        for uid in (0, 12345, 12346):
            home = self.temp / ("home-%d" % uid)
            local = home / ".local/bin"
            local.mkdir(parents=True, mode=0o755)
            home.chmod(0o755)
            (home / ".local").chmod(0o755)
            passwd[uid] = SimpleNamespace(pw_dir=str(home))
            targets[uid] = self.executable(local, output="uid-%d" % uid)
        # Every home is trusted, so choosing a wrong uid cannot hide behind
        # an ownership rejection. Two current uids rule out a constant lookup.
        owners = {part: 0 for target in targets.values()
                  for part in (target,) + tuple(target.parents)}
        for uid in (12345, 12346):
            with self.subTest(uid=uid), self.fake_owners(owners), \
                    patch.object(os, "getuid", return_value=uid), \
                    patch.object(pwd, "getpwuid", side_effect=passwd.__getitem__) as lookup, \
                    patch.dict(os.environ, {"PATH": ""}):
                self.assertEqual(self.af.resolve_command("claude"), str(targets[uid]))
                self.run_both((0, ("uid-%d" % uid).encode()))
                self.assertEqual([call.args for call in lookup.call_args_list], [(uid,)] * 3)

    def test_bad_pwd_home_or_lookup_error_skips_local_fallback(self):
        self.executable(self.local, output="planted")
        self.executable(self.brew, output="system")
        for home in ("", ".", "relative", "~"):
            with self.subTest(home=home), patch.object(pwd, "getpwuid",
                    return_value=SimpleNamespace(pw_dir=home)):
                self.run_both((0, b"system"))
        for error in (KeyError("synthetic"), OSError("synthetic"), ValueError("synthetic")):
            with self.subTest(error=type(error).__name__), patch.object(pwd, "getpwuid", side_effect=error):
                self.run_both((0, b"system"))

    def test_unset_path_uses_defpath_with_the_same_filter(self):
        self.executable(self.path, output="default")
        self.executable(self.local, output="fallback")
        with patch.dict(os.environ), patch.object(os, "defpath", ".:" + str(self.path)):
            os.environ.pop("PATH", None)
            self.run_both((0, b"default"))

    def test_public_resolver_rejects_nonfixed_names(self):
        target = self.executable(self.path, output="planted")
        self.executable(self.path, name="other", output="planted")
        for name in (str(target), "../path/claude", "path/claude", ".", "..", "", "other", "claude\x00"):
            with self.subTest(name=name):
                self.assertIsNone(self.af.resolve_command(name))

    def test_nul_path_value_error_skips_to_next_candidate(self):
        self.executable(self.local, output="safe")
        with patch.object(os, "get_exec_path", return_value=[str(self.path) + "\x00"]):
            self.run_both((0, b"safe"))

    def fake_owners(self, owners, modes=None):
        real_lstat = Path.lstat
        def lstat(path, *args, **kwargs):
            info = real_lstat(path, *args, **kwargs)
            values = list(info)
            # No real account identity or privileged chown is needed.
            values[4] = owners.get(path, 12345)
            if modes is not None and path in modes:
                values[0] = (info.st_mode & ~0o777) | modes[path]
            return os.stat_result(values)
        stack = ExitStack()
        stack.enter_context(patch.object(os, "getuid", return_value=12345))
        stack.enter_context(patch.object(Path, "lstat", lstat))
        return stack

    def test_every_parent_owner_including_root_is_checked(self):
        target = self.executable(self.path, output="planted")
        self.executable(self.local, output="safe")
        for parent in (self.path, self.temp, Path("/")):
            with self.subTest(parent=parent), self.fake_owners({parent: 12346, target: 0}):
                self.run_both((0, b"safe") if parent == self.path else (127, b""))
        with self.fake_owners({parent: 0 for parent in target.parents}):
            self.run_both((0, b"planted"))

    def test_writable_root_refuses_every_candidate(self):
        target = self.executable(self.path, output="planted")
        for folder in (self.local, self.brew, self.usr_local):
            self.executable(folder, output="planted")
        root = Path("/")
        with self.fake_owners({root: 0}, {root: 0o755}):
            self.assertEqual(self.af.resolve_command("claude"), str(target))
            self.run_both((0, b"planted"))
        for mode in (0o775, 0o757, 0o777):
            with self.subTest(mode=oct(mode)), self.fake_owners({root: 0}, {root: mode}):
                self.assertIsNone(self.af.resolve_command("claude"))
                with patch.object(self.af.subprocess, "Popen", side_effect=AssertionError("untrusted root spawned")):
                    self.run_both((127, b""))

    def test_link_and_intermediate_hop_owner_is_checked(self):
        target = self.executable(self.brew, name="versioned", output="linked")
        hop = self.temp / "hop"
        hop.symlink_to(target)
        link = self.path / "claude"
        link.symlink_to(hop)
        self.executable(self.local, output="safe")
        for bad in (link, hop, target.parent):
            with self.subTest(component=bad), self.fake_owners({bad: 12346, target: 0}):
                self.run_both((0, b"safe"))
        # Linux symlink mode 0777 must be accepted; ownership provides trust.
        with self.fake_owners({link: 0, hop: 12345, target: 0}, {link: 0o777, hop: 0o777}):
            self.run_both((0, b"linked"))

    def test_writable_symlink_directories_and_ancestors_are_refused(self):
        target = self.executable(self.brew, name="versioned", output="planted")
        unsafe = self.temp / "unsafe"
        unsafe.mkdir()
        hop = unsafe / "hop"
        hop.symlink_to(target)
        link = self.path / "claude"
        self.executable(self.local, output="safe")
        for destination in (target, hop):
            link.symlink_to(destination)
            for folder in (self.path, unsafe if destination == hop else self.brew.parent):
                for mode in (0o775, 0o777):
                    with self.subTest(folder=folder, mode=mode, destination=destination):
                        folder.chmod(mode)
                        self.run_both((0, b"safe"))
                        folder.chmod(0o755)
            link.unlink()
        # A symlinked search directory must not bypass its writable parent.
        (unsafe / "bin").symlink_to(self.brew, target_is_directory=True)
        self.executable(self.brew, output="planted")
        unsafe.chmod(0o777)
        with patch.dict(os.environ, {"PATH": str(unsafe / "bin")}):
            self.run_both((0, b"safe"))

    def test_fifo_candidate_is_never_executable(self):
        os.mkfifo(self.path / "claude", 0o700)
        self.executable(self.local, output="safe")
        self.run_both((0, b"safe"))

    def test_user_home_versioned_relative_symlink_layout(self):
        versions = self.home / ".local/share/releases"
        versions.mkdir(parents=True)
        target = self.executable(versions, name="v1", output="versioned")
        (self.local / "claude").symlink_to("../share/releases/v1")
        for folder in (self.home, self.home / ".local", self.local,
                       self.home / ".local/share", versions):
            folder.chmod(0o755)
        with patch.object(self.af.subprocess, "Popen", wraps=self.af.subprocess.Popen) as spawn:
            self.run_both((0, b"versioned"))
        self.assertEqual([call.args[0] for call in spawn.call_args_list],
                         [[str(target), "auth", "status", "--json"]] * 2)

    def test_eight_symlink_hops_allowed_but_ninth_is_refused(self):
        target = self.executable(self.brew, name="versioned", output="linked")
        self.executable(self.local, output="safe")
        for index in range(7):
            hop = self.temp / ("hop-%d" % index)
            hop.symlink_to(target)
            target = hop
        link = self.path / "claude"
        link.symlink_to(target)
        self.run_both((0, b"linked"))
        link.unlink()
        extra = self.temp / "extra"
        extra.symlink_to(target)
        link.symlink_to(extra)
        self.run_both((0, b"safe"))

    def test_target_parent_components_are_walked_before_dotdot(self):
        self.executable(self.local, output="safe")
        target = self.executable(self.brew, name="versioned", output="planted")
        unsafe = self.brew / "unsafe"
        unsafe.mkdir(mode=0o777)
        unsafe.chmod(0o777)
        (self.path / "claude").symlink_to(str(unsafe) + "/../versioned")
        self.run_both((0, b"safe"))

    def test_two_absolute_path_entries_keep_their_order(self):
        self.executable(self.path, output="first")
        self.executable(self.brew, output="second")
        with patch.dict(os.environ, {"PATH": str(self.path) + os.pathsep + str(self.brew)}):
            self.run_both((0, b"first"))

    def test_skipped_search_entries_are_never_statted(self):
        self.executable(self.path, output="planted")
        self.executable(self.local, output="safe")
        real_lstat = Path.lstat
        def lstat(path, *args, **kwargs):
            self.assertNotIn(path, (Path('/claude'), Path('/relative'), Path('/~')))
            return real_lstat(path, *args, **kwargs)
        for entry in ("", ".", "./", "relative", "~/bin",
                      str(self.path) + "/.", str(self.path) + "/../path"):
            with self.subTest(entry=entry), patch.dict(os.environ, {"PATH": entry}), \
                    patch.object(Path, "lstat", lstat):
                self.run_both((0, b"safe"))

    def test_middle_dot_path_entry_is_skipped(self):
        self.executable(self.path, output="planted")
        fallback = self.executable(self.local, output="safe")
        entry = str(self.path.parent) + "/./" + self.path.name
        with patch.dict(os.environ, {"PATH": entry}):
            self.assertEqual(self.af.resolve_command("claude"), str(fallback))
            self.run_both((0, b"safe"))
            fallback.unlink()
            self.assertIsNone(self.af.resolve_command("claude"))
            with patch.object(self.af.subprocess, "Popen", side_effect=AssertionError("skipped PATH spawned")):
                self.run_both((127, b""))

    def test_relative_pwd_home_is_not_probed_at_root(self):
        self.executable(self.brew, output="system")
        real_lstat = Path.lstat
        def lstat(path, *args, **kwargs):
            self.assertNotIn(path, (Path('/.local'), Path('/relative'), Path('/~')))
            return real_lstat(path, *args, **kwargs)
        for home in ("", ".", "relative", "~"):
            with self.subTest(home=home), patch.object(pwd, "getpwuid",
                    return_value=SimpleNamespace(pw_dir=home)), patch.object(Path, "lstat", lstat):
                self.run_both((0, b"system"))

    def test_regular_file_cannot_be_a_dotdot_parent(self):
        self.executable(self.local, output="safe")
        target = self.executable(self.brew, name="versioned", output="planted")
        self.executable(self.brew, name="file", output="unused")
        (self.path / "claude").symlink_to(str(self.brew / "file") + "/../versioned")
        self.run_both((0, b"safe"))

    def test_closed_reader_never_resolves_a_command(self):
        runner = self.module.CommandRunner()
        runner.close()
        with patch.object(self.af, "resolve_command", side_effect=AssertionError("lookup after close")):
            self.assertEqual(runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp), (None, b""))

    def test_directory_only_symlink_targets_are_refused(self):
        self.executable(self.local, output="safe")
        link = self.path / "claude"
        for destination in ("/", ".", "..", str(self.brew) + "/."):
            with self.subTest(destination=destination):
                link.symlink_to(destination)
                self.run_both((0, b"safe"))
                link.unlink()

    def test_safe_symlinked_search_directory_keeps_the_command_suffix(self):
        install = self.temp / "linked-install"
        install.mkdir(mode=0o755)
        target = self.executable(install, output="linked-directory")
        self.executable(self.local, output="fallback")
        link = self.temp / "bin-link"
        link.symlink_to(install, target_is_directory=True)
        with patch.dict(os.environ, {"PATH": str(link)}), \
                patch.object(self.af.subprocess, "Popen", wraps=self.af.subprocess.Popen) as spawn:
            self.run_both((0, b"linked-directory"))
        self.assertEqual([call.args[0] for call in spawn.call_args_list],
                         [[str(target), "auth", "status", "--json"]] * 2)
