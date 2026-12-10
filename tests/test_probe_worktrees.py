"""PW2 discovery uses only invented Git metadata in temporary trees."""
from contextlib import ExitStack
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def load_probe():
    spec = importlib.util.spec_from_file_location("probe_pw2", ROOT / "skill/scripts/probe.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def identity(path):
    return hashlib.sha1(os.fsencode(str(path))).hexdigest()[:12]


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.probe = load_probe()
        for name in ("run", "Popen", "call", "check_output", "check_call"):
            self.stack.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))
        self.home = self.temp / "home"
        self.home.mkdir()
        original_open = os.open
        def opened(path, flags, *args, **kwargs):
            # Fail before a broken nonblocking control could hang on a FIFO.
            if not flags & os.O_DIRECTORY:
                self.assertTrue(flags & os.O_NONBLOCK, "metadata opens must not block")
            return original_open(path, flags, *args, **kwargs)
        self.stack.enter_context(patch.object(os, "open", side_effect=opened))

    def repo(self, name="lab", head="ref: refs/heads/p4/demo\n"):
        path = self.temp / name
        (path / ".git").mkdir(parents=True)
        (path / ".git/HEAD").write_text(head)
        return path

    def linked(self, main, name="lane-x", missing=False):
        path = self.temp / name
        admin = main / ".git/worktrees" / name
        admin.mkdir(parents=True)
        (admin / "HEAD").write_text("ref: refs/heads/p4/linked\n")
        (admin / "commondir").write_text("../..\n")
        (admin / "gitdir").write_text(str(path / ".git") + "\n")
        if not missing:
            path.mkdir()
            (path / ".git").write_text("gitdir: " + str(admin) + "\n")
        return path, admin

    def discover(self, paths=(), home=None):
        self.assertTrue(callable(getattr(self.probe, "discover_worktrees", None)),
                        "PW2 needs file-only worktree discovery")
        return self.probe.discover_worktrees(dict(enumerate(map(str, paths), 101)), home)

    def test_main_linked_missing_and_agent_links_have_no_paths(self):
        main = self.repo()
        linked, admin = self.linked(main)
        missing, _ = self.linked(main, "lane-missing", True)
        child = linked / "sub"
        child.mkdir()
        data, links = self.discover([main, child])
        self.assertEqual(links, {101: identity(main), 102: identity(linked)})
        self.assertEqual([repo["repo"] for repo in data["repos"]], ["lab"])
        worktrees = {wt["name"]: wt for wt in data["repos"][0]["worktrees"]}
        self.assertEqual(set(worktrees), {"lab", "lane-x", "lane-missing"})
        for name, path, kind, absent, branch, head in (
                ("lab", main, "main", False, "p4/demo", main / ".git/HEAD"),
                ("lane-x", linked, "linked", False, "p4/linked", admin / "HEAD"),
                ("lane-missing", missing, "linked", True, "p4/linked",
                 main / ".git/worktrees/lane-missing/HEAD")):
            self.assertEqual(worktrees[name], dict(id=identity(path), name=name, kind=kind,
                             branch=branch, detached=None, missing=absent, head_mtime=head.stat().st_mtime, head=None))
        self.assertNotIn(str(self.temp), json.dumps(data))

    def test_relative_gitdir_and_detached_head(self):
        main = self.repo(head="A" * 40 + "\n")
        linked, admin = self.linked(main)
        (linked / ".git").write_text("gitdir: ../lab/.git/worktrees/lane-x\n")
        data, links = self.discover([linked])
        wt = next(w for w in data["repos"][0]["worktrees"] if w["name"] == "lab")
        self.assertEqual((wt["branch"], wt["detached"]), (None, "aaaaaaa"))
        self.assertEqual(links, {101: identity(linked)})

    def test_walk_limit_and_nearest_repo(self):
        main = self.repo()
        child = main
        for i in range(12):
            child = child / "sub"
            child.mkdir()
        self.assertEqual(self.discover([child])[1], {101: identity(main)})
        child = child / "too-deep"
        child.mkdir()
        self.assertEqual(self.discover([child]), ({"repos": []}, {}))
        nested = child / "nested"
        (nested / ".git").mkdir(parents=True)
        (nested / ".git/HEAD").write_text("ref: refs/heads/main\n")
        self.assertEqual(self.discover([nested])[1], {101: identity(nested)})

    def test_no_roots_file_scans_nothing_and_valid_file_scans_direct_clones_only(self):
        roots = self.temp / "clones"
        roots.mkdir()
        clone = self.repo("clones/lane-x")
        self.repo("clones/container/deep")
        self.assertEqual(self.discover(home=self.home), ({"repos": []}, {}))
        config = self.home / "worktree-roots"
        config.write_text(str(roots) + "\n")
        config.chmod(0o600)
        data, links = self.discover(home=self.home)
        self.assertEqual(links, {})
        self.assertEqual(data["repos"][0]["repo"], "lane-x")
        self.assertEqual(data["repos"][0]["worktrees"][0]["kind"], "clone")
        self.assertEqual(data["repos"][0]["worktrees"][0]["id"], identity(clone))
        # Agent-discovered standalone lane clones retain clone classification.
        self.assertEqual(self.discover([clone], self.home), (data, {101: identity(clone)}))

    def test_roots_file_rejects_mode_owner_relative_overlimit_symlink_and_fifo(self):
        roots = self.temp / "clones"
        roots.mkdir()
        self.repo("clones/lane-x")
        config = self.home / "worktree-roots"
        for content, mode in ((str(roots), 0o644), (str(roots).lstrip("/"), 0o600),
                              ("\n".join([str(roots)] * 9), 0o600),
                              (str(roots) + "\x00", 0o600), ("x" * 4097, 0o600)):
            config.write_text(content)
            config.chmod(mode)
            self.assertEqual(self.discover(home=self.home), ({"repos": []}, {}))
        config.write_text(str(roots))
        config.chmod(0o600)
        with patch.object(self.probe.os, "getuid", return_value=os.getuid() + 1):
            self.assertEqual(self.discover(home=self.home), ({"repos": []}, {}))
        config.unlink()
        target = self.home / "other"
        target.write_text(str(roots))
        target.chmod(0o600)
        config.symlink_to(target)
        self.assertEqual(self.discover(home=self.home), ({"repos": []}, {}))
        config.unlink()
        os.mkfifo(str(config), 0o600)
        self.assertEqual(self.discover(home=self.home), ({"repos": []}, {}))

    def test_bad_root_skips_only_itself(self):
        roots = self.temp / "clones"
        roots.mkdir()
        clone = self.repo("clones/lane-x")
        denied = self.temp / "denied"
        denied.mkdir()
        denied.chmod(0)
        self.addCleanup(denied.chmod, 0o700)
        alias = self.temp / "alias"
        alias.symlink_to(roots, target_is_directory=True)
        config = self.home / "worktree-roots"
        for bad in (self.temp / "missing", denied, alias):
            with self.subTest(root=bad.name):
                config.write_text(str(bad) + "\n" + str(roots) + "\n")
                config.chmod(0o600)
                data, links = self.discover(home=self.home)
                self.assertEqual(links, {})
                self.assertEqual([w["id"] for r in data["repos"] for w in r["worktrees"]],
                                 [identity(clone)])

    def test_clone_prefilter_never_follow_stats_symlinks(self):
        roots = self.temp / "clones"
        roots.mkdir()
        clone = self.repo("clones/lane-x")
        main = self.repo()
        (roots / "alias").symlink_to(main, target_is_directory=True)
        bad = roots / "bad-marker"
        bad.mkdir()
        (bad / ".git").symlink_to(main / ".git", target_is_directory=True)
        config = self.home / "worktree-roots"
        config.write_text(str(roots))
        config.chmod(0o600)
        original_open = os.open
        def opened(path, flags, *args, **kwargs):
            if flags & os.O_DIRECTORY and str(path) != "/":
                self.assertTrue(flags & os.O_NOFOLLOW, "directory components must not follow links")
            return original_open(path, flags, *args, **kwargs)
        with patch.object(os, "open", side_effect=opened), patch.object(
                os, "stat", side_effect=AssertionError("follow-stat forbidden")):
            data, links = self.discover(home=self.home)
        self.assertEqual(links, {})
        self.assertEqual([w["id"] for r in data["repos"] for w in r["worktrees"]],
                         [identity(clone)])

    def test_relative_admin_backlink_is_consistent_from_main_and_linked(self):
        main = self.repo()
        linked, admin = self.linked(main)
        (admin / "gitdir").write_text(os.path.relpath(str(linked / ".git"), str(admin)) + "\n")
        for start in (main, linked):
            with self.subTest(start=start.name):
                data, links = self.discover([start])
                self.assertEqual({w["id"] for r in data["repos"] for w in r["worktrees"]},
                                 {identity(main), identity(linked)})
                self.assertEqual(links, {101: identity(start)})

    def test_double_leading_slash_has_one_identity(self):
        main = self.repo()
        linked, admin = self.linked(main)
        (linked / ".git").write_text("gitdir: /" + str(admin) + "\n")
        (admin / "gitdir").write_text("/" + str(linked / ".git") + "\n")
        data, links = self.probe.discover_worktrees({101: str(main), 102: "/" + str(main),
                                                   103: str(linked)})
        self.assertEqual(links, {101: identity(main), 102: identity(main), 103: identity(linked)})
        self.assertEqual([w["id"] for r in data["repos"] for w in r["worktrees"]],
                         [identity(main), identity(linked)])

    def test_main_enumeration_rechecks_common_backlink_and_marker_basename(self):
        main = self.repo()
        linked, admin = self.linked(main)
        baseline = self.discover([main])[0]["repos"][0]["worktrees"][:1]
        for filename, contents in (("commondir", "../../other"),
                                   ("gitdir", str(self.temp / "missing/not-git"))):
            target = admin / filename
            before = target.read_text()
            target.write_text(contents)
            self.assertEqual(self.discover([main])[0]["repos"][0]["worktrees"], baseline)
            target.write_text(before)
        marker = linked / ".git"
        before = marker.read_text()
        for contents in (None, "gitdir: " + str(main / ".git/worktrees/other")):
            if marker.exists():
                marker.unlink()
            if contents is not None:
                marker.write_text(contents)
            self.assertEqual(self.discover([main])[0]["repos"][0]["worktrees"], baseline)
        marker.write_text(before)

    def test_linked_admin_must_be_in_worktrees_with_a_valid_entry_name(self):
        main = self.repo()
        linked, admin = self.linked(main)
        original_read = self.probe._wt_read
        for location in (main / ".git/other/entry", main / ".git/worktrees/bad@entry",
                         main / ".git/worktrees/a..b"):
            location.parent.mkdir(exist_ok=True)
            admin.rename(location)
            (linked / ".git").write_text("gitdir: " + str(location))
            def read(path, *args, **kwargs):
                self.assertFalse(str(path).startswith(str(location) + "/"),
                                 "invalid admin must be refused before reading it")
                return original_read(path, *args, **kwargs)
            with patch.object(self.probe, "_wt_read", side_effect=read):
                self.assertEqual(self.discover([linked]), ({"repos": []}, {}))
                self.assertEqual(len(self.discover([main])[0]["repos"][0]["worktrees"]), 1)
            location.rename(admin)

    def test_roots_exclude_linked_markers_and_keep_later_real_clones(self):
        main = self.repo()
        clone = self.repo("clones/lane-x")
        linked, admin = self.linked(main, "lane-linked")
        moved = self.temp / "clones/linked"
        linked.rename(moved)
        (admin / "gitdir").write_text(str(moved / ".git"))
        config = self.home / "worktree-roots"
        config.write_text(str(self.temp / "clones"))
        config.chmod(0o600)
        data, links = self.discover(home=self.home)
        self.assertEqual(links, {})
        self.assertEqual([w["id"] for r in data["repos"] for w in r["worktrees"]], [identity(clone)])

    def test_file_growth_after_read_is_refused(self):
        main = self.repo()
        head = main / ".git/HEAD"
        original_read = os.read
        def growing(descriptor, size):
            self.assertLessEqual(size, 4096)
            content = original_read(descriptor, size)
            with head.open("wb") as stream:
                stream.write(b"x" * 4097)
            return content
        with patch.object(os, "read", side_effect=growing):
            with self.assertRaises(ValueError):
                self.probe._wt_read(str(head))

    def test_duplicate_missing_backlinks_emit_one_id(self):
        main = self.repo()
        missing, admin = self.linked(main, "lane-gone", True)
        _, other = self.linked(main, "lane-other", True)
        (other / "gitdir").write_text(str(missing / ".git"))
        data, _ = self.discover([main])
        self.assertEqual([w["id"] for w in data["repos"][0]["worktrees"]],
                         [identity(main), identity(missing)])

    def test_exact_file_name_branch_and_roots_boundaries(self):
        minimum = self.repo("a", "ref: refs/heads/b")
        self.assertEqual(self.discover([minimum])[1], {101: identity(minimum)})
        main = self.repo("a" * 64, "ref: refs/heads/" + "b" * 120)
        self.assertEqual(self.discover([main])[1], {101: identity(main)})
        head = main / ".git/HEAD"
        for size in (4096, 4097):
            head.write_text("x" * size)
            if size == 4096:
                self.assertEqual(self.probe._wt_read(str(head))[0], "x" * size)
            else:
                with self.assertRaises(ValueError):
                    self.probe._wt_read(str(head))
        roots = []
        for index in range(9):
            self.repo("clones-%d/lane-x" % index)
            roots.append(str(self.temp / ("clones-%d" % index)))
        config = self.home / "worktree-roots"
        for amount, expected in ((8, 8), (9, 0)):
            config.write_text("\n".join(roots[:amount]))
            config.chmod(0o600)
            self.assertEqual(len(self.discover(home=self.home)[0]["repos"]), expected)

    def test_empty_branch_41_hex_empty_names_and_invalid_pointer_prefix_are_refused(self):
        main = self.repo()
        for content in ("ref: refs/heads/", "a" * 41):
            (main / ".git/HEAD").write_text(content)
            self.assertEqual(self.discover([main]), ({"repos": []}, {}))
        self.assertFalse(self.probe._wt_name(""))
        (main / ".git/HEAD").write_text("ref: refs/heads/main")
        linked, admin = self.linked(main)
        (linked / ".git").write_text("notgit: " + str(admin))
        self.assertEqual(self.discover([linked]), ({"repos": []}, {}))

    def test_location_helpers_refuse_relative_directories_and_control_bytes(self):
        with patch.object(os, "open", side_effect=AssertionError("relative directory must not open")):
            with self.assertRaises(ValueError):
                self.probe._wt_dir(str(self.temp).lstrip("/"))
        for suffix in ("/.", "/.."):
            with self.subTest(suffix=suffix), self.assertRaises(ValueError):
                self.probe._wt_dir(str(self.temp) + suffix)
        for location in ("", "a\x00b", "a\x1fb", "a\x7fb"):
            with self.subTest(location=repr(location)), self.assertRaises(ValueError):
                self.probe._wt_path(location, str(self.temp))
        self.assertEqual(self.probe._wt_path("a b", str(self.temp)), str(self.temp / "a b"))
        self.assertEqual(self.probe._wt_path("a\u0080b", str(self.temp)), str(self.temp / "a\u0080b"))

    def test_bad_cwd_types_and_relative_paths_do_not_disrupt_valid_agents(self):
        main = self.repo()
        data, links = self.probe.discover_worktrees({101: None, 102: 1,
            103: str(main).lstrip("/"), 104: str(main)})
        self.assertEqual(links, {104: identity(main)})
        self.assertEqual(len(data["repos"]), 1)

    def test_worktree_cap_never_leaves_dangling_agent_links(self):
        main = self.repo()
        paths = [self.linked(main, "lane-%03d" % i)[0] for i in range(200)]
        data, links = self.discover(paths[-1:] + [main] + paths[:1])
        ids = {w["id"] for r in data["repos"] for w in r["worktrees"]}
        self.assertEqual(len(ids), 200)
        self.assertEqual(links, {102: identity(main), 103: identity(paths[0])})
        self.assertTrue(set(links.values()) <= ids)

    def test_last_worktree_slot_can_belong_to_a_second_repo(self):
        main = self.repo()
        for index in range(198):
            self.linked(main, "lane-%03d" % index, True)
        last = self.repo("last")
        data, links = self.discover([main, last])
        self.assertEqual(sum(len(r["worktrees"]) for r in data["repos"]), 200)
        self.assertEqual(links, {101: identity(main), 102: identity(last)})

    def test_failed_enumeration_keeps_one_consistent_inventory_per_repo(self):
        main = self.repo()
        linked, _ = self.linked(main)
        original = self.probe._wt_children
        failures = [True]
        def children(path):
            if failures:
                failures.pop()
                raise OSError("invented enumeration failure")
            return original(path)
        with patch.object(self.probe, "_wt_children", side_effect=children):
            data, links = self.discover([main, linked])
        self.assertEqual(links, {101: identity(main)})
        self.assertEqual([w["id"] for r in data["repos"] for w in r["worktrees"]], [identity(main)])

    def test_hostile_heads_and_folder_names_are_skipped_not_repaired(self):
        main = self.repo()
        for head in ("ref: refs/heads/a@example.test", "ref: refs/heads//private/name",
                     "ref: refs/heads/../name", "ref: refs/heads/a..b", "ref: refs/heads/a\x00b",
                     "ref: refs/heads/a\nb", "ref: refs/heads/a\tb", "ref: refs/heads/" + "a" * 121,
                     "x" * 4097, "not-a-head", "a" * 39):
            (main / ".git/HEAD").write_text(head)
            self.assertEqual(self.discover([main]), ({"repos": []}, {}))
        for name in ("a@example.test", "..private", "a\x01b", "a" * 65, "a\\b"):
            bad = self.repo(name)
            self.assertEqual(self.discover([bad]), ({"repos": []}, {}))

    def test_git_symlinks_external_gitdir_fifo_and_permissions_are_skipped(self):
        main = self.repo()
        other = self.temp / "other"
        other.mkdir()
        (other / ".git").symlink_to(main / ".git", target_is_directory=True)
        self.assertEqual(self.discover([other]), ({"repos": []}, {}))
        (other / ".git").unlink()
        outside = self.temp / "outside"
        outside.mkdir()
        (outside / "HEAD").write_text("ref: refs/heads/private-sentinel\n")
        (other / ".git").write_text("gitdir: " + str(outside))
        self.assertEqual(self.discover([other]), ({"repos": []}, {}))
        (main / ".git/HEAD").unlink()
        os.mkfifo(str(main / ".git/HEAD"), 0o600)
        self.assertEqual(self.discover([main]), ({"repos": []}, {}))
        (main / ".git/HEAD").unlink()
        (main / ".git/HEAD").symlink_to(outside / "HEAD")
        self.assertEqual(self.discover([main]), ({"repos": []}, {}))
        (main / ".git").chmod(0)
        self.addCleanup((main / ".git").chmod, 0o700)
        self.assertEqual(self.discover([main]), ({"repos": []}, {}))

    def test_linked_metadata_cannot_escape_or_spoof_backlinks(self):
        main = self.repo()
        linked, admin = self.linked(main)
        for filename, content in (("commondir", "/outside"), ("gitdir", "/outside/.git")):
            path = admin / filename
            before = path.read_text()
            path.write_text(content)
            data, links = self.discover([linked])
            self.assertEqual(links, {})
            self.assertEqual(data, {"repos": []})
            path.write_text(before)
        (admin / "HEAD").unlink()
        (admin / "HEAD").symlink_to(admin / "HEAD")
        self.assertEqual(self.discover([linked]), ({"repos": []}, {}))

    def test_only_allowlisted_regular_files_are_read(self):
        main = self.repo()
        linked, admin = self.linked(main)
        allowed = {str(p) for p in (main / ".git/HEAD", linked / ".git",
                   admin / "HEAD", admin / "gitdir", admin / "commondir",
                   main / '.git/refs/heads/p4/demo', main / '.git/refs/heads/p4/linked',
                   main / '.git/refs/heads/main', main / '.git/refs/heads/master', main / '.git/packed-refs')}
        original, directories = os.open, {}
        def opened(path, flags, *args, **kwargs):
            absolute = (str(path) if os.path.isabs(path) else
                        os.path.join(directories[kwargs["dir_fd"]], str(path)))
            if not flags & os.O_DIRECTORY:
                self.assertIn(absolute, allowed)
            descriptor = original(path, flags, *args, **kwargs)
            if flags & os.O_DIRECTORY:
                directories[descriptor] = absolute
            return descriptor
        with patch.object(os, "open", side_effect=opened):
            self.assertEqual(self.discover([linked])[1], {101: identity(linked)})

    def test_oversized_and_nonregular_files_are_rejected_before_reading(self):
        main = self.repo()
        head = main / ".git/HEAD"
        head.write_text("x" * 4097)
        with patch.object(os, "read", side_effect=AssertionError("oversized file must not be read")):
            with self.assertRaises(ValueError):
                self.probe._wt_read(str(head))
        head.unlink()
        os.mkfifo(str(head), 0o600)
        with self.assertRaises(ValueError):
            self.probe._wt_read(str(head))

    def test_linked_admin_directory_symlink_and_external_layout_are_refused(self):
        main = self.repo()
        linked, admin = self.linked(main)
        moved = main / ".git/elsewhere"
        admin.rename(moved)
        admin.symlink_to(moved, target_is_directory=True)
        self.assertEqual(self.discover([linked]), ({"repos": []}, {}))
        admin.unlink()
        moved.rename(admin)
        external = self.temp / "external"
        external_admin = external / "worktrees/entry"
        external_admin.mkdir(parents=True)
        (external / "HEAD").write_text("ref: refs/heads/main\n")
        (external_admin / "HEAD").write_text("ref: refs/heads/p4/demo\n")
        (external_admin / "commondir").write_text("../..\n")
        (external_admin / "gitdir").write_text(str(linked / ".git") + "\n")
        (linked / ".git").write_text("gitdir: " + str(external_admin) + "\n")
        self.assertEqual(self.discover([linked]), ({"repos": []}, {}))

    def test_caps_stop_metadata_reads_and_keep_links_to_already_known_worktrees(self):
        paths = [self.repo("repo-%02d" % i) for i in range(41)]
        original = self.probe._wt_read
        heads = set()
        def read(path, *args, **kwargs):
            if os.path.basename(path) == "HEAD":
                heads.add(path)
            return original(path, *args, **kwargs)
        with patch.object(self.probe, "_wt_read", side_effect=read):
            data, links = self.discover(paths + paths[:1])
        self.assertEqual(len(heads), 40)
        self.assertEqual(len(links), 41)
        self.assertEqual(links[142], identity(paths[0]))
        for index in range(205):
            self.linked(paths[0], "lane-%03d" % index, True)
        heads.clear()
        with patch.object(self.probe, "_wt_read", side_effect=read):
            data, links = self.discover(paths[:2])
        self.assertEqual(len(heads), 200)

    def test_machine_caps_repos_and_total_worktrees(self):
        paths = [self.repo("repo-%02d" % i) for i in range(41)]
        data, links = self.discover(paths)
        self.assertEqual(len(data["repos"]), 40)
        self.assertEqual(len(links), 40)
        main = paths[0]
        for i in range(205):
            self.linked(main, "lane-%03d" % i, True)
        data, _ = self.discover(paths[:2])
        self.assertEqual(sum(len(repo["worktrees"]) for repo in data["repos"]), 200)


