"""Tests for skill/scripts/accounts_feed.py (P4b, docs/p4b-accounts.md section 2).

Every command output here is synthetic (tests/fixtures/p4b). No real command
is ever executed: the feed gets a fake runner, and the production runner is
tested with subprocess.Popen monkeypatched.
"""
import json
import contextlib
import importlib.util
import io
import os
import subprocess
import sys
import tempfile
import unittest
from tests.registry_isolation import guard_registry, isolated_registry
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import accounts_feed as af

guard_registry(af)


FIX = Path(__file__).resolve().parent / "fixtures" / "p4b"


def fixture(name):
    return (FIX / name).read_bytes()


def usage_stream(report):
    return json.dumps({"type": "assistant", "message": {}, "usage_report": report}).encode()


@isolated_registry
class MaskEmailTests(unittest.TestCase):
    def test_contract_example(self):
        self.assertEqual(af.mask_email("user@example.com"), "u•••@e•••.com")

    def test_non_strings_and_bad_shapes_are_hidden(self):
        for value in (None, 42, ["user@example.com"], b"user@example.com", "",
                      "no-at-sign", "a@b@example.com", "@example.com", "user@", "user@.com"):
            with self.subTest(value=value):
                self.assertEqual(af.mask_email(value), "hidden")

    def test_never_contains_the_domain_or_local_part(self):
        masked = af.mask_email("someone.long@example.org")
        self.assertNotIn("someone", masked)
        self.assertNotIn("example", masked)
        self.assertTrue(masked.endswith(".org"))


@isolated_registry
class FixedCommandTests(unittest.TestCase):
    def test_argv_lists_are_exact(self):
        self.assertEqual(af.CLAUDE_ACCOUNT_ARGV, ("claude", "auth", "status", "--json"))
        self.assertEqual(af.CLAUDE_USAGE_ARGV, ("claude", "-p", "/usage", "--output-format",
                                                "stream-json", "--verbose", "--no-session-persistence"))
        self.assertEqual(af.AGY_USAGE_ARGV, ("agy", "usage", "--json"))

    def test_cadence_and_limits(self):
        self.assertEqual(af.USAGE_EVERY, 300)
        self.assertEqual(af.ACCOUNT_EVERY, 1800)
        self.assertEqual(af.REFRESH_FLOOR, 60)
        self.assertEqual(af.RUN_TIMEOUT, 30)
        self.assertEqual(af.OUTPUT_CAP, 1024 * 1024)


@isolated_registry
class ClaudeAccountParserTests(unittest.TestCase):
    def test_full_auth_shape_discards_private_fields_in_parser_and_route(self):
        raw = fixture("claude-auth-full.json")
        parsed = af.parse_claude_account(raw)
        self.assertEqual(parsed, af.parse_claude_account(fixture("claude-auth.json")))
        answers = dict(GOOD)
        answers[af.CLAUDE_ACCOUNT_ARGV] = (0, raw)
        feed, _, _ = make(answers=answers)
        feed.tick(T0)
        payload = body(feed)[0].decode()
        original = json.loads(raw)
        for key in ("orgId", "storedLoginOrganizationUuid", "projectsDirectory", "configDirectory",
                    "authMethod", "apiProvider"):
            for text in (json.dumps(parsed), payload):
                self.assertNotIn(key, text)
                self.assertNotIn(original[key], text)
        self.assertNotIn(original["email"], payload)
        self.assertNotIn(original["email"], json.dumps(parsed))

    def test_keeps_allow_listed_fields_masks_email_and_reduces_org(self):
        out = af.parse_claude_account(fixture("claude-auth.json"))
        self.assertEqual(out, {
            "status": "ok",
            "account": {"email": "u\u2022\u2022\u2022@e\u2022\u2022\u2022.com", "logged_in": True,
                        "plan": "plan-a", "plan_tier": "tier-1", "has_org": True,
                        "fingerprint": "03aec9942abea103"},
        })

    def test_org_name_is_only_a_boolean(self):
        for org, expected in (("Example Org Alpha", True), ("", False), (None, False)):
            raw = {"loggedIn": True, "email": "user@example.com", "orgName": org}
            if org is None:
                del raw["orgName"]
            with self.subTest(org=org):
                out = af.parse_claude_account(json.dumps(raw).encode())
                self.assertIs(out["account"]["has_org"], expected)
                self.assertNotIn("Example Org", json.dumps(out))

    def test_unknown_shapes_fail_closed_without_raw_text(self):
        for raw in (fixture("claude-auth-malformed.json"), fixture("claude-auth-garbage.txt"),
                    b"", b"[]", b'{"email": "user@example.com"}', b"\xff\xfe",
                    b'{"loggedIn": true, "subscriptionType": "user@example.com"}',
                    b'{"loggedIn": true, "planTier": "' + b"x" * 500 + b'"}'):
            with self.subTest(raw=raw[:40]):
                self.assertEqual(af.parse_claude_account(raw), {"status": "unsupported"})


