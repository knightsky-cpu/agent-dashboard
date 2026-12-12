"""AI1: invented account/status-line data, fake commands, private temp homes."""
import ast
from contextlib import ExitStack, redirect_stdout, redirect_stderr
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import signal
import tempfile
import threading
import unittest
from tests.registry_isolation import guard_registry, isolated_registry
from unittest.mock import patch, Mock

from tests.test_collector_spool import CollectorCase
from tests.test_collector_run import FakeClock
from tests.test_collector_sampler import fake_probe
from tests.test_collector_syntax import violations


ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "skill/scripts"
INVALID_WIRE_MASKS = ("_•••@e•••.com", "é•••@e•••.com", "a•••@_•••.com",
                      "a•••@e•••." + "x" * 13)
LONG_VALID_WIRE_MASK = "a•••@e•••." + "x" * 12


def load(name):
    path = SCRIPTS / (name + ".py")
    if not path.exists():
        raise AssertionError(name + " is missing")
    spec = importlib.util.spec_from_file_location("ai1_" + name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    guard_registry(module)
    return module


def reading(provider="claude", source="command", **changes):
    result = dict(provider=provider, source=source, account={"state": "unknown"},
                  meters=[], read_at=100.0, attempt_at=100.0)
    result.update(changes)
    return result


def meter(**changes):
    result = dict(group="weekly", label="all", window="7d", used_percent=37,
                  resets_at=2000000000)
    result.update(changes)
    return result


@isolated_registry
class ContractTests(unittest.TestCase):
    def setUp(self):
        self.af = load("accounts_feed")

    def test_contract_is_documented_and_python39(self):
        contract = (ROOT / "docs/p1-design.md").read_text()
        self.assertIn("accounts.reading", contract)
        for name in ("account_reader", "statusline_observer", "accounts_feed", "collector", "hub_store"):
            self.assertEqual(violations((SCRIPTS / (name + ".py")).read_text()), [])
        self.assertEqual(violations(Path(__file__).read_text()), [])

    def test_reading_allowlists_drop_content_at_every_level(self):
        dirty = reading(account=dict(state="signed_in", email_masked="u•••@e•••.com",
                                     plan="pro", raw="private-marker"),
                        meters=[dict(meter(), raw="private-marker")], raw="private-marker")
        clean = self.af.clean_account_reading(dirty)
        self.assertEqual(clean, reading(account=dict(state="signed_in", email_masked="u•••@e•••.com",
                                                    plan="pro"), meters=[meter()]))
        self.assertNotIn("private-marker", json.dumps(clean))
        self.assertEqual(self.af.clean_account_reading(reading(account={"state": "signed_out"})),
                         reading(account={"state": "signed_out"}))

    def test_mask_and_plan_defence(self):
        for value in ("alice•••@e•••.com", "u•••@example•••.com", "a***@b***.com",
                      "a•••@b•••.c", "a•••@b•••.123", "user@example.com", "u•••@example.com", "u•••@e•••.com/path",
                      "u•••@e•••.private-marker", "u•••@e•••." + "x" * 64, 7) + INVALID_WIRE_MASKS:
            with self.subTest(value=value):
                result = self.af.clean_account_reading(reading(
                    account=dict(state="signed_in", email_masked=value, plan="private-marker")))
                self.assertEqual(result["account"], {"state": "signed_in"})
        for value in ("hidden", "u•••@e•••.com", LONG_VALID_WIRE_MASK):
            self.assertEqual(self.af.clean_account_reading(reading(
                account=dict(state="signed_in", email_masked=value)))["account"]["email_masked"], value)
        # Identity metadata on an unknown/signed-out account is never retained.
        for state in ("unknown", "signed_out"):
            self.assertEqual(self.af.clean_account_reading(reading(account=dict(
                state=state, email_masked="u•••@e•••.com", plan="pro")))["account"], {"state": state})

    def test_mask_producer_matches_wire_tld_rules(self):
        for suffix in ("c", "123", "a1", "a" * 13):
            self.assertEqual(self.af.mask_email("unit@example." + suffix), "hidden")
        for suffix in ("com", "CO", "a" * 12):
            value = self.af.mask_email("unit@example." + suffix)
            self.assertIsNotNone(self.af.MASK_RE.fullmatch(value))

    def test_mask_initials_are_ascii_alphanumeric(self):
        for address in ("_unit@example.com", "é@example.com", "unit@_example.com", "unit@éxample.com"):
            with self.subTest(address=address):
                self.assertEqual(self.af.mask_email(address), "hidden")
        self.assertEqual(self.af.mask_email("7unit@8example.com"), "7•••@8•••.com")

    def test_fractional_rfc3339_normalizes_for_python39(self):
        from datetime import datetime
        def python39(value):
            fraction = value.split(".", 1)[1].split("+", 1)[0]
            if len(fraction) not in (3, 6):
                raise ValueError("fraction unsupported by Python 3.9")
            return datetime.fromisoformat(value)
        with patch.object(self.af, "datetime") as dates:
            dates.fromisoformat.side_effect = python39
            for value, expected in (("1970-01-01T00:00:00.5Z", .5),
                                    ("1970-01-01T00:00:00.123456789Z", .123456)):
                self.assertAlmostEqual(self.af.account_time(value), expected, places=6)

    def test_required_fields_and_fixed_vocabulary_fail_closed(self):
        for key in reading():
            dirty = reading()
            del dirty[key]
            with self.subTest(missing=key), self.assertRaises(ValueError):
                self.af.clean_account_reading(dirty)
        for key, value in (("provider", "other"), ("source", "session"),
                           ("account", {"state": "ok"}), ("meters", {}),
                           ("read_at", True), ("read_at", float("nan")),
                           ("attempt_at", -1), ("error", "private-marker")):
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                self.af.clean_account_reading(reading(**{key: value}))
        failed = reading(read_at=None, error="timeout")
        self.assertEqual(self.af.clean_account_reading(failed), failed)
        with self.assertRaises(ValueError):
            self.af.clean_account_reading(reading(read_at=101))

    def test_every_meter_control(self):
        for key, value in (("group", "private-marker"), ("label", "private-marker"),
                           ("window", "private-marker"), ("window", 0), ("window", -1),
                           ("window", 525601), ("window", True), ("used_percent", True),
                           ("used_percent", -1), ("used_percent", 101),
                           ("used_percent", float("inf")), ("resets_at", "private-marker"),
                           ("resets_at", True), ("resets_at", -1),
                           ("resets_at", float("nan")), ("resets_at", 100000000001)):
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                self.af.clean_account_reading(reading(meters=[meter(**{key: value})]))
        for key in ("group", "label", "window"):
            bad = meter()
            del bad[key]
            with self.subTest(missing=key), self.assertRaises(ValueError):
                self.af.clean_account_reading(reading(meters=[bad]))
        for window in (1, 525600):
            self.assertEqual(self.af.clean_account_reading(reading(meters=[meter(window=window)]))["meters"][0]["window"], window)
        for percent in (0, 100):
            self.assertEqual(self.af.clean_account_reading(reading(
                meters=[meter(used_percent=percent)]))["meters"][0]["used_percent"], percent)
        with self.assertRaises(ValueError):
            self.af.clean_account_reading(reading(meters=[meter()] * 65))

    def test_reset_conversion_requires_calendar_timezone_and_seconds(self):
        for value in ("2033-05-18T03:33:20", "2033-02-30T03:33:20Z", "private-marker", True, -1, "1969-12-31T23:59:59Z", "1970-01-01T00:59:59+01:00"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.af.account_time(value)
        self.assertEqual(self.af.account_time("2033-05-18T03:33:20Z"), 2000000000)
        self.assertEqual(self.af.account_time("2033-05-18T04:33:20+01:00"), 2000000000)

    def test_account_time_length_cap_keeps_64_characters_and_refuses_65(self):
        prefix = "2033-05-18T03:33:20."
        at_cap = prefix + "0" * (64 - len(prefix) - 1) + "Z"
        self.assertEqual(len(at_cap), 64)
        self.assertEqual(self.af.account_time(at_cap), 2000000000)
        with self.assertRaises(ValueError):
            self.af.account_time(at_cap[:-1] + "0Z")

    def test_account_time_keeps_explicit_unix_seconds_including_boundaries(self):
        for value in (0, .5, 2000000000, 100000000000):
            with self.subTest(value=value):
                self.assertEqual(self.af.account_time(value), value)

    def test_wire_container_types_fail_with_validation_errors(self):
        for value in (None, [], 42, ["provider", "source", "account", "meters", "read_at", "attempt_at"]):
            with self.subTest(data=value), self.assertRaises(ValueError):
                self.af.clean_account_reading(value)
        for key, value in (("account", []), ("account", 42), ("account", {}),
                           ("meters", [None]), ("meters", [[]]),
                           ("meters", [meter(group=[])]), ("meters", [meter(label={})]),
                           ("meters", [meter(window=[])]), ("error", []), ("error", {})):
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                self.af.clean_account_reading(reading(**{key: value}))

    def test_mistyped_optional_identity_fields_are_omitted(self):
        for value in ([], {}, 42, True, None):
            with self.subTest(value=value):
                result = self.af.clean_account_reading(reading(account=dict(
                    state="signed_in", email_masked=value, plan=value)))
                self.assertEqual(result["account"], {"state": "signed_in"})

    def test_hub_only_session_source_is_limited_to_codex(self):
        passive = reading("codex", "session")
        self.assertEqual(self.af.clean_account_reading(passive, session=True), passive)
        for provider in ("claude", "agy"):
            with self.subTest(provider=provider), self.assertRaises(ValueError):
                self.af.clean_account_reading(reading(provider, "session"), session=True)
        for source in ("command", "statusline"):
            with self.subTest(source=source), self.assertRaises(ValueError):
                self.af.clean_account_reading(reading("codex", source), session=True)
        with self.assertRaises(ValueError):
            self.af.clean_account_reading(passive)

    def test_attempt_time_is_validated_even_without_a_successful_observation(self):
        for attempt in (-1, True, "private-marker", float("nan"), float("inf"), 100000000001):
            with self.subTest(attempt=attempt), self.assertRaises(ValueError):
                self.af.clean_account_reading(reading(read_at=None, attempt_at=attempt))

    def test_wire_accepts_64_meters_and_the_numeric_endpoints(self):
        rows = [meter(used_percent=0, resets_at=0),
                meter(used_percent=100, resets_at=100000000000)] * 32
        expected = reading(meters=rows, read_at=100000000000, attempt_at=100000000000)
        self.assertEqual(self.af.clean_account_reading(expected), expected)


def trusted_fixture_ancestors(folder):
    """Invent trust metadata outside a fake installation, independent of host."""
    parents = set(Path(folder).parents)
    interpreters = set()
    # Fixture scripts use only these installed interpreters. Invent their trust
    # metadata too: container/system ownership is not part of a command test.
    pending = [sys.executable, "/bin/sh", "/usr/bin/env"]
    checked = set()
    while pending:
        name = pending.pop()
        if name in checked:
            continue
        checked.add(name)
        path = Path(name)
        for candidate in (path, path.resolve()):
            interpreters.add(candidate)
            interpreters.update(candidate.parents)
        with path.open("rb") as stream:
            first = stream.readline(4096)
        if first.startswith(b"#!"):
            pending.append(first[2:].decode().split()[0])
    real_lstat = Path.lstat
    def lstat(path, *args, **kwargs):
        info = real_lstat(path, *args, **kwargs)
        if path in parents or path in interpreters or path.resolve() in interpreters:
            values = list(info)
            values[0] = (info.st_mode & ~0o777) | 0o755
            values[4] = 0
            return os.stat_result(values)
        return info
    return patch.object(Path, "lstat", lstat)


@isolated_registry
class ReaderTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.temp = Path(os.path.realpath(self.stack.enter_context(tempfile.TemporaryDirectory())))
        self.stack.enter_context(trusted_fixture_ancestors(self.temp))
        self.stack.enter_context(patch.dict(os.environ, {"HOME": str(self.temp), "PATH": str(self.temp)}))
        for name in ("claude", "agy"):
            command = self.temp / name
            command.write_text("#!/bin/sh\nprintf '{}'\n")
            command.chmod(0o700)
        self.module = load("account_reader")
        self.killpg = self.stack.enter_context(patch.object(self.module.af.os, "killpg"))
        self.af = self.module.af
        self.stack.enter_context(patch.object(self.af, "_local_start_key", return_value="fixture-start"))
        self.calls = []
        self.answers = {
            self.af.CLAUDE_ACCOUNT_ARGV: (0, b'{"loggedIn":true,"email":"user@example.com","subscriptionType":"pro"}'),
            self.af.CLAUDE_USAGE_ARGV: (0, json.dumps({"type": "assistant", "usage_report": {
                "rate_limits": {"limits": [{"kind": "weekly_all", "group": "weekly", "percent": 37,
                "resets_at": "2033-05-18T03:33:20+00:00", "is_active": True}]}}}).encode()),
            self.af.AGY_USAGE_ARGV: (0, json.dumps({"command": {"data": {"groups": [
                {"name": "Gemini Models", "buckets": [{"window": "weekly", "remaining_fraction": .5,
                "reset_time": "2033-05-18T03:33:20Z"}]}]}}}).encode()),
        }

    def runner(self, argv, timeout, cwd):
        self.calls.append((tuple(argv), timeout, Path(cwd), threading.get_ident()))
        answer = self.answers[tuple(argv)]
        if isinstance(answer, BaseException):
            raise answer
        return answer

    def reader(self, **options):
        return self.module.Reader(self.temp / "accounts", runner=self.runner,
                                  clock=lambda: 100.0, mono=lambda: 50.0, jitter=lambda: 0,
                                  **options)

    def test_identity_loss_invalidates_usage_and_unobserved_read_at(self):
        for auth in ((None, b""), (1, b'{"loggedIn":false}')):
            with self.subTest(auth=auth):
                reader = self.reader(enabled=True)
                reader.step(50)
                reader.drain()
                reader.due["claude_usage"] = 10000
                self.answers[self.af.CLAUDE_ACCOUNT_ARGV] = auth
                reader.step(1850)
                record = reader.drain()[0]
                self.assertEqual(record["meters"], [])
                self.assertIsNone(record["read_at"])
                self.assertNotIn("claude_usage", reader.cache)
                self.answers[self.af.CLAUDE_ACCOUNT_ARGV] = (0, b'{"loggedIn":true}')

    def test_clock_step_back_reports_both_provider_failures(self):
        reader = self.reader(enabled=True)
        reader.clock = lambda: 1000
        reader.step(50)
        reader.drain()
        reader.clock = lambda: 900
        self.answers[self.af.CLAUDE_ACCOUNT_ARGV] = (None, b"")
        self.answers[self.af.CLAUDE_USAGE_ARGV] = (None, b"")
        self.answers[self.af.AGY_USAGE_ARGV] = (None, b"")
        reader.step(1850)
        records = reader.drain()
        self.assertEqual({r["provider"] for r in records}, {"claude", "agy"})
        for row in records:
            self.assertEqual(row["error"], "timeout")
            self.assertEqual(row["attempt_at"], 900)
            self.assertIsNone(row["read_at"])
            self.assertEqual(row["meters"], [])

    def test_scoped_command_requires_a_model(self):
        for scope in (None, {}, {"model": {}}, {"model": {"display_name": ""}}):
            limits = [{"kind": "weekly_scoped", "group": "weekly", "percent": 95, "is_active": True}]
            if scope is not None:
                limits[0]["scope"] = scope
            self.answers[self.af.CLAUDE_USAGE_ARGV] = (0, json.dumps({"type": "assistant",
                "usage_report": {"rate_limits": {"limits": limits}}}).encode())
            reader = self.reader(enabled=True)
            reader.step(50)
            record = reader.drain()[0]
            self.assertEqual(record["meters"], [])
            self.assertEqual(record["error"], "unsupported")

    def test_scoped_command_keeps_a_known_model_label(self):
        limits = [dict(kind="weekly_scoped", group="weekly", percent=95, is_active=True,
                       scope={"model": {"display_name": "Sonnet"}})]
        self.answers[self.af.CLAUDE_USAGE_ARGV] = (0, json.dumps(dict(type="assistant",
            usage_report={"rate_limits": {"limits": limits}})).encode())
        reader = self.reader(enabled=True)
        reader.step(50)
        result = next(row for row in reader.drain() if row["provider"] == "claude")
        self.assertEqual(result["meters"], [dict(group="weekly", label="Sonnet", window="7d", used_percent=95)])
        self.assertEqual(result["error"], "identity_unverified")

    def test_unscoped_command_without_group_uses_the_default_meter_names(self):
        limits = [dict(kind="five_hour", percent=12, is_active=True)]
        self.answers[self.af.CLAUDE_USAGE_ARGV] = (0, json.dumps(dict(type="assistant",
            usage_report={"rate_limits": {"limits": limits}})).encode())
        reader = self.reader(enabled=True)
        reader.step(50)
        result = next(row for row in reader.drain() if row["provider"] == "claude")
        self.assertEqual(result["meters"], [dict(group="claude", label="all", window="5h", used_percent=12)])

    def test_confirmed_logout_suppresses_usage_until_positive_identity(self):
        self.answers[self.af.CLAUDE_ACCOUNT_ARGV] = (1, b'{"loggedIn":false}')
        self.answers[self.af.CLAUDE_USAGE_ARGV] = (1, b'private-marker')
        reader = self.reader(enabled=True)
        reader.step(50)
        record = reader.drain()[0]
        self.assertEqual(record["account"], {"state": "signed_out"})
        self.assertEqual(record["meters"], [])
        for now in (350, 650, 1850):
            reader.step(now)
            reader.drain()
        self.assertNotIn(self.af.CLAUDE_USAGE_ARGV, [c[0] for c in self.calls])
        self.answers[self.af.CLAUDE_ACCOUNT_ARGV] = (None, b'')
        reader.step(3650)
        reader.drain()
        self.assertNotIn(self.af.CLAUDE_USAGE_ARGV, [c[0] for c in self.calls])
        self.answers[self.af.CLAUDE_ACCOUNT_ARGV] = (0, b'{"loggedIn":true}')
        reader.step(5450)
        self.assertIn(self.af.CLAUDE_USAGE_ARGV, [c[0] for c in self.calls])

    def test_session_deduplication_evicts_oldest_at_4096(self):
        reader = self.reader(enabled=True)
        for index in range(4097):
            reader.observe("session.start", dict(harness="claude", session_id="synthetic-%d" % index), "claude-register")
        self.assertEqual(len(reader.seen_sessions), 4096)
        self.assertNotIn(("claude", "synthetic-0"), reader.seen_sessions)
        self.assertIn(("claude", "synthetic-1"), reader.seen_sessions)
        reader.trigger_pending.clear()
        reader.observe("session.start", dict(harness="claude", session_id="synthetic-4096"), "claude-register")
        self.assertEqual(reader.trigger_pending, set())
        reader.last_read["claude"] = 50
        reader.due = {name: 10000 for name in reader.due}
        reader.observe("session.start", dict(harness="claude", session_id="synthetic-0"), "claude-register")
        self.assertEqual(reader.trigger_pending, {"claude"})
        reader.step(109)
        self.assertEqual(self.calls, [])
        reader.step(110)
        self.assertEqual(len(self.calls), 2)

    def test_session_trigger_burst_floor_and_duplicate_sessions(self):
        reader = self.reader(enabled=True)
        self.assertTrue(callable(getattr(reader, "observe", None)), "session-trigger observer missing")
        reader.step(50)
        reader.drain()
        self.calls.clear()
        for index in range(20):
            for harness, kind, adapter in (("claude", "session.start", "claude-register"),
                                            ("agy", "tool.start", "agy-hook"),
                                            ("codex", "turn.stop", "codex-hook")):
                reader.observe(kind, dict(harness=harness, session_id="synthetic-%d" % index), adapter)
        reader.step(109.9)
        self.assertEqual(self.calls, [])
        reader.step(110)
        self.assertEqual(len(self.calls), 3)
        reader.drain()
        for index in range(20):
            reader.observe("tool.start", dict(harness="claude", session_id="synthetic-new-%d" % index), "claude-hook")
        reader.step(169.9)
        self.assertEqual(len(self.calls), 3)
        reader.step(170)
        self.assertEqual(len(self.calls), 5)
        for index in range(20):
            reader.observe("tool.start", dict(harness="claude", session_id="synthetic-new-%d" % index), "claude-hook")
        reader.step(230)
        self.assertEqual(len(self.calls), 5)
        self.assertEqual(len(reader.drain()), 1)

    def test_session_trigger_only_accepts_session_or_hook_turn_tool(self):
        reader = self.reader(enabled=True)
        self.assertTrue(callable(getattr(reader, "observe", None)), "session-trigger observer missing")
        reader.due = {key: 10000 for key in reader.due}
        for kind, adapter in (("token.usage", "codex-rollout"), ("turn.start", "codex-rollout"),
                               ("subagent.start", "claude-hook")):
            reader.observe(kind, dict(harness="claude", session_id="synthetic-1"), adapter)
        reader.step(50)
        self.assertEqual(self.calls, [])
        reader.observe("tool.end", dict(harness="claude", session_id="synthetic-1"), "claude-hook")
        reader.step(50)
        self.assertEqual(len(self.calls), 2)
        disabled = self.reader()
        disabled.observe("session.start", dict(harness="claude", session_id="synthetic-2"), "claude-register")
        disabled.step(50)
        self.assertEqual(disabled.drain(), [])

    def test_trigger_never_blocks_while_command_is_running(self):
        entered, release = threading.Event(), threading.Event()
        def slow(argv, timeout, cwd):
            entered.set()
            release.wait(1)
            return self.runner(argv, timeout, cwd)
        reader = self.reader(enabled=True)
        reader.runner = slow
        stop = threading.Event()
        thread = reader.start(stop)
        self.addCleanup(thread.join, 2)
        self.addCleanup(release.set)
        self.addCleanup(stop.set)
        self.assertTrue(entered.wait(1))
        start = time.monotonic()
        reader.observe("tool.start", dict(harness="claude", session_id="synthetic-burst"), "claude-hook")
        self.assertLess(time.monotonic() - start, .1)
        self.assertEqual(reader.drain(), [])
        self.assertFalse(reader.ignored(99999))

    def test_reader_revalidates_its_output_mask(self):
        reader = self.reader(enabled=True)
        reader.step(50)
        reader.cache["claude_account"]["good"]["email_masked"] = "alice•••@e•••.com"
        self.assertNotIn("email_masked", reader._reading("claude")["account"])

    def test_reader_flag_rejects_truthy_non_booleans(self):
        for enabled in ("true", 1, [True], {"enabled": True}):
            reader = self.reader(enabled=enabled)
            reader.step(50)
            self.assertIsNone(reader.start(threading.Event()))
            self.assertEqual(reader.drain(), [])
        self.assertEqual(self.calls, [])

    def test_logout_defence_drops_poisoned_usage_cache(self):
        reader = self.reader(enabled=True)
        reader.step(50)
        reader.cache["claude_account"]["good"] = {"state": "signed_out"}
        record = reader._reading("claude")
        self.assertEqual(record["account"], {"state": "signed_out"})
        self.assertEqual(record["meters"], [])

    def test_disabled_import_and_config_default_run_no_command(self):
        reader = self.reader()
        reader.step(50)
        self.assertIsNone(reader.start(threading.Event()))
        self.assertEqual(reader.drain(), [])
        self.assertEqual(self.calls, [])
        self.assertFalse((self.temp / "accounts").exists())

    def test_fixed_commands_cadence_jitter_and_separate_identity(self):
        reader = self.reader(enabled=True)
        reader.step(50)
        records = reader.drain()
        self.assertEqual([c[0] for c in self.calls], list(self.af.FIXED_COMMANDS))
        self.assertTrue(all(c[1] == 30 for c in self.calls))
        self.assertEqual(len({c[2] for c in self.calls}), 3)
        self.assertEqual(len(records), 2)
        self.assertEqual(records[0]["account"], dict(state="signed_in", email_masked="u•••@e•••.com",
                                                  plan="pro", fingerprint="03aec9942abea103"))
        # Separate polls explicitly mark identity/usage pairing as uncertain.
        self.assertEqual(records[0]["error"], "identity_unverified")
        self.assertEqual(records[0]["meters"][0]["used_percent"], 37)
        self.assertEqual(records[1]["account"], {"state": "unknown"})
        reader.step(349.99)
        self.assertEqual(reader.drain(), [])
        reader.step(350)
        self.assertEqual(len(reader.drain()), 2)
        reader.step(1850)
        self.assertEqual(len(reader.drain()), 2)
        jittered = self.module.Reader(self.temp / "other", runner=self.runner, enabled=True,
                                     clock=lambda: 100.0, mono=lambda: 0.0, jitter=lambda: 1)
        before = len(self.calls)
        jittered.step(0)
        self.assertEqual(len(self.calls), before)
        jittered.step(30)
        self.assertEqual(len(jittered.drain()), 2)
        jittered.step(330)
        self.assertEqual(jittered.drain(), [])
        jittered.step(360)
        self.assertEqual(len(jittered.drain()), 2)

    def test_signed_out_requires_documented_json_and_exit_pair(self):
        for code, raw, expected in ((1, b'{"loggedIn":false}', "signed_out"),
                                    (0, b'{"loggedIn":false}', "unknown"),
                                    (2, b'{"loggedIn":false}', "unknown"),
                                    (1, b'{"loggedIn":true}', "unknown"),
                                    (1, b'not signed in private-marker', "unknown")):
            with self.subTest(code=code, raw=raw):
                self.answers[self.af.CLAUDE_ACCOUNT_ARGV] = (code, raw)
                reader = self.reader(enabled=True)
                reader.step(50)
                record = reader.drain()[0]
                self.assertEqual(record["account"]["state"], expected)
                self.assertNotIn("private-marker", json.dumps(record))

    def test_failures_keep_dated_usage_but_never_old_identity(self):
        for answer, error in (((None, b"private-marker"), "timeout"),
                              ((127, b"private-marker"), "missing"),
                              ((7, b"private-marker"), "exit"),
                              ((0, b"private-marker"), "unsupported"),
                              ((0, b"x" * (self.af.OUTPUT_CAP + 1)), "too_large"),
                              (TimeoutError("private-marker"), "timeout"),
                              (OSError("private-marker"), "runner")):
            with self.subTest(error=error, answer_type=type(answer).__name__):
                reader = self.reader(enabled=True)
                reader.step(50)
                good = reader.drain()[0]
                self.answers[self.af.CLAUDE_USAGE_ARGV], old = answer, self.answers[self.af.CLAUDE_USAGE_ARGV]
                try:
                    reader.clock = lambda: 200.0
                    reader.step(350)
                    bad = reader.drain()[0]
                    self.assertEqual(bad["meters"], good["meters"])
                    self.assertEqual(bad["read_at"], good["read_at"])
                    self.assertEqual(bad["attempt_at"], 200)
                    self.assertEqual(bad["error"], error)
                    self.assertEqual(bad["account"], {"state": "unknown"})
                    self.assertNotIn("private-marker", json.dumps(bad))
                finally:
                    self.answers[self.af.CLAUDE_USAGE_ARGV] = old

    def test_identity_switch_does_not_pair_old_usage_even_when_masks_collide(self):
        reader = self.reader(enabled=True)
        reader.step(50)
        reader.drain()
        self.answers[self.af.CLAUDE_ACCOUNT_ARGV] = (0, b'{"loggedIn":true,"email":"unit@example.com"}')
        self.answers[self.af.CLAUDE_USAGE_ARGV] = (None, b"")
        reader.step(1850)
        usage, _ = reader.drain()
        self.assertEqual(usage["account"], {"state": "unknown"})
        self.assertEqual(usage["error"], "timeout")

    def test_unknown_command_meters_fail_closed(self):
        self.answers[self.af.CLAUDE_USAGE_ARGV] = (0, json.dumps({"type": "assistant", "usage_report": {
            "rate_limits": {"limits": [{"kind": "weekly_all", "group": "private-marker", "percent": 3,
            "is_active": True}]}}}).encode())
        reader = self.reader(enabled=True)
        reader.step(50)
        result = reader.drain()[0]
        self.assertEqual(result["error"], "unsupported")
        self.assertEqual(result["meters"], [])
        self.assertNotIn("private-marker", json.dumps(result))

    def test_unknown_agy_command_bucket_cannot_hide_coverage_loss(self):
        payload = json.loads(self.answers[self.af.AGY_USAGE_ARGV][1])
        payload["command"]["data"]["groups"].append({"name": "private-marker", "buckets": []})
        self.answers[self.af.AGY_USAGE_ARGV] = (0, json.dumps(payload).encode())
        reader = self.reader(enabled=True)
        reader.step(50)
        result = reader.drain()[1]
        self.assertEqual(result["error"], "unsupported")
        self.assertNotIn("private-marker", json.dumps(result))

    def test_unknown_agy_window_in_known_group_is_unsupported(self):
        payload = json.loads(self.answers[self.af.AGY_USAGE_ARGV][1])
        payload["command"]["data"]["groups"][0]["buckets"].append(
            dict(window="daily", remaining_fraction=.25))
        self.answers[self.af.AGY_USAGE_ARGV] = (0, json.dumps(payload).encode())
        reader = self.reader(enabled=True)
        reader.step(50)
        agy = next(row for row in reader.drain() if row["provider"] == "agy")
        self.assertEqual(agy["error"], "unsupported")
        self.assertEqual(agy["meters"], [])

    def test_known_plan_survives_an_unrecognised_tier(self):
        self.answers[self.af.CLAUDE_ACCOUNT_ARGV] = (0, b'{"loggedIn":true,"subscriptionType":"pro","planTier":"private-marker"}')
        reader = self.reader(enabled=True)
        reader.step(50)
        self.assertEqual(reader.drain()[0]["account"]["plan"], "pro")

    def test_worker_is_separate_bounded_queue_and_no_spool_writes(self):
        stop = threading.Event()
        done = threading.Event()
        reader = self.reader(enabled=True)
        original = reader.step
        def step(now):
            original(now)
            done.set()
            stop.set()
        reader.step = step
        thread = reader.start(stop)
        self.assertTrue(done.wait(2))
        thread.join(2)
        self.assertFalse(thread.is_alive())
        self.assertTrue(all(c[3] != threading.get_ident() for c in self.calls))
        reader = self.reader(enabled=True)
        for now in range(50, 100000, 300):
            reader.step(now)
        self.assertLessEqual(len(reader.drain()), 2)
        self.assertFalse((self.temp / "spool").exists())

    def test_agy_failed_reading_keeps_its_own_success_timestamp(self):
        reader = self.reader(enabled=True)
        reader.step(50)
        good = reader.drain()[1]
        self.answers[self.af.AGY_USAGE_ARGV] = (None, b"")
        reader.clock = lambda: 200.0
        reader.step(350)
        failed = reader.drain()[1]
        self.assertEqual(failed["read_at"], good["read_at"])
        self.assertEqual(failed["attempt_at"], 200)
        self.assertEqual(failed["meters"], good["meters"])

    def test_agy_command_success_keeps_the_meter_and_observation(self):
        reader = self.reader(enabled=True)
        reader.step(50)
        result = next(row for row in reader.drain() if row["provider"] == "agy")
        self.assertEqual(result, reading("agy", "command", meters=[dict(
            group="Gemini Models", label="all", window="7d", used_percent=50,
            resets_at=2000000000)]))

    def test_claude_read_at_is_the_older_successful_component(self):
        for auth_at, usage_at in ((100, 120), (120, 100)):
            with self.subTest(auth_at=auth_at, usage_at=usage_at):
                reader = self.reader(enabled=True)
                with patch.object(reader, "clock", side_effect=[auth_at, usage_at, 130]):
                    reader.step(50)
                result = next(row for row in reader.drain() if row["provider"] == "claude")
                self.assertEqual(result["account"]["state"], "signed_in")
                self.assertTrue(result["meters"])
                self.assertEqual(result["read_at"], 100)
                self.assertEqual(result["attempt_at"], 120)
                self.assertEqual(result["error"], "identity_unverified")

    def test_shutdown_does_not_start_more_commands(self):
        stop = threading.Event()
        reader = self.reader(enabled=True)
        def runner(argv, timeout, cwd):
            result = self.runner(argv, timeout, cwd)
            stop.set()
            return result
        reader.runner = runner
        reader.run(stop)
        self.assertEqual(len(self.calls), 1)

    def test_runner_fixed_argv_tag_no_stdin_timeout_and_stream_cap(self):
        with self.assertRaises(ValueError):
            self.module.CommandRunner()( ["other"], 30, self.temp)
        process = Mock(pid=321, returncode=None)
        process.stdout.read1.side_effect = [b"{}", b""]
        process.wait.return_value = 0
        runner = self.module.CommandRunner(start_key=lambda pid: "250")
        ready = Mock()
        ready.__enter__ = Mock(return_value=ready)
        ready.__exit__ = Mock(return_value=False)
        ready.select.return_value = [True]
        with patch.object(self.module.af.selectors, "DefaultSelector", return_value=ready), \
                patch.object(subprocess, "Popen", return_value=process) as popen:
            self.assertEqual(runner(list(self.af.CLAUDE_ACCOUNT_ARGV), 30, self.temp), (0, b"{}"))
        args, options = popen.call_args
        self.assertEqual(args[0], [str(Path("/bin/sh").resolve()), str(self.temp / "claude")] + list(self.af.CLAUDE_ACCOUNT_ARGV[1:]))
        self.assertEqual(options["executable"], str(Path("/bin/sh").resolve()))
        self.assertEqual(options["stdin"], subprocess.DEVNULL)
        self.assertEqual(options["stderr"], subprocess.DEVNULL)
        self.assertFalse(options["shell"])
        self.assertEqual(options["env"]["LAB_ROLE"], "account-reader")
        self.assertEqual(Path(options["cwd"]), self.temp)
        self.assertTrue(runner.ignored(321))
        runner.start_key = lambda pid: "251"
        self.assertFalse(runner.ignored(321))
        # A true cap reads at most cap+1; it kills/waits its own child.
        process.stdout.read1.side_effect = lambda count: b"x" * count
        with patch.object(self.module.af.selectors, "DefaultSelector", return_value=ready), \
                patch.object(subprocess, "Popen", return_value=process):
            code, out = runner(list(self.af.AGY_USAGE_ARGV), 30, self.temp)
        self.assertGreater(len(out), self.af.OUTPUT_CAP)
        self.assertLessEqual(len(out), self.af.OUTPUT_CAP + 1)
        self.assertTrue(self.killpg.called)

    def test_runner_timeout_missing_cleanup_and_directory_mode(self):
        process = Mock(pid=321, returncode=None)
        process.poll.return_value = None
        process.stdout.read1.return_value = b""
        process.wait.return_value = 0
        ready = Mock()
        ready.__enter__ = Mock(return_value=ready)
        ready.__exit__ = Mock(return_value=False)
        ready.select.return_value = []
        runner = self.module.CommandRunner(start_key=lambda pid: "250")
        self.temp.chmod(0o755)
        with patch.object(self.module.af.selectors, "DefaultSelector", return_value=ready), \
                patch.object(subprocess, "Popen", return_value=process):
            self.assertEqual(runner(list(self.af.CLAUDE_USAGE_ARGV), 30, self.temp), (None, b""))
        self.assertTrue(self.killpg.called)
        self.assertTrue(process.stdout.close.called)
        self.assertEqual(process.wait.call_args.kwargs, {"timeout": 1})
        self.assertEqual(self.temp.stat().st_mode & 0o777, 0o700)
        with patch.object(subprocess, "Popen", side_effect=FileNotFoundError("private-marker")):
            self.assertEqual(runner(list(self.af.AGY_USAGE_ARGV), 30, self.temp), (127, b""))

    def test_worker_recovers_from_an_unexpected_iteration_failure(self):
        stop = threading.Event()
        reader = self.reader(enabled=True)
        calls = []
        def step(now):
            calls.append(1)
            if len(calls) == 1:
                raise RuntimeError("private-marker")
            stop.set()
        reader.step = step
        with patch.object(stop, "wait", return_value=False):
            reader.run(stop)
        self.assertEqual(len(calls), 2)


@isolated_registry
class ObserverTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(os.path.realpath(self.temp.name)) / "home"
        self.module = load("statusline_observer")
        # These tests isolate metadata and append/rotation mechanics. The FC
        # regressions exercise the real persistent deduplication policy.
        append = patch.object(self.module, "_deduplicated_append",
            side_effect=lambda home, provider, raw, data, now: self.module._append(home, provider, raw))
        append.start()
        self.addCleanup(append.stop)

    def invoke(self, provider, value):
        stream = io.BytesIO(value if isinstance(value, bytes) else json.dumps(value).encode())
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            result = self.module.main(provider, stream=stream,
                                      environ={"LAB_COLLECTOR_HOME": str(self.home)}, clock=lambda: 100.0)
        self.assertEqual((result, out.getvalue(), err.getvalue()), (0, "", ""))
        path = self.home / "inbox" / ("accounts-%s.jsonl" % provider)
        return [json.loads(line) for line in path.read_bytes().splitlines()] if path.is_file() else []

    def test_claude_keeps_only_two_windows_without_identity_or_content(self):
        result = self.invoke("claude", dict(email="user@example.com", model="private-marker",
            transcript_path="private-path", rate_limits={"five_hour": {
                "used_percentage": 12, "resets_at": 2000000000, "raw": "private-marker"},
                "seven_day": {"used_percentage": 37, "resets_at": 2000001000},
                "private-marker": {"used_percentage": 99}}))[0]
        self.assertEqual(set(result), {"v", "kind", "ts", "data"})
        self.assertEqual(result["kind"], "accounts.reading")
        self.assertEqual(result["data"]["account"], {"state": "unknown"})
        self.assertEqual([m["window"] for m in result["data"]["meters"]], ["5h", "7d"])
        self.assertEqual(result["data"]["source"], "statusline")
        self.assertNotIn("private-", json.dumps(result))
        self.assertNotIn("user@example.com", json.dumps(result))

    def test_agy_masks_identity_immediately_and_preserves_known_quotas(self):
        result = self.invoke("agy", dict(email="user@example.com", plan_tier="pro", quota={
            "gemini": {"remaining_fraction": .6, "reset_time": "2033-05-18T03:33:20Z"},
            "claude": {"remaining_amount": 7, "reset_in_seconds": 10},
            "private-marker": {"remaining_fraction": .2}}, response="private-marker"))[0]["data"]
        self.assertEqual(result["account"], dict(state="signed_in", email_masked="u•••@e•••.com", plan="pro"))
        self.assertEqual(len(result["meters"]), 2)
        self.assertAlmostEqual(result["meters"][0]["used_percent"], 40)
        self.assertNotIn("used_percent", result["meters"][1])
        self.assertEqual(result["meters"][1]["resets_at"], 110)
        self.assertEqual(result["error"], "unsupported")
        self.assertNotIn("private-", json.dumps(result))
        self.assertNotIn("user@example.com", json.dumps(result))

    def test_disabled_agy_bucket_marks_unsupported(self):
        result = self.invoke("agy", dict(quota={"gemini": dict(disabled=True, remaining_fraction=.5)}))[0]["data"]
        self.assertEqual(result["error"], "unsupported")

    def test_count_only_agy_bucket_alone_marks_unsupported(self):
        result = self.invoke("agy", dict(quota={"claude": dict(remaining_amount=7)}))[0]["data"]
        self.assertEqual(result.get("error"), "unsupported")
        self.assertEqual(result["meters"], [dict(group="Claude and GPT models",
                                                label="Claude and GPT", window="quota")])

    def test_agy_fraction_above_one_is_rejected_before_percentage_rounding(self):
        self.assertEqual(self.invoke("agy", dict(quota={"gemini": dict(remaining_fraction=1.0001)})), [])
        result = self.invoke("agy", dict(quota={"gemini": dict(remaining_fraction=1)}))[0]["data"]
        self.assertEqual(result["meters"], [dict(group="Gemini Models", label="Gemini",
                                               window="quota", used_percent=0)])

    def test_agy_reset_duration_rejects_above_one_year_and_keeps_boundary(self):
        payload = dict(quota={"gemini": dict(reset_in_seconds=31536001)})
        self.assertEqual(self.invoke("agy", payload), [])
        for duration in (31536000, 0):
            with self.subTest(duration=duration):
                result = self.invoke("agy", dict(quota={"gemini": dict(
                    reset_in_seconds=duration)}))[-1]["data"]
                self.assertEqual(result["meters"][0]["resets_at"], 100 + duration)

    def test_agy_quota_key_cap_counts_unknown_keys_too(self):
        quota = {"unknown-%d" % index: {} for index in range(65)}
        self.assertEqual(self.invoke("agy", dict(quota=quota)), [])
        quota.pop("unknown-64")
        rows = self.invoke("agy", dict(quota=quota))
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["data"]["error"], "unsupported")
        self.assertEqual(rows[0]["data"]["meters"], [])

    def test_claude_observer_rejects_iso_reset_but_keeps_unix_seconds(self):
        payload = dict(rate_limits={"five_hour": dict(
            used_percentage=12, resets_at="2033-05-18T03:33:20Z")})
        self.assertEqual(self.invoke("claude", payload), [])
        payload["rate_limits"]["five_hour"]["resets_at"] = 2000000000
        rows = self.invoke("claude", payload)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["data"]["meters"][0]["resets_at"], 2000000000)

    def test_actual_fifo_receives_no_observer_bytes(self):
        inbox = self.home / "inbox"
        inbox.mkdir(parents=True, mode=0o700)
        path = inbox / "accounts-claude.jsonl"
        os.mkfifo(path, 0o600)
        descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        self.addCleanup(os.close, descriptor)
        # Observe both the syscall and the real FIFO. This also covers systems
        # whose flock implementation refuses FIFOs before any write occurs.
        with patch.object(self.module.os, "write", wraps=os.write) as write, \
                patch.object(self.module.fcntl, "flock", return_value=None):
            self.invoke("claude", dict(rate_limits={"five_hour": dict(used_percentage=12)}))
        write.assert_not_called()
        self.assertEqual(os.read(descriptor, 8192), b"")

    def test_bad_input_silent_and_capped(self):
        for raw in (b"bad-json", b"[]", b"x" * (1024 * 1024 + 1),
                    b'{"rate_limits":{"five_hour":{"used_percentage":true}}}',
                    b'{"rate_limits":{"seven_day":{"used_percentage":101}}}'):
            self.assertEqual(self.invoke("claude", raw), [])
        self.assertEqual(self.invoke("other", {}), [])
        valid = b'{"rate_limits":{"five_hour":{"used_percentage":1}}}'
        self.assertEqual(self.invoke("claude", valid + b" " * (1024 * 1024 + 1 - len(valid))), [])
        with patch.object(self.module, "MAX_LINE_BYTES", 10):
            self.assertEqual(self.invoke("claude", valid), [])

    def test_nonfinite_json_constants_in_ignored_fields_refuse_the_whole_input(self):
        for constant in (b"NaN", b"Infinity", b"-Infinity"):
            for extra in (constant, b'{"nested":[' + constant + b']}'):
                with self.subTest(extra=extra):
                    raw = b'{"rate_limits":{"five_hour":{"used_percentage":12}},"extra":' + extra + b'}'
                    self.assertEqual(self.invoke("claude", raw), [])
        self.assertFalse((self.home / "inbox/accounts-claude.jsonl").exists())

    def test_empty_statusline_payload_writes_nothing(self):
        for provider, payload in (("claude", {}), ("claude", {"rate_limits": {}}),
                                  ("agy", {}), ("agy", {"quota": {}})):
            with self.subTest(provider=provider, payload=payload):
                self.assertEqual(self.invoke(provider, payload), [])
                self.assertFalse((self.home / "inbox" / ("accounts-%s.jsonl" % provider)).exists())

    def test_identity_only_agy_statusline_still_emits_a_reading(self):
        data = self.invoke("agy", dict(email="user@example.com", plan_tier="pro"))[0]["data"]
        self.assertEqual(data, reading("agy", "statusline", account=dict(
            state="signed_in", email_masked="u•••@e•••.com", plan="pro")))

    def test_statusline_input_at_the_byte_cap_is_accepted(self):
        raw = b'{"rate_limits":{"five_hour":{"used_percentage":12}}}'
        raw += b" " * (1024 * 1024 - len(raw))
        rows = self.invoke("claude", raw)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["data"]["meters"], [dict(
            group="session", label="all", window="5h", used_percent=12)])

    def test_serialized_statusline_at_the_line_cap_is_accepted(self):
        payload = dict(rate_limits={"five_hour": dict(used_percentage=12)})
        self.assertEqual(len(self.invoke("claude", payload)), 1)
        path = self.home / "inbox/accounts-claude.jsonl"
        line_size = len(path.read_bytes())
        with patch.object(self.module, "MAX_LINE_BYTES", line_size):
            self.assertEqual(len(self.invoke("claude", payload)), 2)
        with patch.object(self.module, "MAX_LINE_BYTES", line_size - 1):
            self.assertEqual(len(self.invoke("claude", payload)), 2)

    def test_non_string_agy_email_keeps_usage_with_unknown_identity(self):
        for index, email in enumerate((42, True, ["private-marker"], {"private-marker": True}), 1):
            with self.subTest(email=email):
                rows = self.invoke("agy", dict(email=email, quota={"gemini": dict(remaining_fraction=.5)}))
                self.assertEqual(len(rows), index)
                self.assertEqual(rows[-1]["data"], reading("agy", "statusline", meters=[dict(
                    group="Gemini Models", label="Gemini", window="quota", used_percent=50)]))

    def test_empty_agy_email_keeps_usage_with_unknown_identity(self):
        rows = self.invoke("agy", dict(email="", quota={"gemini": dict(remaining_fraction=.5)}))
        self.assertEqual(rows[0]["data"], reading("agy", "statusline", meters=[dict(
            group="Gemini Models", label="Gemini", window="quota", used_percent=50)]))

    def test_mistyped_agy_plan_is_omitted_without_losing_the_identity(self):
        for index, plan in enumerate(([], {}, True, 42), 1):
            with self.subTest(plan=plan):
                rows = self.invoke("agy", dict(email="user@example.com", plan_tier=plan))
                self.assertEqual(len(rows), index)
                self.assertEqual(rows[-1]["data"], reading("agy", "statusline", account=dict(
                    state="signed_in", email_masked="u•••@e•••.com")))

    def test_existing_inbox_file_is_made_private_again(self):
        payload = {"rate_limits": {"five_hour": {"used_percentage": 1}}}
        self.invoke("claude", payload)
        path = self.home / "inbox/accounts-claude.jsonl"
        path.chmod(0o644)
        self.assertEqual(len(self.invoke("claude", payload)), 2)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_foreign_owned_inbox_is_refused_without_changing_it(self):
        self.home.mkdir(mode=0o700)
        inbox = self.home / "inbox"
        inbox.mkdir(parents=True, mode=0o700)
        payload = dict(rate_limits={"five_hour": dict(used_percentage=12)})
        with patch.object(self.module.os, "getuid", return_value=os.getuid() + 1):
            self.assertEqual(self.invoke("claude", payload), [])
        self.assertEqual(list(inbox.iterdir()), [])
        self.assertEqual(inbox.stat().st_mode & 0o777, 0o700)
        self.assertEqual(len(self.invoke("claude", payload)), 1)

    def test_retirement_before_lock_retries_the_new_inode(self):
        payload = dict(rate_limits={"five_hour": dict(used_percentage=12)})
        original_line = self.invoke("claude", payload)[0]
        path = self.home / "inbox/accounts-claude.jsonl"
        retired = path.with_name(".draining-synthetic")
        flock = self.module.fcntl.flock
        locks = []

        def retire_before_lock(descriptor, operation):
            locks.append(operation)
            if len(locks) == 1:
                path.rename(retired)
                path.touch(mode=0o600)
            return flock(descriptor, operation)

        with patch.object(self.module.fcntl, "flock", side_effect=retire_before_lock):
            self.assertEqual(self.invoke("claude", payload), [original_line])
        self.assertEqual([json.loads(line) for line in retired.read_bytes().splitlines()], [original_line])
        self.assertEqual(len(locks), 2)
        self.assertTrue(all(operation == self.module.fcntl.LOCK_EX | self.module.fcntl.LOCK_NB
                            for operation in locks))

    def test_missing_canonical_file_during_open_or_stat_is_retried(self):
        open_file, flock = os.open, self.module.fcntl.flock
        for race in ("open", "stat"):
            with self.subTest(race=race), ExitStack() as stack:
                home = self.home / race
                path = home / "inbox/accounts-claude.jsonl"
                opens, locks = [], []

                def open_race(name, *args, **kwargs):
                    if name == "accounts-claude.jsonl":
                        opens.append(True)
                        if race == "open" and len(opens) == 1:
                            raise FileNotFoundError("synthetic retirement")
                    return open_file(name, *args, **kwargs)

                def stat_race(descriptor, operation):
                    locks.append(True)
                    if race == "stat" and len(locks) == 1:
                        path.unlink()
                    return flock(descriptor, operation)

                stack.enter_context(patch.object(self.module.os, "open", side_effect=open_race))
                stack.enter_context(patch.object(self.module.fcntl, "flock", side_effect=stat_race))
                self.module._append(home, "claude", b"{}\n")
                self.assertEqual(path.read_bytes(), b"{}\n")
                self.assertEqual(len(opens), 2)
                self.assertEqual(len(locks), 1 if race == "open" else 2)

    def test_short_write_rollback_preserves_append_committed_before_lock(self):
        payload = dict(rate_limits={"five_hour": dict(used_percentage=12)})
        self.invoke("claude", payload)
        path = self.home / "inbox/accounts-claude.jsonl"
        sibling_line = path.read_bytes()
        flock, write = self.module.fcntl.flock, os.write

        def sibling_before_lock(descriptor, operation):
            with path.open("ab", buffering=0) as stream:
                stream.write(sibling_line)
            return flock(descriptor, operation)

        with patch.object(self.module.fcntl, "flock", side_effect=sibling_before_lock), \
                patch.object(self.module.os, "write", side_effect=lambda fd, raw: write(fd, raw[:13])):
            self.assertEqual(len(self.invoke("claude", payload)), 2)
        self.assertEqual(path.read_bytes(), sibling_line * 2)

    def test_private_inbox_no_symlinks_one_write_cap_and_rollback(self):
        payload = {"rate_limits": {"five_hour": {"used_percentage": 1}}}
        original = os.write
        with patch.object(os, "write", wraps=original) as write, patch.object(os, "open", wraps=os.open) as opened:
            self.invoke("claude", payload)
        self.assertEqual(write.call_count, 1)
        self.assertTrue(all(call.args[1] & os.O_NOFOLLOW for call in opened.call_args_list))
        path = self.home / "inbox/accounts-claude.jsonl"
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)
        before = path.read_bytes()
        def short(fd, raw):
            return original(fd, raw[:5])
        with patch.object(os, "write", side_effect=short):
            self.invoke("claude", payload)
        self.assertEqual(path.read_bytes(), before)
        with patch.object(self.module, "MAX_FILE_BYTES", len(before)):
            self.invoke("claude", payload)
        self.assertEqual(path.read_bytes(), before)
        path.unlink()
        target = self.home / "target"
        target.write_bytes(b"")
        path.symlink_to(target)
        self.invoke("claude", payload)
        self.assertEqual(target.read_bytes(), b"")
        path.unlink()
        path.parent.chmod(0o755)
        self.assertEqual(self.invoke("claude", payload), [])

    def test_observer_lock_retry_ceiling_and_hostile_files(self):
        payload = {"rate_limits": {"five_hour": {"used_percentage": 1}}}
        self.home.mkdir()
        inbox = self.home / "inbox"
        inbox.mkdir(mode=0o700)
        path = inbox / "accounts-claude.jsonl"
        os.mkfifo(path)
        self.assertEqual(self.invoke("claude", payload), [])
        path.unlink()
        target = self.home / "target"
        target.mkdir()
        inbox.rmdir()
        inbox.symlink_to(target, target_is_directory=True)
        self.assertEqual(self.invoke("claude", payload), [])
        self.assertEqual(list(target.iterdir()), [])
        inbox.unlink()
        inbox.mkdir(mode=0o700)
        ticks = iter((0, 0, 2))
        with patch.object(self.module.time, "monotonic", side_effect=lambda: next(ticks)), \
                patch.object(self.module.fcntl, "flock", side_effect=BlockingIOError):
            self.assertEqual(self.invoke("claude", payload), [])

    def test_contention_yields_until_both_floors_then_tries_once_more(self):
        for step, retry_sleep, expected_attempts, expected_sleeps, final_time in (
                (.0001, .0001, 1002, 1000, .1), (.002, .0005, 202, 200, .4)):
            with self.subTest(step=step), ExitStack() as stack:
                elapsed, reads, attempts, sleeps = [0.0], [0], [], []

                def clock():
                    reads[0] += 1
                    self.assertLess(reads[0], 5000, "retry loop failed to finish its budget")
                    return elapsed[0]

                def sleep(seconds):
                    sleeps.append(seconds)
                    elapsed[0] = round(elapsed[0] + step, 6)

                def locked(descriptor, operation):
                    self.assertEqual(operation, self.module.fcntl.LOCK_EX | self.module.fcntl.LOCK_NB)
                    attempts.append(elapsed[0])
                    raise BlockingIOError("synthetic contention")

                stack.enter_context(patch.object(self.module, "RETRY_SLEEP", retry_sleep))
                stack.enter_context(patch.object(self.module.time, "monotonic", side_effect=clock))
                stack.enter_context(patch.object(self.module.time, "sleep", side_effect=sleep))
                stack.enter_context(patch.object(self.module.fcntl, "flock", side_effect=locked))
                self.module._append(self.home, "claude", b"{}\n")
                self.assertEqual(len(attempts), expected_attempts)
                self.assertEqual(len(sleeps), expected_sleeps)
                self.assertEqual((attempts[0], attempts[-1]), (0, final_time))
                self.assertTrue(all(0 < seconds <= retry_sleep for seconds in sleeps))
                self.assertEqual((self.home / "inbox/accounts-claude.jsonl").read_bytes(), b"")

    def test_exact_retry_ceiling_never_attempts_an_append(self):
        ticks = iter((0, 1))
        with patch.object(self.module.time, "monotonic", side_effect=lambda: next(ticks)):
            self.module._append(self.home, "claude", b"{}\n")
        self.assertFalse((self.home / "inbox/accounts-claude.jsonl").exists())

    def test_oversleep_to_exact_ceiling_never_retries_the_lock(self):
        elapsed, attempts = [0.0], []
        flock = self.module.fcntl.flock

        def lock(descriptor, operation):
            attempts.append(operation)
            if len(attempts) == 1:
                raise BlockingIOError("synthetic contention")
            return flock(descriptor, operation)

        def oversleep(seconds):
            elapsed[0] = 1.0

        with patch.object(self.module.time, "monotonic", side_effect=lambda: elapsed[0]), \
                patch.object(self.module.time, "sleep", side_effect=oversleep), \
                patch.object(self.module.fcntl, "flock", side_effect=lock):
            self.module._append(self.home, "claude", b"{}\n")
        self.assertEqual(len(attempts), 1)
        self.assertEqual((self.home / "inbox/accounts-claude.jsonl").read_bytes(), b"")

    def test_observer_atomicity_recovers_a_torn_tail(self):
        payload = {"rate_limits": {"five_hour": {"used_percentage": 1}}}
        self.invoke("claude", payload)
        path = self.home / "inbox/accounts-claude.jsonl"
        path.write_bytes(b"torn")
        # Inspect bytes directly: the first line is deliberately malformed.
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            self.assertEqual(self.module.main("claude", stream=io.BytesIO(json.dumps(payload).encode()),
                environ={"LAB_COLLECTOR_HOME": str(self.home)}, clock=lambda: 100), 0)
        self.assertTrue(path.read_bytes().startswith(b"torn\n{"))
        self.assertEqual((out.getvalue(), err.getvalue()), ("", ""))

    def test_file_cap_accepts_exact_fit_and_closes_only_a_torn_tail(self):
        cases = ((b"", 3, b"{}\n"), (b"{}\n", 6, b"{}\n{}\n"),
                 (b"{}\n", 4, b"{}\n"), (b"tail", 5, b"tail\n"),
                 (b"tail", 4, b"tail"), (b"tail", 8, b"tail\n{}\n"),
                 (b"tail", 7, b"tail\n"))
        for index, (before, cap, expected) in enumerate(cases):
            with self.subTest(before=before, cap=cap):
                home = self.home / ("case-%d" % index)
                home.mkdir(parents=True, mode=0o700)
                inbox = home / "inbox"
                inbox.mkdir(mode=0o700)
                path = inbox / "accounts-claude.jsonl"
                path.write_bytes(before)
                with patch.object(self.module, "MAX_FILE_BYTES", cap):
                    self.module._append(home, "claude", b"{}\n")
                self.assertEqual(path.read_bytes(), expected)

    def test_agy_invalid_fraction_reset_plan_and_unknown_bucket(self):
        for key, value in (("remaining_fraction", True), ("remaining_fraction", -1),
                           ("remaining_fraction", 1.1), ("reset_time", "2033-05-18"),
                           ("reset_in_seconds", -1)):
            with self.subTest(key=key, value=value):
                self.assertEqual(self.invoke("agy", dict(quota={"gemini": {key: value}})), [])
        data = self.invoke("agy", dict(email="user@example.com", plan_tier="private-marker",
                                      quota={"private-marker": {"remaining_fraction": .2}}))[0]["data"]
        self.assertNotIn("plan", data["account"])
        self.assertEqual(data["error"], "unsupported")
        self.assertEqual(data["meters"], [])


