"""HZ-a: mutation-pinning tests for the account readers' trust decisions.

Every fact is invented. Helpers come from ResolutionTests; the class is held
by instance so its own tests are not collected twice.
"""
import ast
import json
import os
from pathlib import Path
import pwd
import re
import io
import shutil
import stat
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from tests import test_account_resolution as resolution
from tests import test_sp4a_collector as sp4a
from tests import test_sp4e_registry as sp4e


class HzAccountTrust(unittest.TestCase):
    def setUp(self):
        self.rt = resolution.ResolutionTests("run_both")
        self.rt.setUp()
        self.addCleanup(self.rt.doCleanups)
        self.af = self.rt.af
        self.path = self.rt.path

    # ---- R168-1/2/3: private group identity

    def test_private_group_named_after_the_uid_string_is_refused(self):
        target = self.rt.executable(self.path)
        for node in (self.path, target):
            with self.subTest(node=node.name), self.rt.private_group_metadata(
                    modes={node: 0o775}, group_name="12345"):
                self.assertIsNone(self.af.resolve_command("claude"))
                self.rt.run_both((127, b""))

    def test_private_group_with_an_empty_member_is_refused(self):
        target = self.rt.executable(self.path)
        for members in (("",), ("", "laneuser"), ("laneuser", "")):
            for node in (self.path, target):
                with self.subTest(node=node.name, members=members), self.rt.private_group_metadata(
                        modes={node: 0o775}, members=members):
                    self.assertIsNone(self.af.resolve_command("claude"))
                    self.rt.run_both((127, b""))

    def test_private_group_name_comes_from_passwd_not_the_environment(self):
        target = self.rt.executable(self.path, output="private")
        with self.rt.private_group_metadata(modes={self.path: 0o775, target: 0o775}), \
                patch.dict(os.environ, {"USER": "someone-else", "LOGNAME": "someone-else"}):
            self.assertEqual(self.af.resolve_command("claude"), str(target))

    # ---- CX2b-F1/F2: failed getpwuid never defaults any gid to trusted

    def failed_user_gids(self):
        return (0, 12345, os.getgid())

    def test_failed_user_lookup_refuses_every_default_gid_in_command_environment(self):
        for error in (KeyError("synthetic"), OSError("synthetic"), ValueError("synthetic")):
            for gid in self.failed_user_gids():
                with self.subTest(error=type(error).__name__, gid=gid), \
                        self.rt.owner_group_metadata(modes={self.path: 0o775}, gids={self.path: gid}), \
                        patch.dict(os.environ, {"PATH": str(self.path)}), \
                        patch.object(pwd, "getpwuid", side_effect=error):
                    folders = self.af.command_environment()["PATH"].split(os.pathsep)
                    self.assertNotIn(str(self.path), folders)

    def test_failed_user_lookup_refuses_every_default_gid_for_both_shebang_forms(self):
        target = self.rt.executable(self.path)
        interpreter = self.rt.executable(self.rt.brew, name="interpreter")
        shutil.copyfile(sys.executable, interpreter)
        for env_script in (False, True):
            target.write_text(("#!/usr/bin/env interpreter" if env_script else "#!" + str(interpreter))
                              + "\nprint('x')\n")
            for gid in self.failed_user_gids():
                with self.subTest(env_script=env_script, gid=gid), \
                        self.rt.owner_group_metadata(modes={interpreter: 0o775, self.rt.brew: 0o775},
                                                     gids={interpreter: gid, self.rt.brew: gid}), \
                        patch.object(pwd, "getpwuid", side_effect=KeyError("synthetic")):
                    self.assertIsNone(self.af._command_execution(
                        str(target), self.af.CLAUDE_ACCOUNT_ARGV, {"PATH": str(self.rt.brew)}))

    # ---- CX2b-F3: failed self-verification never yields gid 0

    def test_failed_self_verification_never_trusts_gid_zero_or_default_gids(self):
        target = self.rt.executable(self.path)
        root = SimpleNamespace(pw_name="root", pw_uid=0, pw_gid=0)
        for gid in self.failed_user_gids():
            group = SimpleNamespace(gr_name="g", gr_gid=gid, gr_mem=["laneuser"])
            cases = (dict(passwd=[]),
                     dict(passwd=[root]),
                     dict(user_name="", passwd=[SimpleNamespace(pw_name="", pw_uid=12345, pw_gid=1)]),
                     dict(passwd=[SimpleNamespace(pw_name="laneuser", pw_uid=12345, pw_gid=1),
                                  SimpleNamespace(pw_name="laneuser", pw_uid=12346, pw_gid=1)]))
            for facts in cases:
                for node in (self.path, target):
                    with self.subTest(gid=gid, facts=facts, node=node.name), \
                            self.rt.owner_group_metadata(modes={node: 0o775}, gids={node: gid},
                                                         groups=[group], **facts):
                        self.assertIsNone(self.af.resolve_command("claude"))

    # ---- CX2b-F5: root is exactly uid 0

    def test_root_named_account_with_negative_uid_is_not_allowed(self):
        target = self.rt.executable(self.path)
        for uid in (-1, -2):
            fake_root = SimpleNamespace(pw_name="root", pw_uid=uid, pw_gid=23457)
            primary = SimpleNamespace(pw_name="root", pw_uid=uid, pw_gid=34567)
            cases = (dict(members=("laneuser", "root"), entries=[fake_root]),
                     dict(members=("laneuser",), entries=[primary]))
            for facts in cases:
                for node in (self.path, target):
                    with self.subTest(uid=uid, facts=facts, node=node.name), \
                            self.rt.owner_group_metadata(modes={node: 0o775}, **facts):
                        self.assertIsNone(self.af.resolve_command("claude"))


    # ---- CX2b-F6/F7: slash in a link target, and the exact platform name

    def test_link_target_with_a_slash_is_checked_directory_by_directory(self):
        sub = self.rt.temp / "sub"
        sub.mkdir(mode=0o700)
        self.rt.executable(sub, name="real")
        link = self.rt.path / "claude"
        link.symlink_to("../sub/real")
        for gid, trusted in ((99999, False), (34567, True)):
            with self.subTest(gid=gid), self.rt.owner_group_metadata(
                    modes={sub: 0o775}, gids={sub: gid}):
                found = self.af.resolve_command("claude")
                if trusted:
                    self.assertEqual(found, str(sub / "real"))
                else:
                    self.assertIsNone(found)

    def test_only_the_exact_darwin_platform_trusts_the_setup_account(self):
        target = self.rt.executable(self.rt.path)
        setup = SimpleNamespace(pw_name="_mbsetupuser", pw_uid=499, pw_gid=23457)
        for platform, trusted in (("darwin", True), ("darwin-x", False), ("darwinx", False),
                                  ("linux", False), ("freebsd", False)):
            for node in (self.rt.path, target):
                with self.subTest(platform=platform, node=node.name), self.rt.owner_group_metadata(
                        members=("laneuser", "_mbsetupuser"), entries=(setup,), platform=platform,
                        modes={node: 0o775}):
                    found = self.af.resolve_command("claude")
                    if trusted:
                        self.assertEqual(found, str(target))
                    else:
                        self.assertIsNone(found)


