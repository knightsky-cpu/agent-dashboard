"""FC2 canonical observer homes; all directory races are synthetic."""
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests.test_account_info import load


class CanonicalHomeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(os.path.realpath(self.temp.name))
        self.home = self.root / "home"
        self.observer = load("statusline_observer")

    def append(self, home, deduplicated):
        if deduplicated:
            return self.observer._deduplicated_append(home, "claude", b"fixture\n", {"account": {}}, 100)
        return self.observer._append(home, "claude", b"fixture\n")

    def test_f4_noncanonical_home_refused_before_any_makedirs(self):
        target = self.root / "target"
        target.mkdir(mode=0o700)
        (target / "child").mkdir(mode=0o700)
        link = self.root / "link"
        link.symlink_to(target, target_is_directory=True)
        self.home.mkdir(mode=0o700)
        paths = (os.path.relpath(self.home), str(self.home) + "/", str(self.home) + "/.",
                 str(self.home) + "/../home", str(link), str(link) + "/.", str(link) + "/child/..",
                 str(link / "new-home"), str(self.home) + "/new/..")
        for home in paths:
            for deduplicated in (False, True):
                with self.subTest(home=home, deduplicated=deduplicated), \
                        patch.object(self.observer.os, "makedirs", side_effect=AssertionError("noncanonical makedirs")):
                    self.append(home, deduplicated)
        self.assertEqual(sorted(path.name for path in target.iterdir()), ["child"])
        self.assertEqual(list(self.home.iterdir()), [])

    def test_canonical_new_home_accepts_both_append_paths_and_private_modes(self):
        for deduplicated in (False, True):
            home = self.root / ("deduplicated" if deduplicated else "plain")
            with self.subTest(deduplicated=deduplicated):
                self.append(home, deduplicated)
                self.assertEqual((home / "inbox/accounts-claude.jsonl").read_bytes(), b"fixture\n")
                self.assertEqual(home.stat().st_mode & 0o777, 0o700)

    def test_f4_changed_inode_after_open_is_refused_and_closed(self):
        self.home.mkdir(mode=0o700)
        self._race_after_open("inode")

    def test_f4_ancestor_symlink_after_open_is_refused_and_closed(self):
        self.home.mkdir(mode=0o700)
        self._race_after_open("ancestor")

    def _race_after_open(self, mode):
        opened = []
        real_open = os.open
        def swap(path, flags, *args, **kwargs):
            descriptor = real_open(path, flags, *args, **kwargs)
            if str(path) == str(self.home):
                self.assertTrue(flags & os.O_NOFOLLOW)
                self.assertTrue(flags & os.O_DIRECTORY)
                opened.append(descriptor)
                if mode == "inode":
                    self.home.rename(self.root / "previous")
                    self.home.mkdir(mode=0o700)
                else:
                    # The leaf remains a directory, but an ancestor is now a
                    # link to the very same opened inode at another real path.
                    renamed = self.root.with_name(self.root.name + "-moved")
                    self.root.rename(renamed)
                    self.root.symlink_to(renamed, target_is_directory=True)
            return descriptor
        try:
            with patch.object(self.observer.os, "open", side_effect=swap):
                self.assertIsNone(self.observer._open_home(str(self.home)))
            self.assertEqual(len(opened), 1)
            with self.assertRaises(OSError):
                os.fstat(opened[0])
        finally:
            if mode == "ancestor" and self.root.is_symlink():
                target = self.root.resolve()
                self.root.unlink()
                target.rename(self.root)
            # Close a descriptor returned by the unfixed implementation too.
            for descriptor in opened:
                try:
                    os.close(descriptor)
                except OSError:
                    pass

    def test_f4_fresh_lstat_device_and_inode_both_must_match(self):
        self.home.mkdir(mode=0o700)
        lstat = os.lstat
        for field in (1, 2):
            def changed(path, *args, **kwargs):
                info = lstat(path, *args, **kwargs)
                if str(path) == str(self.home):
                    parts = list(info)
                    parts[field] += 1
                    return os.stat_result(parts)
                return info
            with self.subTest(field=field), patch.object(self.observer.os, "lstat", side_effect=changed):
                descriptor = self.observer._open_home(str(self.home))
                if descriptor is not None:
                    os.close(descriptor)
                self.assertIsNone(descriptor)

    def test_post_open_lstat_failure_closes_descriptor(self):
        self.home.mkdir(mode=0o700)
        real_open, real_lstat = os.open, os.lstat
        opened = []
        def capture(*args, **kwargs):
            result = real_open(*args, **kwargs)
            opened.append(result)
            return result
        def fail(*args, **kwargs):
            if opened:
                raise OSError("fixture changed")
            return real_lstat(*args, **kwargs)
        with patch.object(self.observer.os, "open", side_effect=capture), \
                patch.object(self.observer.os, "lstat", side_effect=fail):
            with self.assertRaises(OSError):
                self.observer._open_home(str(self.home))
        self.assertEqual(len(opened), 1)
        with self.assertRaises(OSError):
            os.fstat(opened[0])

    def test_main_is_silent_for_noncanonical_home(self):
        payload = io.BytesIO(json.dumps({"rate_limits": {"five_hour": {"used_percentage": 10}}}).encode())
        self.assertEqual(self.observer.main("claude", payload,
            {"LAB_COLLECTOR_HOME": str(self.home) + "/."}, clock=lambda: 100), 0)
        self.assertFalse(self.home.exists())