@isolated_registry
class ClaudeUsageParserTests(unittest.TestCase):
    def test_takes_the_last_report_and_keeps_only_allow_listed_row_fields(self):
        out = af.parse_claude_usage(fixture("claude-usage.jsonl"))
        self.assertEqual(out["status"], "ok")
        self.assertEqual(out["meters"], [
            {"kind": "weekly_all", "group": "weekly", "label": None, "percent": 42, "resets_at": "2026-12-10T00:00:00+00:00",
             "severity": "normal", "is_active": True},
            {"kind": "weekly_scoped", "group": "weekly", "label": "Model-B", "percent": 81.5,
             "resets_at": "2026-12-10T00:00:00+00:00", "severity": "warning", "is_active": False},
            {"kind": "five_hour", "group": "session", "label": None, "percent": 7, "resets_at": "2026-12-06T15:00:00+00:00",
             "severity": "normal", "is_active": True},
        ])
        self.assertIs(out["has_extra_usage"], True)
        self.assertIs(out["plan_limits"], True)
        text = json.dumps(out)
        self.assertNotIn("dropped-field", text)
        self.assertNotIn("example.com", text)
        self.assertNotIn("12.5", text)

    def test_no_plan_limits_is_a_valid_report(self):
        for raw in (fixture("claude-usage-no-limits.jsonl"),
                    usage_stream({"rate_limits": {"limits": []}})):
            with self.subTest(raw=raw):
                out = af.parse_claude_usage(raw)
                self.assertEqual(out, {"status": "ok", "meters": [],
                                       "plan_limits": False, "has_extra_usage": False})

    def test_extra_usage_keeps_only_the_enabled_boolean(self):
        for extra, enabled in ((None, False), ({"is_enabled": False, "used_credits": 12.5}, False),
                               ({"is_enabled": True, "monthly_limit": 12.5}, True)):
            out = af.parse_claude_usage(usage_stream({"rate_limits": {"limits": [], "extra_usage": extra}}))
            self.assertIs(out["has_extra_usage"], enabled)
            self.assertNotIn("12.5", json.dumps(out))

    def test_only_the_last_assistant_report_counts(self):
        good = fixture("claude-usage.jsonl")
        self.assertEqual(af.parse_claude_usage(good + b'\n{"type":"assistant","message":{}}'),
                         {"status": "unsupported"})
        self.assertIs(af.parse_claude_usage(good + b'\n{"type":"result","usage_report":{}}')["plan_limits"], True)

    def test_unknown_shapes_fail_closed_without_raw_text(self):
        bad_row = {"kind": "weekly_all", "group": "g", "percent": 1, "resets_at": None,
                   "severity": "normal", "is_active": True}
        cases = [fixture("claude-usage-malformed.jsonl"), fixture("claude-usage-no-report.jsonl"),
                 b"", b"garbage user@example.com\n", usage_stream({"rate_limits": {"limits": "lots"}}),
                 usage_stream({"rate_limits": {"limits": [1]}}),
                 usage_stream({"rate_limits": None}), usage_stream({"rate_limits": {}}),
                 usage_stream({"rate_limits": {"limits": [], "extra_usage": {"is_enabled": "yes"}}}),
                 usage_stream({"rate_limits": {"limits": [], "extra_usage": []}})]
        for key, value in (("percent", float("nan")), ("percent", -1), ("percent", True),
                           ("is_active", "yes"), ("kind", None), ("severity", "user@example.com"),
                           ("resets_at", ["x"]), ("scope", "Model-B"),
                           ("scope", {"model": "Model-B"}),
                           ("scope", {"model": {"display_name": "user@example.com"}})):
            row = dict(bad_row)
            row[key] = value
            cases.append(usage_stream({"rate_limits": {"limits": [row]}}))
        for raw in cases:
            with self.subTest(raw=raw[:60]):
                self.assertEqual(af.parse_claude_usage(raw), {"status": "unsupported"})


@isolated_registry
class AgyUsageParserTests(unittest.TestCase):
    def test_converts_remaining_fraction_to_percent_used(self):
        out = af.parse_agy_usage(fixture("agy-usage.json"))
        self.assertEqual(out, {"status": "ok", "meters": [
            {"group": "Gemini Models", "kind": "weekly", "percent": 25.0, "resets_at": "2026-12-11T00:00:00Z"},
            {"group": "Gemini Models", "kind": "5h", "percent": 96.0, "resets_at": "2026-12-06T16:00:00Z"},
            {"group": "Claude and GPT models", "kind": "weekly", "percent": 50.0,
             "resets_at": "2026-12-11T00:00:00Z"},
            {"group": "Claude and GPT models", "kind": "5h", "percent": 0.0,
             "resets_at": "2026-12-06T17:00:00Z"},
        ]})

    def test_unknown_groups_and_windows_are_skipped(self):
        expected = af.parse_agy_usage(fixture("agy-usage.json"))
        self.assertEqual(expected["status"], "ok")
        for name in ("agy-usage-extra-group.json", "agy-usage-unknown-window.json"):
            with self.subTest(name=name):
                self.assertEqual(af.parse_agy_usage(fixture(name)), expected)

    def test_unknown_shapes_fail_closed_without_raw_text(self):
        cases = [fixture("agy-usage-malformed.json"), fixture("agy-usage-unknown-group.json"),
                 b"", b"{}", b'{"groups": []}', b"user@example.com"]
        def stream(groups):
            return json.dumps({"command": {"data": {"groups": groups}}}).encode()
        cases.extend(stream(groups) for groups in ([], [None],
            [{"name": "Gemini Models", "buckets": "bad"}],
            [{"name": "Gemini Models", "buckets": [None]}],
            [{"name": "Gemini Models", "buckets": [{"window": "daily"}]}]))
        for value in (None, "0.5", True, -0.1, 1.1, float("nan")):
            cases.append(stream([{"name": "Gemini Models", "buckets": [
                {"window": "weekly", "remaining_fraction": value, "reset_time": None}]}]))
        for raw in cases:
            with self.subTest(raw=raw[:60]):
                self.assertEqual(af.parse_agy_usage(raw), {"status": "unsupported"})


T0 = 1_796_558_000.0
GOOD = {
    af.CLAUDE_ACCOUNT_ARGV: (0, fixture("claude-auth.json")),
    af.CLAUDE_USAGE_ARGV: (0, fixture("claude-usage.jsonl")),
    af.AGY_USAGE_ARGV: (0, fixture("agy-usage.json")),
}


class FakeRunner:
    """Records every call; answers from a table keyed by argv tuple."""

    def __init__(self, answers=None):
        self.answers = dict(GOOD if answers is None else answers)
        self.calls = []
        self.cwd_calls = []

    def __call__(self, argv, timeout, cwd=None):
        self.calls.append((argv, timeout))
        self.cwd_calls.append(cwd)
        answer = self.answers[tuple(argv)]
        if isinstance(answer, BaseException):
            raise answer
        return answer

    def argvs(self):
        return [tuple(argv) for argv, _ in self.calls]


class FakeClock:
    def __init__(self, now=T0):
        self.now = now

    def __call__(self):
        return self.now


def make(enabled=True, answers=None):
    runner, clock = FakeRunner(answers), FakeClock()
    return af.Feed(runner, clock, enabled=enabled, cwd=Path('.tmp/lane-p/accounts')), runner, clock


