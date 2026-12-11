"""BC3 discovery with git facts: invented repositories only."""
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from tests.test_git_facts import FactsCase, Repo
from tests.test_probe_worktrees import identity


class DiscoveryFactsCase(FactsCase):
    def setUp(self):
        super().setUp()
        self.repo = Repo(self.temp / "lab")
        self.repo.commit("a.txt")

    def linked(self, name="lane-x", branch="mn/x"):
        path = self.temp / name
        self.repo.git("worktree", "add", "-q", "-b", branch, str(path), "main")
        copy = Repo.__new__(Repo)
        copy.path = path
        return copy

    def discover(self, cwds=(), helpers=(), home=None):
        agents = dict(enumerate(map(str, cwds), 101))
        others = dict(enumerate(map(str, helpers), 201))
        data, self.links = self.probe.discover_worktrees(agents, home, facts=self.facts, helpers=others)
        while self.facts.step():
            pass
        return data

    def trees(self, data):
        return {tree["name"]: tree for repo in data["repos"] for tree in repo["worktrees"]}


class FieldTests(DiscoveryFactsCase):
    def test_new_fields_are_null_until_git_has_answered(self):
        lane = self.linked()
        head = lane.commit("x.txt")
        first = self.discover([lane.path])
        self.assertEqual((first["repos"][0]["project"], first["repos"][0]["main_codes"]), (None, None))
        self.assertEqual({(tree["code"], tree["work"], tree["active"]) for tree in self.trees(first).values()},
                         {(None, None, False)})
        second = self.discover([lane.path])
        repo = second["repos"][0]
        self.assertEqual(repo["project"], self.repo.head("main")[:12])
        self.assertEqual(repo["main_codes"], [self.trees(second)["lab"]["code"]])
        self.assertEqual((self.trees(second)["lab"]["work"], self.trees(second)["lane-x"]["work"]), ("new", "ahead"))
        self.assertEqual(self.trees(second)["lane-x"]["head"], head[:7])
        self.assertNotIn(str(self.temp), json.dumps(second))

    def test_without_facts_the_report_is_as_before(self):
        data, links = self.probe.discover_worktrees({101: str(self.repo.path)})
        self.assertEqual(set(data["repos"][0]), {"repo", "worktrees", "main_head"})
        self.assertEqual(set(data["repos"][0]["worktrees"][0]),
                         {"id", "name", "kind", "branch", "detached", "missing", "head_mtime", "head"})

    def test_a_detached_copy_is_known_by_its_own_head(self):
        lane = self.linked()
        head = lane.commit("x.txt")
        path = self.temp / "check"
        self.repo.git("worktree", "add", "-q", "--detach", str(path), head)
        self.discover([path])
        trees = self.trees(self.discover([path]))
        self.assertEqual(trees["check"]["code"], trees["lane-x"]["code"])
        self.assertIsNotNone(trees["check"]["code"])

    def test_a_worktree_in_the_middle_of_a_rebase_is_not_a_copy_of_anything(self):
        lane = self.linked()
        head = lane.commit("x.txt")
        lane.git("switch", "-q", "--detach", head)
        for name in ("rebase-merge", "rebase-apply"):
            folder = self.repo.path / ".git/worktrees/lane-x" / name
            folder.mkdir()
            self.discover([lane.path])
            self.assertIsNone(self.trees(self.discover([lane.path]))["lane-x"]["code"], name)
            folder.rmdir()
        self.discover([lane.path])
        self.assertIsNotNone(self.trees(self.discover([lane.path]))["lane-x"]["code"])

    def test_very_many_packed_branches_do_not_hide_a_loose_trunk(self):
        packed = self.repo.path / ".git/packed-refs"
        packed.write_text("# pack-refs with: peeled fully-peeled sorted \n" + "".join(
            "%s refs/tags/t%05d\n" % (self.repo.head(), n) for n in range(5000)))
        self.discover([self.repo.path])
        self.assertEqual(len(self.discover([self.repo.path])["repos"][0]["main_codes"]), 1)

    def test_unreadable_packed_branches_keep_the_last_answer(self):
        self.discover([self.repo.path])
        before = self.discover([self.repo.path])["repos"][0]["main_codes"]
        self.repo.git("pack-refs", "--all")
        packed = self.repo.path / ".git/packed-refs"
        packed.write_text(packed.read_text() + "#" * (256 * 1024))
        self.assertEqual(self.discover([self.repo.path])["repos"][0]["main_codes"], before)
        self.assertEqual(self.discover([self.repo.path])["repos"][0]["main_codes"], before)

    def test_packed_branches_and_a_remote_trunk_are_read(self):
        lane = self.linked()
        lane.commit("x.txt")
        self.repo.git("update-ref", "refs/remotes/origin/main", lane.head())
        self.repo.git("pack-refs", "--all")
        self.discover([self.repo.path])
        data = self.discover([self.repo.path])
        self.assertIn(self.trees(data)["lane-x"]["code"], data["repos"][0]["main_codes"])
        self.assertEqual(self.trees(data)["lane-x"]["work"], "new")

    def test_trunk_names_in_order(self):
        tips = {}
        for name in ("main", "master", "trunk", "develop"):
            tips["refs/heads/" + name] = self.repo.commit(name + ".txt")
        self.repo.git("update-ref", "refs/remotes/origin/develop", self.repo.commit("o.txt"))
        tips["refs/remotes/origin/develop"] = self.repo.head()
        for ref, tip in tips.items():
            if ref != "refs/heads/main":
                self.repo.git("update-ref", ref, tip)
        self.repo.git("reset", "-q", "--hard", tips["refs/heads/main"])
        self.assertEqual(self.probe._wt_trunk(self.repo.common), list(tips.values()))

    def test_trunk_codes_stop_at_400_for_the_whole_report(self):
        with patch.object(self.facts, "lookup", side_effect=lambda common, heads, trunk: (
                "a" * 12, ["%010x" % n for n in range(64)], {})):
            repos = [Repo(self.temp / ("r%d" % n)) for n in range(8)]
            for repo in repos:
                repo.commit("a.txt")
            data = self.discover([repo.path for repo in repos])
        self.assertEqual([len(repo["main_codes"] or ()) for repo in data["repos"]], [64] * 6 + [0, 0])
        self.assertIsNone(data["repos"][7]["main_codes"])

    def test_an_oversized_report_drops_trunk_codes_then_the_new_fields(self):
        for limit, codes, fields in ((100000, 64, True), (1500, None, True), (500, None, False)):
            with self.subTest(limit=limit), patch.object(self.probe, "WT_REPORT_BYTES", limit), \
                    patch.object(self.facts, "lookup", side_effect=lambda common, heads, trunk: (
                        "a" * 12, ["%010x" % n for n in range(64)], {})):
                for n in range(4):
                    if not (self.temp / ("l%d" % n)).exists():
                        self.linked("l%d" % n, "mn/l%d" % n)
                repo = self.discover([self.repo.path])["repos"][0]
                self.assertEqual("project" in repo, fields)
                self.assertEqual(all("work" in tree for tree in repo["worktrees"]), fields)
                if fields:
                    self.assertEqual(repo["main_codes"] and len(repo["main_codes"]), codes)


