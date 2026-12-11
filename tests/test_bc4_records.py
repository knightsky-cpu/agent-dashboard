"""BC4: reading git's own records of where work came from. Invented content only."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests.test_git_facts import Repo
from tests.test_probe_worktrees import load_probe

OLD, NEW = "a" * 40, "b" * 40


def line(old=OLD, new=NEW, at=1700000000, message="commit: x"):
    return "%s %s Lane <lane@example.test> %d +0000\t%s\n" % (old, new, at, message)


class RecordCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.temp = Path(folder.name).resolve()
        self.probe = load_probe()
        self.common = self.temp / "repo" / ".git"
        self.now = 1700000000 + 3600

    def write(self, ref, text, mode="w"):
        target = self.common / "logs" / ref
        target.parent.mkdir(parents=True, exist_ok=True)
        with open(target, mode + ("b" if isinstance(text, bytes) else "")) as handle:
            handle.write(text)
        return target

    def read(self, ref="refs/heads/main", now=None):
        return self.probe._reflog_lines(str(self.common), ref, self.now if now is None else now)


class RecordTests(RecordCase):
    def test_lines_come_newest_first_with_ids_time_and_message(self):
        repo = Repo(self.temp / "real")
        repo.commit("a.txt")
        repo.git("checkout", "-q", "-b", "x")
        repo.commit("b.txt")
        repo.git("checkout", "-q", "main")
        repo.git("merge", "-q", "x")
        found = self.probe._reflog_lines(repo.common, "refs/heads/main", Repo.tick + 60)
        self.assertEqual(len(found), 2)
        self.assertTrue(found[0][3].startswith("merge x"))
        self.assertTrue(found[1][3].startswith("commit (initial)"))
        self.assertEqual(found[0][1], repo.head("main"))
        self.assertTrue(all(len(item[0]) == 40 and len(item[1]) == 40 and type(item[2]) is int for item in found))

    def test_only_the_last_150_lines_are_read(self):
        self.write("refs/heads/main", "".join(line(at=self.now - 5000 + n, message="commit: %d" % n) for n in range(5000)))
        found = self.read()
        self.assertEqual(len(found), 150)
        self.assertEqual(found[0][3], "commit: 4999")

    def test_only_the_last_256_kib_are_read_and_the_partial_line_is_dropped(self):
        text = "".join(line(at=1700000000 + n, message="commit: " + "y" * 900) for n in range(300))
        self.assertGreater(len(text), 256 * 1024)
        self.write("refs/heads/main", text)
        found = self.read()
        self.assertEqual(len(found), 150)
        self.assertTrue(all(item[3] == "commit: " + "y" * 900 for item in found))

    def test_bad_long_old_and_future_lines_are_skipped(self):
        good = line(at=self.now - 10, message="good")
        self.write("refs/heads/main", "".join([
            good, "a" * 39 + " " + NEW + " L <l@x> 1700000000 +0000\tshort id\n",
            line(at=self.now - 5, message="z" * 5000), line(at=self.now - 91 * 86400, message="old"),
            line(at=self.now + 120, message="future"), good]))
        self.write("refs/heads/main", line(at=self.now - 3, message="bad \xff").encode("latin-1"), "a")
        self.write("refs/heads/main", good, "a")
        self.assertEqual([item[3] for item in self.read()], ["good", "good", "good"])

    def test_an_empty_message_and_a_tab_in_the_message_are_kept(self):
        self.write("refs/heads/main", line(message="") + line(message="a\tb"))
        self.assertEqual([item[3] for item in self.read()], ["a\tb", ""])

    def test_absent_file_gives_nothing(self):
        self.assertEqual(self.read(), [])


class RefusalTests(RecordCase):
    def test_a_linked_folder_is_refused(self):
        real = self.temp / "elsewhere" / "refs" / "heads"
        real.mkdir(parents=True)
        (real / "main").write_text(line())
        self.common.mkdir(parents=True)
        os.symlink(self.temp / "elsewhere", self.common / "logs")
        with self.assertRaises(ValueError):
            self.read()

    def test_a_linked_file_is_refused(self):
        (self.temp / "other").write_text(line())
        target = self.common / "logs" / "refs" / "heads"
        target.mkdir(parents=True)
        os.symlink(self.temp / "other", target / "main")
        with self.assertRaises((ValueError, OSError)):
            self.read()

    def test_a_fifo_is_refused_without_waiting(self):
        target = self.common / "logs" / "refs" / "heads"
        target.mkdir(parents=True)
        os.mkfifo(target / "main")
        with self.assertRaises(ValueError):
            self.read()

    def test_another_users_file_is_refused(self):
        self.write("refs/heads/main", line())
        with patch.object(self.probe.os, "getuid", return_value=os.getuid() + 1):
            with self.assertRaises(ValueError):
                self.read()



SHA = "208911cf60c229f24a913c9ed77465aad6bb3aa3"
MADE = ["commit: x", "commit (initial): x", "commit (amend): x", "commit (merge): x", "cherry-pick: x",
        'revert: Revert "x"', "am: x", "rebase (finish): refs/heads/main onto " + SHA,
        "merge mn/lane: Fast-forward", "merge %s: Fast-forward" % SHA,
        "merge origin/job-x: Merge made by the 'ort' strategy.", "fetch -q . mn/tr1d:main: fast-forward",
        "fetch . lane:main: fast-forward", "fetch upstream job:main: fast-forward",
        "fetch -q ../job.bundle +lane:main: forced-update", "pull origin job-x: Fast-forward"]
ARRIVED = ["clone: from /somewhere/x.bundle", "pull -q --ff-only: Fast-forward", "pull: Fast-forward",
           "pull origin main: Fast-forward", "pull -q --rebase (finish): refs/heads/main onto " + SHA,
           "fetch -q origin: fast-forward", "fetch: fast-forward", "fetch --multiple --all: fast-forward",
           "fetch -q . origin/main:main: fast-forward", "fetch upstream master:main: fast-forward",
           "merge origin/main: Fast-forward", "merge lab/master: Fast-forward",
           "merge origin/develop: Merge made by the 'ort' strategy.", "push",
           "branch: Created from origin/main", "branch: Reset to " + SHA, "reset: moving to HEAD~2",
           "checkout: moving from a to main", "", "Branch: renamed refs/heads/a to refs/heads/main",
           "update by push", "amend: x", "commitment", "merge"]


class KindTests(unittest.TestCase):
    def setUp(self):
        self.probe = load_probe()

    def test_every_kind_of_record_on_a_local_trunk(self):
        for message in MADE:
            with self.subTest(message=message):
                self.assertIs(self.probe._reflog_made(False, message), True)
                self.assertIs(self.probe._reflog_sent(False, message), False)
        for message in ARRIVED:
            with self.subTest(message=message):
                self.assertIs(self.probe._reflog_made(False, message), False)
                self.assertIs(self.probe._reflog_sent(False, message), False)

    def test_on_the_remotes_copy_only_sending_counts(self):
        self.assertIs(self.probe._reflog_made(True, "update by push"), True)
        self.assertIs(self.probe._reflog_sent(True, "update by push"), True)
        for message in MADE + ARRIVED:
            if message != "update by push":
                with self.subTest(message=message):
                    self.assertIs(self.probe._reflog_made(True, message), False)
                    self.assertIs(self.probe._reflog_sent(True, message), False)

    def test_the_trunk_names(self):
        self.assertEqual(self.probe.TRUNK_NAMES, ("main", "master", "trunk", "develop"))


if __name__ == "__main__":
    unittest.main()