def body(feed, query=""):
    raw, kind = feed.route("/accounts.json", query)
    return raw, kind, json.loads(raw.decode("utf-8"))


def provider(data, name):
    return [p for p in data["providers"] if p["provider"] == name][0]


@isolated_registry
class DisabledFeedTests(unittest.TestCase):
    def test_disabled_is_the_default(self):
        feed = af.Feed(FakeRunner(), FakeClock())
        self.assertFalse(feed.enabled)

    def test_disabled_feed_never_calls_the_runner(self):
        feed, runner, clock = make(enabled=False)
        feed.tick(T0)
        feed.tick(T0 + 10_000)
        self.assertFalse(feed.request_refresh(T0 + 20_000))
        raw, kind, data = body(feed, "refresh=1")
        feed.step(T0 + 30_000)
        self.assertEqual(runner.calls, [])
        self.assertFalse(feed.refresh_wanted)
        self.assertEqual(data, {"enabled": False, "providers": []})
        self.assertEqual(kind, "application/json")


@isolated_registry
class CommandAndCadenceTests(unittest.TestCase):
    def test_every_command_uses_the_same_supplied_working_folder(self):
        with tempfile.TemporaryDirectory() as folder:
            cwd = Path(folder) / "accounts"
            runner = FakeRunner()
            feed = af.Feed(runner, FakeClock(), enabled=True, cwd=cwd)
            feed.tick(T0)
            feed.tick(T0 + af.USAGE_EVERY)
            feed.request_refresh(T0 + af.USAGE_EVERY + 1)
            feed.step(T0 + af.USAGE_EVERY + 1)
            self.assertEqual(runner.cwd_calls, [cwd] * 8)
            self.assertTrue(all(tuple(argv) in GOOD for argv, _ in runner.calls))

    def test_first_tick_runs_the_three_fixed_argv_lists_with_the_timeout(self):
        feed, runner, _ = make()
        feed.tick(T0)
        self.assertEqual(runner.calls, [
            (["claude", "auth", "status", "--json"], 30),
            (["claude", "-p", "/usage", "--output-format", "stream-json", "--verbose", "--no-session-persistence"], 30),
            (["agy", "usage", "--json"], 30),
        ])
        for argv, _ in runner.calls:
            self.assertIs(type(argv), list)

    def test_runner_gets_a_fresh_list_each_time(self):
        feed, runner, _ = make()
        feed.tick(T0)
        runner.calls[0][0].append("--evil")
        feed.tick(T0 + af.ACCOUNT_EVERY)
        self.assertEqual(runner.calls[3][0], ["claude", "auth", "status", "--json"])

    def test_usage_every_five_minutes_account_every_thirty(self):
        feed, runner, _ = make()
        feed.tick(T0)
        runner.calls.clear()
        feed.tick(T0 + 299)
        self.assertEqual(runner.calls, [])
        feed.tick(T0 + 300)
        self.assertEqual(runner.argvs(), [af.CLAUDE_USAGE_ARGV, af.AGY_USAGE_ARGV])
        runner.calls.clear()
        for minute in range(10, 30, 5):
            feed.tick(T0 + minute * 60)
        self.assertNotIn(af.CLAUDE_ACCOUNT_ARGV, runner.argvs())
        self.assertEqual(len(runner.calls), 8)
        runner.calls.clear()
        feed.tick(T0 + 1800)
        self.assertEqual(runner.argvs(), [af.CLAUDE_ACCOUNT_ARGV, af.CLAUDE_USAGE_ARGV, af.AGY_USAGE_ARGV])

    def test_failures_do_not_make_the_cadence_faster(self):
        answers = {argv: (1, b"") for argv in GOOD}
        feed, runner, _ = make(answers=answers)
        feed.tick(T0)
        feed.tick(T0 + 60)
        feed.tick(T0 + 299)
        self.assertEqual(len(runner.calls), 3)


@isolated_registry
class ForcedRefreshTests(unittest.TestCase):
    """R8: ?refresh=1 only asks; the feed's own thread runs the commands (step)."""

    def test_step_runs_a_requested_refresh_of_usage_and_account(self):
        feed, runner, _ = make()
        feed.tick(T0)
        runner.calls.clear()
        self.assertTrue(feed.request_refresh(T0 + 5))
        self.assertEqual(runner.calls, [])  # asking runs nothing
        feed.step(T0 + 5)
        self.assertEqual(sorted(runner.argvs()), sorted(GOOD))
        self.assertFalse(feed.refresh_wanted)
        runner.calls.clear()
        feed.step(T0 + 6)  # the request is used once; nothing else is due
        self.assertEqual(runner.calls, [])

    def test_refresh_floor_is_sixty_seconds(self):
        feed, runner, _ = make()
        self.assertTrue(feed.request_refresh(T0))
        feed.step(T0)
        self.assertFalse(feed.request_refresh(T0 + 59.9))
        feed.step(T0 + 59.9)
        self.assertEqual(len(runner.calls), 3)
        self.assertTrue(feed.request_refresh(T0 + 60))
        feed.step(T0 + 60)
        self.assertEqual(len(runner.calls), 6)

    def test_step_without_a_request_is_a_tick(self):
        feed, runner, _ = make()
        feed.step(T0)
        self.assertEqual(len(runner.calls), 3)
        feed.step(T0 + 299)
        self.assertEqual(len(runner.calls), 3)
        feed.step(T0 + 300)
        self.assertEqual(len(runner.calls), 5)

    def test_route_refresh_never_runs_a_command_and_returns_the_cached_body(self):
        feed, runner, clock = make()
        feed.tick(T0)
        runner.calls.clear()
        clock.now = T0 + 10
        before = feed.route("/accounts.json", "")
        after = feed.route("/accounts.json", "k=abc&refresh=1")
        self.assertEqual(runner.calls, [])
        self.assertEqual(after, before)
        self.assertTrue(feed.refresh_wanted)

    def test_route_refresh_uses_the_clock_and_the_floor(self):
        feed, runner, clock = make()
        body(feed, "k=abc&refresh=1")
        self.assertEqual(feed.last_forced, T0)
        feed.step(clock.now)
        clock.now += 30
        body(feed, "refresh=1&k=abc")
        self.assertFalse(feed.refresh_wanted)
        self.assertEqual(feed.last_forced, T0)
        clock.now += 30
        body(feed, "refresh=1")
        self.assertTrue(feed.refresh_wanted)
        self.assertEqual(feed.last_forced, T0 + 60)
        self.assertEqual(len(runner.calls), 3)  # only the step after the first request ran anything

    def test_plain_route_runs_nothing(self):
        feed, runner, _ = make()
        body(feed)
        body(feed, "k=abc&refresh=0")
        self.assertEqual(runner.calls, [])
        self.assertFalse(feed.refresh_wanted)


