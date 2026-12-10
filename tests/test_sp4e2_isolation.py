"""Registry isolation regressions; every home and identity is invented."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests.registry_isolation import isolated_registry
from tests.test_account_info import load
from tests import test_accounts_feed as feed_tests


@isolated_registry
class SuiteIsolationTests(unittest.TestCase):
    def test_account_fixture_replaces_the_inherited_registry_home(self):
        shared = feed_tests.af
        with tempfile.TemporaryDirectory() as folder:
            inherited = str(Path(folder) / "inherited")
            directory = shared._CheckRegistry._directory

            def checked(create=False):
                self.assertNotEqual(os.environ.get("LAB_COLLECTOR_HOME"), inherited,
                                    "account fixture inherited the registry home")
                return directory(create)

            with patch.dict(os.environ, {"LAB_COLLECTOR_HOME": inherited}), \
                    patch.object(shared, "_local_start_key", return_value="fixture-start"), \
                    patch.object(shared._CheckRegistry, "_directory", side_effect=checked):
                result = unittest.TestResult()
                feed_tests.SubprocessRunnerTests("test_no_shell_stdin_devnull_stderr_devnull_timeout").run(result)
            self.assertEqual(result.errors + result.failures, [])

    def test_suite_guard_rejects_registry_resolution_outside_temporary_root(self):
        af = load("accounts_feed")
        outside = Path(__file__).resolve().parents[1] / "skill/invented-home"
        for explicit in (True, False):
            with self.subTest(explicit=explicit), patch.dict(os.environ, {"HOME": str(outside)}):
                if explicit:
                    os.environ["LAB_COLLECTOR_HOME"] = str(outside)
                else:
                    os.environ.pop("LAB_COLLECTOR_HOME", None)
                with patch.object(os, "open", side_effect=AssertionError("filesystem reached")) as opened, \
                        patch.object(os.path, "expanduser", side_effect=AssertionError("home lookup reached")) as expanded:
                    with self.assertRaisesRegex(AssertionError, "temporary"):
                        af._CheckRegistry._directory(create=True)
                opened.assert_not_called()
                expanded.assert_not_called()
