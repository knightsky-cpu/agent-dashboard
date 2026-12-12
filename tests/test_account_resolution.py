"""AI3 regression tests: invented meters and fake executable installations only."""
from contextlib import ExitStack
import grp
import json
import os
from pathlib import Path
import pwd
import stat
import shutil
import sys
from types import SimpleNamespace
import tempfile
import unittest
from tests.registry_isolation import isolated_registry
from unittest.mock import patch

from tests.test_account_info import load, ROOT, trusted_fixture_ancestors
from tests.test_collector_syntax import violations


@isolated_registry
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

    def test_fable_scoped_labels_keep_two_weekly_meters_and_refuse_unknowns(self):
        raw = (ROOT / "tests/fixtures/p4b/claude-usage-fable.jsonl").read_bytes()
        for label in ("Fable", "Claude Fable", "Other", "Fable ", "fable"):
            payload = json.loads(raw)
            payload["usage_report"]["rate_limits"]["limits"][1]["scope"]["model"]["display_name"] = label
            parsed = self.af.parse_claude_usage(json.dumps(payload).encode())
            self.assertEqual(parsed["status"], "ok")
            with self.subTest(label=label):
                if label in ("Fable", "Claude Fable"):
                    self.assertEqual(self.af.account_command_meters("claude", parsed["meters"]), [
                        dict(group="weekly", label="all", window="7d", used_percent=17, resets_at=2000000400),
                        dict(group="weekly", label=label, window="7d", used_percent=29, resets_at=2000000500)])
                else:
                    with self.assertRaises(ValueError):
                        self.af.account_command_meters("claude", parsed["meters"])