class FakeThread:
    made = []

    def __init__(self, target=None, args=(), name=None, daemon=None):
        self.target, self.args, self.name, self.daemon = target, args, name, daemon
        self.started = False
        FakeThread.made.append(self)

    def start(self):
        self.started = True


class FakeWake:
    """Stands in for the feed's wake Event: records each wait and stops the loop after `rounds`."""

    def __init__(self, stop, rounds, between=None):
        self.stop, self.rounds, self.between = stop, rounds, between
        self.timeouts = []

    def wait(self, timeout=None):
        self.timeouts.append(timeout)
        if self.between:
            self.between(len(self.timeouts))
        if len(self.timeouts) >= self.rounds:
            self.stop.set()
        return False

    def set(self):
        pass

    def clear(self):
        pass


@isolated_registry
class BackgroundThreadTests(unittest.TestCase):
    """R8: tick and refresh run on the feed's own daemon thread, every TICK_EVERY seconds."""

    def setUp(self):
        FakeThread.made = []

    def test_tick_every_is_thirty_seconds(self):
        self.assertEqual(af.TICK_EVERY, 30)

    def test_start_makes_one_daemon_thread_running_run(self):
        import threading
        feed, runner, _ = make()
        stop = threading.Event()
        t = feed.start(stop, thread_factory=FakeThread)
        self.assertIs(t, FakeThread.made[0])
        self.assertTrue(t.started)
        self.assertTrue(t.daemon)
        self.assertEqual(t.target, feed.run)
        self.assertEqual(t.args, (stop,))
        self.assertEqual(runner.calls, [])  # nothing runs on the caller's thread

    def test_disabled_feed_starts_no_thread(self):
        import threading
        feed, runner, _ = make(enabled=False)
        self.assertIsNone(feed.start(threading.Event(), thread_factory=FakeThread))
        self.assertEqual(FakeThread.made, [])

    def test_run_steps_then_waits_thirty_seconds_until_stopped(self):
        import threading
        feed, runner, clock = make()
        stop = threading.Event()

        def advance(n):
            clock.now += af.USAGE_EVERY

        feed._wake = FakeWake(stop, rounds=3, between=advance)
        feed.run(stop)
        self.assertEqual(feed._wake.timeouts, [af.TICK_EVERY] * 3)
        # T0: all three; +300: usage twice; +600: usage twice. Then stopped.
        self.assertEqual(len(runner.calls), 7)

    def test_run_returns_at_once_when_already_stopped(self):
        import threading
        feed, runner, _ = make()
        stop = threading.Event()
        stop.set()
        feed.run(stop)
        self.assertEqual(runner.calls, [])

    def test_run_survives_an_exception_in_a_step(self):
        import threading
        feed, runner, clock = make()
        stop = threading.Event()
        calls = []

        def boom(now):
            calls.append(now)
            if len(calls) == 1:
                raise RuntimeError("synthetic")
            return []

        feed.step = boom
        feed._wake = FakeWake(stop, rounds=2)
        feed.run(stop)
        self.assertEqual(len(calls), 2)

    def test_route_refresh_wakes_the_real_thread_which_runs_the_commands(self):
        import threading
        feed, runner, clock = make()
        ran = threading.Event()
        inner = FakeRunner()

        def runner_with_signal(argv, timeout, cwd=None):
            out = inner(argv, timeout, cwd=cwd)
            if len(inner.calls) == 6:
                ran.set()
            return out

        feed.runner = runner_with_signal
        stop = threading.Event()
        t = feed.start(stop)
        try:
            deadline = 0
            while len(inner.calls) < 3 and deadline < 100:  # the first tick, at most 1 s
                threading.Event().wait(0.01)
                deadline += 1
            self.assertEqual(len(inner.calls), 3)
            raw, kind = feed.route("/accounts.json", "refresh=1")  # returns before any command runs
            self.assertEqual(kind, "application/json")
            self.assertTrue(ran.wait(1.0), "the feed thread did not run the requested refresh")
            self.assertEqual(sorted(tuple(a) for a, _ in inner.calls[3:]), sorted(GOOD))
        finally:
            stop.set()
            feed._wake.set()
            t.join(1.0)
        self.assertFalse(t.is_alive())
        self.assertTrue(t.daemon)


def wiring_snippet():
    """The python block in docs/p4b-accounts.md section 5 that goes into live.py's do_GET."""
    doc = (Path(__file__).resolve().parents[1] / "docs" / "p4b-accounts.md").read_text(encoding="utf-8")
    part = doc[doc.index("## 5. Wiring"):]
    code = part[part.index("```python\n") + len("```python\n"):]
    return code[:code.index("```")]


def fake_handler_class(snippet):
    """A minimal handler shaped like live.py's do_GET: key check, the snippet, then
    `body = kind = None` and the route chain, which would 404 /accounts.json."""
    import textwrap
    src = (
        "def do_GET(self):\n"
        "    path, _, query = self.path.partition('?')\n"
        "    if 'k=key' not in query.split('&'):\n"
        "        self.send_error(404)\n"
        "        return\n"
        + textwrap.indent(textwrap.dedent(snippet), "    ")
        + "    body = kind = None\n"
        "    if path == '/live.json':\n"
        "        body, kind = b'{}', 'application/json'\n"
        "    if body is None:\n"
        "        self.send_error(404)\n"
        "        return\n"
        "    self.send_response(200)\n"
        "    self.send_header('Content-Type', kind)\n"
        "    self.end_headers()\n"
        "    self.wfile.write(body)\n"
    )
    return src


