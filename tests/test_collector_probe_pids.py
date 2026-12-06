"""Root PID retention using an entirely invented process tree."""
from contextlib import ExitStack
import importlib.util
import subprocess
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase, ROOT


GUARDS = ExitStack()


def setUpModule():
    for name in ("run", "Popen"):
        GUARDS.enter_context(patch.object(subprocess, name, side_effect=AssertionError("no subprocess")))


def tearDownModule():
    GUARDS.close()


class RootPidTests(CollectorCase):
    def test_groups_keep_sorted_roots_excluding_helpers_and_nested_agents(self):
        spec = importlib.util.spec_from_file_location("probe_c2", str(ROOT / "skill/scripts/probe.py"))
        probe = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(probe)
        table = {
            303: dict(ppid=1, tool="codex", up=20, cpu=1.0, rss=10),
            101: dict(ppid=1, tool="codex", up=40, cpu=2.0, rss=20),
            102: dict(ppid=101, tool="codex", up=10, cpu=3.0, rss=30),
            103: dict(ppid=102, tool="other", up=5, cpu=4.0, rss=40),
            202: dict(ppid=1, tool="claude", up=30, cpu=0.0, rss=50),
        }
        with ExitStack() as stack:
            for name, value in (
                    ("process_table", table), ("cwd_names", {303: "lane-1", 101: "lane-1"}),
                    ("tmux_panes", {}), ("claude_register", {202: {"name": "lane-2", "state": "busy"}}),
                    ("open_files", {})):
                stack.enter_context(patch.object(probe, name, return_value=value))
            stack.enter_context(patch.object(probe, "USER_NAMES", set()))
            stack.enter_context(patch.object(probe, "sh", side_effect=AssertionError("no commands")))
            stack.enter_context(patch.object(probe, "open", side_effect=AssertionError("no reads"), create=True))
            stack.enter_context(patch.object(probe.os, "stat", side_effect=AssertionError("no stat")))
            stack.enter_context(patch.object(probe.time, "time", return_value=1000))
            groups = probe.processes(False)
        self.assertEqual([group["pids"] for group in groups], [[202], [101, 303]])
        self.assertTrue(all("roots" not in group for group in groups))
        self.assertEqual((groups[1]["n"], groups[1]["procs"], groups[1]["cpu"], groups[1]["rss"]),
                         (2, 4, 10.0, 100))

    def test_subprocess_guard_is_active(self):
        for function in (subprocess.run, subprocess.Popen):
            with self.assertRaisesRegex(AssertionError, "no subprocess"):
                function(["never-executed"])


if __name__ == "__main__":
    unittest.main()
