"""FC2 account execution uses only invented scripts and copied native binaries."""
from contextlib import ExitStack
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from tests.registry_isolation import isolated_registry
from unittest.mock import patch

from tests.test_account_info import load, trusted_fixture_ancestors


@isolated_registry
class BinaryExecutionTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.temp = Path(os.path.realpath(self.stack.enter_context(tempfile.TemporaryDirectory())))
        self.stack.enter_context(trusted_fixture_ancestors(self.temp))
        self.af = load("accounts_feed")
        self.stack.enter_context(patch.object(self.af, "_local_start_key", return_value="fixture-start"))
        self.bin = self.temp / "bin"
        self.bin.mkdir(mode=0o700)
        self.native = self.bin / "node"
        shutil.copyfile(sys.executable, self.native)
        self.native.chmod(0o700)
        self.stack.enter_context(patch.dict(os.environ, {
            "PATH": str(self.bin), "HOME": str(self.temp),
            "LAB_COLLECTOR_HOME": str(self.temp / "collector")}, clear=True))

    def script(self, first, name="claude"):
        path = self.bin / name
        path.write_bytes(first + b"print('fixture-ok')\n")
        path.chmod(0o700)
        return path

    def runners(self):
        return (self.af.CommandRunner(), self.af.subprocess_runner)

    def refused(self, first):
        self.script(first)
        for runner in self.runners():
            with patch.object(subprocess, "Popen", side_effect=AssertionError("refused file spawned")):
                self.assertEqual(runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"), (127, b""))

    def test_f1_scripted_env_is_never_executed(self):
        # Even if env is a script, only the verified node binary may execute.
        self.script(b"#!" + os.fsencode(self.native) + b"\n", "env")
        script = self.script(b"#!" + os.fsencode(self.bin / "env") + b" node\n")
        real_spawn = subprocess.Popen
        def checked(argv, **kwargs):
            self.assertEqual(kwargs["executable"], str(self.native))
            self.assertEqual(argv, [str(self.native), str(script)] + list(self.af.CLAUDE_ACCOUNT_ARGV[1:]))
            return real_spawn(argv, **kwargs)
        for runner in self.runners():
            with patch.object(subprocess, "Popen", side_effect=checked):
                self.assertEqual(runner(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"), (0, b"fixture-ok\n"))

    def test_fixture_execution_does_not_spawn_a_platform_identity_reader(self):
        with patch.object(self.af.sys, "platform", "darwin"):
            self.test_f1_scripted_env_is_never_executed()

    def test_f2_only_ascii_space_and_tab_separate_words(self):
        for separator in (b"\r", b"\v", b"\f", b"\xc2\xa0", b"\xe2\x80\x83"):
            with self.subTest(separator=separator):
                self.refused(b"#!" + os.fsencode(self.native) + separator + b"\n")
        for separator in (b" ", b"\t", b" \t "):
            self.script(b"#!/usr/bin/env" + separator + b"node\n")
            with self.subTest(separator=separator):
                self.assertEqual(self.af.CommandRunner()(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"),
                                 (0, b"fixture-ok\n"))

    def test_f3_long_shebangs_are_refused(self):
        prefix = b"#!" + os.fsencode(self.native)
        for size in (128, 255, 256, 4096):
            with self.subTest(size=size):
                self.refused(prefix + b" " * (size - len(prefix) - 1) + b"\n")

    def test_exact_127_byte_line_and_unterminated_line(self):
        prefix = b"#!" + os.fsencode(self.native)
        self.script(prefix + b" " * (126 - len(prefix)) + b"\n")
        self.assertEqual(self.af.CommandRunner()(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"),
                         (0, b"fixture-ok\n"))
        command = self.script(prefix)
        command.write_bytes(prefix)
        with patch.object(subprocess, "Popen", side_effect=AssertionError("unterminated script spawned")):
            # No newline is a valid first line only if the entire file is a
            # supported shebang; the native interpreter then receives the file.
            plan = self.af._command_execution(str(command), self.af.CLAUDE_ACCOUNT_ARGV,
                                              self.af.command_environment())
        self.assertEqual(plan, (str(self.native), [str(self.native), str(command)] + list(self.af.CLAUDE_ACCOUNT_ARGV[1:])))

    def test_native_binary_keeps_original_argv_and_executable(self):
        command = self.bin / "claude"
        shutil.copyfile(self.native, command)
        command.chmod(0o700)
        argv = ("claude", "-I", "-c", "print('fixture-native')")
        real_spawn = subprocess.Popen
        with patch.object(self.af, "FIXED_COMMANDS", (argv,)), \
                patch.object(subprocess, "Popen", wraps=real_spawn) as spawn:
            self.assertEqual(self.af.CommandRunner()(argv, 2, self.temp / "work"), (0, b"fixture-native\n"))
        self.assertEqual(spawn.call_args.args[0], list(argv))
        self.assertEqual(spawn.call_args.kwargs["executable"], str(command))

    def test_nonbinary_nested_script_and_disallowed_forms_are_refused(self):
        self.script(b"#!/usr/bin/env node\n", "nested")
        for first in (b"not-a-binary\n", b"#!relative\n", b"#! /bin/sh\n", b"#!/bin/sh -e\n",
                      b"#!/bin/sh a=b\n", b"#!/bin/sh a;b\n", b"#!/usr/bin/env\n",
                      b"#!/usr/bin/env -S node\n", b"#!/usr/bin/env node extra\n",
                      b"#!/usr/bin/env .\n", b"#!/usr/bin/env ..\n", b"#!/usr/bin/env env\n",
                      b"#!/usr/bin/env -node\n", b"#!/usr/bin/env nested\n",
                      b"#!" + os.fsencode(self.bin / "nested") + b"\n"):
            with self.subTest(first=first):
                self.refused(first)

    def test_env_name_alphabet_and_alias_to_env(self):
        for name in ("node-name", "node+name", "node.name", "node_name"):
            target = self.bin / name
            shutil.copyfile(self.native, target)
            target.chmod(0o700)
            self.script(b"#!/usr/bin/env " + name.encode() + b"\n")
            with self.subTest(name=name):
                self.assertEqual(self.af.CommandRunner()(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"),
                                 (0, b"fixture-ok\n"))
        env = self.bin / "env"
        shutil.copyfile(self.native, env)
        env.chmod(0o700)
        (self.bin / "alias").symlink_to(env)
        self.refused(b"#!/usr/bin/env alias\n")

    def test_refused_command_reports_provider_missing(self):
        self.script(b"#!/bin/sh -e\n")
        reader_module = load("account_reader")
        reader = reader_module.Reader(self.temp / "work", runner=self.af.CommandRunner(), clock=lambda: 100)
        with patch.object(subprocess, "Popen", side_effect=AssertionError("refused file spawned")):
            reader._job("claude_account", self.af.CLAUDE_ACCOUNT_ARGV, reader_module.af.parse_claude_account)
        self.assertEqual(reader.cache["claude_account"]["error"], "missing")
        self.assertEqual(reader._reading("claude")["account"], {"state": "unknown"})

    def test_unreadable_and_nonbinary_interpreters_are_unavailable(self):
        self.script(b"#!/usr/bin/env node\n")
        self.native.write_bytes(b"not-a-binary\n")
        self.refused(b"#!/usr/bin/env node\n")
        with patch("builtins.open", side_effect=OSError("fixture unreadable")):
            self.assertEqual(self.af.CommandRunner()(self.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp / "work"), (127, b""))

    def test_all_supported_magics_and_other_bytes(self):
        for magic in (b"\x7fELF", b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe",
                      b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca"):
            command = self.script(magic)
            with self.subTest(magic=magic):
                self.assertEqual(self.af._command_execution(str(command), self.af.CLAUDE_ACCOUNT_ARGV,
                                                           {"PATH": str(self.bin)}),
                                 (str(command), list(self.af.CLAUDE_ACCOUNT_ARGV)))
        for byte in list(range(0x21)) + list(range(0x7f, 0x100)):
            if byte in (9, 10, 32):
                continue
            with self.subTest(byte=byte):
                self.refused(b"#!" + os.fsencode(self.native) + bytes([byte]) + b"\n")


if __name__ == "__main__":
    unittest.main()