@isolated_registry
class WiringTests(unittest.TestCase):
    """R4: the documented live.py snippet sends /accounts.json and returns before `body = kind = None`."""

    def handle(self, feed, path):
        import io
        from http.server import BaseHTTPRequestHandler
        namespace = {"ACCOUNTS": feed}
        exec(compile(fake_handler_class(wiring_snippet()), "<wiring>", "exec"), namespace)

        class Fake(BaseHTTPRequestHandler):
            do_GET = namespace["do_GET"]

            def __init__(self, raw_path):  # no socket: just what send_response needs
                self.path, self.command, self.request_version = raw_path, "GET", "HTTP/1.1"
                self.requestline = "GET " + raw_path + " HTTP/1.1"
                self.client_address = ("127.0.0.1", 0)
                self.wfile = io.BytesIO()

            def log_message(self, *args):
                pass

        h = Fake(path)
        h.do_GET()
        return h.wfile.getvalue()

    def split(self, raw):
        head, _, payload = raw.partition(b"\r\n\r\n")
        lines = head.decode("latin-1").split("\r\n")
        headers = dict(line.split(": ", 1) for line in lines[1:])
        return lines[0], headers, payload

    def test_snippet_sends_the_feed_body_and_returns(self):
        feed, runner, _ = make(enabled=False)
        status, headers, payload = self.split(self.handle(feed, "/accounts.json?k=key"))
        self.assertEqual(status.split(" ")[1], "200")
        self.assertEqual(json.loads(payload.decode()), {"enabled": False, "providers": []})
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertEqual(headers["Content-Length"], str(len(payload)))
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["Referrer-Policy"], "no-referrer")
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
        # Exactly one response: nothing after it (no 404 from the code below the snippet).
        self.assertEqual(raw_count(self.handle(feed, "/accounts.json?k=key"), b"HTTP/1."), 1)

    def test_refresh_through_the_handler_only_requests(self):
        feed, runner, _ = make()
        status, _, payload = self.split(self.handle(feed, "/accounts.json?k=key&refresh=1"))
        self.assertEqual(status.split(" ")[1], "200")
        self.assertEqual(runner.calls, [])
        self.assertTrue(feed.refresh_wanted)
        self.assertTrue(json.loads(payload.decode())["enabled"])

    def test_other_paths_fall_through_to_the_existing_routes(self):
        feed, _, _ = make()
        status, _, payload = self.split(self.handle(feed, "/live.json?k=key"))
        self.assertEqual((status.split(" ")[1], payload), ("200", b"{}"))
        status, _, _ = self.split(self.handle(feed, "/nope?k=key"))
        self.assertEqual(status.split(" ")[1], "404")

    def test_the_key_check_still_comes_first(self):
        feed, runner, _ = make()
        status, _, _ = self.split(self.handle(feed, "/accounts.json?refresh=1"))
        self.assertEqual(status.split(" ")[1], "404")
        self.assertFalse(feed.refresh_wanted)

    def test_send_returns_false_and_writes_nothing_for_other_paths(self):
        feed, _, _ = make()

        class Nothing:
            def __getattr__(self, name):
                raise AssertionError("touched " + name)

        self.assertFalse(feed.send(Nothing(), "/live.json", ""))


def raw_count(raw, needle):
    return raw.count(needle)


@isolated_registry
class RouteTests(unittest.TestCase):
    def test_other_paths_are_none(self):
        feed, _, _ = make()
        for path in ("/", "/live.json", "/accounts.json/", "/accounts", "/ACCOUNTS.JSON"):
            with self.subTest(path=path):
                self.assertIsNone(feed.route(path, ""))

    def test_pending_before_any_reading(self):
        feed, _, _ = make()
        _, _, data = body(feed)
        self.assertEqual(data["enabled"], True)
        self.assertEqual([p["provider"] for p in data["providers"]], ["claude", "agy"])
        for item in data["providers"]:
            self.assertEqual(item["status"], "pending")
            self.assertIsNone(item["as_of"])
            self.assertEqual(item["meters"], [])

    def test_enabled_body_shape(self):
        feed, _, _ = make()
        feed.tick(T0)
        _, kind, data = body(feed)
        self.assertEqual(kind, "application/json")
        claude, agy = provider(data, "claude"), provider(data, "agy")
        self.assertEqual(claude["status"], "ok")
        self.assertEqual(claude["as_of"], T0)
        self.assertEqual(claude["account"]["email"], "u\u2022\u2022\u2022@e\u2022\u2022\u2022.com")
        self.assertIs(claude["account"]["has_org"], True)
        self.assertEqual(claude["account"]["plan"], "plan-a")
        self.assertEqual([m["percent"] for m in claude["meters"]], [42, 81.5, 7])
        self.assertIs(claude["has_extra_usage"], True)
        self.assertIs(claude["plan_limits"], True)
        self.assertEqual(agy["status"], "ok")
        self.assertEqual(agy["account"], {})
        self.assertEqual(agy["as_of"], T0)
        self.assertEqual(len(agy["meters"]), 4)

    def test_no_plan_limits_replaces_a_previous_meter_reading(self):
        feed, runner, _ = make()
        feed.tick(T0)
        runner.answers[af.CLAUDE_USAGE_ARGV] = (0, fixture("claude-usage-no-limits.jsonl"))
        feed.tick(T0 + af.USAGE_EVERY)
        claude = provider(body(feed)[2], "claude")
        self.assertEqual(claude["status"], "ok")
        self.assertIs(claude["plan_limits"], False)
        self.assertEqual(claude["meters"], [])
        self.assertIs(claude["has_extra_usage"], False)
        self.assertEqual(claude["as_of"], T0 + af.USAGE_EVERY)

    def test_raw_email_and_org_never_reach_the_body(self):
        cases = {
            "good": GOOD,
            "unsupported": {
                af.CLAUDE_ACCOUNT_ARGV: (0, fixture("claude-auth-garbage.txt")),
                af.CLAUDE_USAGE_ARGV: (0, fixture("claude-usage-malformed.jsonl")),
                af.AGY_USAGE_ARGV: (0, fixture("agy-usage-malformed.json")),
            },
            "error": {argv: (2, b"error for user@example.com at Example Org Alpha") for argv in GOOD},
        }
        for label, answers in cases.items():
            with self.subTest(case=label):
                feed, _, _ = make(answers=answers)
                feed.tick(T0)
                raw, _, _ = body(feed)
                masked = "u\u2022\u2022\u2022@e\u2022\u2022\u2022.com"
                text = raw.decode("utf-8")
                self.assertNotIn("@example.com", text.replace(json.dumps(masked)[1:-1], ""))
                self.assertNotIn(b"@example.com", raw)
                self.assertNotIn(b"example.com", raw)
                self.assertNotIn(b"user", raw)
                self.assertNotIn(b"Example Org", raw)
                self.assertNotIn(b"Alpha", raw)
                for needle in (b"error for", b"not json", b"forty-two", b"12.5"):
                    self.assertNotIn(needle, raw)

    def test_unsupported_shapes_give_status_unsupported(self):
        answers = dict(GOOD)
        answers[af.AGY_USAGE_ARGV] = (0, fixture("agy-usage-unknown-group.json"))
        answers[af.CLAUDE_USAGE_ARGV] = (0, fixture("claude-usage-no-report.jsonl"))
        feed, _, _ = make(answers=answers)
        feed.tick(T0)
        _, _, data = body(feed)
        self.assertEqual(provider(data, "agy")["status"], "unsupported")
        self.assertEqual(provider(data, "agy")["meters"], [])
        self.assertEqual(provider(data, "claude")["status"], "unsupported")


