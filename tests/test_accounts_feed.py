"""Tests for skill/scripts/accounts_feed.py (P4b, docs/p4b-accounts.md section 2).

Every command output here is synthetic (tests/fixtures/p4b). No real command
is ever executed: the feed gets a fake runner, and the production runner is
tested with subprocess.run monkeypatched.
"""
import json
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill" / "scripts"))
import accounts_feed as af


FIX = Path(__file__).resolve().parent / "fixtures" / "p4b"


def fixture(name):
    return (FIX / name).read_bytes()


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


class FixedCommandTests(unittest.TestCase):
    def test_argv_lists_are_exact(self):
        self.assertEqual(af.CLAUDE_ACCOUNT_ARGV, ("claude", "auth", "status", "--json"))
        self.assertEqual(af.CLAUDE_USAGE_ARGV, ("claude", "-p", "/usage", "--output-format",
                                                "stream-json", "--no-session-persistence"))
        self.assertEqual(af.AGY_USAGE_ARGV, ("agy", "usage", "--json"))

    def test_cadence_and_limits(self):
        self.assertEqual(af.USAGE_EVERY, 300)
        self.assertEqual(af.ACCOUNT_EVERY, 1800)
        self.assertEqual(af.REFRESH_FLOOR, 60)
        self.assertEqual(af.RUN_TIMEOUT, 30)
        self.assertEqual(af.OUTPUT_CAP, 1024 * 1024)


