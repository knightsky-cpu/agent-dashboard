"""Invented agy payloads only; no harness or personal data is accessed."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr, redirect_stdout
import ast
import importlib.util
import io
import json
import os
import random
import signal
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
PATH = ROOT / "skill/scripts/agy_hook.py"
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

CONTENT = {key: "private-%s-marker" % key for key in (
    "lastUserInput", "cwd", "transcriptPath", "artifactDirectoryPath", "modelName",
    "result", "prompt", "message", "content", "command", "unknown")}


def payload(name="PreToolUse", **fields):
    return dict(CONTENT, hookEventName=name, conversationId="session-1",
                rootConversationId="session-1", workspacePaths=["private-workspace-marker"],
                toolCall={"name": "Read", "id": "use-1", "args": dict(CONTENT)}, **fields)


class AgyHookTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / "home"
        spec = importlib.util.spec_from_file_location("synthetic_agy", PATH)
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

    def test_mapped_events_are_metadata_only(self):
        cases = (
            (payload(), "tool.start", {"tool_name": "Read", "tool_use_id": "use-1"}),
            (payload("PostToolUse", error=""), "tool.end",
             {"tool_name": "Read", "tool_use_id": "use-1", "ok": True}),
            (payload("PostToolUse", error="private-error-marker"), "tool.end",
             {"tool_name": "Read", "tool_use_id": "use-1", "ok": False}),
            (payload("Stop", terminationReason="NO_TOOL_CALL"), "turn.stop",
             {"ok": True, "error_type": "NO_TOOL_CALL"}),
            (payload("Stop", terminationReason="ERROR"), "turn.stop",
             {"ok": False, "error_type": "ERROR"}),
            (dict(payload("SessionStart"), conversationId="child-1"), "subagent.start",
             {"agent_id": "child-1", "parent": "session-1"}),
        )
        for index, (value, kind, fields) in enumerate(cases, 1):
            with self.subTest(kind=kind, fields=fields):
                self.call(value)
                self.assertEqual(len(self.lines()), index)
                # Directory order is unrelated to append order across sessions.
                path = self.home / "inbox" / ("agy-%s.jsonl" % value["conversationId"])
                event = json.loads(path.read_bytes().splitlines()[-1])
                self.assertEqual(set(event), {"v", "kind", "ts", "data"})
                self.assertEqual(event["v"], 1)
                self.assertIsInstance(event["ts"], float)
                self.assertEqual(event["kind"], kind)
                self.assertEqual(event["data"], dict(fields, harness="agy",
                    session_id=value["conversationId"], hook_pid=os.getppid()))
                self.assertNotIn("private-", json.dumps(event))
        inbox = self.home / "inbox"
        self.assertEqual(stat.S_IMODE(inbox.stat().st_mode), 0o700)
        for path in inbox.iterdir():
            self.assertTrue(path.name.startswith("agy-"))
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_mapped_events_ignore_inbox_listing_order(self):
        original_glob = Path.glob
        home = self.home
        for reverse in (False, True):
            with self.subTest(reverse=reverse):
                self.home = home / ("descending" if reverse else "ascending")

                def ordered_glob(path, pattern):
                    return iter(sorted(original_glob(path, pattern), reverse=reverse))

                with patch.object(Path, "glob", ordered_glob):
                    self.test_mapped_events_are_metadata_only()

    def test_ignored_events_and_root_session_write_nothing(self):
        for name in ("SessionStart", "PreInvocation", "PostInvocation", "PreCompact",
                     "PostCompact", "SubagentStop", "PermissionRequest", "unknown", [], None):
            self.call(payload(name))
        self.assertEqual(self.lines(), [])

    def test_tool_error_is_typed_and_stop_reasons_are_a_fixed_list(self):
        self.call(payload("PostToolUse"))
        self.assertEqual(len(self.lines()), 1)
        self.assertEqual(self.lines()[-1]["kind"], "tool.end")
        self.assertIs(self.lines()[-1]["data"]["ok"], True)
        for bad in (None, False, 0, [], {}, "private-unknown-marker", "SUCCESS", "NO_TOOL_CALL "):
            before = len(self.lines())
            self.call(payload("Stop", terminationReason=bad, error="private-error-marker",
                              fullyIdle=True, continuationActive=False))
            self.assertEqual(len(self.lines()), before + 1)
            self.assertEqual(self.lines()[-1]["kind"], "turn.stop")
            self.assertEqual(set(self.lines()[-1]["data"]), {"harness", "session_id", "hook_pid"})
        for bad in (None, False, 0, [], {}):
            before = len(self.lines())
            self.call(payload("PostToolUse", error=bad))
            self.assertEqual(len(self.lines()), before + 1)
            self.assertEqual(self.lines()[-1]["kind"], "tool.end")
            self.assertNotIn("ok", self.lines()[-1]["data"])

    def test_each_metadata_field_uses_its_contract_pattern(self):
        # Swapping any one of the eight _id/_name call sites breaks a row.
        fields = (("conversationId", "session_id", False),
                  ("name", "tool_name", True), ("id", "tool_use_id", False),
                  ("rootConversationId", "parent", False),
                  ("LAB_AGENT_ID", "agent_id", False), ("LAB_ROLE", "role", True),
                  ("LAB_TASK_ID", "task_id", False), ("LAB_PARENT_AGENT", "parent", False))
        for source, target, is_name in fields:
            for value, id_ok, name_ok in (("alpha beta", False, True),
                                          ("a" * 64, True, True),
                                          ("a" * 65, True, False),
                                          ("a" * 128, True, False),
                                          ("a" * 129, False, False)):
                with self.subTest(source=source, value=value):
                    value_payload, env = payload(), {}
                    if source.startswith("LAB_"):
                        env[source] = value
                    elif source in ("name", "id"):
                        value_payload["toolCall"][source] = value
                    elif source == "rootConversationId":
                        value_payload = dict(payload("SessionStart"),
                                             conversationId="child-1", rootConversationId=value)
                    else:
                        value_payload[source] = value
                    event = self.hook._metadata(value_payload, env)
                    valid = name_ok if is_name else id_ok
                    if source.startswith("LAB_"):
                        self.assertEqual(event["data"].get("lab", {}),
                                         {target: value} if valid else {})
                    elif valid:
                        self.assertIsNotNone(event)
                        self.assertEqual(event["data"][target], value)
                    else:
                        self.assertIsNone(event)

    def test_valid_lab_siblings_survive_every_invalid_combination(self):
        fields = (("LAB_AGENT_ID", "agent_id", "lane-1", "bad\nagent"),
                  ("LAB_ROLE", "role", "build worker", "bad\nrole"),
                  ("LAB_TASK_ID", "task_id", "task-1", "../bad"),
                  ("LAB_PARENT_AGENT", "parent", "lead", "user@example.invalid"))
        for mask in range(16):
            with self.subTest(mask=mask):
                env, expected = {}, {}
                for index, (source, target, valid, invalid) in enumerate(fields):
                    if mask & (1 << index):
                        env[source] = valid
                        expected[target] = valid
                    else:
                        env[source] = invalid
                before = len(self.lines())
                self.call(payload(), env)
                self.assertEqual(len(self.lines()), before + 1)
                data = self.lines()[-1]["data"]
                self.assertEqual(data.get("lab", {}), expected)
                self.assertEqual("lab" in data, bool(expected))

    def test_default_home_is_beneath_temporary_home(self):
        # Removing/changing expanduser's fallback must lose this event.
        with patch.dict(os.environ, {"HOME": str(self.home)}, clear=True):
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                result = self.hook.main(io.BytesIO(json.dumps(payload()).encode()), {})
        self.assertEqual((result, out.getvalue(), err.getvalue()), (0, "", ""))
        inbox = self.home / ".lab-collector/inbox"
        self.assertTrue(inbox.is_dir())
        self.assertEqual(sorted(path.name for path in inbox.iterdir()), ["agy-session-1.jsonl"])
        event = json.loads((inbox / "agy-session-1.jsonl").read_bytes())
        self.assertEqual(event["kind"], "tool.start")

    def test_explicitly_empty_collector_home_never_uses_default_home(self):
        self.home.mkdir(mode=0o700)
        with patch.dict(os.environ, {"HOME": str(self.home)}, clear=True):
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                result = self.hook.main(io.BytesIO(json.dumps(payload()).encode()),
                                        {"LAB_COLLECTOR_HOME": ""})
        self.assertEqual((result, out.getvalue(), err.getvalue()), (0, "", ""))
        self.assertFalse((self.home / ".lab-collector").exists())
        self.assertEqual(list(self.home.iterdir()), [])

    def test_new_collector_home_is_private_under_permissive_umask(self):
        self.assertFalse(self.home.exists())
        # A restrictive inherited umask must not mask an overly broad mode.
        previous = os.umask(0o022)
        try:
            self.call(payload())
        finally:
            os.umask(previous)
        self.assertEqual(len(self.lines()), 1)
        self.assertEqual(stat.S_IMODE(self.home.stat().st_mode), 0o700)

    def test_append_tightens_existing_inbox_file_to_private_mode(self):
        self.home.mkdir(mode=0o700)
        inbox = self.home / "inbox"
        inbox.mkdir(mode=0o700)
        path = inbox / "agy-session-1.jsonl"
        path.touch()
        path.chmod(0o644)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o644)
        self.call(payload())
        self.assertEqual(len(self.lines()), 1)
        self.assertEqual(self.lines()[0]["kind"], "tool.start")
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_created_inbox_file_is_private_even_when_lock_never_succeeds(self):
        # A broad O_CREAT mode must not be hidden by the post-lock fchmod.
        elapsed, attempts = [0.0], []

        def busy(descriptor, operation):
            attempts.append(elapsed[0])
            elapsed[0] += 0.25
            raise BlockingIOError("synthetic persistent contention")

        def sleep(seconds):
            elapsed[0] += seconds

        previous = os.umask(0o022)
        try:
            with patch.object(signal, "setitimer"):
                with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
                    with patch.object(self.hook.time, "sleep", side_effect=sleep):
                        with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                            with patch.object(self.hook.os, "fchmod", wraps=os.fchmod) as chmod:
                                self.call(payload())
        finally:
            os.umask(previous)
        path = self.home / "inbox/agy-session-1.jsonl"
        self.assertEqual(path.read_bytes(), b"")
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertGreater(len(attempts), 1)
        self.assertTrue(all(moment < 1.0 for moment in attempts))
        self.assertGreaterEqual(elapsed[0], 1.0)
        chmod.assert_not_called()

    def test_inbox_bytes_use_exact_compact_json_separators(self):
        with patch.object(self.hook.time, "time", return_value=1000.25):
            with patch.object(self.hook.os, "getppid", return_value=1234):
                self.call(payload("Stop", terminationReason="ERROR"))
        self.assertEqual((self.home / "inbox/agy-session-1.jsonl").read_bytes(),
                         b'{"v":1,"kind":"turn.stop","ts":1000.25,"data":'
                         b'{"harness":"agy","session_id":"session-1","hook_pid":1234,'
                         b'"error_type":"ERROR","ok":false}}\n')

    def test_exact_one_mib_input_is_accepted_and_one_more_byte_is_dropped(self):
        raw = json.dumps(payload()).encode()
        for size, delivered in ((1048575, 1), (1048576, 1), (1048577, 0)):
            with self.subTest(size=size):
                before = len(self.lines())
                # JSON permits trailing whitespace; all three inputs are valid.
                self.call(raw + b" " * (size - len(raw)))
                self.assertEqual(len(self.lines()), before + delivered)
                if delivered:
                    self.assertEqual(self.lines()[-1]["kind"], "tool.start")

    def test_serialized_line_cap_accepts_4096_and_drops_4097_bytes(self):
        # Reach the serializer's cap independently of today's smaller fields.
        for size, delivered in ((4095, 1), (4096, 1), (4097, 0)):
            with self.subTest(size=size):
                event = {"v": 1, "kind": "tool.start", "ts": 1000.25,
                         "data": {"harness": "agy", "session_id": "session-1",
                                  "hook_pid": 1234, "tool_use_id": "use-1", "tool_name": ""}}
                encode = lambda: (json.dumps(event, separators=(",", ":")) + "\n").encode()
                event["data"]["tool_name"] = "x" * (size - len(encode()))
                expected = encode()
                self.assertEqual(len(expected), size)
                path = self.home / "inbox/agy-session-1.jsonl"
                before = path.read_bytes() if path.exists() else b""
                with patch.object(self.hook, "_metadata", return_value=event):
                    self.call(payload())
                self.assertEqual(path.read_bytes(), before + (expected if delivered else b""))

    def test_symlinked_home_inbox_and_file_never_receive_bytes(self):
        # Targets have valid modes so permissions cannot mask missing NOFOLLOW.
        for location in ("home", "inbox", "file"):
            with self.subTest(location=location):
                self.home = Path(self.temp.name) / location / "home"
                self.home.parent.mkdir(mode=0o700)
                target = self.home.parent / "target"
                target.mkdir(mode=0o700)
                if location == "home":
                    (target / "inbox").mkdir(mode=0o700)
                    self.home.symlink_to(target, target_is_directory=True)
                    destination = target / "inbox/agy-session-1.jsonl"
                elif location == "inbox":
                    self.home.mkdir(mode=0o700)
                    (self.home / "inbox").symlink_to(target, target_is_directory=True)
                    destination = target / "agy-session-1.jsonl"
                else:
                    self.home.mkdir(mode=0o700)
                    (self.home / "inbox").mkdir(mode=0o700)
                    destination = target / "untouched"
                    (self.home / "inbox/agy-session-1.jsonl").symlink_to(destination)
                destination.write_bytes(b"unchanged\n")
                destination.chmod(0o600)
                with patch.object(self.hook.os, "write", wraps=os.write) as write:
                    self.call(payload())
                self.assertEqual(destination.read_bytes(), b"unchanged\n")
                self.assertEqual(write.call_count, 0)

    def test_fifo_is_refused_before_any_write(self):
        self.home.mkdir(mode=0o700)
        inbox = self.home / "inbox"
        inbox.mkdir(mode=0o700)
        path = inbox / "agy-session-1.jsonl"
        os.mkfifo(path, 0o600)
        elapsed, opens = [0.0], []
        open_file = os.open

        def open_fifo(name, *args, **kwargs):
            if name == path.name:
                opens.append(name)
                if len(opens) > 25:
                    raise OSError("synthetic FIFO retry safety bound")
            return open_file(name, *args, **kwargs)

        def sleep(seconds):
            elapsed[0] += 0.1

        # Linux permits flock on a FIFO; Darwin's refusal must not hide a
        # missing S_ISREG guard. A continue mutant must not retry the FIFO.
        with patch.object(signal, "setitimer"):
            with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
                with patch.object(self.hook.time, "sleep", side_effect=sleep) as sleeper:
                    with patch.object(self.hook.os, "open", side_effect=open_fifo):
                        with patch.object(self.hook.fcntl, "flock", return_value=None) as lock:
                            with patch.object(self.hook.os, "write", wraps=os.write) as write:
                                self.call(payload())
        self.assertTrue(stat.S_ISFIFO(path.stat().st_mode))
        self.assertEqual(path.stat().st_size, 0)
        self.assertEqual(write.call_count, 0)
        lock.assert_not_called()
        sleeper.assert_not_called()
        self.assertEqual(opens, [path.name])

    def test_dangling_inbox_symlink_never_creates_target(self):
        self.home.mkdir(mode=0o700)
        inbox = self.home / "inbox"
        inbox.mkdir(mode=0o700)
        target = Path(self.temp.name) / "untouched"
        path = inbox / "agy-session-1.jsonl"
        path.symlink_to(target)
        self.assertTrue(path.is_symlink())
        self.assertFalse(target.exists())
        self.call(payload())
        # Even an empty target is a write outside the inbox. A later inode
        # check can prevent append while still missing this O_CREAT effect.
        self.assertFalse(target.exists())
        self.assertTrue(path.is_symlink())
        self.assertEqual(os.readlink(path), str(target))
        self.assertEqual(list(inbox.iterdir()), [path])

    def test_stat_enoent_after_lock_retries_and_preserves_retired_file(self):
        self.call(payload())
        path = self.home / "inbox/agy-session-1.jsonl"
        retired = path.with_name(".draining-synthetic")
        before = path.read_bytes()
        lock = self.hook.fcntl.flock
        attempts = []

        def retire_without_replacement(fd, operation):
            lock(fd, operation)
            attempts.append(True)
            if len(attempts) == 1:
                path.rename(retired)

        with patch.object(self.hook.fcntl, "flock", side_effect=retire_without_replacement):
            self.call(payload())
        self.assertEqual(retired.read_bytes(), before)
        self.assertEqual(len(self.lines()), 1)
        self.assertEqual(self.lines()[0]["kind"], "tool.start")
        self.assertEqual(len(attempts), 2)

    def test_unmodified_runtime_budget_interrupts_a_fake_slow_disk_stage(self):
        # Budgets at/past the harness's 1 s timeout let the 0.75 s stage write.
        # Model timer delivery using a fake clock, never a real near-1 s sleep.
        elapsed, deadline, expiries = [0.0], [None], []
        makedirs = os.makedirs

        def set_timer(which, seconds):
            deadline[0] = elapsed[0] + seconds if seconds else None
            return (0.0, 0.0)

        def slow_stage(*args, **kwargs):
            finish = elapsed[0] + 0.75
            if deadline[0] is not None and deadline[0] <= finish:
                elapsed[0] = deadline[0]
                expiries.append(elapsed[0])
                signal.getsignal(signal.SIGALRM)(signal.SIGALRM, None)
            elapsed[0] = finish
            return makedirs(*args, **kwargs)

        with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
            with patch.object(signal, "setitimer", side_effect=set_timer):
                with patch.object(self.hook.os, "makedirs", side_effect=slow_stage):
                    self.call(payload())
        self.assertEqual(self.lines(), [])
        self.assertEqual(len(expiries), 1)
        self.assertGreater(elapsed[0], 0)
        self.assertLessEqual(elapsed[0], 0.5)
        self.assertIsNone(deadline[0])

    def test_evidence_addresses_and_plain_metadata_use_real_validators(self):
        for value in EVIDENCE_ADDRESSES:
            self.assertFalse(self.hook._address_free(value), value)
            self.assertFalse(self.hook._id(value), value)
            self.assertFalse(self.hook._name(value), value)
        for value in PLAIN_METADATA:
            self.assertTrue(self.hook._id(value), value)
            self.assertTrue(self.hook._name(value), value)
            event = self.hook._metadata(dict(payload(), conversationId=value,
                toolCall={"name": value, "id": value}),
                dict(LAB_AGENT_ID=value, LAB_ROLE=value, LAB_TASK_ID=value, LAB_PARENT_AGENT=value))
            self.assertEqual(event["data"]["session_id"], value)
            self.assertEqual(event["data"]["tool_name"], value)
            self.assertEqual(event["data"]["tool_use_id"], value)
            self.assertEqual(event["data"]["lab"],
                             dict(agent_id=value, role=value, task_id=value, parent=value))
    def test_required_typed_fields_and_malformed_input_drop_silently(self):
        for raw in (b"{", b"[]", b"null", b"x" * 1048577):
            self.call(raw)
        for constant in (b"NaN", b"Infinity", b"-Infinity"):
            self.call(b'{"hookEventName":"Stop","conversationId":"session-1","x":' + constant + b'}')
        for bad in (None, True, [], {}, "../bad", "bad\nvalue", "x" * 129):
            self.call(dict(payload(), conversationId=bad))
            self.call(dict(payload(), toolCall=bad))
            self.call(dict(payload(), toolCall={"id": bad, "name": "Read"}))
            self.call(dict(payload(), toolCall={"id": "use-1", "name": bad}))
            self.call(dict(payload("SessionStart"), conversationId="child-1", rootConversationId=bad))
        for key in ("hookEventName", "conversationId", "toolCall"):
            missing = payload()
            missing.pop(key)
            self.call(missing)
        self.assertEqual(self.lines(), [])

    def test_lab_identity_is_declared_and_validated(self):
        self.call(payload(), dict(LAB_AGENT_ID="lane-1", LAB_ROLE="builder",
                                 LAB_TASK_ID="task-1", LAB_PARENT_AGENT="lead"))
        self.assertEqual(self.lines()[-1]["data"]["lab"],
                         dict(agent_id="lane-1", role="builder", task_id="task-1", parent="lead"))
        self.call(payload(), dict(LAB_AGENT_ID="../bad", LAB_ROLE="private\nrole",
                                 LAB_TASK_ID="192.0.2.1", LAB_PARENT_AGENT="user@example.invalid"))
        self.assertNotIn("lab", self.lines()[-1]["data"])


    def test_symlinks_nonregular_files_and_size_cap_are_refused(self):
        self.home.mkdir()
        inbox = self.home / "inbox"
        inbox.mkdir(mode=0o700)
        path = inbox / "agy-session-1.jsonl"
        target = self.home / "untouched"
        target.write_bytes(b"unchanged")
        path.symlink_to(target)
        good = dict(hookEventName="Stop", conversationId="session-1")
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
        good = dict(hookEventName="Stop", conversationId="session-1")
        with patch.object(self.hook.os, "open", side_effect=PermissionError("private-error-marker")):
            self.call(good)
        with patch.object(self.hook, "MAX_LINE_BYTES", 32):
            self.call(good)
        self.assertEqual(self.lines(), [])


    def test_cap_includes_dead_writer_separator_at_exact_event_boundary(self):
        self.home.mkdir()
        inbox = self.home / "inbox"
        inbox.mkdir(mode=0o700)
        path = inbox / "agy-session-1.jsonl"
        raw = b'{"synthetic":true}\n'
        tail = b"x" * (self.hook.MAX_FILE_BYTES - len(raw))
        path.write_bytes(tail)
        self.hook._append(str(self.home), "session-1", raw)
        self.assertEqual(path.read_bytes(), tail + b"\n")
        self.assertLessEqual(path.stat().st_size, self.hook.MAX_FILE_BYTES)


    def test_read_is_capped_once_and_append_is_one_write(self):
        raw = json.dumps(dict(hookEventName="Stop", conversationId="session-1")).encode()
        stream = io.BytesIO(raw)
        with patch.object(stream, "read", wraps=stream.read) as read:
            with patch.object(self.hook.os, "write", wraps=os.write) as write:
                self.assertEqual(self.hook.main(stream, {"LAB_COLLECTOR_HOME": str(self.home)}), 0)
                self.assertEqual(write.call_count, 1)
            read.assert_called_once_with(1048577)
        self.assertEqual(len(self.lines()), 1)


    def test_short_and_failed_appends_roll_back_before_next_event(self):
        good = dict(hookEventName="Stop", conversationId="session-1")
        self.call(good)
        path = self.home / "inbox/agy-session-1.jsonl"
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


    def test_dead_writer_tail_is_preserved_and_separated_in_one_capped_write(self):
        clock = patch.object(self.hook.time, "time", return_value=1000)
        clock.start()
        self.addCleanup(clock.stop)
        good = dict(hookEventName="Stop", conversationId="session-1")
        self.call(good)
        path = self.home / "inbox/agy-session-1.jsonl"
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
        good = dict(hookEventName="Stop", conversationId="session-1")
        self.call(good)
        path = self.home / "inbox/agy-session-1.jsonl"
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
                    self.call(dict(hookEventName="Stop", conversationId="session-1"))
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
                    if name == "agy-session-1.jsonl" and failure == "open" and elapsed[0] < 0.250:
                        attempt()
                        raise FileNotFoundError("synthetic delayed retirement")
                    return open_file(name, *args, **kwargs)

                before = len(self.lines())
                with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
                    with patch.object(self.hook.time, "sleep", side_effect=sleep):
                        with patch.object(self.hook.os, "open", side_effect=absent):
                            with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                                self.call(dict(hookEventName="Stop", conversationId="session-1"))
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
                            # Retry pacing uses fake time; a real deadline
                            # must not preempt it when the machine is loaded.
                            with patch.object(signal, "setitimer"):
                                self.call(dict(hookEventName="Stop", conversationId="session-1"))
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
                    if name == "agy-session-1.jsonl" and failure == "open":
                        attempts.append(elapsed[0])
                        elapsed[0] += 0.2
                        raise FileNotFoundError("synthetic rename")
                    return open_file(name, *args, **kwargs)

                with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
                    with patch.object(self.hook.time, "sleep"):
                        with patch.object(self.hook.os, "open", side_effect=absent):
                            with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                                self.call(dict(hookEventName="Stop", conversationId="session-1"))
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
                    self.call(dict(hookEventName="Stop", conversationId="session-1"))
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
                    self.call(dict(hookEventName="Stop", conversationId="session-1"))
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
            if name == "agy-session-1.jsonl" and failure == "open" and attempt():
                raise FileNotFoundError("synthetic retirement")
            return open_file(name, *args, **kwargs)

        before = len(self.lines())
        with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
            with patch.object(self.hook.time, "sleep", side_effect=sleep):
                with patch.object(self.hook.os, "open", side_effect=absent):
                    with patch.object(self.hook.fcntl, "flock", side_effect=busy):
                        self.call(dict(hookEventName="Stop", conversationId="session-1"))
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
                    self.call(dict(hookEventName="Stop", conversationId="session-1"))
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
                    if name == "agy-session-1.jsonl" and failure == "open":
                        attempts.append(True)
                        if len(attempts) == 1:
                            raise FileNotFoundError("synthetic retirement ended during sleep")
                    return open_file(name, *args, **kwargs)

                before = len(self.lines())
                with patch.object(self.hook.time, "monotonic", side_effect=lambda: 100 + elapsed[0]):
                    with patch.object(self.hook.time, "sleep", side_effect=oversleep):
                        with patch.object(self.hook.os, "open", side_effect=absent_once):
                            with patch.object(self.hook.fcntl, "flock", side_effect=busy_once):
                                self.call(dict(hookEventName="Stop", conversationId="session-1"))
                self.assertEqual(len(self.lines()), before + 1)
                self.assertEqual(len(attempts), 2)
                self.assertEqual(elapsed[0], 0.101)


    def test_open_enoent_during_retirement_is_retried(self):
        original = os.open
        attempts = []

        def open_race(name, *args, **kwargs):
            if name == "agy-session-1.jsonl":
                attempts.append(True)
                if len(attempts) == 1:
                    raise FileNotFoundError("synthetic rename race")
            return original(name, *args, **kwargs)

        with patch.object(self.hook.os, "open", side_effect=open_race):
            self.call(dict(hookEventName="Stop", conversationId="session-1"))
        self.assertEqual(len(attempts), 2)
        self.assertEqual(len(self.lines()), 1)


    def test_retirement_retries_keep_attempt_floor_below_ceiling(self):
        open_file = os.open
        elapsed, attempts = [0.0], []

        def sleep(seconds):
            elapsed[0] += 0.002

        def absent(name, *args, **kwargs):
            if name == "agy-session-1.jsonl":
                attempts.append(elapsed[0])
                if len(attempts) < 150:
                    raise FileNotFoundError("synthetic retirement")
            return open_file(name, *args, **kwargs)

        with patch.object(self.hook.time, "monotonic", side_effect=lambda: elapsed[0]):
            with patch.object(self.hook.time, "sleep", side_effect=sleep):
                with patch.object(self.hook.os, "open", side_effect=absent):
                    self.call(dict(hookEventName="Stop", conversationId="session-1"))
        self.assertEqual(len(attempts), 150)
        self.assertEqual(len(self.lines()), 1)


    def test_rollback_refreshes_size_under_lock_preserving_sibling_commit(self):
        good = dict(hookEventName="Stop", conversationId="session-1")
        self.call(good)
        path = self.home / "inbox/agy-session-1.jsonl"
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
        good = dict(hookEventName="Stop", conversationId="session-1")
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
        good = dict(hookEventName="Stop", conversationId="session-1")
        self.call(good)
        path = self.home / "inbox/agy-session-1.jsonl"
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
        good = dict(hookEventName="Stop", conversationId="session-1")
        clock = patch.object(self.hook.time, "time", return_value=1000.25)
        clock.start()
        self.addCleanup(clock.stop)
        self.call(good)
        inbox = self.home / "inbox"
        self.assertEqual(stat.S_IMODE(inbox.stat().st_mode), 0o700)
        path = inbox / "agy-session-1.jsonl"
        raw = path.read_bytes()
        # Exactly at the cap succeeds; one more event must leave bytes unchanged.
        with patch.object(self.hook, "MAX_FILE_BYTES", len(raw) * 2):
            self.call(good)
            self.assertEqual(path.read_bytes(), raw * 2)
            self.call(good)
            self.assertEqual(path.read_bytes(), raw * 2)


    def test_slow_disk_drops_event_before_external_timeout(self):
        original = os.makedirs

        def slow(*args, **kwargs):
            time.sleep(0.15)
            return original(*args, **kwargs)

        with patch.object(self.hook, "RUNTIME_BUDGET", 0.03, create=True):
            with patch.object(self.hook.os, "makedirs", side_effect=slow):
                self.call(payload())
        self.assertEqual(self.lines(), [])

    def test_slow_partial_write_rolls_back_before_deadline_cleanup(self):
        self.call(payload())
        path = self.home / "inbox/agy-session-1.jsonl"
        before = path.read_bytes()
        write = os.write

        def slow(descriptor, raw):
            write(descriptor, raw[:10])
            time.sleep(0.15)
            return len(raw)

        with patch.object(self.hook, "RUNTIME_BUDGET", 0.03, create=True):
            with patch.object(self.hook.os, "write", side_effect=slow):
                self.call(payload())
        self.assertEqual(path.read_bytes(), before)
        self.call(payload())
        self.assertEqual(len(self.lines()), 2)

    def test_cli_stdin_that_never_closes_is_bounded_and_silent(self):
        # Leave the child's stdin open, both empty and with a complete JSON
        # object. wait() never closes it, unlike communicate().
        for raw in (b"", json.dumps(payload()).encode()):
            process = subprocess.Popen([sys.executable, "-I", "-B", str(PATH)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env={"LAB_COLLECTOR_HOME": str(self.home)})
            try:
                process.stdin.write(raw)
                process.stdin.flush()
                self.assertEqual(process.wait(timeout=2), 0)
                self.assertEqual((process.stdout.read(), process.stderr.read()), (b"", b""))
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=2)
                process.stdin.close()
                process.stdout.close()
                process.stderr.close()
        self.assertEqual(self.lines(), [])

    def test_deadline_is_disarmed_and_handler_restored_on_every_exit(self):
        original = signal.getsignal(signal.SIGALRM)
        for value in (payload(), b"{", payload("PreInvocation")):
            self.call(value)
            self.assertEqual(signal.getitimer(signal.ITIMER_REAL), (0.0, 0.0))
            self.assertEqual(signal.getsignal(signal.SIGALRM), original)

    def test_previous_handler_is_restored_only_after_timer_is_disarmed(self):
        previous = signal.getsignal(signal.SIGALRM)
        install = signal.signal
        self.addCleanup(install, signal.SIGALRM, previous)
        for value, delivered in ((payload(), 1), (b"{", 0), (payload("PreInvocation"), 0)):
            with self.subTest(value=value["hookEventName"] if isinstance(value, dict) else "invalid"):
                timer, restored_timers = [(0.0, 0.0)], []

                def set_timer(which, seconds):
                    before = timer[0]
                    timer[0] = (float(seconds), 0.0)
                    return before

                def set_handler(which, handler):
                    if handler == previous:
                        restored_timers.append(timer[0])
                    return install(which, handler)

                before = len(self.lines())
                # Model the armed timer without risking delivery to SIG_DFL
                # under the swapped-cleanup mutant or scheduler preemption.
                with patch.object(signal, "getitimer", side_effect=lambda which: timer[0]):
                    with patch.object(signal, "setitimer", side_effect=set_timer):
                        with patch.object(signal, "signal", side_effect=set_handler):
                            self.call(value)
                self.assertEqual(restored_timers, [(0.0, 0.0)])
                self.assertEqual(timer[0], (0.0, 0.0))
                self.assertEqual(signal.getsignal(signal.SIGALRM), previous)
                self.assertEqual(len(self.lines()), before + delivered)

    def test_outer_guard_silences_setup_failures_and_escaping_base_exception(self):
        class SyntheticFailure(BaseException):
            pass

        previous = signal.getsignal(signal.SIGALRM)
        timer = signal.setitimer

        def fail_to_arm(which, seconds):
            if seconds:
                raise OSError("synthetic timer setup failure")
            return timer(which, seconds)

        cases = (
            (signal, "getitimer", ValueError("synthetic timer query failure")),
            (signal, "signal", ValueError("synthetic handler setup failure")),
            (signal, "setitimer", fail_to_arm),
            (self.hook, "_observe", SyntheticFailure("synthetic stage failure")),
        )
        for target, name, failure in cases:
            with self.subTest(stage=name):
                with patch.object(target, name, side_effect=failure):
                    with patch.object(self.hook.os, "write", wraps=os.write) as write:
                        self.call(payload())
                self.assertEqual(write.call_count, 0)
                self.assertFalse(self.home.exists())
                self.assertEqual(signal.getitimer(signal.ITIMER_REAL), (0.0, 0.0))
                self.assertEqual(signal.getsignal(signal.SIGALRM), previous)

    def test_alarm_during_disarm_still_restores_previous_handler(self):
        # An expiry between observation and disarming must not skip restoration.
        previous = signal.getsignal(signal.SIGALRM)
        timer = signal.setitimer

        def cleanup():
            timer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, previous)

        self.addCleanup(cleanup)

        def expire_on_disarm(which, seconds):
            result = timer(which, seconds)
            if seconds == 0:
                self.hook._expired(signal.SIGALRM, None)
            return result

        with patch.object(signal, "setitimer", side_effect=expire_on_disarm):
            self.call(payload())
        self.assertEqual(len(self.lines()), 1)
        self.assertEqual(signal.getitimer(signal.ITIMER_REAL), (0.0, 0.0))
        self.assertEqual(signal.getsignal(signal.SIGALRM), previous)



    def test_address_rule_is_identical_to_reviewed_reference(self):
        def function(path, name):
            return next(node for node in ast.parse(path.read_text()).body
                        if isinstance(node, ast.FunctionDef) and node.name == name)
        for name in ("_address_free", "_id", "_name"):
            self.assertEqual(ast.dump(function(PATH, name)),
                             ast.dump(function(ROOT / "skill/scripts/lab_hook.py", name)))
        reference = function(ROOT / "skill/scripts/lab_hook.py", "_append")
        for node in ast.walk(reference):
            if isinstance(node, ast.Constant) and node.value == "claude-%s.jsonl":
                node.value = "agy-%s.jsonl"
        self.assertEqual(ast.dump(function(PATH, "_append")), ast.dump(reference))

    def test_seeded_hostile_and_benign_address_matrices(self):
        hostile, benign = generated_address_matrix()
        self.assertGreaterEqual(len(hostile), 5000)
        self.assertGreaterEqual(len(benign), 2000)
        for value in hostile:
            self.assertFalse(self.hook._address_free(value), value)
        for value in benign:
            self.assertTrue(self.hook._address_free(value), value)

    def test_hostile_metadata_is_rejected_in_every_field(self):
        for value in HOSTILE_METADATA:
            for change in (
                {"conversationId": value},
                {"toolCall": {"name": value, "id": "use-1"}},
                {"toolCall": {"name": "Read", "id": value}},
                {"hookEventName": "SessionStart", "conversationId": "child-1", "rootConversationId": value},
                {"hookEventName": "SessionStart", "conversationId": value},
            ):
                self.assertIsNone(self.hook._metadata(dict(payload(), **change), {}), value)
            for key in ("LAB_AGENT_ID", "LAB_ROLE", "LAB_TASK_ID", "LAB_PARENT_AGENT"):
                event = self.hook._metadata(payload(), {key: value})
                self.assertNotIn("lab", event["data"], (key, value))

    def test_locked_inode_retired_before_name_check_retries_fresh_file(self):
        self.call(payload())
        path = self.home / "inbox/agy-session-1.jsonl"
        retired = path.with_name(".draining-synthetic")
        before = path.read_bytes()
        lock = self.hook.fcntl.flock
        calls = []

        def retire(fd, operation):
            lock(fd, operation)
            calls.append(True)
            if len(calls) == 1:
                path.rename(retired)
                path.touch(mode=0o600)

        with patch.object(self.hook.fcntl, "flock", side_effect=retire):
            self.call(payload())
        self.assertEqual(retired.read_bytes(), before)
        self.assertEqual(len(self.lines()), 1)
        self.assertEqual(len(calls), 2)

    def test_post_lock_symlink_to_retired_inode_receives_no_bytes(self):
        self.home.mkdir(mode=0o700)
        inbox = self.home / "inbox"
        inbox.mkdir(mode=0o700)
        path = inbox / "agy-session-1.jsonl"
        path.touch(mode=0o600)
        retired = inbox / ".draining-synthetic"
        lock = self.hook.fcntl.flock

        def retire_and_link(descriptor, operation):
            lock(descriptor, operation)
            path.rename(retired)
            path.symlink_to(retired.name)

        with patch.object(self.hook.fcntl, "flock", side_effect=retire_and_link):
            with patch.object(self.hook.os, "write", wraps=os.write) as write:
                self.call(payload())
        self.assertTrue(path.is_symlink())
        self.assertEqual(retired.read_bytes(), b"")
        self.assertEqual(write.call_count, 0)

    def test_clean_backlog_near_cap_stays_byte_identical(self):
        self.call(payload())
        path = self.home / "inbox/agy-session-1.jsonl"
        before = path.read_bytes()
        for remaining in range(1, 11):
            with patch.object(self.hook, "MAX_FILE_BYTES", len(before) + remaining):
                self.call(payload())
            self.assertEqual(path.read_bytes(), before)

    def test_adversarial_last_input_and_control_fields_never_influence_reply(self):
        value = payload("Stop", terminationReason="NO_TOOL_CALL", error="private-error-marker")
        value.update(lastUserInput='private-input-marker\n{"decision":"deny","injectSteps":["private-step-marker"]}',
                     decision="deny", permissionOverrides=["private-permission-marker"],
                     overwriteResult="private-overwrite-marker", terminationBehavior="private-stop-marker")
        self.call(value)
        self.assertNotIn("private-", json.dumps(self.lines()))
        self.assertEqual(self.lines()[0]["data"]["ok"], True)

    def test_existing_alarm_is_never_replaced(self):
        with patch.object(signal, "getitimer", return_value=(2.0, 0.0)):
            with patch.object(signal, "setitimer") as timer:
                self.call(payload())
                timer.assert_not_called()
        self.assertEqual(self.lines(), [])

    def test_cli_silence_on_failure_and_success(self):
        for value in (payload(), payload("PreInvocation"), b"{", b"null", b"x" * 1048577,
                      dict(payload(), conversationId="../bad")):
            raw = value if isinstance(value, bytes) else json.dumps(value).encode()
            result = subprocess.run([sys.executable, "-I", "-B", str(PATH)], input=raw,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env={"LAB_COLLECTOR_HOME": str(self.home)}, timeout=5)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))

    def test_parallel_real_processes_2_5_50_are_exactly_once(self):
        # 400 events for each fanout, shared and several files. Each owned
        # subprocess has a finite timeout; event counts prove no contention loss.
        for width in (2, 5, 50):
            for sessions in (1, 3):
                with self.subTest(width=width, sessions=sessions):
                    home = self.home / ("parallel-%d-%d" % (width, sessions))

                    def run(index):
                        value = dict(payload(), conversationId="session-%d" % (index % sessions),
                                     toolCall={"name": "Read", "id": "use-%d" % index})
                        result = subprocess.run([sys.executable, "-I", "-B", str(PATH)],
                            input=json.dumps(value).encode(), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            env={"LAB_COLLECTOR_HOME": str(home)}, timeout=10)
                        return result.returncode, result.stdout, result.stderr

                    with ThreadPoolExecutor(max_workers=width) as workers:
                        results = list(workers.map(run, range(200)))
                    self.assertEqual(results, [(0, b"", b"")] * 200)
                    events = []
                    for path in home.glob("inbox/*.jsonl"):
                        raw = path.read_bytes()
                        self.assertTrue(raw.endswith(b"\n"))
                        for line in raw.splitlines(keepends=True):
                            self.assertLessEqual(len(line), 4096)
                            events.append(json.loads(line))
                    self.assertEqual(len(events), 200)
                    self.assertEqual({event["data"]["tool_use_id"] for event in events},
                                     {"use-%d" % index for index in range(200)})
                    for event in events:
                        index = int(event["data"]["tool_use_id"].split("-")[1])
                        self.assertEqual(event["data"]["session_id"], "session-%d" % (index % sessions))

    def test_python39_grammar(self):
        from tests.test_collector_syntax import violations
        for path in (PATH, Path(__file__)):
            ast.parse(path.read_text(), feature_version=(3, 9))
            self.assertEqual(violations(path.read_text()), [], path.name)


if __name__ == "__main__":
    unittest.main()