@isolated_registry
class ErrorKeepsPreviousReadingTests(unittest.TestCase):
    def check_failure(self, failure, reason):
        feed, runner, _ = make()
        feed.tick(T0)
        for argv in GOOD:
            runner.answers[argv] = failure
        feed.tick(T0 + af.ACCOUNT_EVERY)
        _, _, data = body(feed)
        for name, count in (("claude", 3), ("agy", 4)):
            item = provider(data, name)
            self.assertEqual(item["status"], "error")
            self.assertEqual(item["error"], reason)
            self.assertEqual(item["as_of"], T0)
            self.assertEqual(len(item["meters"]), count)
        self.assertEqual(provider(data, "claude")["account"]["plan"], "plan-a")
        self.assertEqual(provider(data, "claude")["account_as_of"], T0)
        for argv in GOOD:
            runner.answers[argv] = GOOD[argv]
        feed.tick(T0 + 2 * af.ACCOUNT_EVERY)
        _, _, data = body(feed)
        self.assertEqual(provider(data, "claude")["status"], "ok")
        self.assertNotIn("error", provider(data, "claude"))
        self.assertEqual(provider(data, "agy")["as_of"], T0 + 2 * af.ACCOUNT_EVERY)

    def test_timeout(self):
        self.check_failure((None, b""), "timeout")

    def test_non_zero_exit(self):
        self.check_failure((1, fixture("agy-usage.json")), "exit")

    def test_runner_exception(self):
        self.check_failure(subprocess.TimeoutExpired(["agy"], 30), "runner")
        self.check_failure(OSError("no such file"), "runner")

    def test_output_over_the_cap(self):
        self.check_failure((0, b" " * (af.OUTPUT_CAP + 1)), "too_large")

    def test_output_at_the_cap_is_parsed(self):
        answers = dict(GOOD)
        good = fixture("agy-usage.json")
        answers[af.AGY_USAGE_ARGV] = (0, good + b" " * (af.OUTPUT_CAP - len(good)))
        feed, _, _ = make(answers=answers)
        feed.tick(T0)
        _, _, data = body(feed)
        self.assertEqual(provider(data, "agy")["status"], "ok")

    def test_error_before_any_good_reading(self):
        feed, _, _ = make(answers={argv: (None, b"") for argv in GOOD})
        feed.tick(T0)
        _, _, data = body(feed)
        claude = provider(data, "claude")
        self.assertEqual(claude["status"], "error")
        self.assertIsNone(claude["as_of"])
        self.assertEqual(claude["meters"], [])
        self.assertEqual(claude["account"], {})