class RefTests(unittest.TestCase):
    setUp = DiscoveryTests.setUp
    repo = DiscoveryTests.repo
    linked = DiscoveryTests.linked
    discover = DiscoveryTests.discover

    def ref(self, repo, name, text):
        path = repo / '.git' / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def reading(self, repo):
        value = self.discover([repo])[0]['repos'][0]
        self.assertIn('main_head', value)
        self.assertIn('head', value['worktrees'][0])
        return value['main_head'], value['worktrees'][0]['head']

    def test_loose_branch_and_main_heads_are_reported_without_git(self):
        repo = self.repo()
        self.ref(repo, 'refs/heads/p4/demo', 'a' * 40 + '\n')
        self.ref(repo, 'refs/heads/main', 'b' * 40 + '\n')
        self.assertEqual(self.reading(repo), ('bbbbbbb', 'aaaaaaa'))

    def test_packed_refs_loose_precedence_and_master_fallback(self):
        repo = self.repo()
        self.ref(repo, 'packed-refs', '# pack-refs with: peeled\n' + 'a' * 40
                 + ' refs/heads/p4/demo\n' + 'c' * 40 + ' refs/heads/master\n'
                 + 'd' * 40 + ' refs/heads/main\n')
        self.assertEqual(self.reading(repo), ('ddddddd', 'aaaaaaa'))
        self.ref(repo, 'refs/heads/p4/demo', 'b' * 40 + '\n')
        self.ref(repo, 'refs/heads/main', 'e' * 40 + '\n')
        self.assertEqual(self.reading(repo), ('eeeeeee', 'bbbbbbb'))
        (repo / '.git/refs/heads/main').unlink()
        self.ref(repo, 'packed-refs', 'c' * 40 + ' refs/heads/master\n')
        self.assertEqual(self.reading(repo), ('ccccccc', 'bbbbbbb'))
        (repo / '.git/packed-refs').unlink()
        self.assertEqual(self.reading(repo), (None, 'bbbbbbb'))

    def test_detached_and_linked_use_the_common_git_directory(self):
        repo = self.repo(head='A' * 40 + '\n')
        linked, admin = self.linked(repo)
        self.ref(repo, 'refs/heads/main', 'b' * 40 + '\n')
        self.ref(repo, 'refs/heads/p4/linked', 'c' * 40 + '\n')
        (admin / 'refs/heads').mkdir(parents=True)
        (admin / 'refs/heads/p4').mkdir()
        (admin / 'refs/heads/p4/linked').write_text('d' * 40 + '\n')
        value = self.discover([linked])[0]['repos'][0]
        self.assertIn('main_head', value)
        self.assertEqual(value['main_head'], 'bbbbbbb')
        self.assertEqual([(w['head'], w['detached']) for w in value['worktrees']],
                         [('aaaaaaa', 'aaaaaaa'), ('ccccccc', None)])

    def test_bad_loose_refs_are_null_and_never_followed(self):
        repo = self.repo()
        for bad in ('a' * 39, 'a' * 41, 'g' * 40, 'A' * 40, 'a' * 40 + '\n\n',
                    'a' * 40 + '\x00', 'a' * 40 + ' ', 'ref: refs/heads/other', 'a' * 4097):
            with self.subTest(size=len(bad)):
                self.ref(repo, 'refs/heads/p4/demo', bad)
                self.ref(repo, 'refs/heads/main', bad)
                self.assertEqual(self.reading(repo), (None, None))
        target = self.ref(repo, 'not-a-ref', 'b' * 40 + '\n')
        for name in ('refs/heads/p4/demo', 'refs/heads/main'):
            path = repo / '.git' / name
            path.unlink()
            path.symlink_to(target)
        original = os.read
        def read(descriptor, count):
            self.assertNotEqual(os.fstat(descriptor).st_ino, target.stat().st_ino)
            return original(descriptor, count)
        with patch.object(os, 'read', side_effect=read):
            self.assertEqual(self.reading(repo), (None, None))

    def test_packed_refs_bad_hash_exact_ref_and_size_rules(self):
        repo = self.repo()
        for packed in ('a' * 40 + ' refs/heads/p4/demo-extra\n',
                       'g' * 40 + ' refs/heads/p4/demo\n',
                       'a' * 40 + ' refs/heads/p4/demo\x00\n',
                       'a' * 40 + ' refs/heads/p4/demo extra\n',
                       'a' * 40 + ' refs/heads/p4/demo\n' + '#' * (256 * 1024)):
            with self.subTest(size=len(packed)):
                self.ref(repo, 'packed-refs', packed)
                self.assertEqual(self.reading(repo), (None, None))
        packed = repo / '.git/packed-refs'
        packed.unlink()
        target = self.ref(repo, 'not-a-ref', 'a' * 40 + ' refs/heads/p4/demo\n')
        packed.symlink_to(target)
        self.assertEqual(self.reading(repo), (None, None))

    def test_ref_parent_symlinks_nonregular_files_and_bad_loose_do_not_fall_back(self):
        repo = self.repo()
        self.ref(repo, 'packed-refs', 'b' * 40 + ' refs/heads/p4/demo\n')
        loose = self.ref(repo, 'refs/heads/p4/demo', 'bad')
        self.assertEqual(self.reading(repo), (None, None), 'unsafe loose ref is not a missing ref')
        loose.unlink()
        os.mkfifo(str(loose), 0o600)
        self.assertEqual(self.reading(repo), (None, None))
        loose.unlink()
        target = self.temp / 'ref-folder'
        target.mkdir()
        (target / 'demo').write_text('a' * 40 + '\n')
        loose.parent.rmdir()
        loose.parent.symlink_to(target, target_is_directory=True)
        self.assertEqual(self.reading(repo), (None, None))

    def test_packed_duplicate_and_nonhex_main_are_refused_but_master_can_supply_main_head(self):
        repo = self.repo()
        for value in ('a'*40 + ' refs/heads/p4/demo\n' + 'a'*40 + ' refs/heads/p4/demo\n',
                      'A'*40 + ' refs/heads/p4/demo\n'):
            self.ref(repo, 'packed-refs', value)
            self.assertEqual(self.reading(repo), (None, None))
        self.ref(repo, 'refs/heads/main', 'invalid')
        self.ref(repo, 'refs/heads/master', 'c'*40 + '\n')
        self.assertEqual(self.reading(repo), ('ccccccc', None))

    def test_large_packed_refs_up_to_exact_256_kib_are_read_once_and_keep_matching_rules(self):
        repo = self.repo()
        entries = ('a'*40 + ' refs/heads/p4/demo\n' + 'b'*40 + ' refs/heads/main\n')
        for size in (4097, 256 * 1024):
            with self.subTest(size=size):
                path = self.ref(repo, 'packed-refs', '#' * (size-len(entries)-1) + '\n' + entries)
                original = os.read
                reads = []
                def read(descriptor, count):
                    if os.fstat(descriptor).st_ino == path.stat().st_ino:
                        reads.append(count)
                        self.assertLessEqual(count, 256 * 1024)
                    return original(descriptor, count)
                with patch.object(os, 'read', side_effect=read):
                    self.assertEqual(self.probe._wt_ref(str(repo / '.git'), 'p4/demo'), 'aaaaaaa')
                self.assertEqual(len(reads), 1)
                self.assertEqual(self.reading(repo), ('bbbbbbb', 'aaaaaaa'))

    def test_packed_refs_over_256_kib_are_rejected_before_read(self):
        repo = self.repo()
        path = self.ref(repo, 'packed-refs', 'a'*40 + ' refs/heads/p4/demo\n')
        path.write_text(path.read_text() + '#' * (256*1024 + 1 - path.stat().st_size))
        with patch.object(os, 'read', side_effect=AssertionError('oversized ref must not be read')):
            self.assertIsNone(self.probe._wt_ref(str(repo / '.git'), 'p4/demo'))

    def test_packed_refs_growth_over_limit_is_refused(self):
        repo = self.repo()
        path = self.ref(repo, 'packed-refs', 'a'*40 + ' refs/heads/p4/demo\n')
        original = os.read
        def growing(descriptor, count):
            content = original(descriptor, count)
            path.write_text('x' * (256*1024+1))
            return content
        with patch.object(os, 'read', side_effect=growing):
            self.assertIsNone(self.probe._wt_ref(str(repo / '.git'), 'p4/demo'))