class ActiveTests(DiscoveryFactsCase):
    def active(self, cwds=(), helpers=()):
        return {name for name, tree in self.trees(self.discover(cwds, helpers)).items() if tree["active"]}

    def test_active_needs_thirty_seconds_and_lasts_ten_minutes(self):
        lane = self.linked()
        self.assertEqual(self.active([lane.path]), set())
        self.now += 29.9
        self.assertEqual(self.active([lane.path]), set())
        self.now += 0.1
        self.assertEqual(self.active([lane.path]), {"lane-x"})
        self.now += 600
        self.assertEqual(self.active([self.repo.path]), {"lane-x"})
        self.now += 0.1
        self.assertEqual(self.active([self.repo.path]), set())
        self.assertEqual(self.active([lane.path]), set(), "a return starts the thirty seconds again")
        self.now += 30
        self.assertEqual(self.active([lane.path]), {"lane-x"})

    def test_two_glances_far_apart_are_not_thirty_seconds(self):
        lane = self.linked()
        self.active([lane.path])
        self.now += 60.1
        self.assertEqual(self.active([lane.path]), set())
        self.now += 60
        self.assertEqual(self.active([lane.path]), {"lane-x"}, "a gap of a minute still counts as staying")

    def test_a_helper_marks_a_known_worktree_active_and_is_not_a_link(self):
        lane = self.linked()
        (lane.path / "sub").mkdir()
        self.active([self.repo.path], [lane.path / "sub"])
        self.now += 30
        self.assertEqual(self.active([self.repo.path], [lane.path / "sub"]), {"lab", "lane-x"})
        self.assertEqual(self.links, {101: identity(self.repo.path)})

    def test_a_helper_never_brings_in_a_project(self):
        other = Repo(self.temp / "other")
        other.commit("z.txt")
        self.discover([self.repo.path], [other.path])
        self.assertEqual(set(self.trees(self.discover([self.repo.path], [other.path]))), {"lab"})

    def test_a_helper_in_a_nested_unknown_project_does_not_count_for_the_outer_one(self):
        inner = Repo(self.repo.path / "inner")
        inner.commit("z.txt")
        for _ in range(2):
            self.discover([], [inner.path])
            self.now += 30
        lane = self.linked()
        self.discover([lane.path], [inner.path])
        self.now += 30
        self.assertEqual(self.active([lane.path], [inner.path]), {"lane-x"})

    def test_odd_helper_folders_are_ignored(self):
        self.discover([self.repo.path], ["relative", "/nowhere-invented", "/"])
        self.discover([self.repo.path], [self.temp])


