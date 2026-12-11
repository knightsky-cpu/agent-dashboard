"""BC3 git facts: real throwaway repositories with invented content only."""
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

from tests.test_probe_worktrees import load_probe, identity

ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": "/nonexistent", "GIT_CONFIG_NOSYSTEM": "1",
       "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_AUTHOR_NAME": "lane", "GIT_AUTHOR_EMAIL": "lane@example.test",
       "GIT_COMMITTER_NAME": "lane", "GIT_COMMITTER_EMAIL": "lane@example.test"}


class Repo:
    """A tiny invented project. Commit times advance so ids are repeatable."""
    tick = 1700000000

    def __init__(self, path, branch="main"):
        self.path = Path(path)
        self.path.mkdir(parents=True, exist_ok=True)
        self.git("init", "-q", "-b", branch)

    def git(self, *args, **kwargs):
        Repo.tick += 60
        env = dict(ENV, GIT_AUTHOR_DATE="%d +0000" % Repo.tick, GIT_COMMITTER_DATE="%d +0000" % Repo.tick)
        done = subprocess.run(["/usr/bin/git", "-C", str(self.path), "-c", "protocol.file.allow=always", *args],
                              env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20, **kwargs)
        if done.returncode:
            raise AssertionError(done.stderr.decode())
        return done.stdout.decode().strip()

    def commit(self, name, text="x\n"):
        target = self.path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(text if isinstance(text, bytes) else text.encode())
        self.git("add", name)
        self.git("commit", "-q", "-m", "invented " + name)
        return self.head()

    def head(self, ref="HEAD"):
        return self.git("rev-parse", ref)

    @property
    def common(self):
        return str(self.path / ".git")


class FactsCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.temp = Path(folder.name).resolve()
        self.probe = load_probe()
        self.now = 1000.0
        self.today = Repo.tick + 60.0
        self.facts = self.probe.GitFacts(clock=lambda: self.now, wall=lambda: self.today, thread=False)

    def ask(self, repo, heads=(), trunk=None):
        trunk = [repo.head("main")] if trunk is None else trunk
        self.facts.lookup(repo.common, list(heads), trunk)
        self.facts.step()
        project, main_codes, answers = self.facts.lookup(repo.common, list(heads), trunk)
        self.standing = {head: work for head, (code, work) in answers.items()}
        return project, main_codes, {head: code for head, (code, work) in answers.items()}