class HzFingerprint(unittest.TestCase):
    def setUp(self):
        self.af = resolution.load("accounts_feed")

    def claude(self, email):
        raw = json.dumps({"loggedIn": True, "email": email}).encode()
        return self.af.parse_claude_account(raw)["account"]

    def test_mask_and_fingerprint_agree_for_an_address_with_spaces(self):
        for email in (" a@example.invalid", "a@example.invalid ", "  a@example.invalid  ",
                      "\ta@example.invalid"):
            with self.subTest(email=email):
                account = self.claude(email)
                plain = self.claude("a@example.invalid")
                self.assertNotEqual(account["email"], "hidden")
                self.assertEqual(account["email"], plain["email"])
                self.assertEqual(account["fingerprint"], plain["fingerprint"])

    def test_a_logged_out_padded_address_is_masked_and_has_no_fingerprint(self):
        plain = self.af.parse_claude_account(
            json.dumps({"loggedIn": False, "email": "a@example.invalid"}).encode())["account"]
        for email in (" a@example.invalid", "a@example.invalid ", "\ta@example.invalid\n"):
            with self.subTest(email=email):
                account = self.af.parse_claude_account(
                    json.dumps({"loggedIn": False, "email": email}).encode())["account"]
                self.assertNotEqual(account["email"], "hidden")
                self.assertNotIn(" ", account["email"])
                self.assertEqual(account["email"], plain["email"])
                self.assertIsNone(account.get("fingerprint"))

    def test_a_masked_address_still_fingerprints_case_insensitively(self):
        lower = self.claude("a@example.invalid")
        upper = self.claude("A@Example.Invalid")
        self.assertNotEqual(lower["email"], "hidden")
        self.assertRegex(lower["fingerprint"], r"[0-9a-f]{16}")
        self.assertEqual(lower["fingerprint"], upper["fingerprint"])

    def test_fingerprint_rejects_a_provider_that_is_not_text(self):
        for provider in (None, 1, b"claude", ("claude",)):
            with self.subTest(provider=provider):
                self.assertIsNone(self.af.account_fingerprint(provider, "ident"))
        self.assertRegex(self.af.account_fingerprint("claude", "ident"), r"[0-9a-f]{16}")