class RememberedTests(DiscoveryFactsCase):
    def test_a_project_stays_for_a_day_after_its_agent_leaves(self):
        lane = self.linked()
        self.discover([lane.path])
        self.now += 86400
        data = self.discover()
        self.assertEqual(set(self.trees(data)), {"lab", "lane-x"})
        self.assertEqual(self.links, {})
        self.now += 0.1
        self.assertEqual(self.discover(), {"repos": []})

    def test_being_remembered_does_not_extend_the_day(self):
        self.discover([self.repo.path])
        for _ in range(3):
            self.now += 40000
            data = self.discover()
        self.assertEqual(data, {"repos": []})

    def test_a_removed_project_is_dropped_quietly(self):
        self.discover([self.repo.path])
        self.repo.path.rename(self.temp / "gone")
        self.assertEqual(self.discover(), {"repos": []})

    def test_projects_with_an_agent_come_before_remembered_ones(self):
        self.discover([self.repo.path])
        repos = [Repo(self.temp / ("r%02d" % n)) for n in range(40)]
        for repo in repos:
            (repo.path / ".git/refs/heads/main").write_text(self.repo.head() + "\n")
        names = {repo["repo"] for repo in self.discover([repo.path for repo in repos])["repos"]}
        self.assertEqual(names, {"r%02d" % n for n in range(40)})

    def test_configured_clones_are_found_again_by_their_folder_not_remembered_as_main(self):
        clones = self.temp / "clones"
        clone = Repo(clones / "lane-x")
        clone.commit("a.txt")
        home = self.temp / "home"
        home.mkdir()
        (home / "worktree-roots").write_text(str(clones) + "\n")
        (home / "worktree-roots").chmod(0o600)
        self.discover([clone.path], home=home)
        data = self.discover(home=home)
        self.assertEqual([tree["kind"] for tree in self.trees(data).values()], ["clone"])

    def test_remembered_paths_are_never_in_the_report(self):
        self.discover([self.repo.path])
        self.assertNotIn(str(self.temp), json.dumps(self.discover()))


class HelperProcessTests(unittest.TestCase):
    def test_only_processes_an_agent_started_are_helpers(self):
        from tests.test_probe_worktrees import load_probe
        probe = load_probe()
        row = lambda ppid, tool: dict(ppid=ppid, tool=tool, up=1, cpu=0.0, rss=1)
        table = {101: row(1, "codex"), 102: row(101, "sh"), 103: row(102, "python3"), 104: row(101, "claude"),
                 105: row(1, "vim"), 106: row(105, "sh")}
        asked, seen = [], []
        def cwd_names(pids, darwin):
            asked.append(sorted(pids))
            return {pid: "/invented/%d" % pid for pid in pids}
        helpers = {}
        def worktrees(cwds):
            seen.append((cwds, dict(helpers)))
            return {}
        with patch.multiple(probe, process_table=lambda darwin: table, cwd_names=cwd_names, tmux_panes=dict,
                            claude_register=dict, open_files=lambda pids, darwin: {},
                            activity=lambda *args: (None, None)):
            probe.processes(False, worktrees=worktrees, helpers=helpers)
        self.assertEqual(asked, [[101, 104], [102, 103]])
        self.assertEqual(seen, [({101: "/invented/101", 104: "/invented/104"},
                                 {102: "/invented/102", 103: "/invented/103"})])

    def test_at_most_400_helpers_are_looked_at(self):
        from tests.test_probe_worktrees import load_probe
        probe = load_probe()
        table = {101: dict(ppid=1, tool="codex", up=1, cpu=0.0, rss=1)}
        table.update({pid: dict(ppid=101, tool="sh", up=1, cpu=0.0, rss=1) for pid in range(1000, 1500)})
        asked = []
        def cwd_names(pids, darwin):
            asked.append(len(pids))
            return {}
        with patch.multiple(probe, process_table=lambda darwin: table, cwd_names=cwd_names, tmux_panes=dict,
                            claude_register=dict, open_files=lambda pids, darwin: {},
                            activity=lambda *args: (None, None)):
            probe.processes(False, worktrees=lambda cwds: {}, helpers={})
        self.assertEqual(asked, [1, 400])


if __name__ == "__main__":
    unittest.main()
