"""Synthetic hook inputs; all filesystem access stays in temporary homes."""
from contextlib import redirect_stdout, redirect_stderr
import importlib.util
import io
import json
import os
from pathlib import Path
import random
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
HOSTNAME_ADDRESSES = (
    "ip192-0-2-1", "v10-0-0-1", "x192-0-2-1", "ip10-0-0-5", "host192_0_2_1",
    "ip192-0-2-1.lan", "node1-10-0-0-5", "ec2-192-0-2-1", "ip192-0-2-1x",
    "ip192-0-2-1-999host", "v1-2-3-4", "rc1-2-3-4", "1-2-3-4rc", "192-0-2-1x",
    "v4-10-0-0-1x", "node12-10-0-0-5", "ec20-192-0-2-1", "host10-192-0-2-1",
    "vm10_192_0_2_1", "lane2-10-0-1", "x.192-0-2-1", "x:192-0-2-1",
    "build 192-0-2-1", "a.10-0-0-5.b", "n_.192-0-2-1", "x 192-0-2-1 y")


def hostname_neighbour_cases():
    # Every ASCII letter/digit, plus each punctuation/space neighbour the
    # field patterns permit. Spaces exercise names; ids reject them earlier.
    neighbours = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.: -_"
    cases = []
    for neighbour in neighbours:
        for separator in ("-", "_"):
            for parts, glued in ((("1", "2", "3", "4"), False),
                                 (("1", "2", "3", "4", "5"), False),
                                 (("1", "2", "3", "4", "9y"), True)):
                address = separator.join(parts)
                for side, left, right in (("left", "x" + neighbour, ""),
                                          ("right", "", neighbour + "y"),
                                          ("both", "x" + neighbour, neighbour + "y")):
                    # A full five-part run remains benign. A glued endpoint
                    # can be dropped; the five-part glued seed exercises that
                    # even when the neighbouring character is - or _.
                    hostile = len(parts) == 4 or glued or neighbour not in "-_"
                    cases.append((neighbour, separator, len(parts), glued, side,
                                  hostile, left + address + right))
    return tuple(cases)


HOSTNAME_NEIGHBOURS = hostname_neighbour_cases()
CONTENT = {key: "private-%s-marker" % key for key in (
    "prompt", "tool_input", "tool_response", "error", "message", "last_assistant_message",
    "compact_summary", "custom_instructions", "task_subject", "task_description", "content",
    "cwd", "transcript_path", "path", "command")}
HOSTILE_METADATA = ("user@example.invalid", "192.0.2.1", "https://example.invalid", "999.999.999.999",
                    "192.0.2.1:8080", "2001:db8::1", "::1", "x-::1", "g::1", "mod::add",
                    "::ffff:192.0.2.1",
                    "aa:bb:cc:dd:ee:ff", "host 192.0.2.1", "192.0.2.1.", "   ",
                    " alpha", "alpha ", "192.0.2.1:8080 [abcd]", "2001:db8::1 [abcd]",
                    "host 2001:db8::1", "aa-bb-cc-dd-ee-ff",
                    "host-192.0.2.1", "host_192.0.2.1", "host/192.0.2.1", "x:192.0.2.1",
                    "lane-192.0.2.1", "a.192.0.2.1", "192.0.2.1-x", "host:192.0.2.1:22",
                    "192.0.2.1:8080:9", "192.0.2.1:", "192.0.2.1..", "192.0.2.1:22.",
                    "role 192.0.2.1..", "r:192.0.2.1", "192.0.2.1:8080.", "host 192.0.2.1:8080.",
                    "2001:db8::1:", "0:1b:63:84:45:e6", "a:b:c:d:e:f", "aabb.ccdd.eeff",
                    "0x0a.0.0.1", "0300.0250.0.1", "0192.0.2.1", "192.0.2.0001",
                    "012.0.0.1", "192.000.002.001", "fe80::1%en0", "[::1]:22",
                    "::ffff:c000:201", "AA:BB:CC:DD:EE:FF:22", "192.0.2.1.:22",
                    "2001:db8::1.", "fe80::1:22", "v1.2.3.4",
                    "[2001:db8::1%zone]:8080..", "[2001:db8::1]:8080.%zone",
                    "label/[2001:db8::1]/label", "host [aabb.ccdd.eeff]:22.",
                    "label 2001:db8::1%zone.:8080", "0xc0.0x00.0x02.0x01", "0300.0.02.01",
                    "2001:db8::1.:8080", "aabb.ccdd.eeff:22.", "AA:BB:CC:DD:EE:FF:22.",
                    "2001:db8::1/64", "label/2001:db8::1/label", "2001:db8::1.%zone",
                    "2001:db8:0:0:0:0:0:1:8080%en0",
                    "host-2001:db8::1", "host_2001:db8::1", "host:2001:db8::1", "lane:2001:db8::1",
                    "x_2001:db8::1", "a.2001:db8::1", "2001:db8::1-x", "2001:db8::1.x",
                    "x-::ffff:c000:201", "fe80::1.lan", "2001:db8::1-8080",
                    "host-aa:bb:cc:dd:ee:ff", "host_aa:bb:cc:dd:ee:ff", "x:aa:bb:cc:dd:ee:ff",
                    "eth0.aa:bb:cc:dd:ee:ff", "host-aa-bb-cc-dd-ee-ff", "host-aabb.ccdd.eeff",
                    "aabb.ccdd.eeff.local", "nic_00-1b-63-84-45-e6",
                    "host-2001:db8::1.:8080", "host_2001:db8::1.%zone", "host_aabb.ccdd.eeff:22.",
                    "2001:db8:1234:5678:9abc:def0:1111:2222",
                    "host-2001:db8:1234:5678:9abc:def0:1111:2222.dev",
                    "cafe2001:db8:1234:5678:9abc:def0:1111:2222beef",
                    "0-1b-63-84-45-e6", "00-1b-63-84-45-6", "a-b-c-d-e-f",
                    "node1-10-0-0-5", "node1_10_0_0_5", "ec2-192-0-2-1",
                    "ipv4-192-0-2-1", "host1-192-0-2-1", "eth0-192-0-2-1",
                    "vm0_192_0_2_1", "v4-10-0-0-1x", "192-0-2-1-2a", "192-0-2-1-1st",
                    "10-0-0-1-2host", "ip-192-0-2-1", "192_0_2_1",
                    "2001-db8--1.ipv6-literal.net", "fe80--1s4.ipv6-literal.net") + HOSTNAME_ADDRESSES + tuple(sorted(
                        {case[-1] for case in HOSTNAME_NEIGHBOURS if case[-2]}))
PLAIN_METADATA = ("lane-2", "alpha", "v1.2:x", "release-1.2.3", "167772161", "10.1", "127.1",
                  "0xc0a80001", "1.2.3", "toolu_01ABCdef", "mcp__srv__do_thing", "aabbccddeeff",
                  "a" * 64, "release-1-2-3-4-5", "codex:lane-1", "mcp__srv__tool", "cafe-bead-face",
                  "::", ":aa:bb:cc:dd:ee", "aa:bb:cc:dd:ee:", "aabb.ccd.eeff",
                  "aabb.ccdde.eeff", "aab.ccdd.eeff", "aabb.ccdd.eef",
                  "v1-2-3", "1192-0-2-1", "192-0-2-1256", "ip1192-0-2-1", "192-0-2-1256x",
                  "v1..2", "lane..2", "build.1..3", "a.b.c.d.e.f.a.b",
                  "1-2.lan-3-4", "1-2:x-3-4", "1-2--3-4", "1-2__3-4", "192-0-2-lan1",
                  "ip-256-0-2-1", "ip-192-0-2-256", "release-1_2_3_4_5",
                  "abc-01-02-03-04-05-def", "aa-bb-cc-dd-ee-ffg", "gaa-bb-cc-dd-ee-ff")
