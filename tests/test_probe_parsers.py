import builtins
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import probe


def local_stamp(year, month, day, hour, minute, second):
    return time.mktime((year, month, day, hour, minute, second, 0, 0, -1))


class ProbeParserTests(unittest.TestCase):
    def test_etime_seconds(self):
        for text, seconds in (
            ("05", 5),
            ("01:05", 65),
            ("02:01:05", 7265),
            ("3-02:01:05", 266465),
        ):
            with self.subTest(text=text):
                self.assertEqual(probe.etime_seconds(text), seconds)

    def test_cputime_seconds(self):
        for text, seconds in (
            ("0:01.50", 1.50),
            ("12:34.56", 754.56),
            ("1:02:03.04", 3723.04),
            ("2-01:02:03.00", 176523.00),
        ):
            with self.subTest(text=text):
                self.assertAlmostEqual(probe.cputime_seconds(text), seconds)

    def test_short_folder(self):
        with patch.object(probe, "HOMES", {"/synthetic/home"}):
            for path, label in (
                ("/synthetic/home", "home"),
                ("/", "home"),
                ("relative/alpha", "home"),
                ("/projects/alpha", "alpha"),
            ):
                with self.subTest(path=path):
                    self.assertEqual(probe.short_folder(path), label)


class ProbeLogTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.now = local_stamp(2026, 12, 6, 9, 16, 0)
        self.agy_log = self.root / "antigravity-cli" / "log" / "cli-x.log"
        self.codex_log = (
            self.root / ".codex" / "sessions" / "2026" / "01" / "01" / "rollout-x.jsonl"
        )
        for log in (self.agy_log, self.codex_log):
            log.parent.mkdir(parents=True, exist_ok=True)

        def synthetic_open(path, *args, **kwargs):
            self.assertIn(Path(path), (self.agy_log, self.codex_log))
            return builtins.open(path, *args, **kwargs)

        file_patch = patch("probe.open", side_effect=synthetic_open, create=True)
        file_patch.start()
        self.addCleanup(file_patch.stop)
        command_patch = patch.object(probe, "sh", side_effect=AssertionError("unexpected command"))
        command_patch.start()
        self.addCleanup(command_patch.stop)

    def test_glog_times_reads_synthetic_stamps(self):
        self.agy_log.write_text(
            "I1206 09:15:03.123 synthetic\n"
            "W1206 09:15:40.456 synthetic\n"
            "unstamped synthetic line\n"
        )
        self.assertEqual(
            probe.glog_times(str(self.agy_log), self.now),
            [local_stamp(2026, 12, 6, 9, 15, 3), local_stamp(2026, 12, 6, 9, 15, 40)],
        )

    def test_glog_times_wraps_december_to_previous_year(self):
        self.agy_log.write_text(
            "I1231 23:59:03.123 synthetic\n"
            "I0101 00:00:10.123 synthetic\n"
        )
        now = local_stamp(2027, 1, 1, 0, 1, 0)
        self.assertEqual(
            probe.glog_times(str(self.agy_log), now),
            [local_stamp(2026, 12, 31, 23, 59, 3), local_stamp(2027, 1, 1, 0, 0, 10)],
        )

    def test_claude_activity_uses_register_state(self):
        for state, expected in (
            ("busy", "busy"), ("waiting", "wait"), ("idle", "idle"), ("unknown", None)
        ):
            with self.subTest(state=state):
                self.assertEqual(probe.activity("claude", [], state, self.now), (expected, None))

    def test_agy_activity_five_recent_stamps_is_busy(self):
        self.agy_log.write_text("I1206 09:15:03.123 synthetic\n" * 5)
        self.assertEqual(probe.activity("agy", [str(self.agy_log)], "", self.now), ("busy", 57))

    def test_agy_activity_two_recent_stamps_is_idle(self):
        self.agy_log.write_text("I1206 09:15:03.123 synthetic\n" * 2)
        self.assertEqual(probe.activity("agy", [str(self.agy_log)], "", self.now), ("idle", 57))

    def test_agy_activity_ignores_nonmatching_path(self):
        self.assertEqual(
            probe.activity("agy", [str(self.root / "other.log")], "", self.now), (None, None)
        )

    def test_codex_activity_uses_session_log_age(self):
        self.codex_log.write_text("{}\n")
        for age, expected in ((179, "busy"), (180, "busy"), (181, "idle")):
            with self.subTest(age=age):
                modified = self.now - age
                os.utime(self.codex_log, (modified, modified))
                synthetic_stat = self.codex_log.stat()
                with patch.object(probe.os, "stat", return_value=synthetic_stat) as read_stat:
                    result = probe.activity("codex", [str(self.codex_log)], "", self.now)
                read_stat.assert_called_once_with(str(self.codex_log))
                self.assertEqual(result, (expected, age))

    def test_codex_activity_without_matching_log_is_unknown(self):
        self.assertEqual(
            probe.activity("codex", [str(self.root / "other.jsonl")], "", self.now), (None, None)
        )


if __name__ == "__main__":
    unittest.main()