class CollectorAccountTests(CollectorCase):
    def test_collector_rechecks_wire_mask_initials_and_tld_bound(self):
        self.config()
        writer = self.spool()
        for value in INVALID_WIRE_MASKS + (LONG_VALID_WIRE_MASK,):
            with self.subTest(value=value):
                writer.emit("accounts.reading", reading(account=dict(
                    state="signed_in", email_masked=value)), 100, 50, adapter="account-reader")
                expected = {"state": "signed_in"}
                if value == LONG_VALID_WIRE_MASK:
                    expected["email_masked"] = value
                self.assertEqual(self.events()[-1]["data"]["account"], expected)

    def test_token_observed_at_spool_boundary_keeps_only_finite_numbers_or_null(self):
        self.config()
        writer = self.spool()
        invalid = ("private-marker", True, False, [], {}, float("nan"),
                   float("inf"), float("-inf"), 10 ** 1000)
        for value in invalid:
            with self.subTest(value=value):
                data = dict(harness="codex", observed_at=value, last_input_tokens=17)
                clean = self.collector._clean_data("token.usage", data)
                self.assertNotIn("observed_at", clean)
                writer.emit("token.usage", data, 100, 50, adapter="codex-rollout")
                self.assertEqual(self.events()[-1]["data"],
                                 dict(harness="codex", last_input_tokens=17))
        for value in (None, 0, -1, 90, 90.5):
            with self.subTest(value=value):
                writer.emit("token.usage", dict(harness="codex", observed_at=value),
                            100, 50, adapter="codex-rollout")
                event = self.events()[-1]
                self.assertEqual(event["data"], dict(harness="codex", observed_at=value))
                self.assertEqual(event["ts"], 100)
        writer.emit("token.usage", dict(harness="codex"), 100, 50, adapter="codex-rollout")
        self.assertNotIn("observed_at", self.events()[-1]["data"])

    def setUp(self):
        super().setUp()
        self.home = Path(os.path.realpath(self.home))
        self.config()
        self.home.chmod(0o700)
        self.clock = FakeClock()

    def events(self):
        return [json.loads(line) for path in sorted((self.home / "spool").glob("*.jsonl"))
                for line in path.read_bytes().splitlines()]

    def test_spool_defence_and_inbox_partial_restart_filtering(self):
        observer = load("statusline_observer")
        inbox = self.home / "inbox"
        inbox.mkdir()
        path = inbox / "accounts-agy.jsonl"
        value = dict(v=1, kind="accounts.reading", ts=100, data=reading("agy", "statusline"))
        raw = json.dumps(value).encode() + b"\n"
        path.write_bytes(raw + raw[:-1])
        writer = self.spool()
        adapter = self.collector.AccountsInbox(inbox, mono=self.clock.mono)
        adapter.poll(writer, 100)
        self.assertEqual(len(self.events()), 1)
        self.assertIn("accounts_inbox", json.loads((self.home / "state.json").read_text()))
        writer.close()
        writer = self.spool()
        self.collector.AccountsInbox(inbox, mono=self.clock.mono).poll(writer, 101)
        self.assertEqual(len(self.events()), 1)
        with path.open("ab") as stream:
            stream.write(b"\n")
        adapter.poll(writer, 102)
        self.assertEqual(len(self.events()), 2)
        self.assertFalse(path.exists())
        dirty = reading(account=dict(state="signed_in", email_masked="user@example.com", plan="private-marker"),
                        raw="private-marker")
        writer.emit("accounts.reading", dirty, 100, 50, adapter="account-reader")
        self.assertEqual(self.events()[-1]["data"]["account"], {"state": "signed_in"})
        self.assertNotIn("private-marker", json.dumps(self.events()))

    def test_inbox_defence_symlinks_malformed_size_and_provider_binding(self):
        inbox = self.home / "inbox"
        inbox.mkdir()
        path = inbox / "accounts-claude.jsonl"
        target = self.home / "untouched"
        target_bytes = (json.dumps(dict(v=1, kind="accounts.reading", ts=100,
            data=reading(source="statusline", meters=[meter()]))) + "\n").encode()
        target.write_bytes(target_bytes)
        path.symlink_to(target)
        writer = self.spool()
        adapter = self.collector.AccountsInbox(inbox, mono=self.clock.mono)
        adapter.poll(writer, 100)
        self.assertEqual(self.events(), [])
        path.unlink()
        mismatch = dict(v=1, kind="accounts.reading", ts=100, data=reading("agy", "statusline"))
        command = dict(mismatch, data=reading("claude", "command"))
        path.write_bytes(b"bad\n" + b" " * 4096 + json.dumps(dict(mismatch, data=reading(source="statusline"))).encode() + b"\n" + json.dumps(mismatch).encode() + b"\n" +
                         json.dumps(command).encode() + b"\n")
        adapter.poll(writer, 100)
        self.assertEqual([e["kind"] for e in self.events()], ["adapter.unsupported"] * 4)
        self.assertTrue(all(e["data"]["adapter"] == "account-statusline" for e in self.events()))
        self.assertEqual(self.events()[1]["data"]["reason"], "line too long")
        self.assertEqual(target.read_bytes(), target_bytes)

    def test_account_inbox_symlink_directory_is_not_read(self):
        target = self.home / "target-inbox"
        target.mkdir()
        (target / "accounts-claude.jsonl").write_text(json.dumps(dict(
            v=1, kind="accounts.reading", ts=100, data=reading(source="statusline"))) + "\n")
        inbox = self.home / "inbox"
        inbox.symlink_to(target, target_is_directory=True)
        writer = self.spool()
        self.collector.AccountsInbox(inbox, mono=self.clock.mono).poll(writer, 100)
        self.assertEqual(self.events(), [])
        self.assertTrue((target / "accounts-claude.jsonl").exists())

    def test_accounts_inbox_validator_advances_past_bad_wire_data(self):
        inbox = self.home / "inbox"
        inbox.mkdir()
        invalid = [reading(source="statusline", meters=[meter(used_percent=101)]),
                   reading(source="statusline", error="private-marker")]
        path = inbox / "accounts-claude.jsonl"
        path.write_text("".join(json.dumps(dict(v=1, kind="accounts.reading", ts=100, data=row)) + "\n"
                                for row in invalid + [reading(source="statusline")]))
        writer = self.spool()
        self.collector.AccountsInbox(inbox, mono=self.clock.mono).poll(writer, 100)
        self.assertEqual([e["kind"] for e in self.events()],
                         ["adapter.unsupported", "adapter.unsupported", "accounts.reading"])
        self.assertNotIn("private-marker", json.dumps(self.events()))
        with self.assertRaises(ValueError):
            writer.emit("accounts.reading", invalid[0], 100, 50, adapter="account-reader")

    def test_bad_register_pid_does_not_interrupt_good_register_or_sampling(self):
        folder = self.home / "registers"
        folder.mkdir()
        for name, pid in (("100", 2 ** 80), ("200", 321)):
            (folder / (name + ".json")).write_text(json.dumps(dict(pid=pid, sessionId="synthetic-" + name, status="idle")))
        runner = self.collector.ar.CommandRunner()
        writer = self.spool()
        self.collector.ClaudeRegister(folder, ignored=runner.ignored,
                                      start_key=lambda pid: "start-a").poll(writer, 100)
        starts = [e["data"]["session_id"] for e in self.events() if e["kind"] == "session.start"]
        self.assertEqual(starts, ["synthetic-200"])
        probe = fake_probe([dict(pids=[2 ** 80, 321], tool="claude", label="lane-1")])
        runner.active[123] = Mock(pid=123, returncode=None)
        with patch.object(self.collector.ar.af.os, "getpgid", side_effect=OverflowError):
            self.collector.sample_once(writer, probe, False, lambda pid: "key", lambda pid: 1, 100, 50, ignored=runner.ignored)
        sample = next(e for e in self.events() if e["kind"] == "host.sample")
        self.assertIsInstance(sample["data"]["procs"], list)
        self.assertEqual(sample["data"]["procs"][0]["pids"], [2 ** 80, 321])

    def test_accounts_inbox_state_validation(self):
        writer = self.spool()
        state = dict(writer.state, accounts_inbox=[])
        with self.assertRaises(ValueError):
            self.collector._validate_state(state)
        good = dict(offset=0, dev=1, ino=1, size=0, mtime_ns=1, quiet_since=0)
        state = dict(writer.state, accounts_inbox={"accounts-claude.jsonl": good,
                     "accounts-agy.jsonl": dict(good, offset=-1), "accounts-codex.jsonl": good})
        self.assertEqual(self.collector._validate_state(state)["accounts_inbox"], {"accounts-claude.jsonl": good, "accounts-codex.jsonl": good})

    def test_accounts_inbox_accepts_codex_filename_and_rejects_wrong_kind(self):
        inbox = self.home / "inbox"
        inbox.mkdir()
        codex = inbox / "accounts-codex.jsonl"
        codex.write_text(json.dumps(dict(v=1, kind="accounts.reading", ts=100,
                         data=reading("codex", "statusline"))) + "\n")
        (inbox / "accounts-claude.jsonl").write_text(json.dumps(dict(v=1, kind="heartbeat", ts=100,
            data=reading(source="statusline"))) + "\n")
        writer = self.spool()
        self.collector.AccountsInbox(inbox).poll(writer, 100)
        self.assertEqual([e["kind"] for e in self.events()], ["adapter.unsupported", "accounts.reading"])
        self.assertEqual(self.events()[0]["data"]["reason"], "missing or mistyped field")
        self.assertEqual(self.events()[1]["data"], reading("codex", "statusline"))
        self.assertFalse(codex.exists())

    def test_rollout_without_source_time_never_invents_fresh_account_limits(self):
        from tests.test_collector_codex import meta, usage, line
        root = self.home / "rollouts/2026/01/01"
        root.mkdir(parents=True)
        for index, timestamp in enumerate((None, "not-a-time", "1969-12-31T23:59:59Z")):
            value = usage(20)
            if timestamp is not None:
                value["timestamp"] = timestamp
            path = root / ("rollout-%d.jsonl" % index)
            path.write_bytes(line(meta(id="synthetic-%d" % index)) + line(value))
            os.utime(path, (100, 100))
        writer = self.spool()
        self.collector.CodexRollouts(self.home / "rollouts").poll(writer, 100)
        tokens = [e for e in self.events() if e["kind"] == "token.usage"]
        self.assertEqual([e["ts"] for e in tokens], [100, 100, 100])
        self.assertEqual([e["data"]["observed_at"] for e in tokens], [None, None, None])
        hub = load("hub_store").Store(self.home / "hub.sqlite")
        self.addCleanup(hub.db.close)
        header = dict(v=1, host_id="alpha", epoch=writer.state["epoch"], boot_id="boot-1",
                      first_seq=1, last_seq=self.events()[-1]["host_seq"], now=100)
        hub.ingest("alpha", header, [json.dumps(e) for e in self.events()], 0, 100)
        self.assertNotIn("accounts", hub.snapshot(100, 3)["hosts"]["alpha"])

    def test_rollout_observation_time_survives_poll_throttle_and_restart(self):
        from tests.test_collector_codex import meta, usage, line
        root = self.home / "rollouts" / "2026/01/01"
        root.mkdir(parents=True)
        fresh = dict(usage(20), timestamp="1970-01-01T00:01:30Z")
        old = dict(usage(10), timestamp="1970-01-01T00:01:20Z")
        old["payload"]["rate_limits"]["primary"]["used_percent"] = 88
        for name, value, stamp in (("fresh", fresh, 100), ("old", old, 99)):
            path = root / ("rollout-" + name + ".jsonl")
            path.write_bytes(line(meta(id="synthetic-" + name)) + line(value))
            os.utime(path, (stamp, stamp))
        writer = self.spool()
        adapter = self.collector.CodexRollouts(self.home / "rollouts", mono=self.clock.mono)
        adapter.poll(writer, 100)
        events = self.events()
        tokens = [e for e in events if e["kind"] == "token.usage"]
        self.assertEqual([e["ts"] for e in tokens], [100, 100])
        self.assertEqual([e["data"]["observed_at"] for e in tokens], [90, 80])
        hub = load("hub_store").Store(self.home / "hub.sqlite")
        self.addCleanup(hub.db.close)
        header = dict(v=1, host_id="alpha", epoch=writer.state["epoch"], boot_id="boot-1",
                      first_seq=1, last_seq=events[-1]["host_seq"], now=100)
        self.assertEqual(hub.ingest("alpha", header, [json.dumps(e) for e in events], 0, 100)[1], 0)
        account = hub.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]["session"]
        self.assertEqual(account["read_at"], 90)
        path = root / "rollout-fresh.jsonl"
        with path.open("ab") as stream:
            stream.write(line(dict(usage(30), timestamp="1970-01-01T00:01:35Z")))
        adapter.poll(writer, 101)
        writer.close()
        writer = self.spool()
        self.collector.CodexRollouts(self.home / "rollouts", mono=self.clock.mono).poll(writer, 110)
        self.assertEqual(self.events()[-1]["ts"], 110)
        self.assertEqual(self.events()[-1]["data"]["observed_at"], 95)

    def test_collector_loop_alone_emits_queued_readings_and_stays_responsive(self):
        self.config(accounts_enabled=True)
        calls = []
        class Worker:
            def __init__(inner, *args, **kwargs):
                calls.append(kwargs)
                inner.records = [reading()]
            def start(inner, stop):
                inner.stop = stop
            def drain(inner):
                result, inner.records = inner.records, []
                return result
            def observe(inner, kind, data, adapter):
                if kind == "session.start":
                    calls.append((kind, data["harness"]))
            def close(inner):
                calls.append("closed")
            def ignored(inner, pid):
                return pid == 101
        sessions = self.home / "claude"
        sessions.mkdir()
        (sessions / "202.json").write_text(json.dumps(dict(pid=202, sessionId="synthetic-trigger", status="idle")))
        (sessions / "101.json").write_text(json.dumps(dict(pid=101, sessionId="synthetic-reader", status="idle")))
        groups = [dict(pids=[101, 202], tool="claude", label="lane-1")]
        original_emit = self.collector.Spool.emit
        attempts = []
        def flaky(spool, kind, *args, **kwargs):
            if kind == "accounts.reading":
                attempts.append(1)
                if len(attempts) == 1:
                    raise OSError("private-marker")
            return original_emit(spool, kind, *args, **kwargs)
        with patch.object(self.collector.ar, "Reader", Worker), \
                patch.object(self.collector.Spool, "emit", flaky), redirect_stderr(io.StringIO()):
            result = self.collector.run(home=self.home, probe_mod=fake_probe(groups), darwin=False,
                claude_dir=self.home / "claude", codex_root=self.home / "codex", boot_id_value="boot-alpha",
                start_key=lambda pid: "250", start_value=lambda key: 1002.5,
                clock=self.clock.wall, mono=self.clock.mono, sleep=self.clock.sleep,
                max_loops=19, install_signals=False)
        self.assertEqual(result, 0)
        self.assertTrue(calls[0]["enabled"])
        self.assertIn("closed", calls)
        self.assertIn(("session.start", "claude"), calls)
        self.assertEqual(len(attempts), 2)
        self.assertEqual(sum(e["kind"] == "accounts.reading" for e in self.events()), 1)
        self.assertEqual(sum(e["kind"] == "heartbeat" for e in self.events()), 1)
        self.assertEqual([e["data"]["session_id"] for e in self.events()
                          if e["kind"] == "session.start"], ["synthetic-trigger"])
        self.assertEqual([e["data"]["pid"] for e in self.events()
                          if e["kind"] == "proc.start"], [202])
        samples = [e for e in self.events() if e["kind"] == "host.sample"]
        self.assertTrue(samples)
        for event in samples:
            self.assertEqual(event["data"]["procs"], [dict(groups[0], pids=[202])])

    def test_tagged_usage_checks_excluded_from_sampler_register_and_hooks(self):
        writer = self.spool()
        groups = [{"tool": "claude", "label": "lane-1", "pids": [101, 202]},
                  {"tool": "agy", "label": "lane-2", "pids": [101]}]
        self.collector.sample_once(writer, fake_probe(groups), False, lambda pid: "250",
                                   lambda key: 1002.5, 100, 50, ignored=lambda pid: pid == 101)
        self.assertEqual(self.events()[0]["data"]["procs"], [dict(groups[0], pids=[202])])
        self.assertEqual([e["data"]["pid"] for e in self.events() if e["kind"] == "proc.start"], [202])
        sessions = self.home / "sessions"
        sessions.mkdir()
        (sessions / "101.json").write_text(json.dumps(dict(pid=101, sessionId="session-1", status="idle")))
        self.collector.ClaudeRegister(sessions, ignored=lambda pid: pid == 101).poll(writer, 101)
        self.assertFalse(any(e["kind"].startswith("session.") for e in self.events()))
        inbox = self.home / "inbox"
        inbox.mkdir()
        data = dict(harness="claude", session_id="session-1", hook_pid=101,
                    tool_name="Read", tool_use_id="use-1", lab={"role": "account-reader"})
        (inbox / "claude-session-1.jsonl").write_text(json.dumps(dict(v=1, kind="tool.start", ts=100, data=data)) + "\n")
        self.collector.ClaudeHooks(inbox).poll(writer, 101)
        self.assertFalse(any(e["kind"] == "tool.start" for e in self.events()))

    def test_collector_run_polls_statusline_inbox(self):
        observer = load("statusline_observer")
        payload = dict(rate_limits={"five_hour": dict(used_percentage=12)})
        self.assertEqual(observer.main("claude", stream=io.BytesIO(json.dumps(payload).encode()),
            environ={"LAB_COLLECTOR_HOME": str(self.home)}, clock=lambda: 100), 0)
        with patch.object(subprocess, "Popen", side_effect=AssertionError("no account command")):
            result = self.collector.run(home=self.home, probe_mod=fake_probe(), darwin=False,
                claude_dir=self.home / "claude", codex_root=self.home / "codex", boot_id_value="boot-alpha",
                start_key=lambda pid: "250", start_value=lambda key: 1002.5,
                clock=self.clock.wall, mono=self.clock.mono, sleep=self.clock.sleep,
                max_loops=1, install_signals=False)
        self.assertEqual(result, 0)
        readings = [e for e in self.events() if e["kind"] == "accounts.reading"]
        self.assertEqual(len(readings), 1)
        self.assertEqual(readings[0]["source"]["adapter"], "account-statusline")
        self.assertEqual(readings[0]["data"], reading(source="statusline",
            meters=[dict(group="session", label="all", window="5h", used_percent=12)]))

    def test_flag_is_strict_boolean_and_default_off(self):
        writer = self.spool()
        self.assertIs(writer.config["accounts_enabled"], False)
        writer.close()
        for value in ("true", 1, None, []):
            self.config(accounts_enabled=value)
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.collector.Spool(self.home, "boot-alpha")

    def test_observer_spool_read_hub_roundtrip_uses_sanitized_fields_only(self):
        observer = load("statusline_observer")
        payload = dict(email="user@example.com", plan_tier="pro", quota={"gemini": {"remaining_fraction": .4}},
                       prompt="private-prompt", cwd="private-path", content="private-content")
        self.assertEqual(observer.main("agy", stream=io.BytesIO(json.dumps(payload).encode()),
            environ={"LAB_COLLECTOR_HOME": str(self.home)}, clock=lambda: 100), 0)
        writer = self.spool()
        self.collector.AccountsInbox(self.home / "inbox").poll(writer, 100)
        out, err = io.StringIO(), io.StringIO()
        self.assertEqual(self.collector.read_command("read 0", self.home, out, err, 100), 0)
        lines = out.getvalue().splitlines()
        hub = load("hub_store").Store(self.home / "hub.sqlite")
        self.addCleanup(hub.db.close)
        self.assertEqual(hub.ingest("alpha", json.loads(lines[0]), lines[1:], 0, 100), (1, 0, False))
        data = hub.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["agy"]["statusline"]
        self.assertEqual(data["account"]["email_masked"], "u•••@e•••.com")
        self.assertEqual(data["meters"][0]["used_percent"], 60)
        self.assertNotIn("private-", json.dumps(hub.events_since(0, 10)) + out.getvalue())