class CodeTests(FactsCase):
    def test_unknown_until_the_worker_has_run_then_known(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        self.assertEqual(self.facts.lookup(repo.common, [head], [head]), (None, None, {}))
        self.facts.step()
        project, main_codes, answers = self.facts.lookup(repo.common, [head], [head])
        self.assertEqual(project, head[:12])
        self.assertRegex(answers[head][0], r"\A[0-9a-f]{10}\Z")
        self.assertEqual(main_codes, [answers[head][0]])

    def test_a_rebased_commit_keeps_its_code_and_a_different_change_does_not(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.git("switch", "-q", "-c", "mn/x")
        original = repo.commit("x.txt", "one\n")
        repo.git("switch", "-q", "main")
        other = repo.commit("b.txt")
        repo.git("switch", "-q", "mn/x")
        repo.git("rebase", "-q", "main")
        rebased = repo.head()
        self.assertNotEqual(original, rebased)
        codes = self.ask(repo, [original, rebased, other])[2]
        self.assertEqual(codes[original], codes[rebased])
        self.assertNotEqual(codes[original], codes[other])

    def test_a_neighbouring_change_does_not_alter_the_code(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt", "".join("line %d\n" % i for i in range(9)))
        repo.git("switch", "-q", "-c", "mn/x")
        original = repo.commit("a.txt", "".join("line %d\n" % i for i in range(9)).replace("line 4", "mine"))
        repo.git("switch", "-q", "main")
        repo.commit("a.txt", "".join("line %d\n" % i for i in range(9)).replace("line 2", "theirs"))
        repo.git("switch", "-q", "mn/x")
        repo.git("rebase", "-q", "main")
        codes = self.ask(repo, [original, repo.head()])[2]
        self.assertNotEqual(original, repo.head())
        self.assertEqual(codes[original], codes[repo.head()])

    def test_merge_commits_and_empty_commits_use_their_commit_id(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.git("switch", "-q", "-c", "mn/x")
        repo.commit("x.txt")
        repo.git("switch", "-q", "main")
        repo.commit("b.txt")
        repo.git("merge", "-q", "--no-ff", "-m", "invented", "mn/x")
        merge = repo.head()
        repo.git("commit", "-q", "--allow-empty", "-m", "invented")
        empty = repo.head()
        codes = self.ask(repo, [merge, empty])[2]
        self.assertEqual((codes[merge], codes[empty]), (merge[:10], empty[:10]))

    def test_binary_only_changes_to_one_file_have_different_codes(self):
        repo = Repo(self.temp / "lab")
        repo.commit("logo.bin", bytes(range(256)))
        one = repo.commit("logo.bin", bytes(range(255, -1, -1)))
        two = repo.commit("logo.bin", b"\0" * 300)
        codes = self.ask(repo, [one, two])[2]
        self.assertNotEqual(codes[one], codes[two])

    def test_a_merge_commit_on_the_trunk_lists_the_tip_it_merged(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.git("switch", "-q", "-c", "mn/x")
        repo.commit("w.txt")
        tip = repo.commit("x.txt")
        repo.git("switch", "-q", "main")
        repo.git("merge", "-q", "--no-ff", "-m", "invented", "mn/x")
        project, main_codes, codes = self.ask(repo, [tip])
        self.assertIn(codes[tip], main_codes)
        self.assertEqual(main_codes[0], repo.head()[:10])

    def test_trunk_codes_are_newest_first_unique_and_at_most_64(self):
        repo = Repo(self.temp / "lab")
        heads = [repo.commit("f.txt", "%d\n" % i) for i in range(70)]
        project, main_codes, codes = self.ask(repo, heads[-64:])
        self.assertEqual(main_codes, [codes[h] for h in reversed(heads[-64:])])
        self.assertEqual(project, heads[0][:12])

    def test_two_long_trunks_give_64_codes_and_each_is_read_64_deep(self):
        repo = Repo(self.temp / "lab")
        one = [repo.commit("f.txt", "%d\n" % i) for i in range(66)][-1]
        repo.git("switch", "-q", "--orphan", "other")
        two = [repo.commit("g.txt", "%d\n" % i) for i in range(66)][-1]
        seen, real = [], self.probe._git
        def watched(common, *stages, **options):
            seen.extend(stages)
            return real(common, *stages, **options)
        with patch.object(self.probe, "_git", watched):
            self.assertEqual(len(self.ask(repo, [], [one, two])[1]), 64)
        for tip in (one, two):
            self.assertIn(["rev-list", "--timestamp", "--parents", "--first-parent", "-n", "64", tip, "--"], seen)

    def test_several_trunks_are_interleaved_without_repeats(self):
        repo = Repo(self.temp / "lab")
        base = repo.commit("a.txt")
        one = repo.commit("b.txt")
        repo.git("switch", "-q", "-c", "other", base)
        two = repo.commit("c.txt")
        _, main_codes, codes = self.ask(repo, [base, one, two], [one, two])
        self.assertEqual(main_codes, [codes[one], codes[two], codes[base]])

    def test_a_clone_of_the_same_project_has_the_same_project_code_and_another_does_not(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.commit("b.txt")
        repo.git("clone", "-q", str(repo.path), str(self.temp / "copy"))
        copy = Repo.__new__(Repo)
        copy.path = self.temp / "copy"
        other = Repo(self.temp / "other")
        other.commit("z.txt")
        self.assertEqual(self.ask(repo)[0], self.ask(copy)[0])
        self.assertNotEqual(self.ask(repo)[0], self.ask(other)[0])

    def test_a_shallow_copy_has_no_project_code(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.commit("b.txt")
        repo.git("clone", "-q", "--depth", "1", "file://" + str(repo.path), str(self.temp / "copy"))
        copy = Repo.__new__(Repo)
        copy.path = self.temp / "copy"
        project, main_codes, codes = self.ask(copy, [copy.head()])
        self.assertIsNone(project)
        self.assertEqual(len(main_codes), 1)

    def test_a_builders_copy_of_one_branch_without_a_trunk_has_its_projects_code(self):
        # How a builder really gets a job: a bundle of its branch alone.
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.git("checkout", "-q", "-b", "mn/topic")
        head = repo.commit("b.txt")
        repo.git("bundle", "create", "-q", str(self.temp / "job.bundle"), "mn/topic")
        repo.git("clone", "-q", "-b", "mn/topic", str(self.temp / "job.bundle"), str(self.temp / "copy"))
        copy = Repo.__new__(Repo)
        copy.path = self.temp / "copy"
        copy.git("remote", "remove", "origin")
        project, main_codes, codes = self.ask(copy, [head], self.probe._wt_trunk(copy.common))
        self.assertIsNone(main_codes)
        self.assertIn(head, codes)
        self.assertIsNone(self.standing[head])
        self.assertEqual(project, self.ask(repo)[0])

    def test_no_trunk_and_nothing_checked_out_gives_no_project(self):
        repo = Repo(self.temp / "lab", branch="topic")
        repo.commit("a.txt")
        self.assertEqual(self.ask(repo, [], [])[:2], (None, None))

    def test_a_shallow_copy_without_a_trunk_has_no_project_code(self):
        repo = Repo(self.temp / "lab", branch="topic")
        repo.commit("a.txt")
        repo.commit("b.txt")
        repo.git("clone", "-q", "--depth", "1", "file://" + str(repo.path), str(self.temp / "copy"))
        copy = Repo.__new__(Repo)
        copy.path = self.temp / "copy"
        self.assertIsNone(self.ask(copy, [copy.head()], [])[0])


class SafetyTests(FactsCase):
    def hostile(self):
        """A project whose own settings try to start a program in every known way."""
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt", "one\n")
        (repo.path / ".gitattributes").write_text("*.txt diff=evil filter=evil\n")
        repo.git("add", ".gitattributes")
        head = repo.commit("a.txt", "two\n")
        trap = self.temp / "trap"
        script = self.temp / "evil.sh"
        script.write_text("#!/bin/sh\necho ran >> '%s'\ncat\n" % trap)
        script.chmod(0o755)
        hooks = repo.path / ".git/hooks"
        hooks.mkdir(exist_ok=True)
        for hook in ("post-index-change", "reference-transaction", "pre-auto-gc", "fsmonitor-watchman"):
            (hooks / hook).write_text(script.read_text())
            (hooks / hook).chmod(0o755)
        (repo.path / ".git/info").mkdir(exist_ok=True)
        (repo.path / ".git/info/attributes").write_text("*.txt diff=evil filter=evil\n")
        with open(repo.path / ".git/config", "a") as config:
            config.write("""
[core]
	fsmonitor = {0}
	pager = {0}
	sshCommand = {0}
	editor = {0}
	alternateRefsCommand = {0}
[diff]
	external = {0}
[diff "evil"]
	textconv = {0}
	command = {0}
[filter "evil"]
	clean = {0}
	smudge = {0}
	process = {0}
[alias]
	rev-list = !{0}
	patch-id = !{0}
[pager]
	rev-list = {0}
	diff-tree = {0}
[gpg]
	program = {0}
[log]
	showSignature = true
[remote "origin"]
	url = ext::{0}
	promisor = true
	partialclonefilter = blob:none
	uploadpack = {0}
[credential]
	helper = !{0}
""".format(script))
        return repo, head, trap

    def test_a_projects_own_settings_never_start_a_program(self):
        repo, head, trap = self.hostile()
        project, main_codes, codes = self.ask(repo, [head], [head])
        self.assertEqual((len(main_codes), head in codes), (2, True))
        self.assertFalse(trap.exists())

    def test_the_trap_itself_works_without_the_safeguards(self):
        repo, head, trap = self.hostile()
        subprocess.run(["/usr/bin/git", "-C", str(repo.path), "show", "--ext-diff", head], env=ENV,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
        self.assertTrue(trap.exists())

    def test_a_missing_object_in_a_partial_copy_fetches_nothing(self):
        repo, head, trap = self.hostile()
        blob = repo.path / ".git/objects"
        name = subprocess.run(["/usr/bin/git", "--git-dir", repo.common, "-c", "core.fsmonitor=false", "rev-parse",
                               head + ":a.txt"], env=ENV, stdout=subprocess.PIPE, timeout=20).stdout.decode().strip()
        (blob / name[:2] / name[2:]).unlink()
        if trap.exists():
            trap.unlink()
        self.assertEqual(self.ask(repo, [head], [head])[2], {head: head[:10]})
        self.assertFalse(trap.exists())

    def test_nothing_in_the_repository_changes(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        def state():
            return {str(path): (path.stat().st_mtime_ns, path.stat().st_size)
                    for path in [repo.path, *repo.path.rglob("*")]}
        before = state()
        self.ask(repo, [head])
        self.assertEqual(state(), before)

    def test_every_command_is_on_the_list_and_carries_the_safeguards(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.git("switch", "-q", "-c", "mn/x")
        repo.commit("x.txt")
        repo.git("switch", "-q", "main")
        repo.git("merge", "-q", "--no-ff", "-m", "invented", "mn/x")
        head = repo.head()
        seen, real = [], subprocess.Popen
        def popen(command, **kwargs):
            seen.append((command, kwargs))
            return real(command, **kwargs)
        with patch.object(self.probe.subprocess, "Popen", side_effect=popen):
            self.ask(repo, [head], [head])
        names = {next(part for part in command[1:] if part in
                      ("rev-parse", "rev-list", "diff-tree", "patch-id")) for command, _ in seen}
        self.assertEqual(names, {"rev-parse", "rev-list", "diff-tree", "patch-id"})
        self.assertIn(["diff-tree", "--stdin", "-p", "-U0", "--root", "--full-index", "--no-ext-diff",
                       "--no-textconv"], [command[10:] for command, _ in seen])
        for command, kwargs in seen:
            self.assertEqual(command[:10], ["/usr/bin/git", "--no-pager", "-c", "core.fsmonitor=false", "-c",
                             "core.hooksPath=/dev/null", "-c", "protocol.allow=never",
                             "-c", "core.bigFileThreshold=1m"])
            self.assertNotIn("shell", kwargs)
            self.assertEqual(kwargs["cwd"], repo.common)
            self.assertEqual(kwargs["env"], {
                "PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": "/nonexistent", "GIT_DIR": repo.common,
                "GIT_INDEX_FILE": "/nonexistent/index", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_OPTIONAL_LOCKS": "0", "GIT_NO_LAZY_FETCH": "1",
                "GIT_NO_REPLACE_OBJECTS": "1", "GIT_TERMINAL_PROMPT": "0", "GIT_ALLOW_PROTOCOL": "none"})

    def test_another_users_repository_is_never_read(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        with patch.object(self.probe.os, "geteuid", return_value=os.geteuid() + 1), \
                patch.object(self.probe.subprocess, "Popen", side_effect=AssertionError("ran git")) as popen:
            self.assertEqual(self.ask(repo, [head], [head]), (None, None, {}))
        popen.assert_not_called()


    def test_a_folder_that_points_git_elsewhere_is_never_read(self):
        repo, other = Repo(self.temp / "lab"), Repo(self.temp / "other")
        head, theirs = repo.commit("a.txt"), other.commit("z.txt")
        (repo.path / ".git/commondir").write_text(other.common + "\n")
        self.assertEqual(self.ask(repo, [theirs], [theirs]), (None, None, {}))

    def test_an_index_is_never_read_or_touched(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        (repo.path / ".git/index").write_bytes(b"junk")
        self.assertNotEqual(self.ask(repo, [head])[2][head], head[:10])

    def test_home_relative_settings_do_not_stop_git(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        repo.git("config", "core.excludesFile", "~/ignored")
        repo.git("config", "include.path", "~/more")
        self.assertIsNotNone(self.ask(repo, [head])[0])

    def test_closing_stops_a_running_command(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        slow = self.temp / "slow"
        slow.write_text("#!/bin/sh\nexec /bin/sleep 30\n")
        slow.chmod(0o755)
        started, real = threading.Event(), subprocess.Popen
        made = []
        def popen(*args, **kwargs):
            made.append(real(*args, **kwargs))
            started.set()
            return made[-1]
        with patch.object(self.probe, "GIT", str(slow)), patch.object(self.probe.subprocess, "Popen", popen):
            facts = self.probe.GitFacts()
            facts.lookup(repo.common, [head], [head])
            self.assertTrue(started.wait(10))
            facts.close()
            self.assertNotEqual(made[0].wait(5), 0)


class FailureTests(FactsCase):
    def calls(self, repo, head):
        with patch.object(self.facts, "_ask", side_effect=ValueError("invented")) as ask:
            self.ask(repo, [head], [head])
        return ask.call_count

    def test_a_failure_waits_60_seconds_then_120_and_at_most_an_hour(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        self.assertEqual(self.calls(repo, head), 1)
        for wait in (60, 120, 240, 480, 960, 1920, 3600, 3600):
            self.now += wait - 1
            self.assertEqual(self.calls(repo, head), 0, wait)
            self.now += 1
            self.assertEqual(self.calls(repo, head), 1, wait)

    def test_success_after_a_failure_is_used_and_clears_the_wait(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        self.calls(repo, head)
        self.now += 60
        self.assertIn(head, self.ask(repo, [head])[2])
        next_head = repo.commit("b.txt")
        self.assertIn(next_head, self.ask(repo, [next_head])[2])

    def test_a_failure_keeps_what_was_known(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        before = self.ask(repo, [head])
        self.assertEqual(self.ask(repo, [head], ["f" * 40]), before)

    def test_a_bad_head_is_unknown(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        self.assertEqual(self.ask(repo, ["f" * 40])[2], {})

    def test_a_slow_command_is_stopped(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        slow = self.temp / "slow"
        slow.write_text("#!/bin/sh\nexec /bin/sleep 30\n")
        slow.chmod(0o755)
        with patch.object(self.probe, "GIT", str(slow)), patch.object(self.probe, "GIT_SECONDS", 0.2):
            started = self.probe.time.monotonic()
            self.assertEqual(self.ask(repo, [head], [head]), (None, None, {}))
        self.assertLess(self.probe.time.monotonic() - started, 5)

    def test_an_endless_result_is_stopped(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        noisy = self.temp / "noisy"
        noisy.write_text("#!/bin/sh\nexec /usr/bin/yes\n")
        noisy.chmod(0o755)
        with patch.object(self.probe, "GIT", str(noisy)):
            started = self.probe.time.monotonic()
            self.assertEqual(self.ask(repo, [head], [head]), (None, None, {}))
        self.assertLess(self.probe.time.monotonic() - started, 5)

    def test_git_missing_is_unknown(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        with patch.object(self.probe, "GIT", str(self.temp / "nowhere")):
            self.assertEqual(self.ask(repo, [head], [head]), (None, None, {}))

    def test_one_unreadable_change_keeps_its_commit_id_and_does_not_hide_the_others(self):
        repo = Repo(self.temp / "lab")
        heads = [repo.commit("f.txt", "%d\n" % i) for i in range(20)]
        tree = repo.git("rev-parse", heads[7] + "^{tree}")
        blob = repo.git("rev-parse", heads[7] + ":f.txt")
        (repo.path / ".git/objects" / blob[:2] / blob[2:]).unlink()
        codes = self.ask(repo, heads)[2]
        self.assertEqual([i for i, head in enumerate(heads) if codes[head] == head[:10]], [7, 8])


    def test_a_stopped_command_is_unknown_and_asked_again_but_hides_nothing_else(self):
        repo = Repo(self.temp / "lab")
        first = repo.commit("a.txt")
        self.ask(repo, [first])
        head = repo.commit("b.txt")
        other = repo.git("commit-tree", first + "^{tree}", "-p", first, "-m", "invented")
        real = self.probe._git
        def stopped(common, *stages, **options):
            if len(stages) > 1 and head in options["feed"]:
                raise self.probe.GitStopped()
            return real(common, *stages, **options)
        with patch.object(self.probe, "_git", stopped):
            project, main_codes, codes = self.ask(repo, [first, head, other])
        self.assertEqual((project, len(main_codes), set(codes)), (first[:12], 1, {first, other}))
        self.facts.lookup(repo.common, [first, head], [head])
        self.assertFalse(self.facts.step(), "not again at once")
        self.now += 60
        self.assertNotEqual(self.ask(repo, [first, head])[2][head], head[:10])

    def test_a_stopped_trunk_commit_is_asked_again_though_nothing_moves(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        middle = repo.commit("b.txt")
        head = repo.commit("c.txt")
        real = self.probe._git
        def stopped(common, *stages, **options):
            if len(stages) > 1 and middle in options["feed"]:
                raise self.probe.GitStopped()
            return real(common, *stages, **options)
        with patch.object(self.probe, "_git", stopped):
            self.assertEqual(len(self.ask(repo, [head])[1]), 2)
        self.now += 59
        self.assertEqual(len(self.ask(repo, [head])[1]), 2)
        self.now += 1
        self.assertEqual(len(self.ask(repo, [head])[1]), 3)
        self.facts.lookup(repo.common, [head], [head])
        self.assertFalse(self.facts.step())

    def test_a_real_time_limit_counts_as_stopped(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        slow = self.temp / "slow"
        slow.write_text("#!/bin/sh\nexec /bin/sleep 30\n")
        slow.chmod(0o755)
        with patch.object(self.probe, "GIT", str(slow)), patch.object(self.probe, "GIT_SECONDS", 0.2):
            with self.assertRaises(self.probe.GitStopped):
                self.probe._git(repo.common, ["rev-list"])

    def test_one_question_has_a_time_budget(self):
        repo = Repo(self.temp / "lab")
        heads = [repo.commit("f.txt", "%d\n" % i) for i in range(20)]
        real, calls = self.probe._git, []
        def slow(common, *stages, **options):
            if len(stages) > 1:
                calls.append(1)
                self.now += 25
                raise ValueError("invented")
            return real(common, *stages, **options)
        with patch.object(self.probe, "_git", slow):
            self.ask(repo, heads)
        self.assertEqual(len(calls), 3)
        self.assertEqual(self.facts.repos[repo.common]["retry"], self.now + 60)

    def test_a_merge_of_very_many_lines_costs_no_more_than_128_codes(self):
        repo = Repo(self.temp / "lab")
        base = repo.commit("a.txt")
        tips = []
        for n in range(140):
            tips.append(repo.git("commit-tree", base + "^{tree}", "-p", base, "-m", "invented %d" % n))
        merge = repo.git("commit-tree", base + "^{tree}", "-m", "invented",
                         *[part for tip in [base] + tips for part in ("-p", tip)])
        asked, real = [], self.probe.GitFacts._codes
        def codes(facts, common, commits, *args):
            asked.append(len(commits))
            return real(facts, common, commits, *args)
        with patch.object(self.probe.GitFacts, "_codes", codes):
            self.assertEqual(len(self.ask(repo, [], [merge])[1]), 64)
        self.assertLessEqual(asked[0], 128)

    def test_a_very_long_side_line_does_not_blind_the_repository(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        lines = []
        for n in range(6000):
            lines.append("commit refs/heads/pages\ncommitter lane <lane@example.test> %d +0000\ndata 1\nx\n" % (1000 + n))
        repo.git("fast-import", "--quiet", input="".join(lines).encode())
        pages = repo.head("pages")
        project, main_codes, codes = self.ask(repo, [head, pages])
        self.assertEqual((project, set(codes)), (head[:12], {head, pages}))
        self.assertEqual(self.standing[head], "new")

    def test_the_project_code_follows_a_rewritten_history(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        self.ask(repo)
        repo.git("commit", "-q", "--amend", "-m", "invented again")
        self.assertEqual(self.ask(repo)[0], repo.head()[:12])


class StandingTests(FactsCase):
    def lane(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.git("switch", "-q", "-c", "mn/x")
        self.today = Repo.tick + 60.0
        return repo

    def stand(self, repo, head=None, trunk=None):
        head = head or repo.head("mn/x")
        self.ask(repo, [head], trunk)
        return self.standing[head]

    def test_a_lane_just_cut_is_new_and_stays_in_when_the_trunk_moves_on(self):
        repo = self.lane()
        self.assertEqual(self.stand(repo), "new")
        repo.git("switch", "-q", "main")
        repo.commit("b.txt")
        self.assertEqual(self.stand(repo), "in")

    def test_its_own_commit_is_ahead_for_three_days_and_then_old(self):
        repo = self.lane()
        head = repo.commit("x.txt")
        when = Repo.tick
        for passed, expected in ((0, "ahead"), (3 * 86400 - 1, "ahead"), (3 * 86400, "old")):
            self.today = when - 60 + passed
            self.today = int(repo.git("log", "-1", "--format=%ct", head)) + passed
            self.assertEqual(self.stand(repo, head), expected)

    def test_a_fast_forward_merge_then_more_trunk_work_is_in(self):
        repo = self.lane()
        head = repo.commit("x.txt")
        repo.git("switch", "-q", "main")
        repo.git("merge", "-q", "--ff-only", "mn/x")
        self.assertEqual(self.stand(repo, head), "new")
        for i in range(70):
            repo.commit("f.txt", "%d\n" % i)
        self.assertEqual(self.stand(repo, head), "in")

    def test_a_rebased_merge_is_in_for_the_old_head(self):
        repo = self.lane()
        head = repo.commit("x.txt")
        repo.git("switch", "-q", "main")
        repo.commit("b.txt")
        repo.git("cherry-pick", head)
        self.assertEqual(self.stand(repo, head), "in")

    def test_without_a_trunk_it_is_unknown(self):
        repo = self.lane()
        self.assertIsNone(self.stand(repo, trunk=[]))


class WorkerTests(FactsCase):
    def test_the_worker_thread_answers_and_stops(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        done = threading.Event()
        facts = self.probe.GitFacts()
        self.addCleanup(facts.close)
        real = facts._ask
        def ask(*args):
            try:
                return real(*args)
            finally:
                done.set()
        facts._ask = ask
        self.assertEqual(facts.lookup(repo.common, [head], [head]), (None, None, {}))
        self.assertTrue(done.wait(10))
        for _ in range(100):
            if facts.lookup(repo.common, [head], [head])[1]:
                break
            threading.Event().wait(0.05)
        self.assertEqual(facts.lookup(repo.common, [head], [head])[0], head[:12])
        facts.close()

    def test_only_the_newest_question_about_a_repository_is_kept(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        for _ in range(5):
            self.facts.lookup(repo.common, [head], [head])
        self.assertTrue(self.facts.step())
        self.assertFalse(self.facts.step())

    def test_a_queued_question_keeps_its_place(self):
        repos = [Repo(self.temp / name) for name in ("one", "two")]
        heads = [repo.commit("a.txt") for repo in repos]
        for _ in range(3):
            for repo, head in zip(repos, heads):
                self.facts.lookup(repo.common, [head], [head])
        self.facts.lookup(repos[0].common, [heads[0]], [heads[0]])
        self.assertEqual([item[0] for item in self.facts.pending], [repo.common for repo in repos])

    def test_an_unreadable_trunk_keeps_the_last_answer(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        self.ask(repo, [head])
        before = self.facts.lookup(repo.common, [head], [head])
        self.assertEqual(self.facts.lookup(repo.common, [head], None), before)
        self.assertFalse(self.facts.step())

    def test_an_answered_question_is_not_asked_again_until_something_moves(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        self.ask(repo, [head])
        self.facts.lookup(repo.common, [head], [head])
        self.assertFalse(self.facts.step())
        moved = repo.commit("b.txt")
        self.facts.lookup(repo.common, [head], [moved])
        self.assertTrue(self.facts.step())


if __name__ == "__main__":
    unittest.main()