class HzPsFlake(unittest.TestCase):
    def test_lifecycle_test_calls_ps_by_absolute_path_not_by_name(self):
        source = (resolution.ROOT / "tests/test_account_info.py").read_text()
        self.assertEqual(re.findall(r"\[\s*[\"']ps[\"']", source), [])
        self.assertIn('"/bin/ps"', source)

    @unittest.skipUnless(sys.platform == "darwin", "macOS ps")
    def test_absolute_ps_works_with_an_empty_path(self):
        with patch.dict(os.environ, {"PATH": ""}):
            status = subprocess.run(["/bin/ps", "-o", "stat=", "-p", str(os.getpid())],
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5)
        self.assertTrue(status.stdout.strip())


class HzRememberedMembers(unittest.TestCase):
    def setUp(self):
        self.rc = sp4a.RememberedCheckTests("end_group")
        self.rc.setUp()
        self.addCleanup(self.rc.doCleanups)
        self.runner, self.keys, self.clock = self.rc.runner, self.rc.keys, self.rc.clock

    def test_stored_pid_whose_key_later_reads_none_while_active_stays_remembered(self):
        self.assertTrue(self.runner.ignored(4102))
        stored = self.runner.remembered[4102]
        self.assertEqual(stored[0], "grandchild-a")
        self.keys[4102] = None
        self.clock.return_value = 60.0
        self.assertTrue(self.runner.ignored(4102))
        self.assertEqual(self.runner.remembered[4102], stored)
        self.keys[4102] = "grandchild-a"
        self.rc.end_group()
        self.assertTrue(self.runner.ignored(4102))

    def test_repeated_reads_while_active_never_extend_the_fifteen_minute_expiry(self):
        self.assertTrue(self.runner.ignored(4102))
        for now in (400.0, 800.0, 949.0):
            self.clock.return_value = now
            self.assertTrue(self.runner.ignored(4102))
            self.assertEqual(self.runner.remembered[4102][1], 950.0)
        self.rc.end_group()
        self.clock.return_value = 949.999
        self.assertTrue(self.runner.ignored(4102))
        self.clock.return_value = 950.0
        self.assertFalse(self.runner.ignored(4102))

    def test_second_start_key_for_one_pid_in_one_active_group_replaces_the_first(self):
        self.assertTrue(self.runner.ignored(4102))
        self.keys[4102] = "grandchild-b"
        self.assertTrue(self.runner.ignored(4102))
        self.assertEqual(self.runner.remembered[4102][0], "grandchild-b")
        self.rc.end_group()
        self.assertTrue(self.runner.ignored(4102))
        self.keys[4102] = "grandchild-a"
        self.assertFalse(self.runner.ignored(4102))


SCRIPTS = Path(__file__).resolve().parents[1] / "skill/scripts"


