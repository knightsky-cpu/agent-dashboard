from contextlib import ExitStack
from pathlib import Path
import sys
import unittest
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import probe


class DecideActivityTests(unittest.TestCase):
    def test_busy_reading_is_observed_for_each_tool(self):
        for tool in ("claude", "agy", "codex"):
            with self.subTest(tool=tool):
                self.assertEqual(
                    probe.decide_activity(["busy"], tool, 50), ("busy", "observed")
                )

    def test_idle_below_cpu_threshold_is_observed(self):
        for tool in ("codex", "agy"):
            with self.subTest(tool=tool):
                self.assertEqual(
                    probe.decide_activity(["idle"], tool, 4.9), ("idle", "observed")
                )

    def test_idle_at_cpu_threshold_becomes_inferred_busy(self):
        for tool in ("codex", "agy"):
            with self.subTest(tool=tool):
                self.assertEqual(
                    probe.decide_activity(["idle"], tool, 5.0), ("busy", "inferred")
                )

    def test_claude_idle_stays_observed_at_high_cpu(self):
        self.assertEqual(
            probe.decide_activity(["idle"], "claude", 50), ("idle", "observed")
        )

    def test_wait_precedes_idle_even_at_high_cpu(self):
        for tool in ("claude", "agy", "codex"):
            with self.subTest(tool=tool):
                self.assertEqual(
                    probe.decide_activity(["idle", "wait"], tool, 50),
                    ("wait", "observed"),
                )

    def test_busy_precedes_wait_and_idle(self):
        for tool in ("claude", "agy", "codex"):
            with self.subTest(tool=tool):
                self.assertEqual(
                    probe.decide_activity(["idle", "wait", "busy"], tool, 50),
                    ("busy", "observed"),
                )

    def test_missing_activity_stays_unknown_even_at_high_cpu(self):
        for tool in ("claude", "agy", "codex"):
            with self.subTest(tool=tool):
                self.assertEqual(probe.decide_activity([], tool, 50), (None, None))


class ProcessActivityBasisTests(unittest.TestCase):
    def test_groups_include_observed_and_unknown_activity_basis(self):
        table = {
            101: {"ppid": 1, "tool": "claude", "up": 60, "cpu": 0.0, "rss": 1024},
            202: {"ppid": 1, "tool": "codex", "up": 30, "cpu": 0.0, "rss": 2048},
        }
        register = {101: {"name": "lane-1", "state": "busy"}}
        patches = [
            patch.object(probe, "process_table", return_value=table),
            patch.object(probe, "cwd_names", return_value={202: "/synthetic/lane-2"}),
            patch.object(probe, "tmux_panes", return_value={}),
            patch.object(probe, "claude_register", return_value=register),
            patch.object(probe, "open_files", return_value={202: []}),
            patch.object(probe, "USER_NAMES", set()),
            patch.object(probe, "HOMES", {"/synthetic/home"}),
            patch.object(probe.time, "time", return_value=1000),
            patch.object(probe, "sh", side_effect=AssertionError("unexpected command")),
            patch("probe.open", side_effect=AssertionError("unexpected file read"), create=True),
            patch.object(probe.os, "stat", side_effect=AssertionError("unexpected stat")),
        ]
        with ExitStack() as stack:
            for context in patches:
                stack.enter_context(context)
            groups = probe.processes(False)

        self.assertEqual(len(groups), 2)
        for group, tool, act, basis in (
            (groups[0], "claude", "busy", "observed"),
            (groups[1], "codex", None, None),
        ):
            with self.subTest(tool=tool):
                self.assertEqual(group["act_basis"], basis)
                self.assertEqual(group["tool"], tool)
                self.assertEqual(group["act"], act)
                self.assertIsNone(group["quiet"])


if __name__ == "__main__":
    unittest.main()
