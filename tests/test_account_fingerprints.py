"""CX3: invented identities only; no vendor command or real probe is run."""
from contextlib import redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import tempfile
import unittest
from tests.registry_isolation import isolated_registry

from tests.test_account_info import load, reading
from tests import test_account_info as ai1
from tests.test_collector_spool import CollectorCase


CODEX_ID = "invented-account-alpha"
CODEX_FP = "5b31e5e2b2b57ad0"
CLAUDE_FP = "4e70fe2d3d6b3f07"
METERS = [dict(group="codex", label="primary", window=10080, used_percent=23)]


def reply(ident=CODEX_ID):
    return json.dumps(dict(result=dict(accountId=ident, credits=CODEX_ID,
        plan=CODEX_ID, installationId=CODEX_ID, upsell=CODEX_ID,
        rateLimits=dict(primary=dict(windowDurationMins=10080, usedPercent=23,
                                     limitId=CODEX_ID))))).encode()


@isolated_registry
class FingerprintTests(unittest.TestCase):
    def setUp(self):
        self.af = load("accounts_feed")
        self.ar = load("account_reader")

    def test_fixed_vectors_pin_prefix_both_separators_cut_and_lowercase(self):
        # Removing either NUL, changing the prefix/cut or hex case breaks these vectors.
        self.assertTrue(callable(getattr(self.af, "account_fingerprint", None)))
        self.assertEqual(self.af.account_fingerprint("codex", CODEX_ID), CODEX_FP)
        self.assertEqual(self.af.account_fingerprint("claude", "unit@example.com"), CLAUDE_FP)
        self.assertNotEqual(self.af.account_fingerprint("claude", CODEX_ID), CODEX_FP)
        self.assertNotEqual(self.af.account_fingerprint("co", "dex" + CODEX_ID), CODEX_FP)

    def test_identity_type_and_length_bounds(self):
        self.assertTrue(callable(getattr(self.af, "account_fingerprint", None)))
        for value in (None, False, 1, b"id", [], {}, "", "a" * 321):
            with self.subTest(value=value):
                self.assertIsNone(self.af.account_fingerprint("codex", value))
        for value in ("a", "a" * 320, "é" * 320):
            fingerprint = self.af.account_fingerprint("codex", value)
            self.assertIsInstance(fingerprint, str)
            self.assertRegex(fingerprint, r"^[0-9a-f]{16}$")

    def test_unencodable_identity_returns_none_without_printing_or_raising(self):
        printed = io.StringIO()
        with redirect_stdout(printed), redirect_stderr(printed):
            for provider in ("codex", "claude"):
                for ident in ("\ud800", "invented-\udfff-account"):
                    with self.subTest(provider=provider, ident=ident):
                        self.assertIsNone(self.af.account_fingerprint(provider, ident))
        self.assertEqual(printed.getvalue(), "")

    def test_unencodable_codex_id_keeps_valid_meters_without_fingerprint(self):
        printed = io.StringIO()
        with redirect_stdout(printed), redirect_stderr(printed):
            parsed = self.ar.parse_codex_limits(reply("\ud800"))
        self.assertEqual(parsed, dict(status="ok", meters=METERS))
        self.assertEqual(printed.getvalue(), "")

    def test_unencodable_claude_address_keeps_masked_account_without_fingerprint(self):
        printed = io.StringIO()
        with redirect_stdout(printed), redirect_stderr(printed):
            parsed = self.af.parse_claude_account(b'{"loggedIn":true,"email":"a\\ud800@b.com"}')
        self.assertEqual(parsed, dict(status="ok", account=dict(email="a•••@b•••.com",
            logged_in=True, plan=None, plan_tier=None, has_org=False)))
        self.assertEqual(printed.getvalue(), "")

    def test_codex_parser_keeps_fingerprint_only_and_old_replies_still_work(self):
        expected = dict(status="ok", meters=METERS, fingerprint=CODEX_FP)
        self.assertEqual(self.ar.parse_codex_limits(reply()), expected)
        for value in (None, 1, True, [], {}, "", " \t\n", "a" * 321):
            with self.subTest(value=value):
                self.assertEqual(self.ar.parse_codex_limits(reply(value)), dict(status="ok", meters=METERS))
        old = json.loads(reply())
        del old["result"]["accountId"]
        self.assertEqual(self.ar.parse_codex_limits(json.dumps(old)), dict(status="ok", meters=METERS))
        for value in ("a", "a" * 320):
            parsed = self.ar.parse_codex_limits(reply(value))
            self.assertIn("fingerprint", parsed)
            self.assertRegex(parsed["fingerprint"], r"^[0-9a-f]{16}$")

    def test_codex_id_is_stripped_before_hashing_and_applying_length_bound(self):
        # Fixed vector for 320 invented ASCII characters after stripping.
        for ident, fingerprint in ((" \t" + CODEX_ID + "\n ", CODEX_FP),
                                   (" " + "a" * 320 + " ", "02238193056d1679"),
                                   (" " + "a" * 321 + " ", None)):
            with self.subTest(ident=ident):
                expected = dict(status="ok", meters=METERS)
                if fingerprint is not None:
                    expected["fingerprint"] = fingerprint
                self.assertEqual(self.ar.parse_codex_limits(reply(ident)), expected)

    def test_failed_codex_poll_drops_cached_fingerprint_for_every_failure(self):
        for answer, error in (((None, b""), "timeout"), ((1, b""), "exit"),
                              ((127, b""), "missing"), ((0, b'{"status":"unsupported"}'), "unsupported")):
            with self.subTest(error=error), tempfile.TemporaryDirectory() as temp:
                now = 100
                current = (0, json.dumps(dict(status="ok", meters=METERS, fingerprint=CODEX_FP)).encode())
                def runner(argv, timeout, cwd):
                    return current if tuple(argv) == self.ar.CODEX_ARGV else (127, b"")
                reader = self.ar.Reader(Path(temp) / "accounts", runner=runner, enabled=True,
                    codex_limits_enabled=True, clock=lambda: now, mono=lambda: 0, jitter=lambda: 0)
                reader.step(0)
                good = next(r for r in reader.drain() if r["provider"] == "codex")
                self.assertEqual(good["account"], dict(state="unknown", fingerprint=CODEX_FP))
                now, current = 400, answer
                reader.step(300)
                failed = next(r for r in reader.drain() if r["provider"] == "codex")
                self.assertEqual(failed, dict(provider="codex", source="command", account=dict(state="unknown"),
                    meters=[], read_at=None, attempt_at=400, error=error))
                self.assertEqual(reader.cache["codex_limits"]["good"]["fingerprint"], CODEX_FP)

    def test_claude_fingerprints_only_valid_normalized_signed_in_addresses(self):
        for address in ("unit@example.com", " UNIT@EXAMPLE.COM "):
            result = self.af.parse_claude_account(json.dumps(dict(loggedIn=True, email=address)).encode())
            self.assertEqual(result["account"].get("fingerprint"), CLAUDE_FP)
            self.assertNotIn("unit@example.com", json.dumps(result).lower())
        for address in ("hidden", "bad", "_unit@example.com", "unit@_example.com", None, 7, "a" * 321 + "@e.com"):
            result = self.af.parse_claude_account(json.dumps(dict(loggedIn=True, email=address)).encode())
            self.assertNotIn("fingerprint", result["account"])
        result = self.af.parse_claude_account(b'{"loggedIn":false,"email":"unit@example.com"}')
        self.assertNotIn("fingerprint", result["account"])

    def test_cleaner_provider_state_source_allowances_and_exact_regex(self):
        for provider, states in (("codex", ("unknown",)), ("claude", ("signed_in", "unknown", "signed_out")),
                                 ("agy", ("signed_in", "unknown", "signed_out"))):
            for state in states:
                for source in ("command", "statusline"):
                    with self.subTest(provider=provider, state=state, source=source):
                        dirty = reading(provider, source, account=dict(state=state, fingerprint=CODEX_FP))
                        want = {"state": state}
                        if (provider, state) in (("codex", "unknown"), ("claude", "signed_in")):
                            want["fingerprint"] = CODEX_FP
                        self.assertEqual(self.af.clean_account_reading(dirty)["account"], want)
        passive = reading("codex", "session", account=dict(state="unknown", fingerprint=CODEX_FP))
        self.assertEqual(self.af.clean_account_reading(passive, session=True)["account"], {"state": "unknown"})
        for state in ("signed_in", "signed_out"):
            with self.subTest(state=state), self.assertRaises(ValueError):
                self.af.clean_account_reading(reading("codex", account=dict(state=state, fingerprint=CODEX_FP)))
        for metadata in (dict(email_masked="u•••@e•••.com"), dict(plan="pro")):
            with self.subTest(metadata=metadata), self.assertRaises(ValueError):
                self.af.clean_account_reading(reading("codex", account=dict(state="unknown", fingerprint=CODEX_FP, **metadata)))
        for provider, state in (("codex", "unknown"), ("claude", "signed_in")):
            for value in ("a" * 15, "a" * 17, "A" * 16, "g" * 16, "a" * 16 + "\n",
                          "\n" + "a" * 16, " " + "a" * 16, 1, True, None, [], {}):
                with self.subTest(provider=provider, value=value):
                    dirty = reading(provider, account=dict(state=state, fingerprint=value))
                    self.assertEqual(self.af.clean_account_reading(dirty)["account"], {"state": state})

    def test_hub_feed_uses_the_same_claude_parser_without_raw_address(self):
        def runner(argv, timeout, cwd):
            if tuple(argv) == self.af.CLAUDE_ACCOUNT_ARGV:
                return 0, b'{"loggedIn":true,"email":"unit@example.com"}'
            return 127, b""
        with tempfile.TemporaryDirectory() as temp:
            feed = self.af.Feed(runner, lambda: 100, enabled=True, cwd=Path(temp))
            feed.tick(100)
            body = feed.body()
        self.assertEqual(body["providers"][0]["account"].get("fingerprint"), CLAUDE_FP)
        self.assertNotIn("unit@example.com", json.dumps(body))


