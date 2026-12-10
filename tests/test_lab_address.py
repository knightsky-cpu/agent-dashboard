"""Shared address-rule cases and synthetic consumer/import regressions."""
from contextlib import redirect_stdout, redirect_stderr
import importlib.util
import io
import json
import os
from pathlib import Path
import random
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from tests.registry_isolation import guard_registry, isolated_registry
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
HOSTNAME_ADDRESSES = (
    "ip192-0-2-1", "v10-0-0-1", "x192-0-2-1", "ip10-0-0-5", "host192_0_2_1",
    "ip192-0-2-1.lan", "node1-10-0-0-5", "ec2-192-0-2-1", "ip192-0-2-1x",
    "ip192-0-2-1-999host", "v1-2-3-4", "rc1-2-3-4", "1-2-3-4rc", "192-0-2-1x",
    "v4-10-0-0-1x", "node12-10-0-0-5", "ec20-192-0-2-1", "host10-192-0-2-1",
    "vm10_192_0_2_1", "lane2-10-0-1", "x.192-0-2-1", "x:192-0-2-1",
    "build 192-0-2-1", "a.10-0-0-5.b", "n_.192-0-2-1", "x 192-0-2-1 y")
MULTIRUN_ADDRESSES = (
    "lane-1-ip-192-0-2-1", "2026-12-07-ec2-192-0-2-1",
    "build-42-host-10-0-0-5", "task-1-host192_0_2_1",
    "1-2-3-4-5-ip-192-0-2-1", "lane-1-x.192-0-2-1", "lane-1-build 192-0-2-1")
TRAILING_ADDRESSES = (
    "x1y192-0-2-1", "2026.192-0-2-1", "port8080:10-0-0-5",
    "build1000 192-0-2-1", "v999.10-0-0-1")
PORT_ADDRESSES = (
    "ip-10-0-0-1-8080", "10-0-0-1-443", "10_0_0_1_8080",
    "256-192-0-2-1", "192-0-2-1-256", "0256-192-0-2-1-0256",
    "2026-192-0-2-1",
    "256-1000-192-0-2-1-8080-999", "lane-1-8080-ip192-0-2-1x-443",
    "10-0-0-1-8080-2-3-4", "1-2-3-8080-10-0-0-1")