@isolated_registry
class SubprocessRunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        from tests.test_account_info import trusted_fixture_ancestors
        ancestors = trusted_fixture_ancestors(Path(self.temp.name))
        ancestors.start()
        self.addCleanup(ancestors.stop)
        self.cwd = Path(self.temp.name) / "accounts"
        self.fake_bin = Path(self.temp.name) / "bin"
        self.fake_bin.mkdir(mode=0o700)
        for name in ("claude", "agy"):
            command = self.fake_bin / name
            command.write_text("#!/bin/sh\nprintf '{}'\n")
            command.chmod(0o700)
        environment = mock.patch.dict(os.environ, {"HOME": self.temp.name, "PATH": str(self.fake_bin)})
        environment.start()
        self.addCleanup(environment.stop)
        identity = mock.patch.object(af, "_local_start_key", return_value="fixture-start")
        identity.start()
        self.addCleanup(identity.stop)
        self.seen = []
        self.result = subprocess.CompletedProcess([], 0, stdout=b"{}")

        def fake_spawn(*args, **kwargs):
            self.seen.append((args, kwargs))
            if isinstance(self.result, BaseException):
                raise self.result
            process = mock.Mock(pid=4321, returncode=None)
            process.stdout = io.BufferedReader(io.BytesIO(self.result.stdout))
            def waited(timeout):
                process.returncode = self.result.returncode
                return process.returncode
            process.wait.side_effect = waited
            return process
        spawn = mock.patch.object(af.subprocess, "Popen", side_effect=fake_spawn)
        spawn.start()
        self.addCleanup(spawn.stop)
        kill = mock.patch.object(af.os, "killpg")
        kill.start()
        self.addCleanup(kill.stop)
        ready = mock.MagicMock()
        ready.__enter__.return_value = ready
        ready.select.return_value = [True]
        selector = mock.patch.object(af.selectors, "DefaultSelector", return_value=ready)
        selector.start()
        self.addCleanup(selector.stop)

    def test_fake_pid_never_uses_the_platform_identity_reader(self):
        with mock.patch.object(af.sys, "platform", "darwin"), \
             mock.patch.object(subprocess, "run", side_effect=AssertionError("fake pid reached ps")):
            self.assertEqual(af.subprocess_runner(af.AGY_USAGE_ARGV, 30, cwd=self.cwd), (0, b"{}"))

    def test_no_shell_stdin_devnull_stderr_devnull_timeout(self):
        self.assertEqual(af.subprocess_runner(list(af.AGY_USAGE_ARGV), 30, cwd=self.cwd), (0, b"{}"))
        (args, kwargs), = self.seen
        self.assertEqual(args, ([str(Path("/bin/sh").resolve()), str(self.fake_bin / "agy"), "usage", "--json"],))
        self.assertEqual(kwargs["executable"], str(Path("/bin/sh").resolve()))
        self.assertFalse(kwargs.get("shell", False))
        self.assertIs(kwargs["stdin"], subprocess.DEVNULL)
        self.assertIs(kwargs["stderr"], subprocess.DEVNULL)
        self.assertIs(kwargs["stdout"], subprocess.PIPE)
        self.assertTrue(kwargs["start_new_session"])
        self.assertEqual(kwargs["env"]["LAB_ROLE"], "account-reader")
        self.assertFalse(kwargs.get("check", False))
        self.assertEqual(kwargs["cwd"], self.cwd)
        self.assertEqual(self.cwd.stat().st_mode & 0o777, 0o700)

    def test_runner_reuses_the_fixed_folder(self):
        for argv in af.FIXED_COMMANDS:
            self.assertEqual(af.subprocess_runner(argv, 30, cwd=self.cwd), (0, b"{}"))
        self.assertEqual([kwargs["cwd"] for _, kwargs in self.seen], [self.cwd] * 3)
        self.assertEqual(list(self.cwd.iterdir()), [])

    def test_cannot_create_working_folder_fails_without_a_command(self):
        self.cwd.write_text("not a directory", encoding="utf-8")
        self.assertEqual(af.subprocess_runner(af.AGY_USAGE_ARGV, 30, cwd=self.cwd), (127, b""))
        self.assertEqual(self.seen, [])

    def test_refuses_any_argv_but_the_three_fixed_commands(self):
        for argv in (["agy", "usage"], "agy usage --json", ["sh", "-c", "agy usage --json"],
                     ["claude", "auth", "logout"], list(af.AGY_USAGE_ARGV) + ["--x"]):
            with self.subTest(argv=argv):
                with self.assertRaises(ValueError):
                    af.subprocess_runner(argv, 30, cwd=self.cwd)
        self.assertEqual(self.seen, [])

    def test_timeout_gives_none(self):
        self.result = subprocess.TimeoutExpired(["agy"], 30, output=b"partial user@example.com")
        self.assertEqual(af.subprocess_runner(list(af.AGY_USAGE_ARGV), 30, cwd=self.cwd), (None, b""))

    def test_missing_command_gives_127(self):
        self.result = FileNotFoundError("agy")
        self.assertEqual(af.subprocess_runner(list(af.AGY_USAGE_ARGV), 30, cwd=self.cwd), (127, b""))

    def test_output_is_truncated_just_past_the_cap(self):
        self.result = subprocess.CompletedProcess([], 0, stdout=b"x" * (af.OUTPUT_CAP + 500))
        code, out = af.subprocess_runner(list(af.AGY_USAGE_ARGV), 30, cwd=self.cwd)
        self.assertEqual((code, len(out)), (0, af.OUTPUT_CAP + 1))

    def test_feed_rejects_a_truncated_production_output(self):
        self.result = subprocess.CompletedProcess([], 0, stdout=b" " * (af.OUTPUT_CAP + 500))
        feed = af.Feed(af.subprocess_runner, FakeClock(), enabled=True, cwd=self.cwd)
        feed.tick(T0)
        _, _, data = body(feed)
        self.assertEqual(provider(data, "agy")["error"], "too_large")
        self.assertEqual(len(self.seen), 3)


@isolated_registry
class LiveAccountsStartupTests(unittest.TestCase):
    def fresh_live(self):
        script = FIX.parents[2] / "skill" / "scripts" / "live.py"
        spec = importlib.util.spec_from_file_location("live_accounts_test", script)
        module = importlib.util.module_from_spec(spec)
        with mock.patch("subprocess.run", side_effect=AssertionError("command at import")), \
             mock.patch("subprocess.Popen", side_effect=AssertionError("command at import")), \
             mock.patch("threading.Thread.start", side_effect=AssertionError("thread at import")):
            spec.loader.exec_module(module)
        self.assertFalse(module.ACCOUNTS.enabled)
        self.assertEqual(module.ACCOUNTS.body(), {"enabled": False, "providers": []})
        return module

    def test_import_never_starts_commands_or_threads(self):
        self.fresh_live()

    def test_main_enables_the_feed_with_fixed_cwd_and_its_own_worker(self):
        for interrupted in (False, True):
            with self.subTest(interrupted=interrupted), tempfile.TemporaryDirectory() as folder:
                module = self.fresh_live()
                runner = FakeRunner()
                server = mock.Mock()
                cwd = Path(folder).resolve() / ".state" / "accounts"

                def serve():
                    feed = module.ACCOUNTS
                    self.assertTrue(feed.enabled)
                    self.assertEqual(feed.cwd, cwd)
                    start.assert_called_once()
                    self.assertIs(start.call_args.args[0], feed)
                    self.assertEqual(runner.calls, [])
                    # Simulate a worker step; handlers themselves must use only the cache.
                    feed.step(T0)
                    self.assertEqual(runner.argvs(), list(af.FIXED_COMMANDS))
                    self.assertEqual(runner.cwd_calls, [cwd] * 3)
                    module.STATE["hosts"] = {"alpha"}
                    module.STATE["key"] = "invented-key"
                    for key, expected in ((None, 404), ("invented-key", 200)):
                        handler = module.Handler.__new__(module.Handler)
                        handler.path = "/accounts.json?refresh=1" + ("&k=" + key if key else "")
                        handler.headers = {"Host": "alpha"}
                        handler.client_address = ("alpha", 0)
                        handler.wfile = io.BytesIO()
                        handler.send_response = mock.Mock()
                        handler.send_error = mock.Mock()
                        handler.send_header = mock.Mock()
                        handler.end_headers = mock.Mock()
                        handler.do_GET()
                        if expected == 404:
                            handler.send_error.assert_called_once_with(404)
                            self.assertFalse(feed.refresh_wanted)
                        else:
                            handler.send_response.assert_called_once_with(200)
                            payload = json.loads(handler.wfile.getvalue())
                            self.assertTrue(payload["enabled"])
                            self.assertEqual(provider(payload, "claude")["status"], "ok")
                            self.assertTrue(feed.refresh_wanted)
                    self.assertEqual(len(runner.calls), 3)
                    if interrupted:
                        raise KeyboardInterrupt()

                server.serve_forever.side_effect = serve
                with mock.patch.object(module.sys, "argv", ["live.py", folder]), \
                     mock.patch.object(module, "initialize_hub"), \
                     mock.patch.object(module, "refresh"), \
                     mock.patch.object(module.threading, "Thread", FakeThread), \
                     mock.patch.object(module, "QuietServer", return_value=server), \
                     mock.patch.object(af, "subprocess_runner", runner), \
                     mock.patch.object(af.Feed, "start", autospec=True) as start, \
                     mock.patch("subprocess.run", side_effect=AssertionError("real command")), \
                     mock.patch("subprocess.Popen", side_effect=AssertionError("real command")), \
                     contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(module.main(), 0)
                    self.assertTrue(start.call_args.args[1].is_set())
                    self.assertTrue(module.ACCOUNTS._wake.is_set())


