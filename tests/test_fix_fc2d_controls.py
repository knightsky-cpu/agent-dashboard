"""Named review controls, including independently injected observer stat fields."""
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

from tests.test_account_info import load, reading
from tests.test_collector_spool import CollectorCase
from tests.test_collector_worktrees import data as worktrees


class StructuralControlTests(CollectorCase):
    def test_named_post_filter_validators_refuse_without_reservation(self):
        self.home = Path(os.path.realpath(self.home))
        self.config()
        writer = self.spool()
        cases = [
            ("M23", "host.sample", dict(procs=[dict(tool="codex", label="lane-1", wt="abcdef123456")]),
             "sampler", "abcdef123456"),
            ("M24", "accounts.reading", reading(), "account-reader", "claude"),
            ("M25", "host.vitals", dict(v=1, gpu=dict(kind="none")), "vitals", "none"),
            ("M32", "git.worktrees", worktrees(), "sampler", "aaaaaaaaaaaa"),
            ("M39", "compaction", dict(harness="codex", session_id="session-a", window_number=1.5),
             "codex-rollout", "fixture-user"),
        ]
        cases[3][2]["repos"][0]["worktrees"][0]["id"] = "aaaaaaaaaaaa"
        for mutant, kind, data, adapter, private in cases:
            with self.subTest(control=mutant), patch.object(self.collector, "USER_NAMES", {private}):
                before, sequence = self.snapshot(), writer.state["host_seq"]
                with self.assertRaises(ValueError):
                    writer.emit(kind, data, 100, 1, adapter=adapter)
                self.assertEqual(writer.state["host_seq"], sequence)
                self.assertEqual(self.snapshot(), before)


class ObserverModeTests(unittest.TestCase):
    def test_fresh_non_directory_mode_is_refused_even_with_same_identity(self):
        with tempfile.TemporaryDirectory() as scratch:
            home = Path(os.path.realpath(scratch)) / "home"
            home.mkdir(mode=0o700)
            observer = load("statusline_observer")
            real_open, real_lstat = os.open, os.lstat
            opened = []

            def capture(*args, **kwargs):
                descriptor = real_open(*args, **kwargs)
                opened.append(descriptor)
                return descriptor

            def changed_mode(path, *args, **kwargs):
                info = real_lstat(path, *args, **kwargs)
                if opened and str(path) == str(home):
                    parts = list(info)
                    parts[0] = stat.S_IFREG | 0o700
                    return os.stat_result(parts)
                return info

            with patch.object(observer.os, "open", side_effect=capture), \
                    patch.object(observer.os, "lstat", side_effect=changed_mode):
                result = observer._open_home(home)
            if result is not None:
                os.close(result)
            self.assertIsNone(result)
            self.assertEqual(len(opened), 1)
            with self.assertRaises(OSError):
                os.fstat(opened[0])
            self.assertEqual(list(home.iterdir()), [])
