"""Trusted path edge cases use copied fixture binaries, never account tools."""
import os
import unittest

from tests import test_fix_fc2b_commands as fixtures


class CommandEdgeTests(unittest.TestCase):
    setUp = fixtures.CommandControlTests.setUp
    binary = fixtures.CommandControlTests.binary
    plan = fixtures.CommandControlTests.plan

    def test_trailing_slash_on_file_or_alias_is_refused(self):
        multicall = self.binary(self.bin / "multicall")
        alias = self.bin / "env"
        alias.unlink()
        alias.symlink_to(multicall)
        uid = os.getuid()
        for path in (self.native, alias):
            with self.subTest(file=path.name):
                self.assertIsNone(self.af._command_target(str(path) + "/", uid, None))
                self.assertIsNone(self.plan(b"#!" + os.fsencode(path) + b"/"))
        linked = self.bin / "linked"
        linked.symlink_to(str(self.native) + "/")
        self.assertIsNone(self.af._command_target(str(linked), uid, None))
        self.assertEqual(self.af._command_target(str(self.native), uid, None), str(self.native))
        self.assertEqual(self.af._command_target(str(self.bin) + "/", uid, None, directory=True),
                         str(self.bin))

    def test_missing_path_refuses_env_and_native_plans(self):
        script = self.bin / "claude"
        script.write_bytes(b"#!" + os.fsencode(self.bin / "env") + b" node\n")
        script.chmod(0o700)
        for path in (script, self.native):
            with self.subTest(file=path.name):
                self.assertIsNone(self.af._command_execution(str(path), self.af.CLAUDE_ACCOUNT_ARGV, {}))