class ProcessLinkTests(unittest.TestCase):
    def test_groups_link_only_one_unambiguous_worktree_without_changing_grouping(self):
        probe = load_probe()
        table = {101: dict(ppid=1, tool="codex", up=1, cpu=0.0, rss=1),
                 202: dict(ppid=1, tool="codex", up=1, cpu=0.0, rss=1)}
        for links, expected in (({101: "a" * 12, 202: "a" * 12}, "a" * 12),
                                ({101: "a" * 12, 202: "b" * 12}, None), ({}, None),
                                ({101: "a" * 12}, None)):
            with ExitStack() as stack:
                for name, value in (("process_table", table), ("cwd_names", {101: "/invented/lab", 202: "/invented/lab"}),
                                    ("tmux_panes", {}), ("claude_register", {}), ("open_files", {})):
                    stack.enter_context(patch.object(probe, name, return_value=value))
                stack.enter_context(patch.object(probe, "activity", return_value=(None, None)))
                discover = stack.enter_context(patch.object(probe, "discover_worktrees",
                                                             return_value=({"repos": []}, links)))
                groups = probe.processes(False)
            self.assertEqual(len(groups), 1)
            self.assertIn("wt", groups[0])
            self.assertEqual(groups[0]["wt"], expected)
            discover.assert_called_once_with({101: "/invented/lab", 202: "/invented/lab"})