@isolated_registry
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
            "HOME": str(self.home), "PATH": str(self.path),
            "LAB_COLLECTOR_HOME": str(self.temp / "collector")}, clear=True))
        self.module = load("account_reader")
        self.af = self.module.af
        self.stack.enter_context(patch.object(self.af, "_local_start_key", return_value="fixture-start"))
        self.stack.enter_context(patch.object(grp, "getgrall", return_value=[]))
        self.stack.enter_context(patch.object(pwd, "getpwuid",
            return_value=SimpleNamespace(pw_dir=str(self.home), pw_name="laneuser", pw_uid=12345, pw_gid=12345)))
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

    def run_both(self, expected, argv=None, timeout=2):
        argv = self.af.CLAUDE_ACCOUNT_ARGV if argv is None else argv
        for name, runner in (("feed", self.af.subprocess_runner),
                             ("reader", self.module.CommandRunner())):
            with self.subTest(runner=name):
                self.assertEqual(runner(argv, timeout, self.temp / "work" / name), expected)

    def test_children_receive_pwd_login_names_and_preserve_other_variables(self):
        # Removing/ignoring either name breaks sparse launchd environments.
        program = self.path / "claude"
        program.write_text("#!/bin/sh\nprintf '%s\\n' \"$USER\" \"$LOGNAME\" \"$KEEP_ME\" \"$LAB_ROLE\"\n")
        program.chmod(0o700)
        for parent in ({"PATH": str(self.path), "KEEP_ME": "invented", "LAB_ROLE": "parent"},
                       {"PATH": str(self.path), "KEEP_ME": "invented", "LAB_ROLE": "parent",
                        "USER": "wrong", "LOGNAME": "also-wrong"}):
            parent = dict(parent, LAB_COLLECTOR_HOME=str(self.temp / "collector"))
            for name, runner in (("feed", self.af.subprocess_runner),
                                 ("reader", self.module.CommandRunner())):
                with self.subTest(parent=parent, runner=name), \
                        patch.dict(os.environ, parent, clear=True), \
                        patch.object(pwd, "getpwuid", return_value=SimpleNamespace(
                            pw_dir=str(self.home), pw_name="laneuser", pw_uid=12345, pw_gid=12345)), \
                        patch.object(self.af.subprocess, "Popen", wraps=self.af.subprocess.Popen) as spawn:
                    role = "account-reader"
                    self.assertEqual(runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / name),
                                     (0, ("laneuser\nlaneuser\ninvented\n" + role + "\n").encode()))
                    expected = dict(parent, USER="laneuser", LOGNAME="laneuser")
                    expected["LAB_ROLE"] = "account-reader"
                    self.assertEqual(spawn.call_args.kwargs.get("env", parent), expected)
                    self.assertEqual(dict(os.environ), parent)

    def test_login_lookup_failure_preserves_inherited_environment(self):
        self.executable(self.path)
        for error in (KeyError("synthetic"), OSError("synthetic"), ValueError("synthetic")):
            for parent in ({"PATH": str(self.path), "KEEP_ME": "invented"},
                           {"PATH": str(self.path), "USER": "existing", "LOGNAME": "existing-log"}):
                parent = dict(parent, LAB_COLLECTOR_HOME=str(self.temp / "collector"))
                for name, runner in (("feed", self.af.subprocess_runner),
                                     ("reader", self.module.CommandRunner())):
                    with self.subTest(error=type(error).__name__, runner=name, parent=parent), \
                            patch.dict(os.environ, parent, clear=True), \
                            patch.object(pwd, "getpwuid", side_effect=error), \
                            patch.object(self.af.subprocess, "Popen", wraps=self.af.subprocess.Popen) as spawn:
                        self.assertEqual(runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / name), (0, b"fake"))
                        expected = dict(parent)
                        expected["LAB_ROLE"] = "account-reader"
                        self.assertEqual(spawn.call_args.kwargs.get("env", parent), expected)
                        self.assertEqual(dict(os.environ), parent)

    def private_group_metadata(self, modes=None, gids=None, owners=None, members=(),
                               group_name="laneuser", passwd=None, group_error=None,
                               user_name="laneuser", include_self=True):
        # Every fact is invented; no real group membership is consulted.
        user = SimpleNamespace(pw_name=user_name, pw_uid=12345, pw_gid=23456, pw_dir=str(self.home))
        others = ([user] if include_self else []) + (passwd or [])
        real_lstat = Path.lstat
        def lstat(path, *args, **kwargs):
            values = list(real_lstat(path, *args, **kwargs))
            values[4] = (owners or {}).get(path, 12345)
            values[5] = (gids or {}).get(path, 23456)
            if path in (modes or {}):
                values[0] = (values[0] & ~0o777) | modes[path]
            return os.stat_result(values)
        stack = ExitStack()
        stack.enter_context(patch.object(os, "getuid", return_value=12345))
        stack.enter_context(patch.object(pwd, "getpwuid", return_value=user))
        stack.enter_context(patch.object(pwd, "getpwall", return_value=others))
        stack.enter_context(patch.object(grp, "getgrgid", side_effect=group_error,
            return_value=SimpleNamespace(gr_name=group_name, gr_mem=list(members), gr_gid=23456)))
        stack.enter_context(patch.object(Path, "lstat", lstat))
        return stack

    def owner_group_metadata(self, members=("laneuser",), entries=(), platform="linux",
                             modes=None, owners=None, groups_error=None, groups=None,
                             passwd=None, user_name="laneuser", gids=None):
        stack = self.private_group_metadata(modes=modes, owners=owners, user_name=user_name)
        user = SimpleNamespace(pw_name=user_name, pw_uid=12345, pw_gid=23456)
        group = SimpleNamespace(gr_name="installers", gr_gid=34567, gr_mem=list(members))
        stack.enter_context(patch.object(grp, "getgrall",
            return_value=[group] if groups is None else groups, side_effect=groups_error))
        stack.enter_context(patch.object(pwd, "getpwall",
            return_value=[user] + list(entries) if passwd is None else passwd))
        stack.enter_context(patch.object(sys, "platform", platform))
        real_lstat = Path.lstat
        def lstat(path, *args, **kwargs):
            values = list(real_lstat(path, *args, **kwargs))
            if path in (modes or {}):
                values[5] = (gids or {}).get(path, 34567)
            return os.stat_result(values)
        stack.enter_context(patch.object(Path, "lstat", lstat))
        return stack

    def test_owner_only_group_trusts_directories_executable_path_and_interpreter(self):
        target = self.executable(self.path, output="owner-only")
        interpreter = self.executable(self.brew, name="interpreter")
        shutil.copyfile(sys.executable, interpreter)
        root = SimpleNamespace(pw_name="root", pw_uid=0, pw_gid=34567)
        setup = SimpleNamespace(pw_name="_mbsetupuser", pw_uid=499, pw_gid=34567)
        user_primary = SimpleNamespace(pw_name="laneuser", pw_uid=12345, pw_gid=34567)
        unrelated = SimpleNamespace(pw_name="other", pw_uid=12346, pw_gid=45678)
        for members, entries, platform in (
                (("laneuser",), (), "linux"),
                (("laneuser", "root"), (root,), "linux"),
                (("laneuser", "root", "_mbsetupuser"), (root, setup), "darwin"),
                (("laneuser",), (unrelated,), "darwin"),
                (("laneuser",), (user_primary,), "linux")):
            for owner in (0, 12345):
                with self.subTest(members=members, platform=platform, owner=owner), self.owner_group_metadata(
                        members=members, entries=entries, platform=platform,
                        modes={self.path: 0o775, target: 0o775, interpreter: 0o775},
                        owners={self.path: owner, target: owner}):
                    self.assertEqual(self.af.resolve_command("claude"), str(target))
                    environment = self.af.command_environment()
                    self.assertIn(str(self.path), environment["PATH"].split(os.pathsep))
                    self.run_both((0, b"owner-only"))
                    target.write_text("#!" + str(interpreter) + "\nprint('owner-interpreter')\n")
                    try:
                        self.run_both((0, b"owner-interpreter\n"))
                    finally:
                        target.write_text("#!/bin/sh\nprintf owner-only\n")

    def test_owner_only_requires_listed_self_even_for_empty_dynamic_or_system_groups(self):
        target = self.executable(self.path)
        root = SimpleNamespace(pw_name="root", pw_uid=0, pw_gid=0)
        setup = SimpleNamespace(pw_name="_mbsetupuser", pw_uid=248, pw_gid=248)
        primary = SimpleNamespace(pw_name="laneuser", pw_uid=12345, pw_gid=34567)
        cases = (
            ("linux", "empty", 34567, [], []),
            ("darwin", "everyone", 12, [], [root, setup]),
            ("darwin", "localaccounts", 61, [], [root, setup]),
            ("linux", "wheel", 0, ["root"], [root]),
            ("darwin", "setup", 248, [], [setup]),
            ("darwin", "setup", 248, ["_mbsetupuser"], [setup]),
            ("linux", "primary-only", 34567, [], [primary]))
        for platform, name, gid, members, entries in cases:
            for node in (self.path, target):
                with self.subTest(platform=platform, group=name, node=node.name), \
                        self.owner_group_metadata(platform=platform, entries=entries,
                            groups=[SimpleNamespace(gr_name=name, gr_gid=gid, gr_mem=members)],
                            modes={node: 0o775}, gids={node: gid}):
                    self.assertIsNone(self.af.resolve_command("claude"))

    def test_owner_only_merges_every_record_for_a_gid_before_trusting_it(self):
        target = self.executable(self.path)
        other = SimpleNamespace(pw_name="other", pw_uid=12346, pw_gid=45678)
        root = SimpleNamespace(pw_name="root", pw_uid=0, pw_gid=0)
        for second_members, entries, expected in (
                (["other"], [other], None), (["unknown"], [], None),
                (["root"], [root], str(target)), ([], [], str(target))):
            groups = [SimpleNamespace(gr_name="install-1", gr_gid=34567, gr_mem=["laneuser"]),
                      SimpleNamespace(gr_name="install-2", gr_gid=34567, gr_mem=second_members)]
            for ordered in (groups, groups[::-1]):
                with self.subTest(members=second_members, reverse=ordered is not groups), \
                        self.owner_group_metadata(groups=ordered, entries=entries,
                            modes={self.path: 0o775, target: 0o775}):
                    self.assertEqual(self.af.resolve_command("claude"), expected)

    def test_owner_only_requires_nonempty_enumerated_unambiguous_self_identity(self):
        target = self.executable(self.path)
        root = SimpleNamespace(pw_name="root", pw_uid=0, pw_gid=0)
        cases = [
            dict(passwd=[], groups=[SimpleNamespace(gr_name="staff", gr_gid=20, gr_mem=[])], gid=20),
            dict(passwd=[], groups=[SimpleNamespace(gr_name="laneuser", gr_gid=23456, gr_mem=[])], gid=23456),
            dict(passwd=[root], members=("root",), gid=34567),
            dict(user_name="", members=("",), gid=34567),
            # A reserved system name cannot stand in for the enumerated caller.
            dict(user_name="root", passwd=[root], members=("root",), gid=34567),
            dict(user_name="_mbsetupuser", platform="darwin", members=("_mbsetupuser",),
                 passwd=[SimpleNamespace(pw_name="_mbsetupuser", pw_uid=248, pw_gid=248)], gid=34567),
            # Both entries are individually allowed, but the caller is ambiguous.
            dict(user_name="root", members=("root",), entries=[root], gid=34567)]
        for facts in cases:
            facts = dict(facts)
            gid = facts.pop("gid")
            for node in (self.path, target):
                with self.subTest(facts=facts, node=node.name), self.owner_group_metadata(
                        modes={node: 0o775}, gids={node: gid}, **facts):
                    self.assertIsNone(self.af.resolve_command("claude"))

    def test_owner_only_setup_uid_has_positive_lower_bound(self):
        target = self.executable(self.path)
        for uid, expected in ((-2, None), (-1, None), (0, None),
                              (1, str(target)), (499, str(target)), (500, None)):
            for listed in (False, True):
                setup = SimpleNamespace(pw_name="_mbsetupuser", pw_uid=uid,
                                        pw_gid=23457 if listed else 34567)
                members = ("laneuser", "_mbsetupuser") if listed else ("laneuser",)
                with self.subTest(uid=uid, listed=listed), self.owner_group_metadata(
                        platform="darwin", members=members, entries=[setup],
                        modes={self.path: 0o775, target: 0o775}):
                    self.assertEqual(self.af.resolve_command("claude"), expected)

    def test_owner_only_gid_does_not_authorize_another_directory_file_or_symlink_target(self):
        target = self.executable(self.path)
        for node in (self.temp, self.path, target):
            with self.subTest(node=node.name), self.owner_group_metadata(
                    modes={self.path: 0o775, node: 0o775}, gids={node: 45678}):
                self.assertIsNone(self.af.resolve_command("claude"))
                if node != target:
                    self.assertNotIn(str(self.path), self.af.command_environment()["PATH"].split(os.pathsep))
        target.unlink()
        destination = self.executable(self.brew, name="version")
        for link in (str(destination), "../brew/bin/version", "../brew/bin/../bin/version"):
            target.symlink_to(link)
            try:
                with self.subTest(link=link), self.owner_group_metadata(
                        modes={self.path: 0o775, self.brew: 0o775}, gids={self.brew: 45678}):
                    self.assertIsNone(self.af.resolve_command("claude"))
            finally:
                target.unlink()

    def test_owner_only_duplicate_allowed_names_require_every_passwd_uid_in_both_orders(self):
        target = self.executable(self.path)
        user = SimpleNamespace(pw_name="laneuser", pw_uid=12345, pw_gid=23456)
        root = SimpleNamespace(pw_name="root", pw_uid=0, pw_gid=0)
        setup = SimpleNamespace(pw_name="_mbsetupuser", pw_uid=248, pw_gid=248)
        for name in ("laneuser", "root", "_mbsetupuser"):
            bad = SimpleNamespace(pw_name=name, pw_uid=12346, pw_gid=23457)
            entries = [user, root, setup, bad]
            for ordered in (entries, entries[::-1]):
                with self.subTest(name=name, reverse=ordered is not entries), self.owner_group_metadata(
                        platform="darwin", members=("laneuser", "root", "_mbsetupuser"),
                        passwd=ordered, modes={self.path: 0o775, target: 0o775}):
                    self.assertIsNone(self.af.resolve_command("claude"))

    def test_owner_only_primary_gid_requires_all_accounts_even_with_an_allowed_account(self):
        target = self.executable(self.path)
        for allowed in (SimpleNamespace(pw_name="laneuser", pw_uid=12345, pw_gid=34567),
                        SimpleNamespace(pw_name="root", pw_uid=0, pw_gid=34567)):
            other = SimpleNamespace(pw_name="other", pw_uid=12346, pw_gid=34567)
            for entries in ([allowed, other], [other, allowed]):
                with self.subTest(allowed=allowed.pw_name, entries=entries), self.owner_group_metadata(
                        entries=entries, modes={self.path: 0o775, target: 0o775}):
                    self.assertIsNone(self.af.resolve_command("claude"))

    def test_owner_only_group_lookup_failure_keeps_private_gid_without_fallback_groups(self):
        target = self.executable(self.path)
        for error in (KeyError("synthetic"), OSError("synthetic"), ValueError("synthetic")):
            for gid, expected in ((0, None), (45678, None), (23456, str(target))):
                with self.subTest(error=type(error).__name__, gid=gid), \
                        patch.object(os, "getgid", return_value=45678), \
                        self.owner_group_metadata(groups_error=error,
                            modes={self.path: 0o775, target: 0o775}, gids={self.path: gid, target: gid}):
                    self.assertEqual(self.af.resolve_command("claude"), expected)
                    paths = self.af.command_environment()["PATH"].split(os.pathsep)
                    self.assertEqual(str(self.path) in paths, expected is not None)

    def test_owner_only_env_interpreter_and_root_directory_are_trusted(self):
        target = self.executable(self.path)
        interpreter = self.executable(self.path, name="interpreter")
        shutil.copyfile(sys.executable, interpreter)
        target.write_text("#!/usr/bin/env interpreter\nprint('env-owner')\n")
        with self.owner_group_metadata(modes={Path("/"): 0o775, self.path: 0o775, interpreter: 0o775}):
            self.assertEqual(self.af.resolve_command("claude"), str(target))
            self.assertIn(str(self.path), self.af.command_environment()["PATH"].split(os.pathsep))
            self.run_both((0, b"env-owner\n"))

    def test_owner_only_path_and_interpreters_refuse_untrusted_groups_and_lookup_errors(self):
        target = self.executable(self.path)
        interpreter = self.executable(self.brew, name="interpreter")
        shutil.copyfile(sys.executable, interpreter)
        for env_script in (False, True):
            target.write_text(("#!/usr/bin/env interpreter" if env_script else "#!" + str(interpreter))
                              + "\nprint('untrusted')\n")
            for node in (self.brew, interpreter):
                for failed_user in (False, True):
                    with self.subTest(env_script=env_script, node=node.name, failed_user=failed_user), \
                            self.owner_group_metadata(members=("laneuser", "unknown"), modes={node: 0o775}), \
                            patch.dict(os.environ, {"PATH": str(self.brew)}), ExitStack() as stack:
                        if failed_user:
                            stack.enter_context(patch.object(pwd, "getpwuid", side_effect=KeyError("synthetic")))
                        environment = self.af.command_environment()
                        if node == self.brew:
                            self.assertNotIn(str(self.brew), environment["PATH"].split(os.pathsep))
                        # Even a caller-supplied PATH must recheck the interpreter.
                        self.assertIsNone(self.af._command_execution(str(target), self.af.CLAUDE_ACCOUNT_ARGV,
                                                                   {"PATH": str(self.brew)}))

    def test_owner_only_names_are_exact_and_setup_is_darwin_only(self):
        target = self.executable(self.path)
        for name in ("LaneUser", " laneuser "):
            with self.subTest(positive_name=name), self.owner_group_metadata(
                    user_name=name, members=(name,), modes={self.path: 0o775}):
                self.assertEqual(self.af.resolve_command("claude"), str(target))
        for name, uid in (("LANEUSER", 12345), ("ROOT", 0), ("_MBSETUPUSER", 248),
                          ("root ", 0), ("_mbsetupuser ", 248)):
            entry = SimpleNamespace(pw_name=name, pw_uid=uid, pw_gid=23457)
            with self.subTest(negative_name=name), self.owner_group_metadata(
                    platform="darwin", members=("laneuser", name), entries=[entry], modes={self.path: 0o775}):
                self.assertIsNone(self.af.resolve_command("claude"))
        setup = SimpleNamespace(pw_name="_mbsetupuser", pw_uid=248, pw_gid=34567)
        for platform in ("linux", "freebsd"):
            with self.subTest(platform=platform), self.owner_group_metadata(platform=platform,
                    members=("laneuser", "_mbsetupuser"), entries=[setup], modes={self.path: 0o775}):
                self.assertIsNone(self.af.resolve_command("claude"))

    def test_owner_only_group_refuses_every_disallowed_member_and_primary_account(self):
        target = self.executable(self.path)
        other = SimpleNamespace(pw_name="other", pw_uid=12346, pw_gid=34567)
        cases = [
            dict(members=("laneuser", "unknown")),
            dict(members=("laneuser", "root")),
            dict(members=("laneuser", "_mbsetupuser"), platform="darwin"),
            dict(members=("laneuser", "other"), entries=(other,)),
            dict(members=("laneuser", "other"),
                 entries=(SimpleNamespace(pw_name="other", pw_uid=12346, pw_gid=45678),)),
            dict(members=("laneuser",), entries=(other,)),
            dict(members=("laneuser",), entries=(SimpleNamespace(pw_name="alias", pw_uid=12345, pw_gid=34567),)),
            dict(members=("laneuser",), entries=(SimpleNamespace(pw_name="laneuser", pw_uid=12346, pw_gid=34567),)),
            dict(members=("laneuser", "root"), entries=(SimpleNamespace(pw_name="root", pw_uid=1, pw_gid=23457),)),
            dict(members=("laneuser", "alias"), entries=(SimpleNamespace(pw_name="alias", pw_uid=0, pw_gid=23457),)),
            dict(members=("laneuser", "other-system"), platform="darwin",
                 entries=(SimpleNamespace(pw_name="other-system", pw_uid=499, pw_gid=23457),)),
            dict(members=(), platform="darwin",
                 entries=(SimpleNamespace(pw_name="other-system", pw_uid=499, pw_gid=34567),)),
            dict(members=("laneuser", "_mbsetupuser"), platform="darwin",
                 entries=(SimpleNamespace(pw_name="_mbsetupuser", pw_uid=500, pw_gid=23457),)),
            dict(members=(), platform="darwin",
                 entries=(SimpleNamespace(pw_name="_mbsetupuser", pw_uid=500, pw_gid=34567),)),
            dict(members=("laneuser", "_mbsetupuser"), platform="linux",
                 entries=(SimpleNamespace(pw_name="_mbsetupuser", pw_uid=499, pw_gid=23457),)),
            dict(members=(), platform="linux",
                 entries=(SimpleNamespace(pw_name="_mbsetupuser", pw_uid=499, pw_gid=34567),))]
        for node in (Path("/"), self.temp, self.path, target):
            for facts in cases:
                with self.subTest(node=node.name, facts=facts), self.owner_group_metadata(
                        modes={node: 0o775}, **facts):
                    self.assertIsNone(self.af.resolve_command("claude"))

    def test_owner_only_group_lookup_errors_world_write_and_wrong_owner_refused(self):
        target = self.executable(self.path)
        for node in (self.path, target):
            for lookup, module in (("getgrall", grp), ("getpwall", pwd), ("getpwuid", pwd)):
                for error in (KeyError("synthetic"), OSError("synthetic"), ValueError("synthetic")):
                    with self.subTest(node=node.name, lookup=lookup, error=type(error).__name__), \
                            self.owner_group_metadata(modes={node: 0o775}), \
                            patch.object(module, lookup, side_effect=error):
                        self.assertIsNone(self.af.resolve_command("claude"))
            for mode, owner in ((0o777, 12345), (0o757, 0), (0o775, 12346)):
                with self.subTest(node=node.name, mode=mode, owner=owner), self.owner_group_metadata(
                        modes={node: mode}, owners={node: owner}):
                    self.assertIsNone(self.af.resolve_command("claude"))

    def test_owner_only_groups_are_looked_up_once_across_candidates_and_files(self):
        target = self.executable(self.usr_local)
        with self.owner_group_metadata(modes={self.path: 0o775, target: 0o775}), \
                patch.object(grp, "getgrall", wraps=grp.getgrall) as groups, \
                patch.object(pwd, "getpwall", wraps=pwd.getpwall) as passwd:
            self.assertEqual(self.af.resolve_command("claude"), str(target))
            self.assertEqual(groups.call_count, 1)
            self.assertEqual(passwd.call_count, 1)

    def test_command_target_original_arguments_keep_strict_directory_and_file_checks(self):
        target = self.executable(self.path)
        with self.private_group_metadata():
            try:
                resolved = self.af._command_target(target, 12345, None)
            except TypeError:
                self.fail("the original three-argument call must remain supported")
            self.assertEqual(resolved, str(target))
            self.assertEqual(self.af._command_target(self.path, 12345, None, True), str(self.path))
        for node in (self.path, target):
            with self.subTest(node=node.name), self.owner_group_metadata(modes={node: 0o775}):
                self.assertIsNone(self.af._command_target(target, 12345, None))

    def test_private_group_writable_directories_and_final_file_are_trusted(self):
        target = self.executable(self.path, output="private")
        for members in ((), ("laneuser",)):
            with self.subTest(members=members), self.private_group_metadata(
                    modes={self.path: 0o775, target: 0o775}, members=members):
                self.assertEqual(self.af.resolve_command("claude"), str(target))
                self.run_both((0, b"private"))
        # Unrelated primary groups do not make this user's group shared.
        other = SimpleNamespace(pw_name="other", pw_uid=12346, pw_gid=23457)
        with self.private_group_metadata(modes={Path("/"): 0o775, target: 0o775},
                owners={Path("/"): 0, target: 0}, passwd=[other]):
            self.run_both((0, b"private"))

    def test_private_group_rejects_each_untrusted_fact_for_directory_and_file(self):
        target = self.executable(self.path, output="unsafe")
        self.executable(self.local, output="fallback")
        cases = [
            dict(members=("other",)), dict(members=("laneuser", "other")),
            dict(group_name="other"), dict(group_name="staff"),
            dict(passwd=[SimpleNamespace(pw_name="other", pw_uid=12346, pw_gid=23456)]),
            dict(passwd=[SimpleNamespace(pw_name="alias", pw_uid=12345, pw_gid=23456)]),
            dict(group_error=KeyError("synthetic")), dict(group_error=OSError("synthetic")),
            dict(group_error=ValueError("synthetic"))]
        for node in (self.path, target):
            for facts in cases + [dict(gids={node: 23457}), dict(owners={node: 12346})]:
                with self.subTest(node=node.name, facts=facts), \
                        self.private_group_metadata(modes={node: 0o775}, **facts):
                    self.run_both((0, b"fallback"))
            for mode in (0o757, 0o777):
                with self.subTest(node=node.name, mode=mode), \
                        self.private_group_metadata(modes={node: mode}):
                    self.run_both((0, b"fallback"))

    def test_private_group_looks_up_facts_once_across_all_candidates(self):
        target = self.executable(self.usr_local, output="last")
        with self.private_group_metadata(modes={target: 0o775}), \
                patch.object(grp, "getgrgid", wraps=grp.getgrgid) as group, \
                patch.object(pwd, "getpwall", wraps=pwd.getpwall) as passwd:
            self.assertEqual(self.af.resolve_command("claude"), str(target))
            self.assertEqual(group.call_args_list[0].args, (23456,))
            self.assertEqual(group.call_count, 1)
            self.assertEqual(passwd.call_count, 1)

    def test_private_group_versioned_symlink_layout_keeps_owner_only_links(self):
        versions = self.home / ".local/share/claude/versions"
        versions.mkdir(parents=True)
        for folder in (self.home / ".local/share", versions.parent, versions):
            folder.chmod(0o775)
        target = self.executable(versions, name="v1", output="versioned")
        link = self.local / "claude"
        link.symlink_to("../share/claude/versions/v1")
        modes = {folder: 0o775 for folder in
                 (self.local, self.home / ".local/share", versions.parent, versions)}
        modes[link] = 0o777
        with self.private_group_metadata(modes=modes):
            self.run_both((0, b"versioned"))
        with self.private_group_metadata(modes=modes, owners={link: 12346}):
            self.run_both((127, b""))

    def test_rejected_private_group_never_trusts_zero_or_uid_gid(self):
        target = self.executable(self.path)
        rejections = (dict(group_name="staff"), dict(members=("other",)),
                      dict(passwd=[SimpleNamespace(pw_name="other", pw_uid=12346, pw_gid=23456)]))
        for node in (self.path, target, self.temp, Path("/")):
            for gid in (0, 12345):
                for facts in rejections:
                    with self.subTest(node=node.name, gid=gid, facts=facts), \
                            self.private_group_metadata(modes={node: 0o775}, gids={node: gid}, **facts):
                        self.assertIsNone(self.af.resolve_command("claude"))

    def test_private_group_lookup_errors_never_trust_any_candidate_gid(self):
        target = self.executable(self.path)
        for lookup, module in (("getgrgid", grp), ("getpwall", pwd)):
            for error in (KeyError("synthetic"), OSError("synthetic"), ValueError("synthetic")):
                for node in (self.path, target, self.temp, Path("/")):
                    for gid in (0, 12345, 23456):
                        with self.subTest(lookup=lookup, error=type(error).__name__, node=node.name, gid=gid), \
                                self.private_group_metadata(modes={node: 0o775}, gids={node: gid}), \
                                patch.object(module, lookup, side_effect=error):
                            self.assertIsNone(self.af.resolve_command("claude"))

    def test_rejected_private_group_never_trusts_process_gid(self):
        target = self.executable(self.path)
        rejections = (dict(group_name="staff"), dict(members=("other",)),
                      dict(passwd=[SimpleNamespace(pw_name="other", pw_uid=12346, pw_gid=23456)]))
        # The shared process gid is neither the uid nor the private primary gid.
        for node in (self.path, target, self.temp, Path("/")):
            for facts in rejections:
                with self.subTest(node=node.name, facts=facts), \
                        self.private_group_metadata(modes={node: 0o775}, gids={node: 20}, **facts), \
                        patch.object(os, "getgid", return_value=20):
                    self.assertIsNone(self.af.resolve_command("claude"))
                    self.run_both((127, b""))

    def test_private_group_lookup_errors_never_trust_process_gid(self):
        target = self.executable(self.path)
        for lookup, module in (("getgrgid", grp), ("getpwall", pwd)):
            for error in (KeyError("synthetic"), OSError("synthetic"), ValueError("synthetic")):
                for node in (self.path, target, self.temp, Path("/")):
                    with self.subTest(lookup=lookup, error=type(error).__name__, node=node.name), \
                            self.private_group_metadata(modes={node: 0o775}, gids={node: 20}), \
                            patch.object(os, "getgid", return_value=20), \
                            patch.object(module, lookup, side_effect=error):
                        self.assertIsNone(self.af.resolve_command("claude"))
                        self.run_both((127, b""))

    def test_failed_user_lookup_never_trusts_any_candidate_gid(self):
        target = self.executable(self.path)
        # A shared macOS-like process gid differs from both the uid and passwd gid.
        with patch.object(os, "getgid", return_value=20):
            for error in (KeyError("synthetic"), OSError("synthetic"), ValueError("synthetic")):
                for node in (self.path, target, self.temp, Path("/")):
                    for gid in (0, 12345, 23456, os.getgid()):
                        with self.subTest(error=type(error).__name__, node=node.name, gid=gid), \
                                self.private_group_metadata(modes={node: 0o775}, gids={node: gid}), \
                                patch.object(pwd, "getpwuid", side_effect=error):
                            self.assertIsNone(self.af.resolve_command("claude"))

    def test_verified_private_group_never_trusts_gid_zero(self):
        target = self.executable(self.path)
        for node in (self.path, target, self.temp, Path("/")):
            for owner in (0, 12345):
                with self.subTest(node=node.name, owner=owner), \
                        self.private_group_metadata(modes={node: 0o775}, gids={node: 0}, owners={node: owner}):
                    self.assertIsNone(self.af.resolve_command("claude"))

    def test_verified_private_group_never_trusts_process_gid(self):
        target = self.executable(self.path)
        for node in (self.path, target, self.temp, Path("/")):
            for owner in (0, 12345):
                with self.subTest(node=node.name, owner=owner), \
                        self.private_group_metadata(modes={node: 0o775}, gids={node: 20}, owners={node: owner}), \
                        patch.object(os, "getgid", return_value=20):
                    self.assertIsNone(self.af.resolve_command("claude"))
                    self.run_both((127, b""))

    def test_private_group_names_and_members_require_exact_matches(self):
        target = self.executable(self.path)
        for node in (self.path, target):
            for value in ("LANEUSER", "laneuser-extra"):
                for facts in (dict(group_name=value), dict(members=(value,))):
                    with self.subTest(node=node.name, facts=facts), \
                            self.private_group_metadata(modes={node: 0o775}, **facts):
                        self.assertIsNone(self.af.resolve_command("claude"))

    def test_private_group_names_and_members_refuse_shorter_matches(self):
        target = self.executable(self.path)
        for node in (self.path, target):
            for value in ("lane", "user"):
                for facts in (dict(group_name=value), dict(members=(value,))):
                    with self.subTest(node=node.name, facts=facts), \
                            self.private_group_metadata(modes={node: 0o775}, **facts):
                        self.assertIsNone(self.af.resolve_command("claude"))
                        self.run_both((127, b""))

    def test_private_group_names_and_members_refuse_padding(self):
        target = self.executable(self.path)
        for node in (self.path, target):
            for facts in (dict(group_name="laneuser "), dict(members=("laneuser ",))):
                with self.subTest(node=node.name, facts=facts), \
                        self.private_group_metadata(modes={node: 0o775}, **facts):
                    self.assertIsNone(self.af.resolve_command("claude"))
                    self.run_both((127, b""))

    def test_private_group_requires_nonempty_user_name(self):
        target = self.executable(self.path)
        for node in (self.path, target):
            for members in ((), ("",)):
                with self.subTest(node=node.name, members=members), self.private_group_metadata(
                        modes={node: 0o775}, user_name="", group_name="", members=members):
                    self.assertIsNone(self.af.resolve_command("claude"))
                    self.run_both((127, b""))

    def test_private_group_passwd_case_variant_is_not_verified_self(self):
        target = self.executable(self.path)
        # A different primary gid isolates self recognition from the shared-gid check.
        entry = SimpleNamespace(pw_name="LANEUSER", pw_uid=12345, pw_gid=23457)
        for node in (self.path, target):
            with self.subTest(node=node.name), self.private_group_metadata(
                    modes={node: 0o775}, include_self=False, passwd=[entry]):
                self.assertIsNone(self.af.resolve_command("claude"))
                self.run_both((127, b""))

    def test_private_group_refuses_case_variant_passwd_entry_sharing_gid(self):
        target = self.executable(self.path)
        for uid in (12345, 12346):
            entry = SimpleNamespace(pw_name="LANEUSER", pw_uid=uid, pw_gid=23456)
            for node in (self.path, target):
                with self.subTest(node=node.name, uid=uid), self.private_group_metadata(
                        modes={node: 0o775}, passwd=[entry]):
                    self.assertIsNone(self.af.resolve_command("claude"))
                    self.run_both((127, b""))

    def test_private_group_requires_passwd_self_with_matching_name_and_uid(self):
        target = self.executable(self.path)
        for entries in ([], [SimpleNamespace(pw_name="other", pw_uid=12346, pw_gid=23457)],
                        [SimpleNamespace(pw_name="laneuser", pw_uid=12346, pw_gid=23457)],
                        [SimpleNamespace(pw_name="alias", pw_uid=12345, pw_gid=23457)]):
            for node in (self.path, target):
                with self.subTest(node=node.name, entries=entries), self.private_group_metadata(
                        modes={node: 0o775}, include_self=False, passwd=entries):
                    self.run_both((127, b""))

    def test_private_group_refuses_same_name_different_uid_sharing_primary_gid(self):
        target = self.executable(self.path)
        duplicate = SimpleNamespace(pw_name="laneuser", pw_uid=12346, pw_gid=23456)
        for node in (self.path, target):
            with self.subTest(node=node.name), self.private_group_metadata(
                    modes={node: 0o775}, passwd=[duplicate]):
                self.run_both((127, b""))

    def test_private_group_passwd_lookup_errors_keep_strict_permissions(self):
        target = self.executable(self.path, output="unsafe")
        self.executable(self.local, output="fallback")
        self.executable(self.brew, output="system")
        for error in (KeyError("synthetic"), OSError("synthetic"), ValueError("synthetic")):
            with self.subTest(error=type(error).__name__), \
                    self.private_group_metadata(modes={self.path: 0o775, target: 0o775}), \
                    patch.object(pwd, "getpwall", side_effect=error):
                self.run_both((0, b"fallback"))
            with self.private_group_metadata(modes={self.path: 0o775, target: 0o775}), \
                    patch.object(pwd, "getpwuid", side_effect=error):
                self.run_both((0, b"system"))

    def test_socket_candidate_is_refused_without_binding_a_socket(self):
        target = self.executable(self.path, output="unsafe")
        self.executable(self.local, output="fallback")
        real_lstat = Path.lstat
        def lstat(path, *args, **kwargs):
            info = real_lstat(path, *args, **kwargs)
            if path == target:
                values = list(info)
                values[0] = stat.S_IFSOCK | 0o700
                return os.stat_result(values)
            return info
        with patch.object(Path, "lstat", lstat):
            self.run_both((0, b"fallback"))

    def test_failed_pwd_lookup_never_trusts_group_writable_gid_zero(self):
        target = self.executable(self.path, output="unsafe")
        self.executable(self.brew, output="system")
        for node in (self.path, target):
            with self.subTest(node=node.name), \
                    self.private_group_metadata(modes={node: 0o775}, gids={node: 0}), \
                    patch.object(pwd, "getpwuid", side_effect=KeyError("synthetic")):
                self.run_both((0, b"system"))

    def test_fixed_commands_pass_name_and_resolved_executable_to_spawn(self):
        # Catch target-path argv[0], a missing executable, or a second PATH lookup
        # at the OS boundary, independent of an interpreter's re-exec behavior.
        target = self.executable(self.brew, name="multicall")
        shutil.copyfile(sys.executable, target)
        for name in ("claude", "agy"):
            (self.path / name).symlink_to(target)
        commands = (
            ["claude", "auth", "status", "--json"],
            ["claude", "-p", "/usage", "--output-format", "stream-json",
             "--verbose", "--no-session-persistence"],
            ["agy", "usage", "--json"])
        for argv in commands:
            for name, runner, spawn_name, error_code in (
                    ("feed", self.af.subprocess_runner, "Popen", 127),
                    ("reader", self.module.CommandRunner(), "Popen", 126)):
                with self.subTest(argv=argv, runner=name), \
                        patch.object(self.af.subprocess, spawn_name,
                                     side_effect=OSError("synthetic spawn refusal")) as spawn:
                    # Refuse the spawn after recording it: no child, selector or
                    # process-group double can hide what the runner hands the OS.
                    self.assertEqual(runner(argv, 2, self.temp / name), (error_code, b""))
                    self.assertEqual(spawn.call_count, 1)
                    self.assertEqual(spawn.call_args.args[0], argv)
                    self.assertEqual(spawn.call_args.kwargs.get("executable"), str(target))

    def test_multicall_symlinks_preserve_command_argv0_and_resolved_executable(self):
        # The interpreter is our fake multicall binary. Its C API exposes the
        # actual native argv[0], unlike a shebang script (whose kernel rewrites it).
        target = Path(sys.executable).resolve()
        for name in ("claude", "agy"):
            (self.path / name).symlink_to(target)
        code = ("import ctypes, json, sys\n"
                "ctypes.pythonapi.Py_GetProgramName.restype = ctypes.c_wchar_p\n"
                "print(json.dumps([ctypes.pythonapi.Py_GetProgramName(), sys.argv[1:]]))\n")
        cwd = self.temp / "multicall"
        cwd.mkdir()
        probe_name = "account-argv0-probe"
        probe = self.af.subprocess.run(
            [probe_name, "-I", "-c", code], executable=str(target),
            stdin=self.af.subprocess.DEVNULL, stdout=self.af.subprocess.PIPE,
            stderr=self.af.subprocess.PIPE, cwd=cwd, timeout=2, check=False)
        self.assertEqual(probe.returncode, 0)
        program_name, trailing = json.loads(probe.stdout)
        self.assertEqual(trailing, [])
        if program_name != probe_name:
            self.skipTest("interpreter rewrites native argv[0]; spawn arguments are tested separately")
        (cwd / "auth").write_text(code)
        (cwd / "usage").write_text(code)
        owners = {part: 0 for part in (target,) + tuple(target.parents)}
        for argv, trailing in ((self.af.CLAUDE_ACCOUNT_ARGV, ["status", "--json"]),
                               (self.af.AGY_USAGE_ARGV, ["--json"])):
            for name, runner in (("feed", self.af.subprocess_runner),
                                 ("reader", self.module.CommandRunner(start_key=lambda pid: "fake-start"))):
                with self.subTest(argv=argv, runner=name), \
                        self.fake_owners(owners, {part: 0o755 for part in target.parents}), \
                        patch.object(self.af.subprocess, "Popen", wraps=self.af.subprocess.Popen) as spawn:
                    code, output = runner(argv, 2, cwd)
                    self.assertEqual(code, 0)
                    self.assertEqual(json.loads(output), [argv[0], trailing])
                    self.assertEqual(spawn.call_args.args[0], list(argv))
                    self.assertEqual(spawn.call_args.kwargs["executable"], str(target))
                    if name == "reader":
                        self.assertEqual(len(runner.pids), 1)
                        pid = next(iter(runner.pids))
                        self.assertTrue(runner.ignored(pid))

    def test_path_match_runs_before_local_fallback(self):
        self.executable(self.path, output="path")
        self.executable(self.local, output="local")
        self.run_both((0, b"path"))

    def test_path_order_skips_relative_entries_and_launches_absolute(self):
        self.executable(self.path, output="first")
        target = self.executable(self.local, output="second")
        relative = os.path.relpath(self.path)
        with patch.dict(os.environ, {"PATH": relative + os.pathsep + str(self.local)}), \
                patch.object(self.af.subprocess, "Popen", wraps=self.af.subprocess.Popen) as spawn:
            self.run_both((0, b"second"))
        self.assertEqual([call.args[0] for call in spawn.call_args_list],
                         [[str(Path("/bin/sh").resolve()), str(target), "auth", "status", "--json"]] * 2)
        self.assertEqual([call.kwargs["executable"] for call in spawn.call_args_list],
                         [str(Path("/bin/sh").resolve())] * 2)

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
                         [[str(Path("/bin/sh").resolve()), str(target), "auth", "status", "--json"]] * 2)
        self.assertEqual([call.kwargs["executable"] for call in spawn.call_args_list], [str(Path("/bin/sh").resolve())] * 2)

    def test_fallback_order_and_all_fixed_commands(self):
        for name in ("claude", "agy"):
            self.executable(self.brew, name=name, output="brew")
            self.executable(self.usr_local, name=name, output="usr-local")
        for argv in self.af.FIXED_COMMANDS:
            with patch.object(self.af.subprocess, "Popen", wraps=self.af.subprocess.Popen) as spawn:
                self.run_both((0, b"brew"), argv)
            self.assertEqual([call.args[0] for call in spawn.call_args_list],
                             [[str(Path("/bin/sh").resolve()), str(self.brew / argv[0])] + list(argv[1:])] * 2)
            self.assertEqual([call.kwargs["executable"] for call in spawn.call_args_list],
                             [str(Path("/bin/sh").resolve())] * 2)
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
                # A loaded machine can exceed the default 2 seconds.
                self.run_both((0, b"safe"), timeout=10)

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
            passwd[uid] = SimpleNamespace(pw_dir=str(home), pw_name="laneuser", pw_uid=uid, pw_gid=12345)
            targets[uid] = self.executable(local, output="uid-%d" % uid)
        # Every home is trusted, so choosing a wrong uid cannot hide behind
        # an ownership rejection. Two current uids rule out a constant lookup.
        owners = {part: 0 for target in targets.values()
                  for part in (target,) + tuple(target.parents)}
        for uid in (12345, 12346):
            with self.subTest(uid=uid), self.fake_owners(owners), \
                    patch.object(os, "getuid", return_value=uid), \
                    patch.object(self.af, "_command_execution", side_effect=lambda executable, argv, environment:
                        (str(Path("/bin/sh").resolve()), [str(Path("/bin/sh").resolve()), executable] + list(argv[1:]))), \
                    patch.object(pwd, "getpwuid", side_effect=passwd.__getitem__) as lookup, \
                    patch.dict(os.environ, {"PATH": ""}):
                self.assertEqual(self.af.resolve_command("claude"), str(targets[uid]))
                self.run_both((0, ("uid-%d" % uid).encode()))
                self.assertGreaterEqual(lookup.call_count, 5)
                self.assertTrue(all(call.args == (uid,) for call in lookup.call_args_list))

    def test_bad_pwd_home_or_lookup_error_skips_local_fallback(self):
        self.executable(self.local, output="planted")
        self.executable(self.brew, output="system")
        for home in ("", ".", "relative", "~"):
            with self.subTest(home=home), patch.object(pwd, "getpwuid",
                    return_value=SimpleNamespace(pw_dir=home, pw_name="laneuser", pw_uid=12345, pw_gid=12345)):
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
                         [[str(Path("/bin/sh").resolve()), str(target), "auth", "status", "--json"]] * 2)
        self.assertEqual([call.kwargs["executable"] for call in spawn.call_args_list], [str(Path("/bin/sh").resolve())] * 2)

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
                    return_value=SimpleNamespace(pw_dir=home, pw_name="laneuser", pw_uid=12345, pw_gid=12345)), patch.object(Path, "lstat", lstat):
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
                         [[str(Path("/bin/sh").resolve()), str(target), "auth", "status", "--json"]] * 2)
        self.assertEqual([call.kwargs["executable"] for call in spawn.call_args_list], [str(Path("/bin/sh").resolve())] * 2)