class ClaudeAccountParserTests(unittest.TestCase):
    def test_keeps_allow_listed_fields_masks_email_and_reduces_org(self):
        out = af.parse_claude_account(fixture("claude-auth.json"))
        self.assertEqual(out, {
            "status": "ok",
            "account": {"email": "u\u2022\u2022\u2022@e\u2022\u2022\u2022.com", "logged_in": True,
                        "plan": "plan-a", "plan_tier": "tier-1", "has_org": True},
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


class ClaudeUsageParserTests(unittest.TestCase):
    def test_takes_the_last_report_and_keeps_only_allow_listed_row_fields(self):
        out = af.parse_claude_usage(fixture("claude-usage.jsonl"))
        self.assertEqual(out["status"], "ok")
        self.assertEqual(out["meters"], [
            {"kind": "weekly_all", "group": "group-a", "percent": 42, "resets_at": "2026-12-10T00:00:00Z",
             "severity": "normal", "is_active": True},
            {"kind": "weekly_scoped", "group": "group-b", "percent": 81.5,
             "resets_at": "2026-12-10T00:00:00Z", "severity": "warning", "is_active": False},
            {"kind": "five_hour", "group": "group-a", "percent": 7, "resets_at": "2026-12-06T15:00:00Z",
             "severity": "normal", "is_active": True},
        ])
        self.assertIs(out["has_extra_usage"], True)
        text = json.dumps(out)
        self.assertNotIn("dropped-field", text)
        self.assertNotIn("example.com", text)
        self.assertNotIn("12.5", text)

    def test_extra_usage_absent_or_null_is_false(self):
        line = {"type": "usage_report", "limits": [], "extra_usage": None}
        self.assertIs(af.parse_claude_usage(json.dumps(line).encode())["has_extra_usage"], False)
        del line["extra_usage"]
        self.assertIs(af.parse_claude_usage(json.dumps(line).encode())["has_extra_usage"], False)

    def test_unknown_shapes_fail_closed_without_raw_text(self):
        bad_row = {"kind": "weekly_all", "group": "g", "percent": 1, "resets_at": None,
                   "severity": "normal", "is_active": True}
        cases = [fixture("claude-usage-malformed.jsonl"), fixture("claude-usage-no-report.jsonl"),
                 b"", b"garbage user@example.com\n", b'{"type": "usage_report", "limits": "lots"}',
                 b'{"type": "usage_report", "limits": [1]}']
        for key, value in (("percent", float("nan")), ("percent", -1), ("percent", True),
                           ("is_active", "yes"), ("kind", None), ("severity", "user@example.com"),
                           ("resets_at", ["x"])):
            row = dict(bad_row)
            row[key] = value
            cases.append(json.dumps({"type": "usage_report", "limits": [row]}).encode())
        for raw in cases:
            with self.subTest(raw=raw[:60]):
                self.assertEqual(af.parse_claude_usage(raw), {"status": "unsupported"})


class AgyUsageParserTests(unittest.TestCase):
    def test_converts_remaining_fraction_to_percent_used(self):
        out = af.parse_agy_usage(fixture("agy-usage.json"))
        self.assertEqual(out, {"status": "ok", "meters": [
            {"group": "Gemini Models", "kind": "Weekly", "percent": 25.0, "resets_at": "2026-12-11T00:00:00Z"},
            {"group": "Gemini Models", "kind": "Five Hour", "percent": 96.0, "resets_at": "2026-12-06T16:00:00Z"},
            {"group": "Claude and GPT models", "kind": "Weekly", "percent": 50.0,
             "resets_at": "2026-12-11T00:00:00Z"},
            {"group": "Claude and GPT models", "kind": "Five Hour", "percent": 0.0,
             "resets_at": "2026-12-06T17:00:00Z"},
        ]})

    def test_unknown_shapes_fail_closed_without_raw_text(self):
        for raw in (fixture("agy-usage-malformed.json"), fixture("agy-usage-unknown-group.json"),
                    b"", b"{}", b'{"groups": []}', b"user@example.com",
                    b'{"groups": [{"name": "Gemini Models", "buckets": [{"name": "Daily", '
                    b'"remaining_fraction": 0.5, "reset_time": "t"}]}]}'):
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

    def __call__(self, argv, timeout):
        self.calls.append((argv, timeout))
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
    return af.Feed(runner, clock, enabled=enabled), runner, clock


def body(feed, query=""):
    raw, kind = feed.route("/accounts.json", query)
    return raw, kind, json.loads(raw.decode("utf-8"))


def provider(data, name):
    return [p for p in data["providers"] if p["provider"] == name][0]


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


class CommandAndCadenceTests(unittest.TestCase):
    def test_first_tick_runs_the_three_fixed_argv_lists_with_the_timeout(self):
        feed, runner, _ = make()
        feed.tick(T0)
        self.assertEqual(runner.calls, [
            (["claude", "auth", "status", "--json"], 30),
            (["claude", "-p", "/usage", "--output-format", "stream-json", "--no-session-persistence"], 30),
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

        def runner_with_signal(argv, timeout):
            out = inner(argv, timeout)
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
        self.assertEqual(agy["status"], "ok")
        self.assertEqual(agy["account"], {})
        self.assertEqual(agy["as_of"], T0)
        self.assertEqual(len(agy["meters"]), 4)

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


class SubprocessRunnerTests(unittest.TestCase):
    def setUp(self):
        self.real_run = af.subprocess.run
        self.seen = []
        self.result = subprocess.CompletedProcess([], 0, stdout=b"{}")

        def fake_run(*args, **kwargs):
            self.seen.append((args, kwargs))
            if isinstance(self.result, BaseException):
                raise self.result
            return self.result
        af.subprocess.run = fake_run

    def tearDown(self):
        af.subprocess.run = self.real_run

    def test_no_shell_stdin_devnull_stderr_devnull_timeout(self):
        self.assertEqual(af.subprocess_runner(list(af.AGY_USAGE_ARGV), 30), (0, b"{}"))
        (args, kwargs), = self.seen
        self.assertEqual(args, (["agy", "usage", "--json"],))
        self.assertFalse(kwargs.get("shell", False))
        self.assertIs(kwargs["stdin"], subprocess.DEVNULL)
        self.assertIs(kwargs["stderr"], subprocess.DEVNULL)
        self.assertIs(kwargs["stdout"], subprocess.PIPE)
        self.assertEqual(kwargs["timeout"], 30)
        self.assertFalse(kwargs.get("check", False))

    def test_refuses_any_argv_but_the_three_fixed_commands(self):
        for argv in (["agy", "usage"], "agy usage --json", ["sh", "-c", "agy usage --json"],
                     ["claude", "auth", "logout"], list(af.AGY_USAGE_ARGV) + ["--x"]):
            with self.subTest(argv=argv):
                with self.assertRaises(ValueError):
                    af.subprocess_runner(argv, 30)
        self.assertEqual(self.seen, [])

    def test_timeout_gives_none(self):
        self.result = subprocess.TimeoutExpired(["agy"], 30, output=b"partial user@example.com")
        self.assertEqual(af.subprocess_runner(list(af.AGY_USAGE_ARGV), 30), (None, b""))

    def test_missing_command_gives_127(self):
        self.result = FileNotFoundError("agy")
        self.assertEqual(af.subprocess_runner(list(af.AGY_USAGE_ARGV), 30), (127, b""))

    def test_output_is_truncated_just_past_the_cap(self):
        self.result = subprocess.CompletedProcess([], 0, stdout=b"x" * (af.OUTPUT_CAP + 500))
        code, out = af.subprocess_runner(list(af.AGY_USAGE_ARGV), 30)
        self.assertEqual((code, len(out)), (0, af.OUTPUT_CAP + 1))

    def test_feed_rejects_a_truncated_production_output(self):
        self.result = subprocess.CompletedProcess([], 0, stdout=b" " * (af.OUTPUT_CAP + 500))
        feed = af.Feed(af.subprocess_runner, FakeClock(), enabled=True)
        feed.tick(T0)
        _, _, data = body(feed)
        self.assertEqual(provider(data, "agy")["error"], "too_large")
        self.assertEqual(len(self.seen), 3)


# Fix round (review finding 1): a deeply nested output, well under the cap,
# makes json raise RecursionError; parsers must still fail closed and the feed
# must never wedge a job as running.
DEEP = b"[" * 200000 + b"]" * 200000
PARSERS = ("parse_claude_account", "parse_claude_usage", "parse_agy_usage")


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


class FreeTextCharsetTests(unittest.TestCase):
    """Review finding 2 (hardening): kept free text is a conservative charset."""

    def test_markup_and_odd_characters_fail_closed(self):
        for bad in ("<b>x</b>", "a&b", 'a"b', "a'b", "a/b", "a\\b", "caf\u00e9", "a;b", "a`b"):
            with self.subTest(value=bad):
                raw = json.dumps({"loggedIn": True, "subscriptionType": bad}).encode()
                self.assertEqual(af.parse_claude_account(raw), {"status": "unsupported"})
                row = {"kind": "k", "group": bad, "percent": 1, "resets_at": None,
                       "severity": "normal", "is_active": True}
                raw = json.dumps({"type": "usage_report", "limits": [row]}).encode()
                self.assertEqual(af.parse_claude_usage(raw), {"status": "unsupported"})

    def test_plain_words_and_iso_times_still_pass(self):
        row = {"kind": "weekly_all", "group": "Group A+1", "percent": 1,
               "resets_at": "2026-12-10T00:00:00.000+00:00", "severity": "normal", "is_active": True}
        raw = json.dumps({"type": "usage_report", "limits": [row]}).encode()
        self.assertEqual(af.parse_claude_usage(raw)["meters"][0]["group"], "Group A+1")


if __name__ == "__main__":
    unittest.main()
