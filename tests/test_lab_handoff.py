"""Invented ancestor metadata and private temporary inboxes only."""
import contextlib
import builtins
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import stat
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
START = (2026, 12, 7, '09:00:00')
LSTART = b'Mon Dec  7 09:00:00 2026'


class HandoffCommandTests(unittest.TestCase):
    def setUp(self):
        path = ROOT / 'skill/scripts/lab_handoff.py'
        self.assertTrue(path.exists(), 'handoff command is missing')
        spec = importlib.util.spec_from_file_location('synthetic_handoff', path)
        self.command = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.command)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / 'home'

    def invoke(self, argv=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            result = self.command.main(['--to', 'beta', '--label', 'lane-1'] if argv is None else argv,
                                       {'LAB_COLLECTOR_HOME': str(self.home)})
        self.assertEqual((result, out.getvalue(), err.getvalue()), (0, '', ''))

    def test_topmost_agent_crosses_nonagent_parents_and_writes_only_four_fields(self):
        # Choosing the nearest agent or stopping at a shell loses the true sender.
        tree = {90: (80, 'bash', START), 80: (70, 'codex', START), 70: (60, 'sh', START),
                60: (50, 'claude', START), 50: (0, 'init', START)}
        with patch.object(self.command.os, 'getppid', return_value=90), \
                patch.object(self.command, '_parent', side_effect=lambda pid, deadline: tree[pid]):
            self.invoke()
        path = self.home / 'inbox/handoff.jsonl'
        self.assertEqual(path.read_bytes(), b'{"from_pid":60,"from_tool":"claude","to":"beta","label":"lane-1"}\n')
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)

    def test_all_tools_and_exact_command_names(self):
        for tool in ('claude', 'codex', 'agy'):
            with self.subTest(tool=tool), patch.object(self.command.os, 'getppid', return_value=12), \
                    patch.object(self.command, '_parent', side_effect=lambda pid, deadline: (0, tool, START)):
                self.invoke()
        lines = (self.home / 'inbox/handoff.jsonl').read_text().splitlines()
        self.assertEqual([json.loads(line)['from_tool'] for line in lines], ['claude', 'codex', 'agy'])
        for tool in ('codex-helper', 'claudeish', 'python'):
            with patch.object(self.command, '_parent', return_value=(0, tool, START)):
                self.invoke()
        self.assertEqual(len((self.home / 'inbox/handoff.jsonl').read_text().splitlines()), 3)

    def test_declared_sender_accepts_every_argument_order_and_keeps_caller(self):
        import itertools
        pairs = [('--to', 'beta'), ('--label', 'review-lane-1'), ('--from', 'alpha')]
        with patch.object(self.command, '_ancestor', return_value=(42, 'claude')):
            for order in itertools.permutations(pairs):
                self.invoke([part for pair in order for part in pair])
        rows = [json.loads(line) for line in (self.home / 'inbox/handoff.jsonl').read_text().splitlines()]
        self.assertEqual(rows, [dict(from_pid=42, from_tool='claude', to='beta',
                                    label='review-lane-1', **{'from': 'alpha', 'declared': True})] * 6)

    def test_declared_sender_fails_closed_before_ancestry_and_needs_agent(self):
        with patch.object(self.command, '_ancestor', return_value=(42, 'claude')) as ancestor:
            for value in ('', 'Alpha', 'a' * 33, '../alpha', 'alpha.local', '192-0-2-1', 'fd00::1'):
                self.invoke(['--from', value, '--to', 'beta', '--label', 'build-lane-1'])
            for args in (['--from', 'alpha', '--to', 'beta', '--to', 'gamma'],
                         ['--from', 'alpha', '--label', 'x', '--label', 'y'],
                         ['--to', 'beta', '--label', 'x', '--other', 'alpha'],
                         ['--from', 'alpha', '--to', 'beta', '--label', 'x', '--from', 'gamma']):
                self.invoke(args)
            ancestor.assert_not_called()
        with patch.object(self.command, '_ancestor', return_value=None):
            self.invoke(['--from', 'alpha', '--to', 'beta', '--label', 'x'])
        self.assertFalse(self.home.exists())

    def test_declared_sender_machine_id_boundaries(self):
        with patch.object(self.command, '_ancestor', return_value=(42, 'codex')):
            for value in ('a', 'b' * 32):
                self.invoke(['--from', value, '--to', 'beta', '--label', 'build-lane-1'])
        rows = [json.loads(line) for line in (self.home / 'inbox/handoff.jsonl').read_text().splitlines()]
        self.assertEqual([row['from'] for row in rows], ['a', 'b' * 32])

    def test_valid_maximum_target_label_and_existing_file_mode(self):
        with patch.object(self.command, '_parent', return_value=(0, 'agy', START)):
            self.invoke(['--label', 'a' * 64, '--to', 'b' * 32])
            path = self.home / 'inbox/handoff.jsonl'
            self.assertEqual(json.loads(path.read_text())['label'], 'a' * 64)
            self.assertEqual(json.loads(path.read_text())['to'], 'b' * 32)
            path.chmod(0o777)
            self.invoke()
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_no_ancestor_cycle_or_failed_lookup_writes_nothing(self):
        for answer in ((0, 'bash', START), (22, 'bash', START), (22, 'codex', START)):
            with patch.object(self.command.os, 'getppid', return_value=22), \
                    patch.object(self.command, '_parent', return_value=answer):
                self.invoke()
        # An incomplete chain must not claim a lower agent is the highest one.
        with patch.object(self.command, '_parent', side_effect=[(23, 'codex', START), OSError('invented')]):
            self.invoke()
        with patch.object(self.command, '_parent', side_effect=KeyboardInterrupt()):
            self.invoke()
        self.assertFalse(self.home.exists())

    def test_arguments_fail_closed_and_quiet_before_looking_at_processes(self):
        with patch.object(self.command, '_parent', return_value=(0, 'codex', START)):
            for args in ([], ['--help'], ['--to', 'BETA', '--label', 'lane-1'],
                         ['--to', '192-0-2-1', '--label', 'lane-1'],
                         ['--to', 'x' * 33, '--label', 'lane-1'],
                         ['--to', 'beta', '--label', ''], ['--to', 'beta', '--label', 'x' * 65],
                         ['--to', 'beta', '--label', '../secret'],
                         ['--to', 'beta', '--label', '192.0.2.1'],
                         ['--to', 'beta', '--label', 'lane-1', '--extra', 'text']):
                self.invoke(args)
        self.assertFalse(self.home.exists())

    def test_append_opens_own_source_with_nofollow_and_nonblocking_flags(self):
        opened, original = [], os.open

        def open_source(name, flags, *args, **kwargs):
            if name == 'handoff.jsonl':
                opened.append(flags)
            return original(name, flags, *args, **kwargs)

        with patch.object(self.command.os, 'open', side_effect=open_source):
            self.command._append(str(self.home), b'{}\n', time.monotonic() + 1)
        self.assertEqual((self.home / 'inbox/handoff.jsonl').read_bytes(), b'{}\n')
        self.assertTrue(opened)
        self.assertTrue(all(flags & os.O_NOFOLLOW and flags & os.O_NONBLOCK for flags in opened))

    def test_parent_reads_only_parent_pid_and_short_command_with_remaining_timeout(self):
        def run(argv, **kw):
            self.assertEqual(argv, ['ps', '-p', '12', '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm='])
            self.assertGreater(kw['timeout'], 0)
            self.assertLessEqual(kw['timeout'], 1)
            self.assertIs(kw['stderr'], subprocess.DEVNULL)
            return subprocess.CompletedProcess(argv, 0, b'  4 ' + LSTART + b' codex\n')
        with patch.object(self.command.time, 'monotonic', return_value=10), \
                patch.object(self.command.subprocess, 'run', side_effect=run):
            self.assertEqual(self.command._parent(12, 11), (4, 'codex', START))

    def test_agent_command_uses_basename_of_comm_without_reading_arguments(self):
        for tool in ('claude', 'codex', 'agy'):
            with self.subTest(tool=tool), patch.object(self.command.os, 'getppid', return_value=12), \
                    patch.object(self.command.subprocess, 'run', return_value=subprocess.CompletedProcess(
                        ['ps'], 0, ('  0 ' + LSTART.decode() + ' /invented/bin/' + tool + '\n').encode())):
                self.invoke()
        path = self.home / 'inbox/handoff.jsonl'
        self.assertTrue(path.exists(), 'each comm basename must identify an agent ancestor')
        lines = path.read_text().splitlines()
        self.assertEqual([json.loads(line)['from_tool'] for line in lines], ['claude', 'codex', 'agy'])

    def test_negative_parent_after_a_lower_agent_fails_closed_and_quiet(self):
        with patch.object(self.command.os, 'getppid', return_value=12), \
                patch.object(self.command.subprocess, 'run', side_effect=[
                    subprocess.CompletedProcess(['ps'], 0, b'  4 ' + LSTART + b' codex\n'),
                    subprocess.CompletedProcess(['ps'], 0, b' -1 ' + LSTART + b' claude\n')]):
            self.invoke()
        self.assertFalse(self.home.exists())

    def test_short_parent_command_may_contain_spaces_or_nonascii(self):
        for command in ('Editor Helper', 'caf\u00e9 helper'):
            answer = subprocess.CompletedProcess(['ps'], 0, ('  4 ' + LSTART.decode() + ' ' + command + '\n').encode())
            with patch.object(self.command.subprocess, 'run', return_value=answer):
                self.assertEqual(self.command._parent(12, time.monotonic() + 1), (4, command, START))

    def test_deadline_and_lookup_timeout_are_quiet_and_do_not_append(self):
        with patch.object(self.command.time, 'monotonic', side_effect=[0, 2]):
            self.invoke()
        with patch.object(self.command.subprocess, 'run', side_effect=subprocess.TimeoutExpired('ps', 1)):
            self.invoke()
        self.assertFalse(self.home.exists())

    def test_unavailable_address_filter_is_a_quiet_noop(self):
        importer = builtins.__import__

        def missing(name, *args, **kwargs):
            if name == 'lab_address':
                raise ImportError('invented filter unavailable')
            return importer(name, *args, **kwargs)

        spec = importlib.util.spec_from_file_location('missing_filter_handoff', ROOT / 'skill/scripts/lab_handoff.py')
        command = importlib.util.module_from_spec(spec)
        with patch.object(builtins, '__import__', side_effect=missing):
            spec.loader.exec_module(command)
        self.assertEqual(command.main(['--to', 'beta', '--label', 'lane-1'], {'LAB_COLLECTOR_HOME': str(self.home)}), 0)
        self.assertFalse(self.home.exists())

    def test_append_refuses_symlink_fifo_full_file_and_rolls_back_short_write(self):
        self.home.mkdir()
        inbox = self.home / 'inbox'
        inbox.mkdir(mode=0o700)
        path = inbox / 'handoff.jsonl'
        target = self.home / 'target'
        target.write_bytes(b'keep')
        with patch.object(self.command, '_parent', return_value=(0, 'agy', START)):
            path.symlink_to(target)
            self.invoke()
            self.assertEqual(target.read_bytes(), b'keep')
            path.unlink()
            os.mkfifo(path)
            self.invoke()
            path.unlink()
            path.write_bytes(b'x' * 1048576)
            self.invoke()
            self.assertEqual(path.stat().st_size, 1048576)
            path.write_bytes(b'')
            write = os.write
            with patch.object(self.command.os, 'write', side_effect=lambda fd, raw: write(fd, raw[:3])):
                self.invoke()
            self.assertEqual(path.read_bytes(), b'')
            self.invoke()
            self.assertEqual(len(path.read_bytes().splitlines()), 1)

    def test_append_retries_contention_and_retired_inode_without_losing_the_event(self):
        raw = b'{}\n'
        self.home.mkdir()
        inbox = self.home / 'inbox'
        inbox.mkdir(mode=0o700)
        path = inbox / 'handoff.jsonl'
        path.write_bytes(b'')
        flock = self.command.fcntl.flock
        attempts = []

        def busy_once(fd, operation):
            self.assertTrue(operation & self.command.fcntl.LOCK_NB)
            attempts.append(True)
            if len(attempts) == 1:
                raise BlockingIOError()
            return flock(fd, operation)

        with patch.object(self.command.fcntl, 'flock', side_effect=busy_once):
            self.command._append(str(self.home), raw, time.monotonic() + 1)
        self.assertEqual(len(attempts), 2)
        self.assertEqual(path.read_bytes(), raw)
        path.write_bytes(b'')
        retired = inbox / 'retired'
        original_stat = os.stat
        attempts.clear()

        def retire_once(name, *args, **kwargs):
            if name == 'handoff.jsonl' and not attempts:
                attempts.append(True)
                path.rename(retired)
                path.write_bytes(b'')
            return original_stat(name, *args, **kwargs)

        with patch.object(self.command.os, 'stat', side_effect=retire_once):
            self.command._append(str(self.home), raw, time.monotonic() + 1)
        self.assertEqual(retired.read_bytes(), b'')
        self.assertEqual(path.read_bytes(), raw)

    def test_append_separates_dead_tail_in_one_write_and_enforces_cap_with_separator(self):
        self.home.mkdir()
        inbox = self.home / 'inbox'
        inbox.mkdir(mode=0o700)
        path = inbox / 'handoff.jsonl'
        raw = b'{}\n'
        path.write_bytes(b'torn')
        write, writes = os.write, []

        def record(fd, content):
            writes.append(content)
            return write(fd, content)

        with patch.object(self.command.os, 'write', side_effect=record):
            self.command._append(str(self.home), raw, time.monotonic() + 1)
        self.assertEqual(writes, [b'\n{}\n'])
        for cap, expected in ((7, b'torn\n'), (8, b'torn\n{}\n'), (4, b'torn')):
            path.write_bytes(b'torn')
            with patch.object(self.command, 'MAX_FILE_BYTES', cap):
                self.command._append(str(self.home), raw, time.monotonic() + 1)
            self.assertEqual(path.read_bytes(), expected)

    def test_append_checks_directory_permissions_ownership_and_symlinks(self):
        self.home.mkdir()
        inbox = self.home / 'inbox'
        inbox.mkdir(mode=0o755)
        raw = b'{}\n'
        self.command._append(str(self.home), raw, time.monotonic() + 1)
        self.assertEqual(list(inbox.iterdir()), [])
        inbox.chmod(0o700)
        fstat = os.fstat

        def other_owner(fd):
            info = fstat(fd)
            if stat.S_ISDIR(info.st_mode):
                fields = list(info)
                fields[4] = os.getuid() + 1
                return os.stat_result(fields)
            return info

        with patch.object(self.command.os, 'fstat', side_effect=other_owner):
            self.command._append(str(self.home), raw, time.monotonic() + 1)
        self.assertEqual(list(inbox.iterdir()), [])
        inbox.rmdir()
        target = self.home / 'target'
        target.mkdir(mode=0o700)
        inbox.symlink_to(target, target_is_directory=True)
        with patch.object(self.command, '_parent', return_value=(0, 'codex', START)):
            self.invoke()
        self.assertEqual(list(target.iterdir()), [])

    def test_shared_deadline_bounds_persistent_append_contention(self):
        self.home.mkdir()
        clock, attempts, sleeps = [0.0], [], []

        def busy(fd, operation):
            self.assertTrue(operation & self.command.fcntl.LOCK_NB)
            attempts.append(clock[0])
            raise BlockingIOError()

        def sleep(duration):
            sleeps.append(duration)
            clock[0] += duration

        with patch.object(self.command.time, 'monotonic', side_effect=lambda: clock[0]), \
                patch.object(self.command.time, 'sleep', side_effect=sleep), \
                patch.object(self.command.fcntl, 'flock', side_effect=busy):
            self.command._append(str(self.home), b'{}\n', .003)
        self.assertTrue(attempts)
        self.assertGreater(len(sleeps), 0)
        self.assertLessEqual(clock[0], .003)
        self.assertLessEqual(len(attempts), 7)
        self.assertEqual((self.home / 'inbox/handoff.jsonl').read_bytes(), b'')

    def test_expired_append_budget_makes_no_readiness_attempt(self):
        self.command._append(str(self.home), b'{}\n', time.monotonic() - 1)
        self.assertFalse((self.home / 'inbox/handoff.jsonl').exists())


if __name__ == '__main__':
    unittest.main()