# Bare :: remains allowed; dash MACs require alphanumeric boundaries.
EVIDENCE_ADDRESSES = (
    "2001:db8::1.com", "2001:db8::1.dev", "fe80::1.arpa", "aabb.ccdd.eeff.com",
    "aabb.ccdd.eeff:dev", "aa:bb:cc:dd:ee:ff.dev", "0:1b:63:84:45:e6.com",
    "host-2001:db8::1.dev", "host_aabb.ccdd.eeff.com", "aa:bb:cc:dd:ee:ff:cafe",
    "2001:db8::1.com [3fa9c1]", "host-2001:db8::1%eth0:8080", "2001:db8::1.cafe",
    "fe80::1.12", "::1.ad", "aa:bb:cc:dd:ee:ff.cafe", "aa:bb:cc:dd:ee:ff:beef",
    "aabb.ccdd.eeff.12", "aabb.ccdd.eeff:ad", "2001:db8::1..12", "host2001::1",
    "x::ffff:c000:201", "hostaa:bb:cc:dd:ee:ff", "xaabb.ccdd.eeff", "hostfe80::1",
    "portAA:BB:CC:DD:EE:FF", "gaa:bb:cc:dd:ee:ff", "cafe.fe80::1",
    "beef.aa:bb:cc:dd:ee:ff", "cafe:aa:bb:cc:dd:ee:ff", "beef:aabb.ccdd.eeff",
    "a.aabb.ccdd.eeff", "a.2001:db8:0:0:0:0:0:1", "cafe:2001:db8:0:0:0:0:0:1",
    "cafe2001:db8:0:0:0:0:0:1beef", "cafeaabb.ccdd.eeffbeef",
    "2001:db8:0:0:0:0:0:1:8080%en0", "::1", "g::1", "x::1", "::1.ad", "[::1]:22", "mod::add",
    "2001:db8:1234:5678:9abc:def0:1111:2222",
    "cafe:2001:db8:1234:5678:9abc:def0:1111:2222.dev",
    "cafe2001:db8:1234:5678:9abc:def0:1111:2222beef")


def generated_address_matrix():
    rng = random.Random(731)
    addresses = ("192.0.2.1", "0xc0.0x00.0x02.0x01", "0300.0.02.01",
                 "2001:db8:0:0:0:0:0:1", "2001:db8::1", "2001:DB8::ABCD",
                 "2001:db8:1234:5678:9abc:def0:1111:2222",
                 "2001:0db8:0000:0000:0000:0000:0000:0001",
                 "::1", "::ffff:192.0.2.1", "::ffff:c000:201", "fe80::1%zone",
                 "aa:bb:cc:dd:ee:ff", "AA:BB:CC:DD:EE:FF", "0:1b:63:84:45:e6",
                 "a:b:c:d:e:f", "aabb.ccdd.eeff", "AABB.CCDD.EEFF", "aa-bb-cc-dd-ee-ff",
                 "0-1b-63-84-45-e6", "00-1b-63-84-45-6", "a-b-c-d-e-f")
    words = ("com", "dev", "lan", "cafe", "ad", "beef", "12")
    hostile = set()
    while len(hostile) < 6000:
        address = rng.choice(addresses)
        # Dash MACs deliberately need alphanumeric boundaries; glued letters
        # are required for the other address families, including hex words.
        joins = ("-", "_", ".", ":") if "-" in address else ("", "-", "_", ".", ":")
        left = rng.choice(("", rng.choice(words) + rng.choice(joins)))
        right = rng.choice(("", rng.choice(joins) + rng.choice(words)))
        hostile.add(left + address + right)
    # Exercise each hostname edge independently and together, including glued
    # digit prefixes whose whole value must survive tokenization (no suffix cuts).
    hostile.update(HOSTNAME_ADDRESSES)
    hostile.update(case[-1] for case in HOSTNAME_NEIGHBOURS if case[-2])
    for separator in ("-", "_"):
        for parts in (("192", "0", "2", "1"), ("10", "0", "0", "5"),
                      ("1", "2", "3", "4"), ("255",) * 4, ("0",) * 4):
            address = separator.join(parts)
            for left in ("", "ip", "x", "host", "rc", "node12" + separator):
                for right in ("", "x", "rc", ".lan", ":x", separator + "999host"):
                    hostile.add(left + address + right)
    benign = set(PLAIN_METADATA)
    while len(benign) < 2200:
        digits = "".join(rng.choice("0123456789abcdef") for _ in range(rng.randint(7, 40)))
        benign.add(rng.choice(("toolx-" + str(rng.randrange(10 ** 9)), digits,
                               "version-%d.%d.%d" % tuple(rng.randrange(100) for _ in range(3)),
                               "worker [" + digits[:rng.randint(4, 16)] + "]")))
    # Add controls after generation so every earlier seeded case is retained.
    benign.update(case[-1] for case in HOSTNAME_NEIGHBOURS if not case[-2])
    return sorted(hostile), sorted(benign)