# Fix round (review finding 1): a deeply nested output, well under the cap,
# makes json raise RecursionError; parsers must still fail closed and the feed
# must never wedge a job as running.
DEEP = b"[" * 200000 + b"]" * 200000
PARSERS = ("parse_claude_account", "parse_claude_usage", "parse_agy_usage")


@isolated_registry
class DeepNestingFailsClosedTests(unittest.TestCase):
    def test_each_parser_returns_unsupported_on_deep_nesting(self):
        self.assertLess(len(DEEP), af.OUTPUT_CAP)
        for name in PARSERS:
            with self.subTest(parser=name):
                self.assertEqual(getattr(af, name)(DEEP), {"status": "unsupported"})

    def test_feed_survives_deep_output_and_runs_again_when_due(self):
        feed, runner, clock = make(answers={argv: (0, DEEP) for argv in GOOD})
        feed.tick(T0)
        _, _, data = body(feed)
        for name in ("claude", "agy"):
            self.assertEqual(provider(data, name)["status"], "unsupported")
        self.assertFalse(any(job.running for job in feed.jobs.values()))
        before = len(runner.calls)
        feed.tick(T0 + af.ACCOUNT_EVERY)
        self.assertEqual(len(runner.calls) - before, 3)


@isolated_registry
class ParseCrashDoesNotWedgeTests(unittest.TestCase):
    """Defence in depth: even a parse that raises must not leave running=True."""

    def crash(self, raw):
        raise RecursionError("synthetic")

    def test_tick_and_route_do_not_raise_and_other_jobs_still_run(self):
        feed, runner, clock = make()
        feed.jobs["claude_account"].parse = self.crash
        feed.tick(T0)  # claude_account is claimed first in the same tick
        self.assertFalse(any(job.running for job in feed.jobs.values()))
        _, _, data = body(feed)
        claude = provider(data, "claude")
        self.assertEqual(claude["status"], "error")
        self.assertEqual(claude["error"], "parse")
        self.assertEqual(len(claude["meters"]), 3)
        self.assertEqual(provider(data, "agy")["status"], "ok")
        clock.now = T0 + af.REFRESH_FLOOR
        raw, kind = feed.route("/accounts.json", "refresh=1")
        self.assertEqual(kind, "application/json")

    def test_parse_error_keeps_the_previous_reading_and_next_good_run_clears_it(self):
        feed, runner, _ = make()
        feed.tick(T0)
        good_parse = feed.jobs["agy_usage"].parse
        feed.jobs["agy_usage"].parse = self.crash
        feed.tick(T0 + af.USAGE_EVERY)
        _, _, data = body(feed)
        agy = provider(data, "agy")
        self.assertEqual((agy["status"], agy["error"], agy["as_of"]), ("error", "parse", T0))
        self.assertEqual(len(agy["meters"]), 4)
        feed.jobs["agy_usage"].parse = good_parse
        before = len(runner.calls)
        feed.tick(T0 + 2 * af.USAGE_EVERY)
        self.assertIn(af.AGY_USAGE_ARGV, runner.argvs()[before:])
        agy = provider(body(feed)[2], "agy")
        self.assertEqual(agy["status"], "ok")
        self.assertNotIn("error", agy)


@isolated_registry
class FreeTextCharsetTests(unittest.TestCase):
    """Review finding 2 (hardening): kept free text is a conservative charset."""

    def test_markup_and_odd_characters_fail_closed(self):
        for bad in ("<b>x</b>", "a&b", 'a"b', "a'b", "a/b", "a\\b", "caf\u00e9", "a;b", "a`b"):
            with self.subTest(value=bad):
                raw = json.dumps({"loggedIn": True, "subscriptionType": bad}).encode()
                self.assertEqual(af.parse_claude_account(raw), {"status": "unsupported"})
                row = {"kind": "k", "group": bad, "percent": 1, "resets_at": None,
                       "severity": "normal", "is_active": True}
                raw = usage_stream({"rate_limits": {"limits": [row]}})
                self.assertEqual(af.parse_claude_usage(raw), {"status": "unsupported"})

    def test_plain_words_and_iso_times_still_pass(self):
        row = {"kind": "weekly_all", "group": "Group A+1", "percent": 1,
               "resets_at": "2026-12-10T00:00:00.000+00:00", "severity": "normal", "is_active": True}
        raw = usage_stream({"rate_limits": {"limits": [row]}})
        self.assertEqual(af.parse_claude_usage(raw)["meters"][0]["group"], "Group A+1")


if __name__ == "__main__":
    unittest.main()