K1K_ADDRESSES = MULTIRUN_ADDRESSES + TRAILING_ADDRESSES + PORT_ADDRESSES
K1K_BENIGN = (
    "1lan-192-0-2", "p2a-1-2-3", "v1a-2-3-4",
    "release-1-2-3-4-5", "1192-0-2-1", "192-0-2-1256",
    "2026-12-07", "2026-12-07-1030", "ip-10-0-0-1-22",
    "256-1-2-3", "1-2-3-256", "192-0-256-2-1", "192-0-2-256-1",
    "256-1-2-3-4-5-8080", "ip1192-0-2-1-8080", "8080-192-0-2-1256x",
    "2026-12-07-192-0-2-1")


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
                    "2001-db8--1.ipv6-literal.net", "fe80--1s4.ipv6-literal.net") + HOSTNAME_ADDRESSES + K1K_ADDRESSES + tuple(sorted(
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
    hostile.update(K1K_ADDRESSES)
    hostile.update(case[-1] for case in HOSTNAME_NEIGHBOURS if case[-2])
    for separator in ("-", "_"):
        for parts in (("192", "0", "2", "1"), ("10", "0", "0", "5"),
                      ("1", "2", "3", "4"), ("255",) * 4, ("0",) * 4):
            address = separator.join(parts)
            for left in ("", "ip", "x", "host", "rc", "node12" + separator):
                for right in ("", "x", "rc", ".lan", ":x", separator + "999host"):
                    hostile.add(left + address + right)
            # Whole numbers over 255 separate pieces; they are never glued
            # edges. Low-number fifth parts remain version-like controls.
            for boundary in ("256", "443", "8080", "000256"):
                for left, right in ((boundary + separator, ""),
                                    ("", separator + boundary),
                                    (boundary + separator, separator + boundary)):
                    for prefix in ("", "lane-1-host-", "build-42-host-"):
                        hostile.add(prefix + left + address + right)
    benign = set(PLAIN_METADATA)
    while len(benign) < 2200:
        digits = "".join(rng.choice("0123456789abcdef") for _ in range(rng.randint(7, 40)))
        benign.add(rng.choice(("toolx-" + str(rng.randrange(10 ** 9)), digits,
                               "version-%d.%d.%d" % tuple(rng.randrange(100) for _ in range(3)),
                               "worker [" + digits[:rng.randint(4, 16)] + "]")))
    # Add controls after generation so every earlier seeded case is retained.
    benign.update(K1K_BENIGN)
    benign.update(case[-1] for case in HOSTNAME_NEIGHBOURS if not case[-2])
    return sorted(hostile), sorted(benign)


def load(name):
    path = ROOT / "skill/scripts" / (name + ".py")
    spec = importlib.util.spec_from_file_location("synthetic_" + name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    guard_registry(module)
    return module


@isolated_registry
class AddressTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue((ROOT / "skill/scripts/lab_address.py").exists(), "shared address rule is missing")
        self.address = load("lab_address")
        self.hub = load("hub_store")

    def data(self, kind):
        fields = {"task.create": {"task_id": "task-1"},
                  "message.send": {"tool_use_id": "use-1", "recipient": "lane-2"}}
        return dict(harness="claude", session_id="session-1", hook_pid=101, **fields[kind])

    def layers(self):
        return [load("lab_hook"), load("collector"), self.hub]

    def test_five_consumers_use_shared_rule_for_addresses_and_labels(self):
        for name in ("lab_hook", "codex_hook", "agy_hook", "collector", "hub_store"):
            module = load(name)
            with self.subTest(consumer=name):
                import lab_address
                self.assertIs(module._address_free, lab_address._address_free)
                if name.endswith("hook"):
                    check = module._id
                else:
                    check = lambda value: module._hook_check(value, "id")
                self.assertFalse(check("192.0.2.1"))
                self.assertFalse(check("10-0-0-1-8080"))
                self.assertTrue(check("lane-2"))

    def test_mixed_ipv4_separators_are_refused_but_dotted_versions_survive(self):
        from itertools import product
        for joins in product(".-_", repeat=3):
            if "." not in joins or set(joins) == {"."}:
                continue
            value = "10" + joins[0] + "0" + joins[1] + "0" + joins[2] + "1"
            for prefix, suffix in (("", ""), ("ip-", ""), ("host", ".lan"), ("", "-8080")):
                with self.subTest(value=prefix + value + suffix):
                    self.assertFalse(self.address._address_free(prefix + value + suffix))
        self.assertFalse(self.address._address_free("255.0-0-1"))
        # The first numeric window can be benign while a later, overlapping
        # window is an address. Both full scanning and lookahead are needed.
        for value in ("2026-10.0-0-1", "256-10.0-0-1", "256.10.0-0-1",
                      "1000-10_0.0.1", "1-2-3-4-5-ip-10.0-0-1"):
            self.assertFalse(self.address._address_free(value), value)
            for name in ("lab_hook", "codex_hook", "agy_hook", "collector", "hub_store"):
                module = load(name)
                with self.subTest(value=value, consumer=name):
                    if name.endswith("hook"):
                        self.assertFalse(module._id(value))
                    else:
                        self.assertFalse(module._hook_check(value, "id"))
        for value in ("1.2.3-rc1", "release-1.2.3", "1.2-rc3", "1.2-3", "1_2.3",
                      "256.0-0-1", "10_0.0.256"):
            self.assertTrue(self.address._address_free(value), value)

    def test_four_part_package_versions_remain_fail_closed(self):
        # These shapes cannot be distinguished from mixed-separator IPv4;
        # the metadata field is dropped deliberately rather than risking a leak.
        for value in ("1.2.3-1", "v1.2.3-4", "python-3.9.6-1", "ubuntu-24.04.1-2",
                      "node-22.22.2-1", "pkg-1.2.3-1.el9", "1.2.3_1"):
            with self.subTest(value=value):
                self.assertFalse(self.address._address_free(value))

    def test_seeded_hostile_and_benign_address_matrices_at_every_layer(self):
        hostile, benign = generated_address_matrix()
        self.assertGreaterEqual(len(hostile), 5000)
        self.assertGreaterEqual(len(benign), 2000)
        for module in self.layers():
            with self.subTest(layer=module.__name__):
                accepted = [value for value in hostile if module._address_free(value)]
                refused = [value for value in benign if not module._address_free(value)]
                # Report a count and examples rather than constructing a large
                # unittest diff when a privacy mutant admits thousands.
                self.assertEqual(len(accepted), 0, accepted[:8])
                self.assertEqual(len(refused), 0, refused[:8])

    def test_all_review_address_examples_and_kept_forms_at_every_layer(self):
        for module in self.layers():
            with self.subTest(layer=module.__name__):
                self.assertEqual([value for value in EVIDENCE_ADDRESSES if module._address_free(value)], [])
                for value in (*EVIDENCE_ADDRESSES, ""):
                    if hasattr(module, "_metadata"):
                        self.assertIsNone(module._metadata(dict(hook_event_name="TaskCreated",
                            session_id="session-1", task_id=value), {}))
                        self.assertFalse(module._recipient(value))
                    else:
                        with self.assertRaises(ValueError, msg=value):
                            clean = module._hook_data if hasattr(module, "_hook_data") else module._data
                            clean("task.create", dict(self.data("task.create"), task_id=value))
                for value in (*PLAIN_METADATA, "worker [3fa9c1]", "worker [0123456789ab]"):
                    self.assertTrue(module._address_free(value), value)

    def test_hostname_address_forms_and_numeric_near_misses_at_every_layer(self):
        hostile = ("ip-192-0-2-1", "192_0_2_1", "192-0-2-1", "host_0_0_0_0",
                   "node1-10-0-0-5", "node1_10_0_0_5", "ec2-192-0-2-1",
                   "ipv4-192-0-2-1", "host1-192-0-2-1", "vm0_192_0_2_1",
                   "v4-10-0-0-1x", "192-0-2-1-2a", "192-0-2-1-1st", "10-0-0-1-2host",
                   "ip-255-255-255-255", "192-0_2-1", "255_255_255_255",
                   "2001-db8--1.ipv6-literal.net", "fe80--1s4.ipv6-literal.net",
                   "IPV6-LITERAL", "prefixipv6-literalsuffix") + HOSTNAME_ADDRESSES
        benign = ("release-1-2-3-4-5", "1_2_3_4_5", "192-0-2", "192_0_2",
                  "ip-256-0-2-1", "ip-192-256-2-1", "192_0_256_1", "192_0_2_256",
                  "1192-0-2-1", "192-0-2-1256", "ip1192-0-2-1", "192-0-2-1256x",
                  "lane-2", "v1.2:x", "v1-2-3")
        for module in self.layers():
            with self.subTest(layer=module.__name__):
                self.assertEqual([value for value in hostile if module._address_free(value)], [])
                self.assertEqual([value for value in benign if not module._address_free(value)], [])

    def test_hostname_neighbour_matrix_at_every_layer(self):
        self.assertEqual({case[0] for case in HOSTNAME_NEIGHBOURS},
                         set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.: -_"))
        self.assertEqual(len(HOSTNAME_NEIGHBOURS), 67 * 2 * 3 * 3)
        for module in self.layers():
            with self.subTest(layer=module.__name__):
                wrong = [case for case in HOSTNAME_NEIGHBOURS
                         if module._address_free(case[-1]) == case[-2]]
                self.assertEqual(len(wrong), 0, wrong[:8])
                # A reference suffix cannot disguise the same hostile recipient.
                check = module._recipient if hasattr(module, "_recipient") else (
                    lambda value: module._hook_check(value, "recipient"))
                self.assertEqual([case[-1] for case in HOSTNAME_NEIGHBOURS
                                  if case[-2] and check(case[-1] + " [abcd]")], [])

    def assert_hostname_forms(self, hostile, benign=()):
        for module in self.layers():
            checks = {"address": module._address_free}
            for form in ("id", "name", "recipient", "error"):
                if hasattr(module, "_text"):
                    pattern = {"id": r"[A-Za-z0-9._:-]{1,128}", "name": r"[A-Za-z0-9 ._:-]{1,64}",
                               "recipient": r"[A-Za-z0-9._:-]{1,64}(?: \[[A-Fa-f0-9]{4,16}\])?",
                               "error": r"[A-Za-z0-9_-]{1,64}"}[form]
                    checks[form] = lambda value, pattern=pattern: module._text(value, pattern)
                else:
                    checks[form] = lambda value, form=form: module._hook_check(value, form)
            for form, check in checks.items():
                with self.subTest(layer=module.__name__, form=form):
                    self.assertEqual([value for value in hostile if check(value)], [])
                    # All benign controls use characters allowed by every form.
                    self.assertEqual([value for value in benign if not check(value)], [])
            check = checks["recipient"]
            with self.subTest(layer=module.__name__, form="recipient reference"):
                self.assertEqual([value for value in hostile if check(value + " [abcd]")], [])

    def test_every_numeric_run_is_scanned_at_every_layer(self):
        self.assert_hostname_forms(MULTIRUN_ADDRESSES)

    def test_left_edge_uses_trailing_digits_at_every_layer(self):
        self.assert_hostname_forms(TRAILING_ADDRESSES, ("1lan-192-0-2", "p2a-1-2-3", "v1a-2-3-4"))

    def test_above_octet_numbers_split_runs_at_every_layer(self):
        self.assert_hostname_forms(PORT_ADDRESSES, K1K_BENIGN)

    def assert_allowed_task_labels(self, labels):
        for module in self.layers():
            for value in labels:
                with self.subTest(layer=module.__name__, value=value):
                    self.assertTrue(module._address_free(value))
                    data = dict(self.data("task.create"), task_id=value,
                                teammate_name=value, lab={"agent_id": value})
                    message = dict(self.data("message.send"), recipient=value)
                    if hasattr(module, "_metadata"):
                        event = module._metadata(dict(hook_event_name="TaskCreated",
                            session_id="session-1", task_id=value, teammate_name=value),
                            {"LAB_AGENT_ID": value})
                        self.assertEqual(event["data"]["task_id"], value)
                        self.assertEqual(event["data"]["teammate_name"], value)
                        self.assertEqual(event["data"]["lab"], {"agent_id": value})
                        event = module._metadata(dict(hook_event_name="PreToolUse",
                            session_id="session-1", tool_name="SendMessage",
                            tool_use_id="use-1", tool_input={"to": value}), {})
                        self.assertEqual(event["kind"], "message.send")
                        self.assertEqual(event["data"]["recipient"], value)
                    else:
                        clean = module._hook_data if hasattr(module, "_hook_data") else module._data
                        self.assertEqual(clean("task.create", data), data)
                        self.assertEqual(clean("message.send", message), message)

    def test_glued_left_edge_256_labels_remain_allowed_at_every_layer(self):
        # Whole-token 256 controls end the run before the glued-edge bound.
        self.assert_allowed_task_labels(("sha256-1-2-3", "ip256-0-2-1"))

    def test_glued_right_edge_256_labels_remain_allowed_at_every_layer(self):
        self.assert_allowed_task_labels(("192-0-2-256x", "1-2-3-256.lan"))

    def test_glued_edges_at_255_remain_refused_at_every_layer(self):
        self.assert_hostname_forms(("ip255-0-2-1", "192-0-2-255x"))

    def test_four_low_parts_after_large_token_remain_refused_at_every_layer(self):
        # These ordinary labels fail closed under the approved privacy rule.
        self.assert_hostname_forms(("2026-12-07-10-30", "pr-1024-1-2-3-4"))

    def test_five_low_parts_with_reference_remain_refused_at_every_layer(self):
        self.assert_hostname_forms(("release-1-2-3-4-5 [3fa9c1]",))

    def test_address_worst_case_128_char_values_under_two_ms(self):
        # Dense separators, oversized groups and almost-addresses force full
        # rejection scans; process time excludes unrelated scheduler stalls.
        values = (":" * 128, ":." * 64, "a." * 64, "abcd:" * 25 + "abc",
                  "a:b:c:d:e" + ":" * 119, "abcde:" * 21 + "ab",
                  "aabb.ccd.eeff." * 9 + "xx", "f" * 128)
        for module in self.layers():
            for value in values:
                self.assertLessEqual(len(value), 128)
                started = time.process_time()
                for _ in range(20):
                    module._address_free(value)
                self.assertLess((time.process_time() - started) / 20, 0.002,
                                (module.__name__, value))

    def test_address_rule_matches_all_layers_and_preserves_plain_metadata(self):
        modules = [self.hub]
        for name in ("lab_hook", "collector"):
            spec = importlib.util.spec_from_file_location("synthetic_" + name, ROOT / "skill/scripts" / (name + ".py"))
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            modules.append(module)
        for module in modules:
            with self.subTest(layer=module.__name__):
                # The outer text patterns reject emails and URLs independently.
                self.assertEqual([value for value in HOSTILE_METADATA
                    if value not in ("user@example.invalid", "https://example.invalid")
                    and module._address_free(value)], [])
            for value in (*PLAIN_METADATA, "worker [3fa9c1]", "worker [aabbccddeeff]"):
                with self.subTest(layer=module.__name__, accepted=value):
                    self.assertTrue(module._address_free(value))
        for value in PLAIN_METADATA:
            data = dict(self.data("task.create"), session_id=value, agent_id=value,
                        task_id=value, teammate_name=value,
                        lab=dict(agent_id=value, role=value, task_id=value, parent=value))
            self.assertEqual(self.hub._data("task.create", data), data)
            self.assertEqual(modules[2]._hook_data("task.create", data), data)
        for value in ("worker [3fa9c1]", "worker [aabbccddeeff]", "worker [ABCD0123456789ef]"):
            data = dict(self.data("message.send"), recipient=value)
            self.assertEqual(self.hub._data("message.send", data), data)
            self.assertEqual(modules[2]._hook_data("message.send", data), data)



@isolated_registry
class HookImportTests(unittest.TestCase):
    def test_isolated_hooks_import_only_from_the_real_script_directory(self):
        for name in ("lab_hook", "codex_hook", "agy_hook"):
            with self.subTest(hook=name):
                with tempfile.TemporaryDirectory() as directory:
                    folder = Path(directory)
                    installed = folder / "installed"
                    installed.mkdir()
                    for filename in (name + ".py", "lab_address.py"):
                        shutil.copyfile(ROOT / "skill/scripts" / filename, installed / filename)
                    linked = folder / (name + ".py")
                    linked.symlink_to(installed / linked.name)
                    (folder / "lab_address.py").write_text("raise AssertionError('wrong module directory')\n")
                    home = folder / "home"
                    payload = dict(hook_event_name="PreToolUse", session_id="session-1",
                        tool_name="Read", tool_use_id="use-1", hookEventName="PreToolUse",
                        conversationId="session-1", toolCall={"name": "Read", "id": "use-1"})
                    result = subprocess.run([sys.executable, "-I", "-B", str(linked)],
                        input=json.dumps(payload).encode(), stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE, cwd=folder, timeout=120,
                        env={"HOME": str(home), "LAB_COLLECTOR_HOME": str(home)})
                    self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
                    lines = [json.loads(line) for path in home.glob("inbox/*.jsonl")
                             for line in path.read_bytes().splitlines()]
                    self.assertEqual(len(lines), 1)
                    self.assertEqual(lines[0]["kind"], "tool.start")

    def test_isolated_hooks_drop_silently_if_shared_module_is_missing_or_broken(self):
        for name in ("lab_hook", "codex_hook", "agy_hook"):
            for contents in (None, "raise KeyboardInterrupt()\n"):
                with self.subTest(hook=name, broken=contents is not None):
                    with tempfile.TemporaryDirectory() as directory:
                        folder = Path(directory)
                        script = folder / (name + ".py")
                        shutil.copyfile(ROOT / "skill/scripts" / script.name, script)
                        if contents is not None:
                            (folder / "lab_address.py").write_text(contents)
                        home = folder / "home"
                        payload = dict(hook_event_name="PreToolUse", session_id="session-1",
                                       tool_name="Read", tool_use_id="use-1",
                                       hookEventName="PreToolUse", conversationId="session-1",
                                       toolCall={"name": "Read", "id": "use-1"})
                        result = subprocess.run([sys.executable, "-I", "-B", str(script)],
                            input=json.dumps(payload).encode(), stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, env={"HOME": str(home),
                            "LAB_COLLECTOR_HOME": str(home)}, timeout=120)
                        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
                        self.assertFalse(home.exists(), "failed import must drop before any inbox access")

    def test_shared_module_and_lane_tests_keep_python39_syntax(self):
        import ast
        from tests.test_collector_syntax import violations
        for name in ("skill/scripts/lab_address.py", "tests/test_lab_address.py"):
            source = (ROOT / name).read_text()
            ast.parse(source, feature_version=(3, 9))
            self.assertEqual(violations(source), [], name)

