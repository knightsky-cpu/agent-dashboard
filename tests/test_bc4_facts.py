"""BC4: where work entered each trunk, from real throwaway repositories."""
import shutil
import unittest
import unittest.mock
from unittest.mock import patch

from tests.test_git_facts import Repo, FactsCase


def clone(source, target, *args):
    source.git("clone", "-q", *args, str(source.path), str(target))
    copy = Repo.__new__(Repo)
    copy.path = target
    return copy


class BC4Case(FactsCase):
    def extra(self, repo, heads=()):
        self.today = Repo.tick + 60
        trunk = list(dict.fromkeys(self.probe._wt_refs(repo.common, self.probe.WT_TRUNKS).values()))
        self.facts.lookup(repo.common, list(heads), trunk)
        self.facts.step()
        project, main, answers = self.facts.lookup(repo.common, list(heads), trunk)
        self.bc3 = (project, main, answers)
        self.codes = {head: code for head, (code, work) in answers.items()}
        return self.facts.extra(repo.common, list(heads))

    def code_of(self, repo, commit):
        project, main, answers = self.facts.lookup(repo.common, [commit], [repo.head("main")])
        self.facts.step()
        return self.facts.lookup(repo.common, [commit], [repo.head("main")])[2][commit][0]

    def entry(self, entered, code):
        return next(item for item in entered if item[0] == code)

    def lead_and_builder(self):
        """A bare hub; the lead merges a job and sends it; the builder fetches it."""
        seed = Repo(self.temp / "seed")
        seed.commit("a.txt")
        seed.git("init", "-q", "--bare", str(self.temp / "hub.git"))
        seed.git("push", "-q", str(self.temp / "hub.git"), "main")
        hub = Repo.__new__(Repo)
        hub.path = self.temp / "hub.git"
        lead = clone(seed, self.temp / "lead")
        lead.git("remote", "set-url", "origin", str(self.temp / "hub.git"))
        lead.git("fetch", "-q", "origin")
        builder = clone(seed, self.temp / "builder")
        builder.git("remote", "set-url", "origin", str(self.temp / "hub.git"))
        builder.git("fetch", "-q", "origin")
        lead.git("checkout", "-q", "-b", "job")
        job = lead.commit("job.txt")
        lead.git("checkout", "-q", "main")
        lead.git("merge", "-q", "job")
        lead.git("push", "-q", "origin", "main")
        builder.git("fetch", "-q", "origin")
        return lead, builder, job


