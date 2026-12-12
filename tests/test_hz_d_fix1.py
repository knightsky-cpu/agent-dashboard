import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parents[1] / "skill" / "scripts"


def load(name):
    spec = importlib.util.spec_from_file_location("hzf1_" + name, SCRIPTS / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class HandoffPsEnvironmentTests(unittest.TestCase):
    """F1 / D-SEC-1: ps must print English dates whatever the caller's locale."""

    def setUp(self):
        self.cmd = load("lab_handoff")
        self.kwargs = []

    def fake(self, table):
        kwargs = self.kwargs

        def run(argv, **kw):
            kwargs.append(kw)
            ppid, start, comm = table[int(argv[2])]
            return subprocess.CompletedProcess(argv, 0, ("%s %s %s\n" % (ppid, start, comm)).encode())
        return run

    def test_ps_runs_with_a_pinned_locale_and_zone(self):
        table = {90: (0, "Mon Dec  7 09:00:00 2026", "claude")}
        with mock.patch.dict(os.environ, {"LC_ALL": "de_DE.UTF-8", "LC_TIME": "de_DE.UTF-8",
                                          "LANG": "de_DE.UTF-8", "TZ": "Europe/Berlin"}), \
                mock.patch.object(self.cmd.os, "getppid", return_value=90), \
                mock.patch.object(self.cmd.subprocess, "run", side_effect=self.fake(table)):
            self.cmd._ancestor(self.cmd.time.monotonic() + 5)
        env = self.kwargs[0]["env"]
        self.assertEqual(env["LC_ALL"], "C")
        self.assertEqual(env["LANG"], "C")
        self.assertEqual(env["TZ"], "UTC0")
        self.assertNotIn("LC_TIME", env)

    def test_ps_still_gets_a_path(self):
        table = {90: (0, "Mon Dec  7 09:00:00 2026", "claude")}
        with mock.patch.dict(os.environ, {"PATH": "/usr/bin:/bin"}), \
                mock.patch.object(self.cmd.os, "getppid", return_value=90), \
                mock.patch.object(self.cmd.subprocess, "run", side_effect=self.fake(table)):
            self.cmd._ancestor(self.cmd.time.monotonic() + 5)
        self.assertEqual(self.kwargs[0]["env"]["PATH"], "/usr/bin:/bin")

    def test_non_english_start_lines_are_refused_safely(self):
        for line in ("Sa. 12 Dez. 06:57:34 2026", "sam. 12 déc. 06:57:34 2026",
                     "土 12/12 06:57:34 2026", "Mon  7 Dec 09:00:00 2026"):
            with self.subTest(line=line):
                table = {90: (0, line, "claude")}
                with mock.patch.object(self.cmd.os, "getppid", return_value=90), \
                        mock.patch.object(self.cmd.subprocess, "run", side_effect=self.fake(table)):
                    with self.assertRaises(ValueError):
                        self.cmd._ancestor(self.cmd.time.monotonic() + 5)


class HandoffThreeHopStartTests(unittest.TestCase):
    """F2: each hop compares with its own child's start, not the first parent's."""

    T0 = "Mon Dec  7 09:00:00 2026"
    T1 = "Mon Dec  7 10:00:00 2026"
    T2 = "Tue Dec  8 08:30:00 2026"

    def test_grandparent_newer_than_its_child_but_older_than_first_parent(self):
        cmd = load("lab_handoff")
        table = {90: (80, self.T2, "bash"), 80: (70, self.T0, "sh"), 70: (60, self.T1, "claude"),
                 60: (0, self.T0, "init")}

        def run(argv, **kw):
            ppid, start, comm = table[int(argv[2])]
            return subprocess.CompletedProcess(argv, 0, ("%s %s %s\n" % (ppid, start, comm)).encode())
        with mock.patch.object(cmd.os, "getppid", return_value=90), \
                mock.patch.object(cmd.subprocess, "run", side_effect=run):
            # 70 started (T1) after its child 80 (T0), though before 90 (T2).
            self.assertIsNone(cmd._ancestor(cmd.time.monotonic() + 5))


class ChatMalformedQuestionTests(unittest.TestCase):
    """F3 (FS-180F5): one malformed line never empties the feed."""

    def feed(self, tool_input):
        chat = load("chat")
        good = lambda text: {"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}
        ask = {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "name": "AskUserQuestion", "id": "a", "input": tool_input}]}}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "t.jsonl"
            path.write_text("\n".join(json.dumps(x) for x in (good("before"), ask, good("after"))) + "\n")
            return [i["text"] for i in chat.read_feed(str(path))]

    def test_each_malformed_question_shape_keeps_the_good_lines(self):
        shapes = [{"questions": ["x"]}, {"questions": 7}, {"questions": [{"question": "q", "options": 5}]},
                  {"questions": {"question": "q"}}, {"questions": [None, 3]}, {"questions": "abc"},
                  {"questions": [{"question": "q", "options": "ab"}]}]
        for shape in shapes:
            with self.subTest(shape=shape):
                texts = self.feed(shape)
                self.assertIn("before", texts)
                self.assertIn("after", texts)

    def test_a_good_question_still_lists_its_choices(self):
        chat = load("chat")
        out = chat._questions({"questions": [{"question": "Q?", "options": [{"label": "A"}, {"label": "B"}, 3]}]})
        self.assertEqual(out, "Q?\nChoices: A / B")

    def test_valid_questions_alongside_a_bad_one_are_kept(self):
        chat = load("chat")
        out = chat._questions({"questions": ["x", {"question": "Q?"}]})
        self.assertEqual(out, "Q?")


if __name__ == "__main__":
    unittest.main()