@isolated_registry
class HubAccountTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.module = load("hub_store")
        self.store = self.module.Store(Path(self.temp.name) / "hub.sqlite")
        self.addCleanup(self.store.db.close)

    def ingest(self, seq, data, host="alpha", epoch="a" * 32, kind="accounts.reading", ts=100):
        if kind == "token.usage" and "observed_at" not in data:
            data = dict(data, observed_at=ts)
        header = dict(v=1, host_id=host, epoch=epoch, boot_id="boot-1", first_seq=1, last_seq=seq, now=100)
        event = dict(v=1, kind=kind, host_id=host, epoch=epoch, boot_id="boot-1", host_seq=seq,
                     ts=ts, mono=50, provenance="observed", source=dict(adapter="account-reader", version="1"), data=data)
        return self.store.ingest(host, header, [json.dumps(event)], seq - 1, 100)

    def test_account_adapters_report_unsupported_without_losing_the_event(self):
        for seq, adapter in enumerate(("account-reader", "account-statusline"), 1):
            with self.subTest(adapter=adapter):
                data = dict(adapter=adapter, reason="missing or mistyped field")
                self.assertEqual(self.ingest(seq, data, kind="adapter.unsupported"), (1, 0, False))
        self.assertEqual([(event["kind"], event["data"]) for event in self.store.events_since(0, 10)], [
            ("adapter.unsupported", dict(adapter="account-reader", reason="missing or mistyped field")),
            ("adapter.unsupported", dict(adapter="account-statusline", reason="missing or mistyped field"))])

    def test_older_sequence_in_same_epoch_cannot_replace_latest_account(self):
        newest = reading(read_at=200, attempt_at=200, meters=[meter(used_percent=12)])
        older = reading(read_at=100, attempt_at=100, meters=[meter(used_percent=88)])
        self.assertEqual(self.ingest(5, newest), (1, 0, False))
        # A repull may deliver a previously unseen older event. It remains in
        # history, while the latest reading keeps the higher host sequence.
        self.assertEqual(self.ingest(3, older), (1, 0, False))
        current = self.store.snapshot(200, 3)["hosts"]["alpha"]["accounts"]["claude"]["command"]
        self.assertEqual(current, newest)
        self.assertEqual([event["host_seq"] for event in self.store.events_since(0, 10)], [5, 3])
        self.assertEqual(self.ingest(6, reading(read_at=201, attempt_at=201)), (1, 0, False))
        self.assertEqual(self.store.snapshot(201, 3)["hosts"]["alpha"]["accounts"]["claude"]["command"],
                         reading(read_at=201, attempt_at=201))

    def test_hub_rechecks_near_miss_masks(self):
        for seq, value in enumerate(("u•••@example.com", "a***@b***.com", "u•••@e•••.com/path",
                                      "alice•••@e•••.com", "a•••@b•••.c", "a•••@b•••.123") + INVALID_WIRE_MASKS, 1):
            self.ingest(seq, reading(account=dict(state="signed_in", email_masked=value)))
            data = self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["claude"]["command"]
            self.assertEqual(data["account"], {"state": "signed_in"})
        self.ingest(seq + 1, reading(account=dict(state="signed_in", email_masked=LONG_VALID_WIRE_MASK)))
        data = self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["claude"]["command"]
        self.assertEqual(data["account"]["email_masked"], LONG_VALID_WIRE_MASK)

    def test_hub_refuses_codex_identity_and_logout_meters(self):
        dirty = [reading("codex", account={"state": state}) for state in ("signed_in", "signed_out")]
        dirty.append(reading("codex", account=dict(state="unknown", plan="pro")))
        dirty.append(reading("codex", account=dict(state="unknown", email_masked="u•••@e•••.com")))
        dirty.extend(reading(provider, account={"state": "signed_out"}, meters=[meter()])
                     for provider in ("claude", "agy"))
        for seq, row in enumerate(dirty, 1):
            self.assertEqual(self.ingest(seq, row), (0, 1, False))
        self.assertNotIn("accounts", self.store.snapshot(100, 3)["hosts"]["alpha"])

    def test_codex_observation_beats_sequence_and_expired_limits(self):
        def token(percent, reset=2000):
            return dict(harness="codex", rate_limits={"primary": dict(
                used_percent=percent, window_minutes=300, resets_at=reset)})
        self.ingest(1, token(12), kind="token.usage", ts=90)
        self.ingest(2, token(88), kind="token.usage", ts=80)
        current = lambda: self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]["session"]
        self.assertEqual(current()["meters"][0]["used_percent"], 12)
        self.assertEqual(current()["read_at"], 90)
        self.ingest(3, token(99, 99), kind="token.usage", ts=95)
        self.assertEqual(current()["meters"][0]["used_percent"], 12)
        self.ingest(4, token(15), kind="token.usage", ts=96)
        self.assertEqual(current()["read_at"], 96)
        self.assertEqual(current()["meters"][0]["used_percent"], 15)

    def test_codex_source_observation_is_separate_from_envelope_time(self):
        token = dict(harness="codex", observed_at=90, rate_limits={"primary": dict(window_minutes=300, used_percent=12)})
        self.assertEqual(self.ingest(1, token, kind="token.usage", ts=100), (1, 0, False))
        current = lambda: self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]["session"]
        self.assertEqual(current()["read_at"], 90)
        self.assertEqual(self.store.events_since(0, 10)[-1]["data"]["observed_at"], 90)
        for seq, observed in enumerate((80, None, -1, True, "private-marker"), 2):
            self.assertEqual(self.ingest(seq, dict(token, observed_at=observed), kind="token.usage", ts=100 + seq), (1, 0, False))
            self.assertEqual(current()["read_at"], 90)
            stored = self.store.events_since(0, 20)[-1]["data"]["observed_at"]
            if observed == 80:
                self.assertEqual(stored, 80)
            else:
                self.assertIsNone(stored)
        # A pre-AI1c envelope lacking observation metadata has unknown time.
        event = self.store.events_since(0, 20)[0]
        event["data"].pop("observed_at")
        event["host_seq"] = 7
        header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1", first_seq=1, last_seq=7, now=100)
        self.store.ingest("alpha", header, [json.dumps(event)], 6, 100)
        self.assertEqual(current()["read_at"], 90)

    def test_codex_dropped_meter_marks_unsupported_and_invalid_only_keeps_cache(self):
        good = dict(window_minutes=300, used_percent=12, resets_at=2000)
        bad_parts = [dict(used_percent=12), dict(good, window_minutes=0), dict(good, window_minutes=525601),
                     dict(good, used_percent=-1), dict(good, used_percent=101),
                     dict(good, resets_at=-1), dict(good, resets_at=100000000001)]
        for seq, bad in enumerate(bad_parts, 1):
            with self.subTest(part=bad):
                token = dict(harness="codex", observed_at=80 + seq, rate_limits={"primary": bad, "secondary": good})
                self.assertEqual(self.ingest(seq, token, kind="token.usage"), (1, 0, False))
                current = self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]["session"]
                self.assertEqual(current["read_at"], 80 + seq)
                self.assertEqual(current["error"], "unsupported")
                self.assertEqual([row["label"] for row in current["meters"]], ["secondary"])
        self.ingest(8, dict(harness="codex", observed_at=99, rate_limits={"primary": bad_parts[0]}), kind="token.usage")
        self.assertEqual(self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]["session"], current)

    def test_codex_epoch_zero_never_populates_an_empty_account_cache(self):
        for index, observed in enumerate((0, "1970-01-01T00:00:00Z")):
            with self.subTest(observed=observed):
                self.store = self.module.Store(Path(self.temp.name) / ("empty-%d.sqlite" % index))
                self.addCleanup(self.store.db.close)
                token = dict(harness="codex", observed_at=observed,
                             rate_limits={"primary": dict(window_minutes=300, used_percent=12)})
                self.assertEqual(self.ingest(1, token, kind="token.usage"), (1, 0, False))
                self.assertNotIn("accounts", self.store.snapshot(100, 3)["hosts"]["alpha"])

    def test_codex_hub_accepts_window_percentage_reset_and_observation_endpoints(self):
        cases = ((1, 0, 100000000000, .001), (525600, 100, 2000, 90))
        for index, (window, percent, reset, observed) in enumerate(cases):
            with self.subTest(window=window, percent=percent, observed=observed):
                self.store = self.module.Store(Path(self.temp.name) / ("endpoint-%d.sqlite" % index))
                self.addCleanup(self.store.db.close)
                token = dict(harness="codex", observed_at=observed, rate_limits={"primary": dict(
                    window_minutes=window, used_percent=percent, resets_at=reset)})
                self.assertEqual(self.ingest(1, token, kind="token.usage"), (1, 0, False))
                current = self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]["session"]
                self.assertEqual(current, reading("codex", "session", read_at=observed, attempt_at=observed,
                    meters=[dict(group="codex", label="primary", window=window,
                                 used_percent=percent, resets_at=reset)]))

    def test_codex_reset_equal_reply_time_does_not_replace_current(self):
        def token(observed, reset, percent):
            return dict(harness="codex", observed_at=observed, rate_limits={"primary": dict(
                window_minutes=300, used_percent=percent, resets_at=reset)})
        self.ingest(1, token(90, 2000, 12), kind="token.usage")
        self.ingest(2, token(95, 100, 99), kind="token.usage")
        current = self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]["session"]
        self.assertEqual(current["meters"][0]["used_percent"], 12)

    def test_codex_equal_observation_keeps_existing_reading(self):
        token = dict(harness="codex", observed_at=90,
                     rate_limits={"primary": dict(window_minutes=300, used_percent=12)})
        self.assertEqual(self.ingest(1, token, kind="token.usage"), (1, 0, False))
        current = lambda: self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]["session"]
        original = current()
        token["rate_limits"]["primary"]["used_percent"] = 99
        self.assertEqual(self.ingest(2, token, kind="token.usage"), (1, 0, False))
        self.assertEqual(current(), original)
        self.assertEqual(self.store.events_since(0, 10)[-1]["data"]["rate_limits"]["primary"]["used_percent"], 99)
        self.assertEqual(self.ingest(3, dict(token, observed_at=91), kind="token.usage"), (1, 0, False))
        self.assertEqual(current()["read_at"], 91)
        self.assertEqual(current()["meters"][0]["used_percent"], 99)

    def test_codex_session_ordering_ignores_other_sources_read_times(self):
        command = reading("codex", read_at=95, attempt_at=95)
        self.assertEqual(self.ingest(1, command), (1, 0, False))
        token = dict(harness="codex", observed_at=90,
                     rate_limits={"primary": dict(window_minutes=300, used_percent=12)})
        self.assertEqual(self.ingest(2, token, kind="token.usage"), (1, 0, False))
        accounts = self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]
        self.assertEqual(accounts["command"], command)
        self.assertEqual(accounts["session"], reading("codex", "session", read_at=90, attempt_at=90,
            meters=[dict(group="codex", label="primary", window=300, used_percent=12)]))

    def test_newer_codex_observation_can_arrive_with_an_older_sequence(self):
        token = dict(harness="codex", observed_at=90,
                     rate_limits={"primary": dict(window_minutes=300, used_percent=12)})
        self.assertEqual(self.ingest(5, token, kind="token.usage"), (1, 0, False))
        previous = self.store.events_since(0, 10)[0]
        incoming = dict(previous, host_seq=3, data=dict(harness="codex", observed_at=95,
            rate_limits={"primary": dict(window_minutes=300, used_percent=88)}))
        header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1",
                      first_seq=1, last_seq=5, now=100)
        self.assertEqual(self.store.ingest("alpha", header,
            [json.dumps(incoming), json.dumps(previous)], 0, 100), (1, 0, False))
        current = self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]["session"]
        self.assertEqual(current["read_at"], 95)
        self.assertEqual(current["meters"][0]["used_percent"], 88)
        self.assertEqual([event["host_seq"] for event in self.store.events_since(0, 10)], [5, 3])

    def test_duplicate_token_event_cannot_change_latest_accounts(self):
        token = dict(harness="codex", observed_at=90,
                     rate_limits={"primary": dict(window_minutes=300, used_percent=12)})
        self.assertEqual(self.ingest(1, token, kind="token.usage"), (1, 0, False))
        duplicate = dict(harness="codex", observed_at=95,
                         rate_limits={"primary": dict(window_minutes=300, used_percent=88)})
        self.assertEqual(self.ingest(1, duplicate, kind="token.usage"), (0, 0, False))
        current = self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]["session"]
        self.assertEqual(current, reading("codex", "session", read_at=90, attempt_at=90,
            meters=[dict(group="codex", label="primary", window=300, used_percent=12)]))
        events = self.store.events_since(0, 10)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["data"], token)

    def test_token_without_codex_harness_never_populates_account_cache(self):
        for seq, harness in enumerate((None, "claude", "agy"), 1):
            token = dict(observed_at=90, rate_limits={"primary": dict(window_minutes=300, used_percent=12)})
            if harness is not None:
                token["harness"] = harness
            self.assertEqual(self.ingest(seq, token, kind="token.usage"), (1, 0, False))
        self.assertNotIn("accounts", self.store.snapshot(100, 3)["hosts"]["alpha"])

    def test_hub_revalidates_full_contract_and_never_token_usage_fallback(self):
        self.assertEqual(self.ingest(1, reading()), (1, 0, False))
        dirty = reading(account=dict(state="signed_in", email_masked="user@example.com", plan="private-marker"),
                        raw="private-marker", meters=[dict(meter(), raw="private-marker")])
        self.assertEqual(self.ingest(2, dirty), (1, 0, False))
        clean = self.store.events_since(0, 20)[-1]["data"]
        self.assertEqual(clean["account"], {"state": "signed_in"})
        self.assertEqual(clean["meters"], [meter()])
        self.assertNotIn("private-", json.dumps(self.store.events_since(0, 20)))
        for seq, bad in enumerate(({}, reading(meters=[meter(used_percent=101)]),
                                    reading(source="session"), reading(error="private-marker")), 3):
            self.assertEqual(self.ingest(seq, bad), (0, 1, False))

    def test_latest_per_machine_provider_source_survives_restart_prune_and_epoch(self):
        self.ingest(1, reading())
        self.ingest(2, reading(source="statusline", meters=[meter()]))
        self.ingest(3, reading("agy"))
        self.ingest(4, reading(read_at=101, attempt_at=101))
        self.ingest(1, reading(), host="beta")
        snapshot = self.store.snapshot(200, 3)
        self.assertEqual(len(snapshot["hosts"]["alpha"]["accounts"]), 2)
        self.assertEqual(len(snapshot["hosts"]["beta"]["accounts"]), 1)
        self.assertEqual(snapshot["hosts"]["alpha"]["accounts"]["claude"]["statusline"]["meters"], [meter()])
        self.assertEqual(snapshot["hosts"]["beta"]["accounts"]["claude"]["command"]["attempt_at"], 100)
        latest = snapshot["hosts"]["alpha"]["accounts"]["claude"]["command"]
        self.assertEqual(latest["attempt_at"], 101)
        self.store.prune(100 + 31 * 86400)
        reopened = self.module.Store(Path(self.temp.name) / "hub.sqlite")
        self.addCleanup(reopened.db.close)
        self.assertEqual(reopened.snapshot(200, 3)["hosts"]["alpha"]["accounts"], snapshot["hosts"]["alpha"]["accounts"])
        header = dict(v=1, host_id="alpha", epoch="b" * 32, boot_id="boot-2", first_seq=1, last_seq=0, now=200)
        self.store.ingest("alpha", header, [], 0, 200)
        self.assertEqual(self.store.snapshot(200, 3)["hosts"]["alpha"].get("accounts", {}), {})
        self.assertEqual(self.store.snapshot(200, 3)["hosts"]["beta"]["accounts"],
                         snapshot["hosts"]["beta"]["accounts"])

    def test_codex_limits_are_per_machine_session_source_unknown_account(self):
        token = dict(harness="codex", session_id="session-1", rate_limits={
            "primary": dict(used_percent=27, window_minutes=300, resets_at=2000000000),
            "secondary": dict(used_percent=51, window_minutes=10080, resets_at=2000001000)})
        self.ingest(1, token, kind="token.usage")
        self.ingest(1, dict(token, rate_limits={"primary": dict(used_percent=99, window_minutes=60)}),
                    host="beta", kind="token.usage")
        hosts = self.store.snapshot(100, 3)["hosts"]
        alpha = hosts["alpha"]["accounts"]["codex"]["session"]
        self.assertEqual(alpha["account"], {"state": "unknown"})
        self.assertEqual([m["window"] for m in alpha["meters"]], [300, 10080])
        self.assertEqual(alpha["source"], "session")
        self.assertEqual(hosts["beta"]["accounts"]["codex"]["session"]["meters"][0]["used_percent"], 99)
        # A later token-only event must not erase the last known limits.
        self.ingest(2, dict(harness="codex", total_tokens=42), kind="token.usage")
        self.assertEqual(self.store.snapshot(100, 3)["hosts"]["alpha"]["accounts"]["codex"]["session"], alpha)


