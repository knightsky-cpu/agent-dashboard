"""FC2b command lookup and shebang controls; only copied fixture binaries."""
from contextlib import ExitStack
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

from tests.test_account_info import load, trusted_fixture_ancestors


class CommandControlTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(os.path.realpath(self.stack.enter_context(tempfile.TemporaryDirectory())))
        self.stack.enter_context(trusted_fixture_ancestors(self.root))
        self.af = load("accounts_feed")
        self.bin = self.root / "bin"
        self.bin.mkdir(mode=0o700)
        self.native = self.binary(self.bin / "node")
        self.binary(self.bin / "env")

    def binary(self, path):
        shutil.copyfile(sys.executable, path)
        path.chmod(0o700)
        return path

    def plan(self, first, folders=None):
        script = self.bin / "claude"
        script.write_bytes(first + b"\nprint('fixture-ok')\n")
        script.chmod(0o700)
        environment = {"PATH": os.pathsep.join(str(folder) for folder in (folders or [self.bin]))}
        return self.af._command_execution(str(script), self.af.CLAUDE_ACCOUNT_ARGV, environment)

    def test_env_lookup_skips_directories_and_nonregular_candidates(self):
        for kind in ("directory", "fifo"):
            with self.subTest(kind=kind):
                earlier = self.root / kind
                earlier.mkdir(mode=0o700)
                candidate = earlier / "node"
                if kind == "directory":
                    candidate.mkdir(mode=0o700)
                else:
                    os.mkfifo(candidate, 0o700)
                plan = self.plan(b"#!" + os.fsencode(self.bin / "env") + b" node", [earlier, self.bin])
                self.assertEqual(plan, (str(self.native), [str(self.native), str(self.bin / "claude")]
                                       + list(self.af.CLAUDE_ACCOUNT_ARGV[1:])))

    def test_existing_interpreter_filenames_with_low_high_and_del_bytes_are_refused(self):
        for suffix in ("\r", "\x7f", "\u00a0"):
            with self.subTest(suffix=repr(suffix)):
                target = self.binary(self.bin / ("node" + suffix))
                self.assertIsNone(self.plan(b"#!" + os.fsencode(target)))

    def test_existing_relative_interpreter_path_is_refused(self):
        self.assertIsNone(self.plan(b"#!" + os.fsencode(self.native).lstrip(b"/")))

    def test_env_alias_without_name_cannot_run_env_directly(self):
        alias = self.bin / "myenv"
        alias.symlink_to(self.bin / "env")
        self.assertIsNone(self.plan(b"#!" + os.fsencode(alias)))

    def test_env_name_with_path_or_disallowed_character_is_refused(self):
        self.binary(self.bin / "node$name")
        nested = self.bin / "child"
        nested.mkdir(mode=0o700)
        self.binary(nested / "node")
        for name in (b"child/node", b"node$name"):
            with self.subTest(name=name):
                first = b"#!" + os.fsencode(self.bin / "env") + b" " + name
                self.assertLessEqual(len(first) + 1, 127)
                self.assertIsNone(self.plan(first))

    def test_existing_option_like_env_name_is_refused(self):
        self.binary(self.bin / "-node")
        self.assertIsNone(self.plan(b"#!" + os.fsencode(self.bin / "env") + b" -node"))

    def test_env_multicall_alias_cannot_select_env_as_name(self):
        self.binary(self.bin / "multicall")
        env = self.bin / "env"
        env.unlink()
        env.symlink_to(self.bin / "multicall")
        self.assertIsNone(self.plan(b"#!" + os.fsencode(env) + b" env"))

    def test_earlier_untrusted_executable_refuses_instead_of_falling_through(self):
        earlier = self.root / "earlier"
        earlier.mkdir(mode=0o700)
        self.binary(earlier / "node").chmod(0o777)
        self.assertIsNone(self.plan(b"#!" + os.fsencode(self.bin / "env") + b" node", [earlier, self.bin]))