class HookTests(unittest.TestCase):

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / "home"
        self.path = ROOT / "skill/scripts/codex_hook.py"
        self.assertTrue(self.path.exists(), "observer hook is missing")
        spec = importlib.util.spec_from_file_location("synthetic_hook", self.path)
        self.hook = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.hook)

    def call(self, value, env=None):
        raw = value if isinstance(value, bytes) else json.dumps(value).encode()
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            result = self.hook.main(io.BytesIO(raw), dict(LAB_COLLECTOR_HOME=str(self.home), **(env or {})))
        self.assertEqual((result, out.getvalue(), err.getvalue()), (0, "", ""))

    def lines(self):
        return [json.loads(line) for path in self.home.glob("inbox/*.jsonl")
                for line in path.read_bytes().splitlines()]

    def test_symlinks_nonregular_files_and_size_cap_are_refused(self):
        self.home.mkdir()
        inbox = self.home / "inbox"
        inbox.mkdir(mode=0o700)
        path = inbox / "codex-session-1.jsonl"
        target = self.home / "untouched"
        target.write_bytes(b"unchanged")
        path.symlink_to(target)
        good = dict(hook_event_name="Stop", session_id="session-1")
        self.call(good)
        self.assertEqual(target.read_bytes(), b"unchanged")
        path.unlink()
        os.mkfifo(path)
        self.call(good)
        path.unlink()
        path.write_bytes(b"x" * 1048576)
        self.call(good)
        self.assertEqual(path.stat().st_size, 1048576)
        path.unlink()
        inbox.rmdir()
        inbox.symlink_to(self.home, target_is_directory=True)
        self.call(good)
        self.assertFalse((self.home / path.name).exists())

    def test_permission_failure_and_output_line_cap(self):
        good = dict(hook_event_name="Stop", session_id="session-1")
        with patch.object(self.hook.os, "open", side_effect=PermissionError("private-error-marker")):
            self.call(good)
        with patch.object(self.hook, "MAX_LINE_BYTES", 32):
            self.call(good)
        self.assertEqual(self.lines(), [])

    def test_cap_includes_dead_writer_separator_at_exact_event_boundary(self):
        self.home.mkdir()
        inbox = self.home / "inbox"
        inbox.mkdir(mode=0o700)
        path = inbox / "codex-session-1.jsonl"
        raw = b'{"synthetic":true}\n'
        tail = b"x" * (self.hook.MAX_FILE_BYTES - len(raw))
        path.write_bytes(tail)
        self.hook._append(str(self.home), "session-1", raw)
        self.assertEqual(path.read_bytes(), tail + b"\n")
        self.assertLessEqual(path.stat().st_size, self.hook.MAX_FILE_BYTES)

    def test_nonfinite_json_constant_drops_even_otherwise_valid_event(self):
        for constant in (b"NaN", b"Infinity", b"-Infinity"):
            self.call(b'{"hook_event_name":"Stop","session_id":"session-1","content":' + constant + b'}')
        self.assertEqual(self.lines(), [])

    def test_coverage_read_is_capped_once_and_append_is_one_write(self):
        raw = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()
        stream = io.BytesIO(raw)
        with patch.object(stream, "read", wraps=stream.read) as read:
            with patch.object(self.hook.os, "write", wraps=os.write) as write:
                self.assertEqual(self.hook.main(stream, {"LAB_COLLECTOR_HOME": str(self.home)}), 0)
                self.assertEqual(write.call_count, 1)
            read.assert_called_once_with(1048577)
        self.assertEqual(len(self.lines()), 1)

    def test_short_and_failed_appends_roll_back_before_next_event(self):
        good = dict(hook_event_name="Stop", session_id="session-1")
        self.call(good)
        path = self.home / "inbox/codex-session-1.jsonl"
        before = path.read_bytes()
        original = os.write
        for raises in (False, True):
            def broken(descriptor, raw):
                count = original(descriptor, raw[:13])
                if raises:
                    raise OSError("synthetic append failure")
                return count
            with patch.object(self.hook.os, "write", side_effect=broken) as write:
                self.call(good)
                self.assertEqual(write.call_count, 1)
            self.assertEqual(path.read_bytes(), before)
        self.call(good)
        self.assertEqual(len(self.lines()), 2)

    def test_partial_write_then_keyboard_interrupt_rolls_back_silently(self):
        good = self.payload("Stop")
        self.call(good)
        path = self.home / "inbox/codex-session-1.jsonl"
        before = path.read_bytes()
        original = os.write

        def interrupted(descriptor, raw):
            self.assertEqual(original(descriptor, raw[:13]), 13)
            raise KeyboardInterrupt("synthetic interrupted append")

        with patch.object(self.hook.os, "write", side_effect=interrupted) as write:
            self.call(good)
        write.assert_called_once()
        self.assertEqual(path.read_bytes(), before)
        self.call(good)
        self.assertEqual(len(self.lines()), 2)

    def test_dead_writer_tail_is_preserved_and_separated_in_one_capped_write(self):
        clock = patch.object(self.hook.time, "time", return_value=1000)
        clock.start()
        self.addCleanup(clock.stop)
        good = dict(hook_event_name="Stop", session_id="session-1")
        self.call(good)
        path = self.home / "inbox/codex-session-1.jsonl"
        complete = path.read_bytes()
        tail = b'{"v":1,"kind":'
        path.write_bytes(complete + tail)
        original = os.write
        with patch.object(self.hook.os, "write", wraps=original) as write:
            self.call(good)
        self.assertEqual(write.call_count, 1)
        appended = write.call_args[0][1]
        self.assertTrue(appended.startswith(b"\n{"))
        self.assertEqual(path.read_bytes(), complete + tail + appended)
        self.assertEqual(json.loads(appended[1:])["kind"], "turn.stop")

        # The separator consumes backlog capacity too; failed writes roll back
        # only their own bytes, leaving the previous dead writer's tail intact.
        for raises in (False, True):
            path.write_bytes(complete + tail)
            before = path.read_bytes()

            def broken(descriptor, raw):
                count = original(descriptor, raw[:2])
                if raises:
                    raise OSError("synthetic append failure")
                return count

            with patch.object(self.hook.os, "write", side_effect=broken):
                self.call(good)
            self.assertEqual(path.read_bytes(), before)
        with patch.object(self.hook, "MAX_FILE_BYTES", len(before) + len(appended)):
            self.call(good)
        self.assertEqual(path.read_bytes(), before + appended)

    def test_dead_tail_at_cap_is_closed_by_one_separator_with_rollback_on_failure(self):
        good = dict(hook_event_name="Stop", session_id="session-1")
        self.call(good)
        path = self.home / "inbox/codex-session-1.jsonl"
        before = path.read_bytes() + b'{"v":1,"kind":'
        path.write_bytes(before)
        write = os.write
        with patch.object(self.hook, "MAX_FILE_BYTES", len(before) + 1):
            for raises in (False, True):
                def broken(descriptor, raw):
                    write(descriptor, raw)
                    if raises:
                        raise OSError("synthetic separator failure")
                    return 0

                with patch.object(self.hook.os, "write", side_effect=broken):
                    self.call(good)
                self.assertEqual(path.read_bytes(), before)
            with patch.object(self.hook.os, "write", wraps=write) as append:
                self.call(good)
            self.assertEqual(path.read_bytes(), before + b"\n")
            self.assertEqual(append.call_count, 1)
            self.assertEqual(append.call_args[0][1], b"\n")
            self.call(good)
            self.assertEqual(path.read_bytes(), before + b"\n")

    def test_busy_sibling_lock_is_retried_instead_of_dropping_event(self):
        flock = self.hook.fcntl.flock
        attempts, elapsed = [], [0.0]

        def busy(descriptor, operation):
            attempts.append(operation)
            if len(attempts) < 80:
                raise BlockingIOError("synthetic sibling writer")
            return flock(descriptor, operation)

        def sleep(seconds):
            elapsed[0] += 0.010  # Every requested sleep overshoots to 10 ms.

        with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
            with patch.object(self.hook.time, "sleep", side_effect=sleep):
                with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                    self.call(dict(hook_event_name="Stop", session_id="session-1"))
        self.assertEqual(len(self.lines()), 1)
        self.assertEqual(len(attempts), 80)
        self.assertLess(elapsed[0], 1.0)

    def test_slow_sibling_gets_retry_time_after_the_time_floor(self):
        # A loaded writer may still be scheduled out at 100 ms. Exhausting
        # all remaining attempts in one tight burst recreates the event loss.
        for failure in ("lock", "open"):
            with self.subTest(failure=failure):
                elapsed, attempts = [0.0], []
                flock, open_file = self.hook.fcntl.flock, os.open

                def attempt():
                    attempts.append(elapsed[0])
                    if len(attempts) > 3000:
                        raise RuntimeError("synthetic no-pacing safety bound")

                def sleep(seconds):
                    elapsed[0] += 0.010

                def busy(descriptor, operation):
                    if failure == "lock" and elapsed[0] < 0.250:
                        attempt()
                        raise BlockingIOError("synthetic delayed writer")
                    return flock(descriptor, operation)

                def absent(name, *args, **kwargs):
                    if name == "codex-session-1.jsonl" and failure == "open" and elapsed[0] < 0.250:
                        attempt()
                        raise FileNotFoundError("synthetic delayed retirement")
                    return open_file(name, *args, **kwargs)

                before = len(self.lines())
                with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
                    with patch.object(self.hook.time, "sleep", side_effect=sleep):
                        with patch.object(self.hook.os, "open", side_effect=absent):
                            with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                                self.call(dict(hook_event_name="Stop", session_id="session-1"))
                self.assertEqual(len(self.lines()), before + 1)
                self.assertLess(elapsed[0], 1.0)

    def test_persistent_contention_has_a_small_bounded_wait(self):
        for sleep_step in (0.0001, 0.010):
            with self.subTest(sleep_step=sleep_step):
                elapsed, attempt_times = [0.0], []

                def sleep(seconds):
                    self.assertGreater(seconds, 0)
                    elapsed[0] += sleep_step

                def busy(*args):
                    attempt_times.append(elapsed[0])
                    if len(attempt_times) > 3000:
                        raise RuntimeError("synthetic no-pacing safety bound")
                    raise BlockingIOError("synthetic contention")

                with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
                    with patch.object(self.hook.time, "sleep", side_effect=sleep):
                        with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                            self.call(dict(hook_event_name="Stop", session_id="session-1"))
                self.assertEqual(self.lines(), [])
                self.assertGreaterEqual(attempt_times[-2], 0.100)
                self.assertTrue(all(moment < 1.0 for moment in attempt_times))
                if sleep_step == 0.0001:
                    self.assertGreaterEqual(len(attempt_times), 202)  # Floors, then final readiness.
                    self.assertLess(elapsed[0], 1.0)
                else:
                    # At 10 ms per sleep, the ceiling wins over 201 attempts.
                    self.assertLess(len(attempt_times), 201)

    def test_retry_ceiling_counts_elapsed_time_for_contention_and_enoent(self):
        for failure in ("lock", "open"):
            with self.subTest(failure=failure):
                elapsed, attempts = [0.0], []
                open_file = os.open

                def busy(*args):
                    attempts.append(elapsed[0])
                    elapsed[0] += 0.2  # Syscalls/scheduling consume the ceiling.
                    raise BlockingIOError("synthetic contention")

                def absent(name, *args, **kwargs):
                    if name == "codex-session-1.jsonl" and failure == "open":
                        attempts.append(elapsed[0])
                        elapsed[0] += 0.2
                        raise FileNotFoundError("synthetic rename")
                    return open_file(name, *args, **kwargs)

                with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
                    with patch.object(self.hook.time, "sleep"):
                        with patch.object(self.hook.os, "open", side_effect=absent):
                            with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                                self.call(dict(hook_event_name="Stop", session_id="session-1"))
                self.assertEqual(len(attempts), 5)
                self.assertLess(max(attempts), 1.0)
                self.assertEqual(self.lines(), [])

    def test_retry_ceiling_is_rechecked_after_an_oversleep(self):
        elapsed, attempts = [0.0], []

        def sleep(seconds):
            elapsed[0] = 1.1

        def busy(*args):
            attempts.append(elapsed[0])
            raise BlockingIOError("synthetic contention")

        with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
            with patch.object(self.hook.time, "sleep", side_effect=sleep):
                with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                    self.call(dict(hook_event_name="Stop", session_id="session-1"))
        self.assertEqual(attempts, [0.0])
        self.assertEqual(self.lines(), [])

    def test_final_nonblocking_attempt_after_both_retry_floors(self):
        elapsed, attempts, sleeps = [0.0], [], []
        flock = self.hook.fcntl.flock

        def sleep(seconds):
            sleeps.append(seconds)
            elapsed[0] += 0.001  # Both floors are reached below the old 0.9 s cutoff.

        def busy(descriptor, operation):
            attempts.append(elapsed[0])
            if len(attempts) <= 201:
                raise BlockingIOError("synthetic sibling writer")
            return flock(descriptor, operation)

        with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
            with patch.object(self.hook.time, "sleep", side_effect=sleep):
                with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                    self.call(dict(hook_event_name="Stop", session_id="session-1"))
        self.assertEqual(len(attempts), 202)
        self.assertEqual(len(sleeps), 200)
        self.assertLess(elapsed[0], 0.9)
        self.assertGreaterEqual(attempts[-2], 0.100)
        self.assertEqual(attempts[-1], attempts[-2])  # Final attempt never sleeps.
        self.assertEqual(len(self.lines()), 1)

    def trace_retries(self, failure, sleep_step=0.010, release_at=None, delayed_attempt=None):
        elapsed, trace = [0.0], []
        open_file, flock = os.open, self.hook.fcntl.flock
        attempts = []

        def attempt():
            attempts.append(elapsed[0])
            trace.append(("attempt", elapsed[0]))
            if len(attempts) > 3000:
                # Bound a no-sleep mutant whose fake clock never advances.
                # main() swallows this; assertions inspect the trace afterward.
                raise RuntimeError("synthetic retry trace exceeded its safety bound")
            if delayed_attempt is not None and len(attempts) == delayed_attempt[0]:
                elapsed[0] += delayed_attempt[1]
            return release_at is None or elapsed[0] < release_at

        def sleep(seconds):
            trace.append(("sleep", elapsed[0], seconds))
            # Simulate oversleeping, while keeping this fake clock within the
            # ceiling. A separate test covers real oversleep past the ceiling.
            elapsed[0] += min(max(seconds, sleep_step), max(0, 1.0 - elapsed[0]))

        def busy(descriptor, operation):
            if failure == "lock" and attempt():
                raise BlockingIOError("synthetic sibling")
            return flock(descriptor, operation)

        def absent(name, *args, **kwargs):
            if name == "codex-session-1.jsonl" and failure == "open" and attempt():
                raise FileNotFoundError("synthetic retirement")
            return open_file(name, *args, **kwargs)

        before = len(self.lines())
        with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
            with patch.object(self.hook.time, "sleep", side_effect=sleep):
                with patch.object(self.hook.os, "open", side_effect=absent):
                    with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                        self.call(dict(hook_event_name="Stop", session_id="session-1"))
        return elapsed[0], trace, attempts, len(self.lines()) - before

    def test_retries_sleep_after_point_nine_until_sibling_releases(self):
        for failure in ("lock", "open"):
            with self.subTest(failure=failure):
                elapsed, trace, attempts, delivered = self.trace_retries(failure, release_at=0.920)
                self.assertEqual(delivered, 1)
                self.assertGreaterEqual(attempts[-1], 0.920)
                self.assertLess(elapsed, 1.0)
                self.assertEqual([entry[0] for entry in trace],
                                 ["attempt", "sleep"] * (len(attempts) - 1) + ["attempt"])

    def test_persistent_retries_sleep_until_ceiling_overrides_attempt_floor(self):
        for failure in ("lock", "open"):
            with self.subTest(failure=failure):
                elapsed, trace, attempts, delivered = self.trace_retries(failure)
                self.assertEqual(delivered, 0)
                self.assertEqual(elapsed, 1.0)
                self.assertLess(len(attempts), 201)
                self.assertTrue(all(moment < 1.0 for moment in attempts))
                self.assertEqual([entry[0] for entry in trace], ["attempt", "sleep"] * len(attempts))
                for entry in trace:
                    if entry[0] == "sleep":
                        self.assertGreater(entry[2], 0)
                        self.assertLessEqual(entry[2], 1.0 - entry[1])

    def test_retry_sleep_is_shortened_to_remaining_ceiling(self):
        for failure in ("lock", "open"):
            with self.subTest(failure=failure):
                elapsed, trace, attempts, delivered = self.trace_retries(
                    failure, sleep_step=0, delayed_attempt=(1, 0.9998))
                self.assertEqual(delivered, 0)
                self.assertEqual(attempts, [0.0])
                self.assertEqual(elapsed, 1.0)
                self.assertEqual(len(trace), 2)
                self.assertEqual(trace[1][:2], ("sleep", 0.9998))
                self.assertEqual(trace[1][2], 1.0 - 0.9998)

    def test_exact_ceiling_exits_without_sleep_or_another_attempt(self):
        for failure in ("lock", "open"):
            with self.subTest(failure=failure):
                elapsed, trace, attempts, delivered = self.trace_retries(
                    failure, delayed_attempt=(1, 1.0))
                self.assertEqual((elapsed, attempts, delivered), (1.0, [0.0], 0))
                self.assertEqual(trace, [("attempt", 0.0)])

    def test_exact_time_floor_allows_final_attempt_without_sleep(self):
        elapsed, attempts = [0.0], []

        def busy(*args):
            attempts.append(elapsed[0])
            elapsed[0] = 0.100
            if len(attempts) > 3000:
                raise RuntimeError("synthetic retry safety bound")
            raise BlockingIOError("synthetic contention")

        with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
            with patch.object(self.hook.time, "sleep") as sleep:
                with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                    self.call(dict(hook_event_name="Stop", session_id="session-1"))
        self.assertEqual(len(attempts), 202)
        self.assertEqual(sleep.call_count, 200)
        self.assertEqual(self.lines(), [])

    def test_ceiling_is_rechecked_when_last_floor_attempt_crosses_it(self):
        for failure in ("lock", "open"):
            with self.subTest(failure=failure):
                elapsed, trace, attempts, delivered = self.trace_retries(
                    failure, sleep_step=0.0005, delayed_attempt=(201, 0.950))
                self.assertEqual(delivered, 0)
                self.assertEqual(len(attempts), 201)
                self.assertTrue(all(moment < 1.0 for moment in attempts))
                self.assertGreater(elapsed, 1.0)  # Only the simulated syscall crosses it.
                self.assertEqual(trace[-1], ("attempt", attempts[-1]))

    def test_retry_checks_readiness_once_after_sleep_crosses_deadline(self):
        # A scheduler pause may overshoot the sleep budget after the other
        # writer finished. One final nonblocking attempt adds no further wait.
        for failure in ("lock", "open"):
            with self.subTest(failure=failure):
                elapsed, attempts = [0.0], []
                open_file, flock = os.open, self.hook.fcntl.flock

                def oversleep(seconds):
                    elapsed[0] += 0.101

                def busy_once(descriptor, operation):
                    if failure == "lock":
                        attempts.append(True)
                        if len(attempts) == 1:
                            raise BlockingIOError("synthetic sibling finished during sleep")
                    return flock(descriptor, operation)

                def absent_once(name, *args, **kwargs):
                    if name == "codex-session-1.jsonl" and failure == "open":
                        attempts.append(True)
                        if len(attempts) == 1:
                            raise FileNotFoundError("synthetic retirement ended during sleep")
                    return open_file(name, *args, **kwargs)

                before = len(self.lines())
                with patch.object(self.hook.time, "monotonic", side_effect=lambda: 100 + elapsed[0]):
                    with patch.object(self.hook.time, "sleep", side_effect=oversleep):
                        with patch.object(self.hook.os, "open", side_effect=absent_once):
                            with patch.object(self.hook.fcntl, "flock", side_effect=busy_once):
                                self.call(dict(hook_event_name="Stop", session_id="session-1"))
                self.assertEqual(len(self.lines()), before + 1)
                self.assertEqual(len(attempts), 2)
                self.assertEqual(elapsed[0], 0.101)

    def test_open_enoent_during_retirement_is_retried(self):
        original = os.open
        attempts = []

        def open_race(name, *args, **kwargs):
            if name == "codex-session-1.jsonl":
                attempts.append(True)
                if len(attempts) == 1:
                    raise FileNotFoundError("synthetic rename race")
            return original(name, *args, **kwargs)

        with patch.object(self.hook.os, "open", side_effect=open_race):
            self.call(dict(hook_event_name="Stop", session_id="session-1"))
        self.assertEqual(len(attempts), 2)
        self.assertEqual(len(self.lines()), 1)

    def test_retirement_retries_keep_attempt_floor_below_ceiling(self):
        open_file = os.open
        elapsed, attempts = [0.0], []

        def sleep(seconds):
            elapsed[0] += 0.002

        def absent(name, *args, **kwargs):
            if name == "codex-session-1.jsonl":
                attempts.append(elapsed[0])
                if len(attempts) < 150:
                    raise FileNotFoundError("synthetic retirement")
            return open_file(name, *args, **kwargs)

        with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
            with patch.object(self.hook.time, "sleep", side_effect=sleep):
                with patch.object(self.hook.os, "open", side_effect=absent):
                    self.call(dict(hook_event_name="Stop", session_id="session-1"))
        self.assertEqual(len(attempts), 150)
        self.assertEqual(len(self.lines()), 1)

    def test_rollback_refreshes_size_under_lock_preserving_sibling_commit(self):
        good = dict(hook_event_name="Stop", session_id="session-1")
        self.call(good)
        path = self.home / "inbox/codex-session-1.jsonl"
        sibling = path.read_bytes()
        flock, write = self.hook.fcntl.flock, os.write
        committed = []

        def sibling_before_lock(descriptor, operation):
            with path.open("ab", buffering=0) as stream:
                stream.write(sibling)
            committed.append(True)
            return flock(descriptor, operation)

        with patch.object(self.hook.fcntl, "flock", side_effect=sibling_before_lock):
            with patch.object(self.hook.os, "write", side_effect=lambda fd, raw: write(fd, raw[:13])):
                self.call(good)
        self.assertEqual(committed, [True])
        self.assertEqual(path.read_bytes(), sibling * 2)

    def test_existing_inbox_permissions_and_ownership_are_never_changed(self):
        self.home.mkdir()
        inbox = self.home / "inbox"
        inbox.mkdir(mode=0o755)
        inbox.chmod(0o755)
        good = dict(hook_event_name="Stop", session_id="session-1")
        self.call(good)
        self.assertEqual(stat.S_IMODE(inbox.stat().st_mode), 0o755)
        self.assertEqual(list(inbox.iterdir()), [])
        inbox.chmod(0o700)
        # Simulate a different owner without needing privileges or real account data.
        with patch.object(self.hook.os, "getuid", return_value=os.getuid() + 1):
            self.call(good)
        self.assertEqual(list(inbox.iterdir()), [])
        self.call(good)
        self.assertEqual(len(self.lines()), 1)

    def test_locked_retired_descriptor_retries_the_fresh_file_without_waiting(self):
        good = dict(hook_event_name="Stop", session_id="session-1")
        self.call(good)
        path = self.home / "inbox/codex-session-1.jsonl"
        original = self.hook.fcntl.flock
        calls = []

        def retired_and_locked(descriptor, operation):
            calls.append(operation)
            if len(calls) == 1:
                path.rename(path.with_name(".draining-synthetic"))
                raise BlockingIOError("synthetic lock held by collector")
            return original(descriptor, operation)

        with patch.object(self.hook.fcntl, "flock", side_effect=retired_and_locked):
            self.call(good)
        self.assertTrue(path.exists())
        self.assertEqual(len(self.lines()), 1)
        self.assertTrue(all(operation == self.hook.fcntl.LOCK_EX | self.hook.fcntl.LOCK_NB
                            for operation in calls))

    def test_missing_inbox_is_created_and_unread_backlog_cap_is_enforced(self):
        good = dict(hook_event_name="Stop", session_id="session-1")
        clock = patch.object(self.hook.time, "time", return_value=1000.25)
        clock.start()
        self.addCleanup(clock.stop)
        self.call(good)
        inbox = self.home / "inbox"
        self.assertEqual(stat.S_IMODE(inbox.stat().st_mode), 0o700)
        path = inbox / "codex-session-1.jsonl"
        raw = path.read_bytes()
        # Exactly at the cap succeeds; one more event must leave bytes unchanged.
        with patch.object(self.hook, "MAX_FILE_BYTES", len(raw) * 2):
            self.call(good)
            self.assertEqual(path.read_bytes(), raw * 2)
            self.call(good)
            self.assertEqual(path.read_bytes(), raw * 2)

    def test_hook_own_time_in_process(self):
        payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()
        stdin = type("SyntheticStdin", (), {"buffer": io.BytesIO(payload)})()
        with patch.object(self.hook.sys, "stdin", stdin):
            started = time.process_time()
            self.assertEqual(self.hook.main(environ={"LAB_COLLECTOR_HOME": str(self.home)}), 0)
            elapsed = time.process_time() - started
        self.assertEqual(len(self.lines()), 1)
        self.assertLess(elapsed, 0.05)

    def test_cli_zero_exit_silence_smoke(self):
        payload = json.dumps(dict(hook_event_name="Stop", session_id="session-1")).encode()
        result = subprocess.run([sys.executable, "-I", str(self.path)], input=payload,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                env={"LAB_COLLECTOR_HOME": str(self.home)}, timeout=5)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual(len(self.lines()), 1)

    def payload(self, name):
        # Invented values, shaped by the 0.172 hook-input inventory. No captures
        # or harness files are used by these tests.
        value = dict(CONTENT, session_id="session-1", hook_event_name=name,
                     model="model-marker", turn_id="turn-1", permission_mode="default")
        if name in ("PreToolUse", "PostToolUse"):
            value.update(tool_name="exec_command", tool_use_id="use-1",
                         agent_id="agent-1", agent_type="builder")
        elif name in ("SubagentStart", "SubagentStop"):
            value.update(agent_id="agent-1", agent_type="builder")
        if name == "SubagentStop":
            value.update(agent_transcript_path="private-agent-path-marker", stop_hook_active=False)
        elif name == "Stop":
            value.update(stop_hook_active=False)
        elif name == "PreCompact":
            value.update(trigger="auto", agent_id="agent-1", agent_type="builder")
            value.pop("permission_mode")
        return value

    def test_each_mapping_emits_only_contract_metadata(self):
        cases = (
            ("PreToolUse", "tool.start", {"tool_name": "exec_command", "tool_use_id": "use-1"}),
            ("PostToolUse", "tool.end", {"tool_name": "exec_command", "tool_use_id": "use-1"}),
            ("SubagentStart", "subagent.start", {"agent_id": "agent-1", "agent_type": "builder"}),
            ("SubagentStop", "subagent.stop", {"agent_id": "agent-1", "agent_type": "builder"}),
            ("PreCompact", "compaction", {"trigger": "auto"}),
            ("Stop", "turn.stop", {}),
        )
        for name, kind, extra in cases:
            with self.subTest(name=name):
                before = len(self.lines())
                self.call(self.payload(name))
                self.assertEqual(len(self.lines()), before + 1)
                event = self.lines()[-1]
                self.assertEqual(set(event), {"v", "kind", "ts", "data"})
                self.assertEqual(event["v"], 1)
                self.assertIsInstance(event["ts"], float)
                self.assertEqual(event["kind"], kind)
                self.assertEqual(event["data"], dict(harness="codex", session_id="session-1",
                                                    hook_pid=os.getppid(), **extra))
                raw = json.dumps(event)
                for marker in list(CONTENT.values()) + ["private-agent-path-marker", "model-marker"]:
                    self.assertNotIn(marker, raw)
        self.assertTrue((self.home / "inbox/codex-session-1.jsonl").exists())
        for trigger in ("manual", "auto"):
            self.call(dict(self.payload("PreCompact"), trigger=trigger))
            self.assertEqual(self.lines()[-1]["data"]["trigger"], trigger)

    def test_outcomes_and_parent_are_not_invented_from_untyped_fields(self):
        for name in ("PostToolUse", "Stop", "SubagentStart", "SubagentStop"):
            for value in (True, False, "completed", "failed", None, {"ok": True}):
                before = len(self.lines())
                self.call(dict(self.payload(name), ok=value, status=value, success=value,
                               error_type="rate_limit", parent="parent-1", parent_session_id="parent-1",
                               tool_response={"success": True, "exit_code": 0}))
                self.assertEqual(len(self.lines()), before + 1)
                self.assertEqual(self.lines()[-1]["kind"],
                                 {"PostToolUse": "tool.end", "Stop": "turn.stop",
                                  "SubagentStart": "subagent.start", "SubagentStop": "subagent.stop"}[name])
                data = self.lines()[-1]["data"]
                for key in ("ok", "error_type", "parent", "duration_ms"):
                    self.assertNotIn(key, data)
        for name in ("SubagentStart", "SubagentStop"):
            for value in (None, True, [], "../bad", "192.0.2.1"):
                before = len(self.lines())
                self.call(dict(self.payload(name), agent_type=value))
                self.assertEqual(len(self.lines()), before + 1)
                self.assertNotIn("agent_type", self.lines()[-1]["data"])

    def test_unmapped_events_and_wrong_event_types_emit_nothing(self):
        for name in ("SessionStart", "SessionEnd", "PreModelRequest", "PostModelRequest", "PermissionRequest",
                     "PostCompact", "UserPromptSubmit", "Interrupt", "PostToolUseFailure", "StopFailure",
                     "Notification", "TaskCreated", "TaskCompleted", "unknown", None, [], {}, True):
            self.call(dict(self.payload("PreToolUse"), hook_event_name=name))
        self.assertEqual(self.lines(), [])

    def test_invalid_json_required_fields_types_and_identifiers_drop_event(self):
        for raw in (b"{", b"[]", b"null", b"1", b"x" * 1048577, b'{"x":NaN}', b'"\xff"'):
            self.call(raw)
        for name, fields in (("PreToolUse", ("session_id", "tool_name", "tool_use_id")),
                             ("PostToolUse", ("session_id", "tool_name", "tool_use_id")),
                             ("SubagentStart", ("session_id", "agent_id")),
                             ("SubagentStop", ("session_id", "agent_id")),
                             ("PreCompact", ("session_id", "trigger")), ("Stop", ("session_id",))):
            for field in fields:
                good = self.payload(name)
                missing = dict(good)
                missing.pop(field)
                self.call(missing)
                for bad in (None, True, [], {}, "", "../bad", "bad\nvalue", "x" * 129):
                    self.call(dict(good, **{field: bad}))
        self.assertEqual(self.lines(), [])

    def test_hostile_metadata_in_all_contract_and_lab_fields(self):
        for name, fields in (("PreToolUse", ("session_id", "tool_name", "tool_use_id")),
                             ("SubagentStart", ("session_id", "agent_id", "agent_type")),
                             ("PreCompact", ("session_id", "trigger"))):
            for field in fields:
                for bad in HOSTILE_METADATA + EVIDENCE_ADDRESSES:
                    event = self.hook._metadata(dict(self.payload(name), **{field: bad}), {})
                    self.assertNotIn(bad, json.dumps(event), (name, field, bad))
        for field in ("LAB_AGENT_ID", "LAB_ROLE", "LAB_TASK_ID", "LAB_PARENT_AGENT"):
            for bad in HOSTILE_METADATA + EVIDENCE_ADDRESSES:
                event = self.hook._metadata(self.payload("Stop"), {field: bad})
                self.assertNotIn("lab", event["data"], (field, bad))
        self.call(self.payload("Stop"), {"LAB_AGENT_ID": "lane-1", "LAB_ROLE": "builder",
                                       "LAB_TASK_ID": "task-1", "LAB_PARENT_AGENT": "lead"})
        self.assertEqual(self.lines()[-1]["data"]["lab"],
                         {"agent_id": "lane-1", "role": "builder", "task_id": "task-1", "parent": "lead"})

    def test_generated_address_matrix_and_benign_controls(self):
        hostile, benign = generated_address_matrix()
        self.assertGreaterEqual(len(hostile), 5000)
        self.assertGreaterEqual(len(benign), 2000)
        for value in hostile:
            self.assertFalse(self.hook._address_free(value), value)
        for value in benign:
            self.assertTrue(self.hook._address_free(value), value)
        for value in PLAIN_METADATA:
            self.assertTrue(self.hook._id(value), value)
            if len(value) <= 64:
                self.assertTrue(self.hook._name(value), value)

    def test_address_and_append_logic_stay_in_step_with_claude(self):
        import ast
        def functions(path):
            tree = ast.parse(path.read_text())
            return {node.name: node for node in tree.body if isinstance(node, ast.FunctionDef)}
        baseline = functions(ROOT / "skill/scripts/lab_hook.py")
        current = functions(self.path)
        for name in ("_address_free", "_text", "_id", "_name", "_append"):
            old = ast.dump(baseline[name], include_attributes=False).replace("claude-", "codex-")
            self.assertEqual(ast.dump(current[name], include_attributes=False), old, name)

    def test_inode_replaced_after_lock_retries_canonical_file(self):
        self.call(self.payload("Stop"))
        path = self.home / "inbox/codex-session-1.jsonl"
        retired = path.with_name(".draining-synthetic")
        flock = self.hook.fcntl.flock
        calls = []
        def swap(fd, operation):
            flock(fd, operation)
            calls.append(True)
            if len(calls) == 1:
                path.rename(retired)
                path.write_bytes(b"")
        with patch.object(self.hook.fcntl, "flock", side_effect=swap):
            self.call(self.payload("Stop"))
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(retired.read_bytes().splitlines()), 1)
        self.assertEqual(len(self.lines()), 1)

    def test_cli_failures_are_zero_and_silent(self):
        blocked = self.home / "blocked"
        blocked.parent.mkdir(parents=True)
        blocked.write_bytes(b"unchanged")
        cases = [(b"{", self.home), (b"x" * 1048577, self.home),
                 (json.dumps(self.payload("Stop")).encode(), blocked)]
        for raw, home in cases:
            result = subprocess.run([sys.executable, "-I", "-B", str(self.path)], input=raw,
                                    env={"LAB_COLLECTOR_HOME": str(home)}, capture_output=True, timeout=5)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual(blocked.read_bytes(), b"unchanged")

    def test_never_closing_stdin_is_bounded_and_drops_incomplete_input(self):
        for raw in (b"", json.dumps(self.payload("Stop")).encode(), b'{"x":'):
            process = subprocess.Popen([sys.executable, "-I", "-B", str(self.path)],
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                       env={"LAB_COLLECTOR_HOME": str(self.home)})
            try:
                if raw:
                    process.stdin.write(raw)
                    process.stdin.flush()
                self.assertEqual(process.wait(timeout=3), 0)
                self.assertEqual((process.stdout.read(), process.stderr.read()), (b"", b""))
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=5)
                process.stdin.close()
                process.stdout.close()
                process.stderr.close()
        self.assertEqual(self.lines(), [])

    def test_parallel_hooks_exactly_once_2_5_50(self):
        # Each subprocess has a deadline; no load-sensitive elapsed assertion.
        for workers, rounds in ((2, 20), (5, 20), (50, 20)):
            for repeat in range(rounds):
                processes = []
                expected = {"use-%d-%d-%d" % (workers, repeat, i) for i in range(workers)}
                try:
                    for identifier in sorted(expected):
                        payload = dict(self.payload("PreToolUse"), tool_use_id=identifier)
                        if repeat % 2:
                            payload["session_id"] = "session-%d" % (len(processes) % 3)
                        process = subprocess.Popen([sys.executable, "-I", "-B", str(self.path)],
                                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                                   env={"LAB_COLLECTOR_HOME": str(self.home)})
                        processes.append(process)
                        process.stdin.write(json.dumps(payload).encode())
                        process.stdin.close()
                        process.stdin = None
                    for process in processes:
                        stdout, stderr = process.communicate(timeout=30)
                        self.assertEqual((process.returncode, stdout, stderr), (0, b"", b""))
                finally:
                    for process in processes:
                        if process.poll() is None:
                            process.kill()
                            process.wait(timeout=5)
                paths = list((self.home / "inbox").glob("codex-*.jsonl"))
                chunks = [path.read_bytes() for path in paths]
                self.assertTrue(all(raw.endswith(b"\n") for raw in chunks))
                raw = b"".join(chunks)
                events = [json.loads(line) for line in raw.splitlines()]
                ids = [event["data"]["tool_use_id"] for event in events]
                self.assertEqual(len(ids), workers)
                self.assertEqual(set(ids), expected)
                self.assertTrue(all(len(line) + 1 <= 4096 for line in raw.splitlines()))
                for path in paths:
                    path.unlink()

    def test_python39_syntax_for_lane_files(self):
        import ast
        from tests.test_collector_syntax import violations
        for path in (self.path, Path(__file__)):
            ast.parse(path.read_text(), feature_version=(3, 9))
            self.assertEqual(violations(path.read_text()), [], path.name)

    def test_coverage_default_home_uses_only_invented_home_and_modes(self):
        self.home.mkdir()
        with patch.dict(os.environ, {"HOME": str(self.home)}, clear=True):
            self.assertEqual(self.hook.main(io.BytesIO(json.dumps(self.payload("Stop")).encode()), {}), 0)
        inbox = self.home / ".lab-collector/inbox"
        self.assertEqual(set(self.home.iterdir()), {inbox.parent})
        path = inbox / "codex-session-1.jsonl"
        self.assertEqual(stat.S_IMODE(inbox.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        path.chmod(0o644)
        self.assertEqual(self.hook.main(io.BytesIO(json.dumps(self.payload("Stop")).encode()),
                                       {"LAB_COLLECTOR_HOME": str(inbox.parent)}), 0)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(len(path.read_bytes().splitlines()), 2)

    def test_empty_collector_home_drops_without_touching_default_home(self):
        self.home.mkdir()
        out, err = io.StringIO(), io.StringIO()
        with patch.dict(os.environ, {"HOME": str(self.home)}, clear=True):
            with redirect_stdout(out), redirect_stderr(err):
                result = self.hook.main(io.BytesIO(json.dumps(self.payload("Stop")).encode()),
                                        {"LAB_COLLECTOR_HOME": ""})
        self.assertEqual((result, out.getvalue(), err.getvalue()), (0, "", ""))
        self.assertEqual(list(self.home.iterdir()), [])

    def test_new_collector_home_is_private_under_permissive_umask(self):
        previous = os.umask(0o022)
        try:
            self.assertFalse(self.home.exists())
            self.call(self.payload("Stop"))
        finally:
            os.umask(previous)
        self.assertEqual(stat.S_IMODE(self.home.stat().st_mode), 0o700)
        self.assertEqual(len(self.lines()), 1)

    def valid_input_of_size(self, size):
        # Keep the oversized content syntactically valid: invalid JSON would
        # still be dropped if the byte cap were accidentally removed.
        prefix = b'{"hook_event_name":"Stop","session_id":"session-1","tool_input":"'
        raw = prefix + b"x" * (size - len(prefix) - 2) + b'"}'
        self.assertEqual(len(raw), size)
        self.assertEqual(json.loads(raw)["hook_event_name"], "Stop")
        return raw

    def test_valid_json_input_byte_boundary_memory_and_real_descriptor(self):
        self.assertEqual(self.hook.MAX_INPUT_BYTES, 1048576)
        for size in (1048576, 1048577):
            for descriptor in (False, True):
                with self.subTest(size=size, descriptor=descriptor):
                    raw = self.valid_input_of_size(size)
                    before = len(self.lines())
                    if descriptor:
                        result = subprocess.run([sys.executable, "-I", "-B", str(self.path)],
                                                input=raw, capture_output=True,
                                                env={"LAB_COLLECTOR_HOME": str(self.home)}, timeout=5)
                        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
                    else:
                        self.call(raw)
                    self.assertEqual(len(self.lines()), before + (size == 1048576))
                    if size == 1048576:
                        event = self.lines()[-1]
                        self.assertEqual(event["kind"], "turn.stop")
                        self.assertEqual(set(event["data"]), {"harness", "session_id", "hook_pid"})

    def test_descriptor_input_cap_and_multichunk_reassembly(self):
        stream = type("SyntheticFD", (), {"fileno": lambda self: 17})()
        for size in (200000, 1048576, 1048577, 1100000):
            with self.subTest(size=size):
                raw = self.valid_input_of_size(size)
                source = io.BytesIO(raw)
                counts = []

                def read(fd, count):
                    self.assertEqual(fd, 17)
                    counts.append(count)
                    return source.read(count)

                with patch.object(self.hook.time, "monotonic", return_value=0):
                    with patch.object(self.hook.select, "select", return_value=([17], [], [])):
                        with patch.object(self.hook.os, "read", side_effect=read):
                            result = self.hook._read_input(stream)
                if size <= 1048576:
                    self.assertEqual(result, raw)
                else:
                    self.assertIsNone(result)
                self.assertGreater(len(counts), 1)
                self.assertTrue(all(0 < count <= 65536 for count in counts))
                self.assertLessEqual(source.tell(), 1048577)

    def test_descriptor_select_uses_remaining_total_budget(self):
        stream = type("SyntheticFD", (), {"fileno": lambda self: 17})()
        elapsed, waits = [0.0], []
        chunks = iter((b'{"hook_event_name":', b'"Stop"}', b""))

        def select_readable(readers, writers, errors, wait):
            self.assertEqual((readers, writers, errors), ([17], [], []))
            waits.append(wait)
            return ([17], [], [])

        def read(fd, count):
            elapsed[0] += 0.2
            return next(chunks)

        with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
            with patch.object(self.hook.select, "select", side_effect=select_readable):
                with patch.object(self.hook.os, "read", side_effect=read):
                    self.assertEqual(self.hook._read_input(stream), b'{"hook_event_name":"Stop"}')
        self.assertEqual(len(waits), 3)
        for actual, expected in zip(waits, (0.5, 0.3, 0.1)):
            self.assertAlmostEqual(actual, expected)

    def test_descriptor_at_exact_deadline_drops_without_select_or_read(self):
        stream = type("SyntheticFD", (), {"fileno": lambda self: 17})()
        ticks = [0.0, 0.5]

        def monotonic():
            return ticks.pop(0) if len(ticks) > 1 else ticks[0]

        with patch.object(self.hook.time, "monotonic", side_effect=monotonic):
            with patch.object(self.hook.select, "select", return_value=([17], [], [])) as select:
                with patch.object(self.hook.os, "read", side_effect=[b"{}", b""]) as read:
                    result = self.hook._read_input(stream)
        self.assertIsNone(result)
        select.assert_not_called()
        read.assert_not_called()

    def test_ipv6_literal_names_are_rejected_independently_of_case(self):
        for value in ("2001-DB8--1.IPV6-LITERAL.NET", "2001-db8--1.IPv6-Literal.net",
                      "fe80--1s4.IPV6-literal.net"):
            with self.subTest(value=value):
                for name, field in (("Stop", "session_id"), ("PreToolUse", "tool_name"),
                                    ("PreToolUse", "tool_use_id"), ("SubagentStart", "agent_id")):
                    event = self.hook._metadata(dict(self.payload(name), **{field: value}), {})
                    self.assertIsNone(event, (name, field, value))
                event = self.hook._metadata(dict(self.payload("SubagentStart"), agent_type=value), {})
                self.assertNotIn("agent_type", event["data"])
                for field in ("LAB_AGENT_ID", "LAB_ROLE", "LAB_TASK_ID", "LAB_PARENT_AGENT"):
                    event = self.hook._metadata(self.payload("Stop"), {field: value})
                    self.assertNotIn("lab", event["data"], (field, value))
                self.call(dict(self.payload("PreToolUse"), tool_name=value))
                self.assertEqual(self.lines(), [])

    def test_compaction_trigger_is_a_closed_enum(self):
        for trigger in ("manual", "auto", "other", "AUTO", "arbitrary text allowed", "a" * 64):
            with self.subTest(trigger=trigger):
                before = len(self.lines())
                self.call(dict(self.payload("PreCompact"), trigger=trigger))
                self.assertEqual(len(self.lines()), before + (trigger in ("manual", "auto")))
                if trigger in ("manual", "auto"):
                    self.assertEqual(self.lines()[-1]["kind"], "compaction")
                    self.assertEqual(self.lines()[-1]["data"]["trigger"], trigger)

    def test_contract_fields_use_their_identifier_or_name_pattern(self):
        cases = (("Stop", "session_id", False, False),
                 ("PreToolUse", "tool_use_id", False, False),
                 ("PostToolUse", "tool_use_id", False, False),
                 ("SubagentStart", "agent_id", False, False),
                 ("SubagentStop", "agent_id", False, False),
                 ("PreToolUse", "tool_name", True, False),
                 ("PostToolUse", "tool_name", True, False),
                 ("SubagentStart", "agent_type", True, True),
                 ("SubagentStop", "agent_type", True, True))
        for name, field, is_name, optional in cases:
            for value in ("alpha beta", "x" * 64, "x" * 65, "x" * 128, "x" * 129):
                with self.subTest(name=name, field=field, value=value):
                    accepted = len(value) <= (64 if is_name else 128) and (is_name or " " not in value)
                    event = self.hook._metadata(dict(self.payload(name), **{field: value}), {})
                    if accepted:
                        self.assertIsNotNone(event)
                        self.assertIn(field, event["data"])
                        self.assertEqual(event["data"][field], value)
                    elif optional:
                        self.assertIsNotNone(event)
                        self.assertNotIn(field, event["data"])
                    else:
                        self.assertIsNone(event)

    def test_lab_fields_use_their_identifier_or_name_pattern_independently(self):
        fields = {"LAB_AGENT_ID": "agent_id", "LAB_ROLE": "role",
                  "LAB_TASK_ID": "task_id", "LAB_PARENT_AGENT": "parent"}
        valid = {source: "lane-1" for source in fields}
        for source, target in fields.items():
            for value in ("alpha beta", "x" * 64, "x" * 65, "x" * 128, "x" * 129):
                with self.subTest(source=source, value=value):
                    is_name = source == "LAB_ROLE"
                    accepted = len(value) <= (64 if is_name else 128) and (is_name or " " not in value)
                    expected = {field: "lane-1" for field in fields.values() if field != target}
                    if accepted:
                        expected[target] = value
                    event = self.hook._metadata(self.payload("Stop"), dict(valid, **{source: value}))
                    self.assertEqual(event["data"]["lab"], expected)

    def test_serialization_has_exact_compact_separators(self):
        with patch.object(self.hook.time, "time", return_value=1000.25):
            with patch.object(self.hook.os, "getppid", return_value=123):
                self.call(dict(hook_event_name="PreToolUse", session_id="session-1",
                               tool_name="alpha beta", tool_use_id="use-1"))
        raw = (self.home / "inbox/codex-session-1.jsonl").read_bytes()
        self.assertEqual(raw, b'{"v":1,"kind":"tool.start","ts":1000.25,"data":'
                         b'{"harness":"codex","session_id":"session-1","hook_pid":123,'
                         b'"tool_name":"alpha beta","tool_use_id":"use-1"}}\n')

    def test_symlinked_root_and_private_inbox_are_refused_independently(self):
        target = Path(self.temp.name) / "target"
        target.mkdir(mode=0o700)
        self.home.symlink_to(target, target_is_directory=True)
        self.call(self.payload("Stop"))
        self.assertEqual(list(target.iterdir()), [])
        self.home.unlink()
        self.home.mkdir()
        (self.home / "inbox").symlink_to(target, target_is_directory=True)
        self.call(self.payload("Stop"))
        self.assertEqual(list(target.iterdir()), [])

    def test_dangling_inbox_file_symlink_never_creates_its_target(self):
        inbox = self.home / "inbox"
        inbox.mkdir(parents=True, mode=0o700)
        target = self.home / "untouched"
        path = inbox / "codex-session-1.jsonl"
        path.symlink_to(target)
        self.call(self.payload("Stop"))
        self.assertFalse(target.exists())
        self.assertTrue(path.is_symlink())

    def test_fifo_receives_no_event_bytes(self):
        inbox = self.home / "inbox"
        inbox.mkdir(parents=True, mode=0o700)
        path = inbox / "codex-session-1.jsonl"
        os.mkfifo(path, 0o600)
        reader = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        try:
            # Linux permits flock on a FIFO; macOS may reject it first. Make
            # both platforms reach the regular-file guard for the same reason.
            with patch.object(self.hook.fcntl, "flock", return_value=None) as flock:
                self.call(self.payload("Stop"))
            self.assertEqual(os.read(reader, 8192), b"")
            flock.assert_not_called()
        finally:
            os.close(reader)

    def test_post_lock_symlink_to_retired_inode_receives_no_bytes(self):
        inbox = self.home / "inbox"
        inbox.mkdir(parents=True, mode=0o700)
        path = inbox / "codex-session-1.jsonl"
        path.write_bytes(b"")
        retired = path.with_name(".draining-synthetic")
        original = self.hook.fcntl.flock

        def replace_with_symlink(descriptor, operation):
            original(descriptor, operation)
            path.rename(retired)
            path.symlink_to(retired.name)

        with patch.object(self.hook.fcntl, "flock", side_effect=replace_with_symlink) as flock:
            with patch.object(self.hook.os, "write", wraps=os.write) as write:
                self.call(self.payload("Stop"))
        flock.assert_called_once()
        write.assert_not_called()
        self.assertTrue(path.is_symlink())
        self.assertEqual(retired.read_bytes(), b"")

    def test_stat_enoent_after_lock_retries_without_writing_retired_inode(self):
        self.call(self.payload("Stop"))
        path = self.home / "inbox/codex-session-1.jsonl"
        retired = path.with_name(".draining-synthetic")
        before = path.read_bytes()
        flock = self.hook.fcntl.flock
        calls = []

        def retire(fd, operation):
            flock(fd, operation)
            calls.append(True)
            if len(calls) == 1:
                path.rename(retired)  # No canonical name until the retry creates it.

        with patch.object(self.hook.fcntl, "flock", side_effect=retire):
            self.call(self.payload("Stop"))
        self.assertEqual(len(calls), 2)
        self.assertEqual(retired.read_bytes(), before)
        self.assertEqual(len(self.lines()), 1)
        self.assertEqual(self.lines()[0]["kind"], "turn.stop")

    def test_clean_file_one_to_ten_bytes_below_cap_stays_byte_identical(self):
        inbox = self.home / "inbox"
        inbox.mkdir(parents=True, mode=0o700)
        path = inbox / "codex-session-1.jsonl"
        for remaining in range(1, 11):
            with self.subTest(remaining=remaining):
                before = b"x" * (1048576 - remaining - 1) + b"\n"
                path.write_bytes(before)
                self.call(self.payload("Stop"))
                self.assertEqual(path.read_bytes(), before)

    def test_dead_tail_at_exact_file_cap_cannot_add_a_separator(self):
        inbox = self.home / "inbox"
        inbox.mkdir(parents=True, mode=0o700)
        path = inbox / "codex-session-1.jsonl"
        before = b"x" * 1048576
        path.write_bytes(before)
        self.call(self.payload("Stop"))
        self.assertEqual(path.read_bytes(), before)

    def test_exact_output_line_byte_boundary(self):
        self.assertEqual(self.hook.MAX_LINE_BYTES, 4096)
        for size in (4096, 4097):
            with self.subTest(size=size):
                # Simulate future metadata growth without bypassing main's
                # serializer, line cap or append; use only invented data.
                event = self.hook._metadata(self.payload("Stop"), {})
                event["data"]["padding"] = ""
                base = (json.dumps(event, separators=(",", ":")) + "\n").encode()
                event["data"]["padding"] = "x" * (size - len(base))
                before = len(self.lines())
                with patch.object(self.hook, "_metadata", return_value=event):
                    self.call(self.payload("Stop"))
                self.assertEqual(len(self.lines()), before + (size == 4096))
                if size == 4096:
                    path = self.home / "inbox/codex-session-1.jsonl"
                    self.assertEqual(len(path.read_bytes()), 4096)
                    self.assertEqual(self.lines()[-1], event)

    def test_base_exceptions_are_zero_and_silent(self):
        for stage in ("_read_input", "_metadata", "_append"):
            with self.subTest(stage=stage):
                with patch.object(self.hook, stage, side_effect=KeyboardInterrupt("synthetic failure")):
                    try:
                        self.call(self.payload("Stop"))
                    except BaseException as error:
                        self.fail("observer propagated %s" % type(error).__name__)
        self.assertEqual(self.lines(), [])

    def test_coverage_fd_input_caps_and_total_deadline(self):
        # A continuously readable descriptor must not restart the time budget.
        stream = type("SyntheticFD", (), {"fileno": lambda self: 17})()
        elapsed = [0.0]
        reads = []
        def read(fd, count):
            reads.append(count)
            elapsed[0] += 0.2
            return b"x"
        with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
            with patch.object(self.hook.select, "select", return_value=([17], [], [])):
                with patch.object(self.hook.os, "read", side_effect=read):
                    self.assertIsNone(self.hook._read_input(stream))
        self.assertEqual(len(reads), 3)
        # A real pipe's over-cap content is rejected with a silent zero exit.
        result = subprocess.run([sys.executable, "-I", "-B", str(self.path)],
                                input=b" " * 1048577, capture_output=True,
                                env={"LAB_COLLECTOR_HOME": str(self.home)}, timeout=5)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual(self.lines(), [])

    def test_coverage_maximum_metadata_line_and_address_cpu_cost(self):
        payload = self.payload("SubagentStart")
        payload.update(session_id="s" * 128, agent_id="a" * 128, agent_type="t" * 64,
                       hook_pid=999, harness="unexpected", lab={"role": "unexpected"})
        self.call(payload, {"LAB_AGENT_ID": "a" * 128, "LAB_ROLE": "r" * 64,
                            "LAB_TASK_ID": "t" * 128, "LAB_PARENT_AGENT": "p" * 128})
        raw = (self.home / ("inbox/codex-" + "s" * 128 + ".jsonl")).read_bytes()
        self.assertLessEqual(len(raw), 4096)
        event = json.loads(raw)
        self.assertEqual(event["data"]["hook_pid"], os.getppid())
        self.assertEqual(event["data"]["harness"], "codex")
        self.assertEqual(event["data"]["lab"]["role"], "r" * 64)
        for value in (":" * 128, "." * 128, "a:" * 64, "a." * 64, "f" * 128):
            started = time.process_time()
            for _ in range(100):
                self.hook._address_free(value)
            self.assertLess((time.process_time() - started) / 100, 0.002, value)