def load_unguarded():
    """The feed as shipped: no suite guard in front of the home checks."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("hz_a_unguarded_feed", SCRIPTS / "accounts_feed.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class HzRegistry(unittest.TestCase):
    """SP4e-F1..F8: the shared account-check registry (invented ids and keys)."""
    def setUp(self):
        self.rt = sp4e.RegistryTests("run_check")
        self.rt.setUp()
        self.addCleanup(self.rt.doCleanups)
        self.af = self.rt.af
        self.registry = self.rt.registry

    def fresh_runner(self, keys=None):
        return self.af.CommandRunner(start_key=(keys or self.rt.keys).get)

    # ---- SP4e-F1: existing folders are tightened to 0700

    def test_existing_home_run_and_registry_folders_are_made_private(self):
        for path in (self.rt.home, self.rt.home / "run", self.registry):
            path.mkdir(mode=0o755, exist_ok=True)
            path.chmod(0o755)
        def during():
            for path in (self.rt.home, self.rt.home / "run", self.registry):
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700, path.name)
        self.rt.run_check(during)

    def test_only_the_home_and_below_are_tightened_not_its_parent(self):
        self.rt.temp.chmod(0o755)
        self.rt.run_check(lambda: self.assertEqual(stat.S_IMODE(self.rt.temp.stat().st_mode), 0o755))

    # ---- SP4e-F2: a FIFO is never read, even with a writer and a valid key

    def test_fifo_entry_with_a_writer_and_a_valid_key_is_not_trusted(self):
        self.registry.mkdir(parents=True, mode=0o700)
        fifo = self.registry / "4100"
        os.mkfifo(fifo, 0o600)
        writer = os.open(fifo, os.O_RDWR)
        self.addCleanup(os.close, writer)
        os.write(writer, b"leader-a")
        self.assertFalse(self.fresh_runner().ignored(4102))
        self.assertTrue(fifo.exists())

    # ---- SP4e-F3: registration never replaces an existing entry

    def test_registration_never_replaces_an_existing_entry(self):
        entry = self.rt.entry(content=b"other-key")
        before = entry.stat()
        keys = {4100: "live-key"}  # the live group differs from both keys, so no reap
        runner = self.fresh_runner(keys)
        runner.registry.register(4100, "leader-a")
        self.assertEqual(entry.read_bytes(), b"other-key")
        self.assertEqual(entry.stat().st_ino, before.st_ino)
        self.assertEqual(runner.registry.owned, {})

    # ---- SP4e-F4: the collector home must be absolute and free of ..

    def test_relative_or_dotdot_home_makes_the_registry_unavailable(self):
        af = load_unguarded()
        quiet = patch.object(af.sys, "stderr", io.StringIO())
        quiet.start()
        self.addCleanup(quiet.stop)
        outside = self.rt.temp / "escape/run/account-checks"
        outside.mkdir(parents=True, mode=0o700)
        (outside / "4100").write_bytes(b"leader-a")
        (outside / "4100").chmod(0o600)
        homes = {"relative": "relative/home",
                 "dotdot": str(self.rt.temp / "home" / ".." / "escape")}
        for label, home in homes.items():
            with self.subTest(home=label), patch.dict(os.environ, {"LAB_COLLECTOR_HOME": home}), \
                    patch.object(os, "open", side_effect=AssertionError("filesystem reached")):
                for create in (False, True):
                    with self.assertRaises(OSError):
                        af._CheckRegistry._directory(create=create)
                registry = af._CheckRegistry(lambda pid: "leader-a")
                registry.register(4100, "leader-a")
                self.assertEqual(registry.owned, {})
                self.assertFalse(registry.contains(4102, 50.0))

    # ---- SP4e-F5: owner and mode are checked

    @staticmethod
    def owned_by_someone_else(kind):
        """fstat that reports another owner for files (or folders) only."""
        real = os.fstat
        def fstat(descriptor):
            info = real(descriptor)
            if kind(info.st_mode):
                fields = list(info)[:10]
                fields[4] += 1
                return os.stat_result(fields)
            return info
        return patch.object(os, "fstat", side_effect=fstat)

    def test_entry_with_group_or_other_access_or_another_owner_is_refused(self):
        entry = self.rt.entry()
        self.assertTrue(self.fresh_runner().ignored(4102))
        for mode in (0o666, 0o640, 0o604):
            with self.subTest(mode=oct(mode)):
                entry.chmod(mode)
                self.assertFalse(self.fresh_runner().ignored(4102))
        entry.chmod(0o600)
        with self.owned_by_someone_else(stat.S_ISREG):
            self.assertFalse(self.fresh_runner().ignored(4102))
        self.assertTrue(self.fresh_runner().ignored(4102))

    def test_registry_folder_with_group_or_other_access_or_another_owner_is_refused(self):
        quiet = patch.object(self.af.sys, "stderr", io.StringIO())
        quiet.start()
        self.addCleanup(quiet.stop)
        self.rt.entry()
        for mode in (0o770, 0o750, 0o705):
            with self.subTest(mode=oct(mode)):
                self.registry.chmod(mode)
                self.assertFalse(self.fresh_runner().ignored(4102))
        self.registry.chmod(0o700)
        with self.owned_by_someone_else(stat.S_ISDIR):
            self.assertFalse(self.fresh_runner().ignored(4102))
        self.assertTrue(self.fresh_runner().ignored(4102))

    # ---- SP4e-F6: an unusable registry is logged once, without paths

    def test_symlinked_ancestor_is_logged_once_without_the_path(self):
        target = self.rt.temp / "target"
        (target / "run/account-checks").mkdir(parents=True, mode=0o700)
        link = self.rt.temp / "linked"
        link.symlink_to(target, target_is_directory=True)
        out = io.StringIO()
        with patch.dict(os.environ, {"LAB_COLLECTOR_HOME": str(link)}), \
                patch.object(self.af.sys, "stderr", out):
            runner = self.fresh_runner()
            self.assertFalse(runner.ignored(4102))
            self.assertFalse(runner.ignored(4102))
            runner.registry.register(4100, "leader-a")
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 1, lines)
        self.assertIn("account-check registry unavailable", lines[0])
        self.assertNotIn(str(self.rt.temp), lines[0])
        self.assertNotIn("linked", lines[0])

    def test_the_unusable_registry_is_logged_once_per_process_not_per_registry(self):
        target = self.rt.temp / "target-once"
        (target / "run/account-checks").mkdir(parents=True, mode=0o700)
        link = self.rt.temp / "linked-once"
        link.symlink_to(target, target_is_directory=True)
        out = io.StringIO()
        with patch.dict(os.environ, {"LAB_COLLECTOR_HOME": str(link)}), \
                patch.object(self.af.sys, "stderr", out):
            for _ in range(3):
                self.fresh_runner().registry.register(4100, "leader-a")
                self.assertFalse(self.fresh_runner().ignored(4102))
        self.assertEqual(len(out.getvalue().splitlines()), 1, out.getvalue())

    def test_a_missing_registry_is_normal_and_silent(self):
        out = io.StringIO()
        with patch.object(self.af.sys, "stderr", out):
            self.assertFalse(self.fresh_runner().ignored(4102))
        self.assertEqual(out.getvalue(), "")

    # ---- SP4e-F7: bounded sweep; a briefly unreadable live leader stays

    def fill(self, count, first=6000):
        for pid in range(first, first + count):
            self.rt.keys[pid] = "key-%d" % pid
            self.rt.groups[pid] = pid
            self.rt.entry(str(pid), ("key-%d" % pid).encode())

    def test_one_sweep_looks_up_a_bounded_number_of_entries(self):
        self.fill(60)
        seen = []
        def key(pid):
            seen.append(pid)
            return self.rt.keys.get(pid)
        runner = self.af.CommandRunner(start_key=key)
        self.assertFalse(runner.ignored(4102))
        swept = [pid for pid in seen if pid >= 6000]
        self.assertLessEqual(len(swept), 16)
        self.assertGreater(len(swept), 0)

    def test_later_sweeps_cover_the_rest_and_remove_only_stale_entries(self):
        self.fill(40)
        self.rt.keys[6007] = "key-changed"   # reused pid: the recorded key is stale
        self.rt.keys[6033] = "key-changed"
        runner = self.af.CommandRunner(start_key=self.rt.keys.get)
        for tick in range(4):
            self.rt.clock.return_value = 50.0 + 60 * tick
            runner.ignored(4102)
        names = sorted(path.name for path in self.registry.iterdir())
        self.assertNotIn("6007", names)
        self.assertNotIn("6033", names)
        self.assertEqual(len(names), 38)

    def test_live_leader_with_an_unreadable_key_keeps_its_entry(self):
        entry = self.rt.entry()
        self.rt.keys[4100] = None
        self.assertFalse(self.fresh_runner().ignored(4102))
        self.assertTrue(entry.exists())

    def test_dead_leader_with_no_key_loses_its_entry_at_the_sweep(self):
        entry = self.rt.entry("4300", b"old-key")
        self.fresh_runner().ignored(4102)
        self.assertFalse(entry.exists())

    # ---- SP4e-F8: every test module that loads the feed is guarded

    FEED_MODULES = ("accounts_feed", "live", "collector", "account_reader", "hub_store",
                    "statusline_observer")
    SPEC_FILE = re.compile(r"(?:^|/)(?:%s)\.py$" % "|".join(FEED_MODULES))

    @classmethod
    def reaches_feed(cls, tree):
        """True when the module imports or loads a module that reaches accounts_feed."""
        for node in ast.walk(tree):
            if isinstance(node, ast.Import) and any(
                    alias.name.split(".")[-1] in cls.FEED_MODULES for alias in node.names):
                return True
            if isinstance(node, ast.ImportFrom) and node.module and (
                    node.module.split(".")[-1] in cls.FEED_MODULES):
                return True
            if isinstance(node, ast.Call):
                name = getattr(node.func, "id", getattr(node.func, "attr", ""))
                constants = [c.value for c in ast.walk(node)
                             if isinstance(c, ast.Constant) and isinstance(c.value, str)]
                if name == "load" and any(c in cls.FEED_MODULES for c in constants):
                    return True
                if name == "spec_from_file_location" and any(cls.SPEC_FILE.search(c) for c in constants):
                    return True
        return False

    @staticmethod
    def applies_guard(tree):
        """True only when a guard is used in code: called, decorating, or the guarded loader."""
        guarded_loader = False
        imported = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                for alias in node.names:
                    imported.add(alias.asname or alias.name)
                    if node.module == "tests.test_account_info" and alias.name == "load":
                        guarded_loader = True
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                name = getattr(node.func, "id", "")
                if name == "guard_registry" and "guard_registry" in imported:
                    return True
                if name == "load" and guarded_loader:
                    return True
            if isinstance(node, ast.ClassDef):
                names = [getattr(d, "id", "") for d in node.decorator_list]
                names += [getattr(b, "id", "") for b in node.bases]
                if ("isolated_registry" in names and "isolated_registry" in imported) or \
                        ("CollectorCase" in names and "CollectorCase" in imported):
                    return True
        return False

    @classmethod
    def unguarded(cls, text):
        tree = ast.parse(text)
        return cls.reaches_feed(tree) and not cls.applies_guard(tree)

    @classmethod
    def scan_folder(cls, folder, skip=()):
        return [path.name for path in sorted(Path(folder).glob("test_*.py"))
                if path.name not in skip and cls.unguarded(path.read_text(encoding="utf-8"))]

    def test_the_scan_flags_modules_that_reach_the_feed_indirectly(self):
        folder = self.rt.temp / "planted-indirect"
        folder.mkdir()
        for name in ("live", "collector", "account_reader", "hub_store", "statusline_observer"):
            (folder / ("test_bad_%s.py" % name)).write_text(
                'from tests.test_account_info import something\nmod = load("%s")\n' % name)
        (folder / "test_bad_import.py").write_text("import live\n")
        (folder / "test_bad_spec.py").write_text(
            'import importlib.util\n'
            'spec = importlib.util.spec_from_file_location("x", ROOT / "skill/scripts/collector.py")\n')
        (folder / "test_fine.py").write_text("import json\n")
        found = self.scan_folder(folder)
        self.assertEqual(found, ["test_bad_account_reader.py", "test_bad_collector.py",
                                 "test_bad_hub_store.py", "test_bad_import.py", "test_bad_live.py",
                                 "test_bad_spec.py", "test_bad_statusline_observer.py"])

    def test_a_guard_named_only_in_a_comment_or_string_does_not_count(self):
        folder = self.rt.temp / "planted-comment"
        folder.mkdir()
        (folder / "test_comment.py").write_text(
            '# guard_registry isolated_registry\nNOTE = "guard_registry"\naf = load("accounts_feed")\n')
        (folder / "test_imported_unused.py").write_text(
            "from tests.registry_isolation import guard_registry, isolated_registry\n"
            'af = load("accounts_feed")\n')
        (folder / "test_applied.py").write_text(
            "from tests.registry_isolation import guard_registry\n"
            'af = load("accounts_feed")\nguard_registry(af)\n')
        (folder / "test_decorated.py").write_text(
            "from tests.registry_isolation import isolated_registry\n"
            '@isolated_registry\nclass T:\n    def setUp(self):\n        self.af = load("live")\n')
        self.assertEqual(self.scan_folder(folder), ["test_comment.py", "test_imported_unused.py"])

    def test_every_test_module_loading_the_feed_is_guarded(self):
        folder = Path(__file__).resolve().parent
        self.assertEqual(self.scan_folder(folder, skip=(Path(__file__).name,)), [])


if __name__ == "__main__":
    unittest.main()