class EnteredTests(BC4Case):
    def test_a_merge_here_is_made_and_a_fetch_there_is_arrived(self):
        lead, builder, job = self.lead_and_builder()
        entered = self.extra(lead)[0]
        code = self.code_of(lead, job)
        self.assertEqual(self.entry(entered, code)[2:], [True, True])
        lead_at = self.entry(entered, code)[1]
        merged = self.probe._reflog_lines(lead.common, "refs/heads/main", self.today)[0]
        self.assertTrue(merged[3].startswith("merge job"))
        self.assertEqual(lead_at, merged[2])
        other = self.extra(builder)[0]
        self.assertEqual(self.entry(other, code)[2:], [False, False])
        self.assertGreaterEqual(self.entry(other, code)[1], lead_at)

    def test_lab_ops_style_fetch_into_main_is_made(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.git("checkout", "-q", "-b", "lane")
        job = repo.commit("b.txt")
        repo.git("fetch", "-q", ".", "lane:main")
        entered = self.extra(repo)[0]
        self.assertEqual(self.entry(entered, self.code_of(repo, job))[2:], [True, False])

    def test_a_trunk_record_takes_in_every_commit_of_a_fast_forward_train(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.git("checkout", "-q", "-b", "train")
        jobs = [repo.commit("t%d.txt" % n) for n in range(3)]
        repo.git("checkout", "-q", "main")
        repo.git("merge", "-q", "train")
        entered = self.extra(repo)[0]
        times = {self.entry(entered, self.code_of(repo, job))[1] for job in jobs}
        self.assertEqual(len(times), 1)

    def test_a_job_merged_with_a_merge_commit_is_taken_in_by_that_record(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.git("checkout", "-q", "-b", "job")
        job = repo.commit("job.txt")
        repo.git("checkout", "-q", "main")
        repo.commit("b.txt")
        repo.git("merge", "-q", "--no-ff", "-m", "invented merge", "job")
        entered = self.extra(repo)[0]
        merged = self.probe._reflog_lines(repo.common, "refs/heads/main", self.today)[0]
        self.assertEqual(self.entry(entered, self.code_of(repo, job))[1:3], [merged[2], True])

    def test_entries_are_one_per_trunk_code_sorted_and_within_main_codes(self):
        lead, builder, job = self.lead_and_builder()
        entered = self.extra(lead)[0]
        codes = [item[0] for item in entered]
        self.assertEqual(codes, sorted(set(codes)))
        self.assertTrue(set(codes) <= set(self.bc3[1]))
        self.assertTrue(all(type(item[1]) is int for item in entered))


class BaseTests(BC4Case):
    def cut(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        start = repo.commit("b.txt")
        repo.git("checkout", "-q", "-b", "job")
        head = repo.commit("job.txt")
        repo.git("checkout", "-q", "main")
        repo.commit("c.txt")
        return repo, start, head

    def test_base_is_the_newest_trunk_commit_in_the_head(self):
        repo, start, head = self.cut()
        bases = self.extra(repo, [head])[1]
        self.assertEqual(bases[head], self.code_of(repo, start))

    def test_with_a_stale_local_trunk_the_newer_trunk_copy_decides(self):
        lead, builder, job = self.lead_and_builder()
        builder.git("checkout", "-q", "-b", "next", "origin/main")
        head = builder.commit("next.txt")
        bases = self.extra(builder, [head])[1]
        self.assertEqual(bases[head], self.code_of(lead, job))

    def test_a_copy_without_a_trunk_has_no_base(self):
        repo, start, head = self.cut()
        repo.git("bundle", "create", "-q", str(self.temp / "job.bundle"), "job")
        copy = clone(repo, self.temp / "copy")
        shutil.rmtree(copy.path)
        repo.git("clone", "-q", "-b", "job", str(self.temp / "job.bundle"), str(self.temp / "copy"))
        copy.git("remote", "remove", "origin")
        self.assertIsNone(self.extra(copy, [head])[1][head])

    def test_a_base_older_than_the_trunk_codes_is_unknown(self):
        repo, start, head = self.cut()
        for n in range(4):
            repo.commit("more%d.txt" % n)
        with patch.object(self.probe, "GIT_TRUNK", 3):
            self.assertIsNone(self.extra(repo, [head])[1][head])


class SafetyTests(BC4Case):
    def plain(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        head = repo.commit("b.txt")
        return repo, head

    def test_no_records_give_null(self):
        repo, head = self.plain()
        shutil.rmtree(repo.path / ".git" / "logs")
        self.assertIsNone(self.extra(repo, [head])[0])

    def test_records_switched_off_give_null(self):
        repo = Repo(self.temp / "lab")
        repo.git("config", "core.logAllRefUpdates", "false")
        shutil.rmtree(repo.path / ".git" / "logs", ignore_errors=True)
        head = repo.commit("a.txt")
        self.assertIsNone(self.extra(repo, [head])[0])

    def test_the_newer_format_gives_null(self):
        try:
            repo = Repo.__new__(Repo)
            repo.path = self.temp / "table"
            repo.path.mkdir()
            repo.git("init", "-q", "-b", "main", "--ref-format=reftable")
        except AssertionError:
            self.skipTest("this git has no reftable")
        head = repo.commit("a.txt")
        self.assertIsNone(self.extra(repo, [head])[0])

    def test_a_linked_records_folder_gives_null(self):
        repo, head = self.plain()
        logs = repo.path / ".git" / "logs"
        logs.rename(self.temp / "elsewhere")
        logs.symlink_to(self.temp / "elsewhere")
        self.assertIsNone(self.extra(repo, [head])[0])

    def test_bc4_failing_never_touches_bc3(self):
        repo, head = self.plain()
        clean = self.probe.GitFacts(clock=lambda: self.now, wall=lambda: self.today, thread=False)
        with patch.object(self.probe, "_reflog_lines", side_effect=RuntimeError("boom")):
            entered = self.extra(repo, [head])[0]
        self.assertIsNone(entered)
        self.assertIsNone(self.facts.repos[repo.common]["retry"])
        trunk = [repo.head("main")]
        clean.lookup(repo.common, [head], trunk)
        clean.step()
        self.assertEqual(self.bc3, clean.lookup(repo.common, [head], trunk))

    def test_bc4_over_its_time_never_touches_bc3(self):
        repo, head = self.plain()
        with patch.object(self.probe, "GIT_EXTRA_SECONDS", 0):
            entered = self.extra(repo, [head])[0]
        self.assertIsNone(entered)
        self.assertIsNone(self.facts.repos[repo.common]["retry"])
        self.assertEqual(self.bc3[2][head][0], self.code_of(repo, head))


class CostTests(BC4Case):
    def counted(self):
        calls = []
        real = self.facts._run
        def run(common, *stages, **options):
            args = stages[0]
            calls.append("record" if args[:5] == ["rev-list", "--first-parent", "--parents", "-n", "200"]
                         else args[0])
            return real(common, *stages, **options)
        self.facts._run = run
        return calls

    def test_each_record_line_is_asked_once(self):
        repo = Repo(self.temp / "lab")
        for n in range(5):
            repo.commit("a%d.txt" % n)
        self.extra(repo)
        calls = self.counted()
        repo.commit("new.txt")
        self.extra(repo)
        self.assertEqual(calls.count("record"), 1)

    def test_the_command_cap_holds_and_the_answer_comes_later(self):
        repo = Repo(self.temp / "lab")
        for n in range(20):
            repo.commit("a%d.txt" % n)
        calls = self.counted()
        with patch.object(self.probe, "GIT_EXTRA_COMMANDS", 5):
            self.extra(repo)
            self.assertLessEqual(calls.count("merge-base") + calls.count("record"), 5)
            for _ in range(8):
                self.now = max(self.now, self.facts.repos[repo.common]["extra_retry"] or self.now)
                entered = self.extra(repo)[0]
        self.assertEqual(len(entered), 20)


class CommandTests(BC4Case):
    def test_every_command_is_on_the_list_and_carries_the_safeguards(self):
        import subprocess
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        repo.git("checkout", "-q", "-b", "job")
        head = repo.commit("job.txt")
        repo.git("checkout", "-q", "main")
        repo.commit("b.txt")
        seen, real = [], subprocess.Popen
        def popen(command, **kwargs):
            seen.append((command, kwargs))
            return real(command, **kwargs)
        with patch.object(self.probe.subprocess, "Popen", side_effect=popen):
            self.extra(repo, [head])
        names = {command[10] for command, _ in seen}
        self.assertEqual(names, {"rev-parse", "rev-list", "diff-tree", "patch-id", "merge-base"})
        for command, kwargs in seen:
            self.assertEqual(command[:10], ["/usr/bin/git", "--no-pager", "-c", "core.fsmonitor=false", "-c",
                             "core.hooksPath=/dev/null", "-c", "protocol.allow=never",
                             "-c", "core.bigFileThreshold=1m"])
            self.assertNotIn("shell", kwargs)
            self.assertEqual(kwargs["env"]["GIT_DIR"], repo.common)
            self.assertEqual(kwargs["env"]["HOME"], "/nonexistent")


class ReviewFixTests(BC4Case):
    def test_a_reset_away_and_back_keeps_the_earliest_records(self):
        other = Repo(self.temp / "other")
        other.commit("x.txt")
        repo = Repo(self.temp / "lab")
        first = repo.commit("a.txt")
        second = repo.commit("b.txt")
        made = {line[1]: line[2] for line in self.probe._reflog_lines(repo.common, "refs/heads/main", Repo.tick + 60)}
        repo.git("fetch", "-q", str(other.path), "main:side")
        repo.git("reset", "-q", "--hard", "side")
        repo.git("reset", "-q", "--hard", second)
        entered = self.extra(repo)[0]
        for commit in (first, second):
            self.assertEqual(self.entry(entered, self.code_of(repo, commit))[1:3], [made[commit], True])

    def test_a_partial_answer_does_not_fix_a_wrong_base(self):
        repo, start, head = BaseTests.cut(self)
        self.extra(repo, [head])
        common, trunk = repo.common, [repo.head("main")]
        wanted = dict(self.facts.repos[common]["codes"])
        wanted = {commit: code for commit, code in wanted.items() if commit != head}
        partial = {commit: code for commit, code in wanted.items() if commit != start}
        self.facts.bases.clear()
        self.assertIsNone(self.facts._extra(common, [head], trunk, partial)[1][head])
        self.assertEqual(self.facts._extra(common, [head], trunk, wanted)[1][head], wanted[start])

    def test_the_caches_change_only_under_the_lock(self):
        lock, unguarded = self.facts.lock, []
        class Guarded(dict):
            def __setitem__(self, key, value):
                if not lock.locked():
                    unguarded.append("written")
                dict.__setitem__(self, key, value)
            def clear(self):
                if not lock.locked():
                    unguarded.append("cleared")
                dict.clear(self)
        self.facts.lines, self.facts.bases = Guarded(), Guarded()
        repo, start, head = BaseTests.cut(self)
        with unittest.mock.patch.object(self.probe, "GIT_EXTRA_IDS", 1):
            self.extra(repo, [head])
        self.assertEqual(unguarded, [])
        self.assertGreater(len(self.facts.bases), 0)

    def test_unreadable_records_settle_instead_of_retrying(self):
        repo = Repo(self.temp / "lab")
        head = repo.commit("a.txt")
        logs = repo.path / ".git" / "logs"
        logs.rename(self.temp / "elsewhere")
        logs.symlink_to(self.temp / "elsewhere")
        self.assertIsNone(self.extra(repo, [head])[0])
        self.assertIsNone(self.facts.repos[repo.common]["extra_retry"])

    def test_running_out_backs_off_like_bc3(self):
        repo = Repo(self.temp / "lab")
        for n in range(3):
            repo.commit("a%d.txt" % n)
        waits = []
        with unittest.mock.patch.object(self.probe, "GIT_EXTRA_COMMANDS", 0):
            for _ in range(4):
                self.extra(repo)
                retry = self.facts.repos[repo.common]["extra_retry"]
                waits.append(retry - self.now)
                self.now = retry
        self.assertEqual(waits, [60, 120, 240, 480])

    def test_the_cache_is_bounded_by_the_commits_it_holds(self):
        repo = Repo(self.temp / "lab")
        for n in range(5):
            repo.commit("a%d.txt" % n)
        with unittest.mock.patch.object(self.probe, "GIT_EXTRA_IDS", 3):
            self.extra(repo)
        self.assertEqual(self.facts.lines, {})


class SecondReviewTests(BC4Case):
    def test_one_unsafe_record_file_keeps_the_bases(self):
        lead, builder, job = self.lead_and_builder()
        builder.git("checkout", "-q", "-b", "next", "origin/main")
        head = builder.commit("next.txt")
        log = builder.path / ".git" / "logs" / "refs" / "remotes" / "origin" / "main"
        log.rename(self.temp / "moved")
        log.symlink_to(self.temp / "moved")
        entered, bases = self.extra(builder, [head])
        self.assertIsNone(entered)
        self.assertEqual(bases[head], self.code_of(lead, job))

    def test_a_moved_trunk_tip_asks_only_for_itself(self):
        lead, builder, job = self.lead_and_builder()
        builder.git("checkout", "-q", "-b", "next", "origin/main")
        heads = [builder.commit("n%d.txt" % n) for n in range(3)]
        self.extra(builder, heads)
        calls = CostTests.counted(self)
        lead.commit("more.txt")
        lead.git("push", "-q", "origin", "main")
        builder.git("fetch", "-q", "origin")
        self.extra(builder, heads)
        self.assertEqual(calls.count("merge-base"), 3)

    def test_a_line_git_cannot_answer_still_counts_toward_the_bound(self):
        repo = Repo(self.temp / "lab")
        repo.commit("a.txt")
        log = repo.path / ".git" / "logs" / "refs" / "heads" / "main"
        with open(log, "a") as handle:
            handle.write("%s %s L <l@x> %d +0000\tcommit: gone\n" % ("1" * 40, "2" * 40, Repo.tick + 30))
        self.extra(repo)
        self.assertEqual(self.facts.line_ids, (1 + 1) + (1 + 0))

    def test_bases_come_before_the_long_record_walk(self):
        repo, start, head = BaseTests.cut(self)
        with unittest.mock.patch.object(self.probe, "GIT_EXTRA_COMMANDS", 1):
            bases = self.extra(repo, [head])[1]
        self.assertEqual(bases[head], self.code_of(repo, start))

    def test_no_longer_wait_while_each_round_makes_progress(self):
        repo = Repo(self.temp / "lab")
        for n in range(10):
            repo.commit("a%d.txt" % n)
        waits = []
        with unittest.mock.patch.object(self.probe, "GIT_EXTRA_COMMANDS", 2):
            for _ in range(3):
                self.extra(repo)
                retry = self.facts.repos[repo.common]["extra_retry"]
                waits.append(retry - self.now)
                self.now = retry
        self.assertEqual(waits, [60, 60, 60])
        with unittest.mock.patch.object(self.probe, "GIT_EXTRA_COMMANDS", 0):
            self.extra(repo)
            self.now = self.facts.repos[repo.common]["extra_retry"]
        with unittest.mock.patch.object(self.probe, "GIT_EXTRA_COMMANDS", 2):
            self.extra(repo)
        self.assertEqual(self.facts.repos[repo.common]["extra_retry"] - self.now, 60, "progress resets the wait")


if __name__ == "__main__":
    unittest.main()
