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
                             branch=branch, detached=None, missing=absent, head_mtime=head.stat().st_mtime))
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
        self.assertEqual(self.discover([clone], self.home)[0], data)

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
                   admin / "HEAD", admin / "gitdir", admin / "commondir")}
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
