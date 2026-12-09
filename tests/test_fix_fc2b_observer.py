"""FC2b observer ownership checks use invented stat results only."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests.test_account_info import load


class ObserverOwnershipTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(os.path.realpath(self.temp.name)) / "home"
        self.home.mkdir(mode=0o700)
        self.observer = load("statusline_observer")

    def foreign_owner(self, descriptor):
        info = self.real_fstat(descriptor)
        if info.st_ino == self.home.stat().st_ino:
            values = list(info)
            values[4] = os.getuid() + 1
            return os.stat_result(values)
        return info

    def test_foreign_owned_home_is_refused_by_open_home_and_descriptor_closed(self):
        self.real_fstat = os.fstat
        real_open = os.open
        opened = []
        def track(*args, **kwargs):
            descriptor = real_open(*args, **kwargs)
            opened.append(descriptor)
            return descriptor
        with patch.object(self.observer.os, "fstat", side_effect=self.foreign_owner), \
                patch.object(self.observer.os, "open", side_effect=track):
            result = self.observer._open_home(self.home)
        if result is not None:
            os.close(result)
        self.assertIsNone(result)
        self.assertEqual(len(opened), 1)
        with self.assertRaises(OSError):
            self.real_fstat(opened[0])
        self.assertEqual(list(self.home.iterdir()), [])

    def test_foreign_owned_home_blocks_plain_append_before_inbox_creation(self):
        self.real_fstat = os.fstat
        with patch.object(self.observer.os, "fstat", side_effect=self.foreign_owner):
            self.observer._append(self.home, "claude", b"fixture\n")
        self.assertEqual(list(self.home.iterdir()), [])