class FingerprintBoundaryTests(CollectorCase):
    def test_reader_spool_hub_snapshot_and_events_keep_only_fingerprints(self):
        self.config()
        ar = load("account_reader")
        def runner(argv, timeout, cwd):
            if tuple(argv) == ar.CODEX_ARGV:
                return 0, json.dumps(ar.parse_codex_limits(reply())).encode()
            if tuple(argv) == ar.af.CLAUDE_ACCOUNT_ARGV:
                return 0, b'{"loggedIn":true,"email":"unit@example.com","subscriptionType":"pro"}'
            if tuple(argv) == ar.af.CLAUDE_USAGE_ARGV:
                return 0, b'{"type":"assistant","usage_report":{"rate_limits":{"limits":[]}}}'
            return 127, b""
        printed = io.StringIO()
        with redirect_stdout(printed), redirect_stderr(printed):
            reader = ar.Reader(self.home / "accounts", runner=runner, enabled=True,
                codex_limits_enabled=True, clock=lambda: 100, mono=lambda: 0, jitter=lambda: 0)
            reader.step(0)
            rows = {r["provider"]: r for r in reader.drain()}
            writer = self.spool()
            for provider in ("codex", "claude"):
                writer.emit("accounts.reading", rows[provider], 100, 50, adapter="account-reader")
            hub = load("hub_store").Store(self.home / "hub.sqlite")
            self.addCleanup(hub.db.close)
            # Use the existing invented-envelope helper, with this temporary store.
            harness = ai1.HubAccountTests()
            harness.store = hub
            for seq, provider in enumerate(("codex", "claude"), 1):
                self.assertEqual(harness.ingest(seq, rows[provider]), (1, 0, False))
            snapshot = hub.snapshot(100, 3)
            events = hub.events_since(0, 10)
        for provider, fp in (("codex", CODEX_FP), ("claude", CLAUDE_FP)):
            self.assertEqual(rows[provider]["account"].get("fingerprint"), fp)
            self.assertEqual(snapshot["hosts"]["alpha"]["accounts"][provider]["command"]["account"]["fingerprint"], fp)
        self.assertEqual([e["data"]["account"]["fingerprint"] for e in events], [CODEX_FP, CLAUDE_FP])
        spool = "".join(p.read_text() for p in (self.home / "spool").glob("*.jsonl"))
        self.assertIn(CODEX_FP, spool)
        self.assertIn(CLAUDE_FP, spool)
        output = json.dumps([rows, snapshot, events, reader.cache]) + spool + printed.getvalue()
        for raw in (CODEX_ID, "unit@example.com"):
            self.assertNotIn(raw, output)


if __name__ == "__main__":
    unittest.main()