@isolated_registry
class CommandLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.temp = Path(os.path.realpath(self.stack.enter_context(tempfile.TemporaryDirectory())))
        self.stack.enter_context(trusted_fixture_ancestors(self.temp))
        self.stack.enter_context(patch.dict(os.environ, {"HOME": str(self.temp), "PATH": str(self.temp)}))
        for name in ("claude", "agy"):
            command = self.temp / name
            command.write_text("#!/bin/sh\nprintf '{}'\n")
            command.chmod(0o700)
        self.module = load("account_reader")
        resolve = self.module.af.resolve_command
        # These tests whitelist the running Python solely as a synthetic child;
        # interpreter installation ownership is not an account lookup control.
        self.stack.enter_context(patch.object(self.module.af, "resolve_command",
            side_effect=lambda name: sys.executable if name == sys.executable else resolve(name)))

    def command(self, code):
        argv = (sys.executable, "-I", "-c", code)
        self.stack.enter_context(patch.object(self.module.af, "FIXED_COMMANDS", (argv,)))
        return argv

    def test_runner_pid_cache_evicts_oldest_at_4096(self):
        runner = self.module.CommandRunner(start_key=lambda pid: "250")
        runner.pids = {pid: "250" for pid in range(1, 4097)}
        process = Mock(pid=5000, returncode=0, stdout=io.BytesIO(b""))
        process.wait.return_value = 0
        with patch.object(subprocess, "Popen", return_value=process), \
                patch.object(self.module.af.selectors, "DefaultSelector") as selector:
            selector.return_value.__enter__.return_value.select.return_value = [True]
            self.assertEqual(runner(self.module.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp), (0, b""))
        self.assertEqual(len(runner.pids), 4096)
        self.assertNotIn(1, runner.pids)
        self.assertFalse(runner.ignored(1))
        self.assertTrue(runner.ignored(2))
        self.assertTrue(runner.ignored(5000))

    def test_closed_runner_does_not_spawn_another_command(self):
        runner = self.module.CommandRunner()
        runner.close()
        process = Mock(pid=321, returncode=0, stdout=io.BytesIO(b""))
        with patch.dict(os.environ, {"LAB_ROLE": "synthetic"}, clear=True), \
                patch.object(subprocess, "Popen", return_value=process) as spawn:
            self.assertEqual(runner(self.module.af.CLAUDE_ACCOUNT_ARGV, 2, self.temp), (None, b""))
        self.assertEqual(spawn.call_count, 0)

    def test_tracked_pid_with_missing_current_start_key_stays_ignored(self):
        runner = self.module.CommandRunner(start_key=lambda pid: None)
        runner.pids[321] = "old"
        with patch.object(self.module.af.os, "getpgid", side_effect=AssertionError("direct pid needs no group lookup")):
            self.assertTrue(runner.ignored(321))
        runner.start_key = lambda pid: "new"
        self.assertFalse(runner.ignored(321))

    def test_normal_completion_never_signals_reaped_group(self):
        argv = self.command("print('ok')")
        with patch.object(self.module.af.os, "killpg") as kill:
            self.assertEqual(self.module.CommandRunner()(argv, 2, self.temp), (0, b"ok\n"))
        kill.assert_not_called()

    def test_close_skips_reaped_entry_and_tolerates_zombie_eperm(self):
        runner = self.module.CommandRunner()
        reaped = Mock(pid=321, returncode=0)
        zombie = Mock(pid=322, returncode=None)
        live = Mock(pid=323, returncode=None)
        runner.active = {process.pid: process for process in (reaped, zombie, live)}
        with patch.object(self.module.af.os, "killpg", side_effect=[PermissionError(), None]) as kill:
            runner.close()
        self.assertEqual([call.args[0] for call in kill.call_args_list], [322, 323])

    def test_ignored_handles_hostile_ids_and_group_lookup_errors(self):
        runner = self.module.CommandRunner()
        with patch.object(self.module.af.os, "getpgid", side_effect=AssertionError("no active group")):
            for pid in (321, 2 ** 80, 0, -1, None, "321", True, []):
                self.assertFalse(runner.ignored(pid))
        runner.active[321] = Mock(pid=321, returncode=None)
        for error in (OverflowError(), PermissionError(), ProcessLookupError()):
            with patch.object(self.module.af.os, "getpgid", side_effect=error):
                self.assertFalse(runner.ignored(999))
        runner.pids[322] = "old"
        for error in (OverflowError(), PermissionError(), ProcessLookupError()):
            with patch.object(runner, "start_key", side_effect=error):
                self.assertFalse(runner.ignored(322))
        with patch.object(self.module.af.os, "getpgid", return_value=321):
            self.assertTrue(runner.ignored(999))

    def test_symlinked_entrypoints_find_real_siblings(self):
        links = self.temp / "links"
        links.mkdir()
        home = self.temp / "home"
        for name in ("statusline_observer", "collector", "account_reader", "hub_store"):
            link = links / (name + ".py")
            link.symlink_to(SCRIPTS / (name + ".py"))
            if name == "statusline_observer":
                args = [sys.executable, "-I", str(link), "claude"]
                raw = b'{"rate_limits":{"five_hour":{"used_percentage":12}}}'
            elif name == "collector":
                args, raw = [sys.executable, "-I", str(link), "read", "0"], b""
            else:
                code = "import importlib.util; s=importlib.util.spec_from_file_location('synthetic', %r); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)" % str(link)
                args, raw = [sys.executable, "-I", "-c", code], b""
            done = subprocess.run(args, input=raw, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env=dict(os.environ, LAB_COLLECTOR_HOME=str(home)), timeout=5)
            with self.subTest(name=name):
                self.assertEqual(done.returncode, 3 if name == "collector" else 0, done.stderr.decode())
                self.assertEqual(done.stderr, b"not initialized\n" if name == "collector" else b"")
        self.assertTrue((home / "inbox/accounts-claude.jsonl").is_file())

    def test_real_deadline_bounds_silent_and_closed_stdout_children(self):
        for code in ("import time; time.sleep(1.2)",
                     "import os,time; os.close(1); time.sleep(1.2)"):
            with self.subTest(code=code):
                argv = self.command(code)
                start = time.monotonic()
                result = self.module.CommandRunner()(argv, .15, self.temp)
                elapsed = time.monotonic() - start
                self.assertEqual(result, (None, b""))
                self.assertLess(elapsed, .9)

    def test_group_timeout_cap_and_shutdown_kill_helpers_and_exclude_them(self):
        for mode in ("timeout", "cap", "shutdown"):
            with self.subTest(mode=mode):
                marker = self.temp / (mode + ".json")
                code = ("import subprocess,sys,os,time,json; "
                        "p=subprocess.Popen([sys.executable,'-I','-c','import time; time.sleep(2)']); "
                        "f=open(sys.argv[1]+'.pending','w'); f.write(json.dumps([os.getpid(),p.pid])); f.close(); "
                        "os.replace(sys.argv[1]+'.pending',sys.argv[1]); "
                        + ("time.sleep(.15); sys.stdout.buffer.write(b'x'*20000); sys.stdout.flush(); "
                           if mode == "cap" else "") + "time.sleep(2)")
                argv = (sys.executable, "-I", "-c", code, str(marker))
                self.stack.enter_context(patch.object(self.module.af, "FIXED_COMMANDS", (argv,)))
                self.stack.enter_context(patch.object(self.module.af, "OUTPUT_CAP", 10000))
                runner = self.module.CommandRunner(start_key=lambda pid: str(pid))
                result = []
                worker = threading.Thread(target=lambda: result.append(runner(argv, .5, self.temp)))
                worker.start()
                self.addCleanup(worker.join, 3)
                limit = time.monotonic() + 1
                while not marker.exists() and time.monotonic() < limit:
                    time.sleep(.005)
                self.assertTrue(marker.exists())
                parent, helper = json.loads(marker.read_text())
                # Always reap our own synthetic group after a failing assertion.
                def cleanup(pid=parent):
                    try:
                        os.killpg(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                self.addCleanup(cleanup)
                self.assertEqual(os.getpgid(parent), parent)
                self.assertTrue(runner.ignored(helper))
                if mode == "shutdown":
                    runner.close()
                worker.join(1.2)
                self.assertFalse(worker.is_alive())
                # A killed helper can briefly remain a zombie before init reaps it.
                def helper_stopped():
                    statfile = Path("/proc") / str(helper) / "stat"
                    try:
                        if statfile.exists():
                            return statfile.read_text().split(")", 1)[1].split()[0] == "Z"
                        os.kill(helper, 0)
                    except ProcessLookupError:
                        return True
                    if sys.platform == "darwin":
                        status = subprocess.run(["/bin/ps", "-o", "stat=", "-p", str(helper)],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2)
                        return not status.stdout.strip() or status.stdout.strip().startswith(b"Z")
                    return False
                limit = time.monotonic() + .5
                while not helper_stopped() and time.monotonic() < limit:
                    time.sleep(.005)
                self.assertTrue(helper_stopped(), "helper survived group cleanup")
                if mode == "cap":
                    self.assertEqual(len(result[0][1]), 10001)
                else:
                    self.assertEqual(result[0][1], b"")

    def test_reader_close_cancels_inflight_command_and_joins(self):
        marker = self.temp / "started"
        argv = self.command("import pathlib,time; pathlib.Path('started').write_text('yes'); time.sleep(2)")
        reader = self.module.Reader(self.temp, enabled=True, jitter=lambda: 0)
        reader.jobs = (("claude_account", argv, 1800, self.module.af.parse_claude_account),)
        reader.cwd = self.temp
        stop = threading.Event()
        thread = reader.start(stop)
        self.addCleanup(thread.join, 3)
        self.addCleanup(stop.set)
        limit = time.monotonic() + 1
        marker = self.temp / "claude_account" / "started"
        while not marker.exists() and time.monotonic() < limit:
            time.sleep(.005)
        self.assertTrue(marker.exists())
        self.assertTrue(callable(getattr(reader, "close", None)), "reader has no shutdown lifecycle")
        start = time.monotonic()
        reader.close()
        self.assertFalse(thread.is_alive())
        self.assertLess(time.monotonic() - start, 1)

    def test_slow_start_key_never_holds_tracking_lock(self):
        entered, release = threading.Event(), threading.Event()
        def slow(pid):
            entered.set()
            release.wait(1)
            return "key"
        argv = self.command("pass")
        runner = self.module.CommandRunner(start_key=slow)
        worker = threading.Thread(target=lambda: runner(argv, 1, self.temp))
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(release.set)
        self.assertTrue(entered.wait(1))
        acquired = runner.lock.acquire(timeout=.05)
        if acquired:
            runner.lock.release()
        release.set()
        self.assertTrue(acquired, "slow start_key held shared lock")
