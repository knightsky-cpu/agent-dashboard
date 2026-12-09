"""LC1 synthetic context readings; no harness files or real probe are read."""
from contextlib import redirect_stdout, redirect_stderr
import fcntl
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from tests.test_account_info import load
from tests.test_collector_spool import CollectorCase
from tests.test_collector_run import FakeClock
from tests.test_collector_sampler import fake_probe


GOOD = dict(harness="claude", session_id="session-1", used_percent=25, window=200000)


def bad_data():
    yield None
    yield []
    for key in ("harness", "session_id", "used_percent"):
        yield {k: v for k, v in GOOD.items() if k != key}
    for key in GOOD:
        for value in (None, True, False, [], {}) + (() if key == "session_id" else ("25",)):
            yield dict(GOOD, **{key: value})
    for value in ("codex", "agy", "Claude", ""):
        yield dict(GOOD, harness=value)
    for value in ("", "a" * 129, "../session", "192.0.2.1", "192-0-2-1", "fd00::1", "x@example.invalid", "session\n"):
        yield dict(GOOD, session_id=value)
    for value in (-0.01, 100.01, float("nan"), float("inf")):
        yield dict(GOOD, used_percent=value)
    for value in (1.5, float("inf")):
        yield dict(GOOD, window=value)
    yield dict(GOOD, text="invented-discard-marker")


class ContextObserverTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(os.path.realpath(self.temp.name)) / "home"
        self.observer = load("statusline_observer")

    def send(self, context=None, session="session-1", now=100, provider="claude", **extra):
        payload = dict(session_id=session, context_window=context, **extra)
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            self.assertEqual(self.observer.main(provider, io.BytesIO(json.dumps(payload).encode()),
                {"LAB_COLLECTOR_HOME": str(self.home)}, clock=lambda: now), 0)
        self.assertEqual((out.getvalue(), err.getvalue()), ("", ""))

    def rows(self):
        path = self.home / "inbox/context-claude.jsonl"
        return [json.loads(line) for line in path.read_bytes().splitlines()] if path.exists() else []

    def test_only_named_fields_direct_percentage_and_account_reading_are_independent(self):
        self.send(dict(used_percentage=25, context_window_size=200000, current_usage={"text": "discard"}),
            model="discard", cwd="discard", transcript_path="discard", workspace="discard", cost="discard")
        self.assertEqual(self.rows(), [dict(v=1, kind="context.reading", ts=100,
            provenance="observed", data=GOOD)])
        for path in self.home.rglob("*"):
            if path.is_file():
                self.assertNotIn(b"discard", path.read_bytes())
        self.send(dict(used_percentage=40), now=101,
            rate_limits={"five_hour": {"used_percentage": 10}})
        self.assertEqual(len(self.rows()), 2)
        self.assertTrue((self.home / "inbox/accounts-claude.jsonl").exists())

    def test_percent_precedence_fallback_cap_boundaries_and_optional_window(self):
        cases = [(dict(used_percentage=0, total_input_tokens=50, context_window_size=100), 0, "observed", 100),
            (dict(used_percentage=100), 100, "observed", None),
            (dict(used_percentage=12.5, context_window_size=2.5), 12.5, "observed", None),
            (dict(used_percentage=None, total_input_tokens=50, context_window_size=200), 25, "inferred", 200),
            (dict(used_percentage=-1, total_input_tokens=300, context_window_size=200), 100, "inferred", 200),
            (dict(used_percentage=True, total_input_tokens=1, context_window_size=4), 25, "inferred", 4),
            (dict(used_percentage="25", total_input_tokens=1.5, context_window_size=3), 50, "inferred", 3)]
        for i, (context, pct, provenance, window) in enumerate(cases):
            self.send(context, session="session-" + str(i))
            expected = dict(harness="claude", session_id="session-" + str(i), used_percent=pct)
            if window is not None:
                expected["window"] = window
            self.assertEqual(self.rows()[-1]["data"], expected)
            self.assertEqual(self.rows()[-1]["provenance"], provenance)

    def test_window_bound_keeps_valid_percent_and_token_fallback(self):
        for i, window in enumerate((1, 10000000, 10000001, 10**20, 10**4000)):
            self.send(dict(used_percentage=25, context_window_size=window), session="bound-" + str(i))
            self.assertEqual(len(self.rows()), i + 1)
            data = self.rows()[-1]["data"]
            self.assertEqual(data["used_percent"], 25)
            self.assertEqual(data.get("window"), window if window <= 10000000 else None)
        self.send(dict(total_input_tokens=10**20, context_window_size=10**20), session="fallback")
        self.assertEqual(self.rows()[-1]["data"], dict(harness="claude", session_id="fallback", used_percent=100))

    def test_missing_address_module_fails_closed_for_both_readings_silently(self):
        install = Path(self.temp.name) / "install"
        install.mkdir()
        for name in ("statusline_observer.py", "accounts_feed.py"):
            shutil.copyfile(Path(self.observer.__file__).with_name(name), install / name)
        for provider in ("claude", "agy"):
            payload = dict(session_id="session-1", context_window=dict(used_percentage=25),
                rate_limits=dict(five_hour=dict(used_percentage=10)),
                quota=dict(gemini=dict(remaining_fraction=0.5)))
            result = subprocess.run([sys.executable, "-I", str(install / "statusline_observer.py"), provider],
                input=json.dumps(payload).encode(), capture_output=True,
                env={"LAB_COLLECTOR_HOME": str(self.home)}, timeout=10)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
            self.assertFalse(self.home.exists())

    def test_invalid_windows_are_never_retained_and_zero_tokens_never_fabricate_context(self):
        for i, window in enumerate((None, True, False, 0, -1, 2.5, "100", [], {})):
            self.send(dict(used_percentage=25, context_window_size=window), session="session-" + str(i))
            self.assertNotIn("window", self.rows()[-1]["data"])
        for tokens, window in ((-1, 100), (0, 100), (1, -100), (1, 0), (True, 100), (1, True)):
            self.send(dict(total_input_tokens=tokens, context_window_size=window))
        self.assertEqual(len(self.rows()), 9)

    def test_missing_bad_nonfinite_and_wrong_harness_are_silent(self):
        for context in (None, [], {}, dict(used_percentage=None), dict(used_percentage=101),
                dict(total_input_tokens=0, context_window_size=100),
                dict(total_input_tokens=True, context_window_size=100),
                dict(total_input_tokens=5, context_window_size=False),
                dict(total_input_tokens=5, context_window_size=0),
                dict(used_percentage=float("nan")), dict(used_percentage=float("inf"))):
            self.send(context)
        for session in (None, True, "", "a" * 129, "../session", "192.0.2.1", "192-0-2-1", "fd00::1", "session\n"):
            self.send(dict(used_percentage=25), session=session)
        self.send(dict(used_percentage=25), provider="agy")
        self.assertEqual(self.rows(), [])

    def test_throttle_per_session_uses_last_emission_and_exact_time_boundary(self):
        def send(pct, now, session="session-1"):
            self.send(dict(used_percentage=pct), now=now, session=session)
        send(25, 100)
        send(25.99, 101)
        send(80, 102, "session-2")
        send(25.99, 159.99)
        self.assertEqual(len(self.rows()), 2)
        send(25.99, 160)
        send(24.99, 161)
        send(26, 162)
        self.assertEqual([r["data"]["used_percent"] for r in self.rows()], [25, 80, 25.99, 24.99, 26])
        # Cache is per session even after collector retirement and observer reload.
        (self.home / "inbox/context-claude.jsonl").unlink()
        self.observer = load("statusline_observer")
        send(26.5, 163)
        self.assertEqual(self.rows(), [])
        send(26.5, 222)
        self.assertEqual(len(self.rows()), 1)

    def test_context_survives_bad_account_fields_and_account_survives_bad_context(self):
        self.send(dict(used_percentage=25), rate_limits={"five_hour": "invalid"})
        self.assertEqual(len(self.rows()), 1)
        self.send(None, rate_limits={"five_hour": {"used_percentage": 10}})
        self.assertTrue((self.home / "inbox/accounts-claude.jsonl").exists())

    def test_private_cache_bound_and_no_plain_session_keys(self):
        for i in range(70):
            self.send(dict(used_percentage=25), session="session-" + str(i))
        cache = self.home / "context-claude.last"
        self.assertTrue(cache.exists())
        self.assertEqual(cache.stat().st_mode & 0o777, 0o600)
        self.assertEqual(len(json.loads(cache.read_bytes())), 64)
        self.assertNotIn("session-", cache.read_text())
        self.assertEqual(self.home.stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.home / "inbox").stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.home / "inbox/context-claude.jsonl").stat().st_mode & 0o777, 0o600)

    def test_cache_symlink_fifo_permissions_and_contention_fail_silently(self):
        self.home.mkdir(mode=0o700)
        target = self.home / "target"
        target.write_bytes(b"sentinel")
        target.chmod(0o600)
        cache = self.home / "context-claude.last"
        cache.symlink_to(target)
        opened_target = []
        original_open = os.open
        target_identity = (target.stat().st_dev, target.stat().st_ino)
        def observe_open(*args, **kwargs):
            descriptor = original_open(*args, **kwargs)
            info = os.fstat(descriptor)
            if (info.st_dev, info.st_ino) == target_identity:
                opened_target.append(True)
            return descriptor
        with patch.object(self.observer.os, "open", side_effect=observe_open):
            self.send(dict(used_percentage=25))
        self.assertEqual(opened_target, [], "private symlink target must never be opened")
        self.assertEqual(target.read_bytes(), b"sentinel")
        self.assertEqual(self.rows(), [])

        cache.unlink()
        os.mkfifo(cache, 0o600)
        self.send(dict(used_percentage=25))
        self.assertEqual(self.rows(), [])
        cache.unlink()
        cache.write_bytes(b"{}")
        cache.chmod(0o644)
        self.send(dict(used_percentage=25))
        self.assertEqual(self.rows(), [])
        cache.chmod(0o600)
        with cache.open("r+b") as locked:
            fcntl.flock(locked, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with patch.object(self.observer, "CACHE_LOCK_CEILING", 0):
                self.send(dict(used_percentage=25))
        self.assertEqual(self.rows(), [])

    def test_inbox_symlink_to_private_target_is_never_followed(self):
        self.home.mkdir(mode=0o700)
        inbox = self.home / "inbox"
        inbox.mkdir(mode=0o700)
        target = self.home / "target"
        target.write_bytes(b"sentinel")
        target.chmod(0o600)
        (inbox / "context-claude.jsonl").symlink_to(target)
        self.send(dict(used_percentage=25))
        self.assertEqual(target.read_bytes(), b"sentinel")

    def test_failed_append_does_not_update_cache_or_suppress_retry(self):
        self.send(dict(used_percentage=10))
        cache = self.home / "context-claude.last"
        before = cache.read_bytes()
        with patch.object(self.observer, "_append", return_value=None) as append:
            self.send(dict(used_percentage=25), now=101)
        append.assert_called_once()
        self.assertEqual(cache.read_bytes(), before)
        self.send(dict(used_percentage=25), now=102)
        self.assertEqual([r["data"]["used_percent"] for r in self.rows()], [10, 25])

    def test_two_cache_inode_races_do_not_fallback_append_context(self):
        original = self.observer.os.stat
        races = []
        def stat_race(name, *args, **kwargs):
            info = original(name, *args, **kwargs)
            if name == "context-claude.last":
                races.append(name)
                parts = list(info)
                parts[1] += 1
                return os.stat_result(parts)
            return info
        with patch.object(self.observer.os, "stat", side_effect=stat_race), \
                patch.object(self.observer, "_append") as append:
            self.send(dict(used_percentage=25))
        self.assertEqual(len(races), 2)
        append.assert_not_called()


class ContextCollectorTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.inbox = self.home / "inbox"
        self.inbox.mkdir(mode=0o700)

    def events(self):
        return [json.loads(line) for path in sorted((self.home / "spool").glob("*.jsonl"))
                for line in path.read_bytes().splitlines()]

    def line(self, data=GOOD, **changes):
        event = dict(v=1, kind="context.reading", ts=100, provenance="observed", data=data)
        event.update(changes)
        return json.dumps(event) + "\n"

    def adapter(self):
        self.assertTrue(hasattr(self.collector, "ContextInbox"), "context inbox missing")
        return self.collector.ContextInbox(self.inbox, mono=lambda: 10)

    def test_window_bound_omits_out_of_range_without_refusing_percent(self):
        windows = (1, 10000000, 10000001, 0, -1, 10**20, 10**100)
        (self.inbox / "context-claude.jsonl").write_text("".join(self.line(dict(GOOD, window=w)) for w in windows))
        writer = self.spool()
        self.adapter().poll(writer, 101)
        rows = [e["data"] for e in self.events() if e["kind"] == "context.reading"]
        self.assertEqual(rows, [dict(GOOD, window=w) if 1 <= w <= 10000000 else
            {k: v for k, v in GOOD.items() if k != "window"} for w in windows])
        self.assertEqual(writer.state.get("inbox_refused", {}).get("context_inbox", 0), 0)

    def test_restart_context_state_container_and_checkpoints_are_validated(self):
        writer = self.spool()
        state = dict(writer.state)
        for value in (None, [], "bad", 1):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.collector._validate_state(dict(state, context_inbox=value))
        good = dict(offset=0, dev=1, ino=2, size=3, mtime_ns=4, quiet_since=0)
        entries = {"context-claude.jsonl": good,
            ".draining-" + "a" * 16 + "-context-claude.jsonl": good,
            "accounts-claude.jsonl": good, "context-agy.jsonl": good}
        for i, key in enumerate(good):
            entries[".draining-" + format(i, "016x") + "-context-claude.jsonl"] = dict(good, **{key: -1})
        entries[".draining-" + "b" * 16 + "-context-claude.jsonl"] = dict(good, offset=True)
        entries[".draining-" + "c" * 16 + "-context-claude.jsonl"] = dict(good, quiet_since="0")
        state["context_inbox"] = entries
        (self.home / "state.json").write_text(json.dumps(state))
        writer.close()
        restarted = self.spool()
        self.assertEqual(restarted.state["context_inbox"], {
            "context-claude.jsonl": good, ".draining-" + "a" * 16 + "-context-claude.jsonl": good})

    def test_window_normalization_copies_without_mutating_the_callers_data(self):
        for window in (0, -1, 10000001, 10**25):
            data = dict(GOOD, window=window)
            expected = dict(data)
            clean = self.collector._context_data(data)
            self.assertEqual(clean, {k: v for k, v in GOOD.items() if k != "window"})
            self.assertEqual(data, expected)
            self.assertIsNot(clean, data)

    def test_refused_context_emits_hub_accepted_unsupported_diagnostic(self):
        (self.inbox / "context-claude.jsonl").write_text(self.line(dict(GOOD, text="discard")))
        writer = self.spool()
        self.adapter().poll(writer, 101)
        events = self.events()
        self.assertEqual(len(events), 1)
        event = events[0]
        self.assertEqual(event["kind"], "adapter.unsupported")
        self.assertEqual(event["data"]["adapter"], "context-statusline")
        hub = load("hub_store")
        store = hub.Store(self.home / "hub.sqlite")
        self.addCleanup(store.db.close)
        header = dict(v=1, host_id="alpha", epoch=writer.state["epoch"], boot_id="boot-alpha",
            first_seq=1, last_seq=1, now=101)
        self.assertEqual(store.ingest("alpha", header, [json.dumps(event)], 0, 101), (1, 0, False))
        self.assertEqual(store.events_since(0, 10)[0]["data"], event["data"])

    def test_source_emits_exact_fields_and_preserves_derived_provenance(self):
        path = self.inbox / "context-claude.jsonl"
        path.write_text(self.line() + self.line(dict(GOOD, used_percent=30), provenance="inferred"))
        writer = self.spool()
        self.adapter().poll(writer, 101)
        self.assertEqual([(e["kind"], e["data"], e["provenance"], e["source"]["adapter"]) for e in self.events()],
            [("context.reading", GOOD, "observed", "context-statusline"),
             ("context.reading", dict(GOOD, used_percent=30), "inferred", "context-statusline")])
        self.assertFalse(path.exists())
        writer.close()
        self.adapter().poll(self.spool(), 102)
        self.assertEqual(len(self.events()), 2)

    def test_bad_fields_envelopes_are_counted_consumed_and_never_leak(self):
        bad = [self.line(data) for data in bad_data()]
        bad += [self.line(kind="tool.start"), self.line(v=True), self.line(ts=True),
                self.line(provenance="wrong"), self.line(text="invented-discard-marker"),
                self.line(ts=-1), self.line(ts=float("inf"))]
        (self.inbox / "context-claude.jsonl").write_text("".join(bad) + self.line())
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 101)
        self.assertEqual(writer.state["inbox_refused"]["context_inbox"], len(bad))
        self.assertEqual([e["data"] for e in self.events() if e["kind"] == "context.reading"], [GOOD])
        self.assertNotIn("invented-discard-marker", json.dumps(self.events()))
        adapter.poll(writer, 102)
        self.assertEqual(writer.state["inbox_refused"]["context_inbox"], len(bad))

    def test_only_context_source_can_emit_and_privacy_filter_is_revalidated(self):
        writer = self.spool()
        for adapter in ("claude-hook", "codex-hook", "agy-hook", "collector", "sampler", "account-statusline", "handoff", None):
            with self.subTest(adapter=adapter), self.assertRaises(self.collector.EventRefused):
                writer.emit("context.reading", GOOD, 100, 10, adapter=adapter)
        for data in bad_data():
            with self.subTest(data=data), self.assertRaises(self.collector.EventRefused):
                writer.emit("context.reading", data, 100, 10, adapter="context-statusline")
        with patch.object(self.collector, "USER_NAMES", {"invented-person"}):
            with self.assertRaises(self.collector.EventRefused):
                writer.emit("context.reading", dict(GOOD, session_id="invented-person"), 100, 10, adapter="context-statusline")
        self.assertEqual(writer.state["host_seq"], 0)
        for harness in ("claude", "codex", "agy"):
            with self.assertRaises(ValueError):
                self.collector.ClaudeHooks(self.inbox, harness=harness)._line(json.loads(self.line()), harness + "-session-1.jsonl", 100)

    def test_collector_loop_polls_context_using_fake_probe(self):
        (self.inbox / "context-claude.jsonl").write_text(self.line())
        clock = FakeClock()
        self.assertEqual(self.collector.run(home=self.home, probe_mod=fake_probe(), darwin=False,
            claude_dir=self.home / "claude", codex_root=self.home / "codex", boot_id_value="boot-alpha",
            start_key=lambda pid: "250", start_value=lambda key: 1000, clock=clock.wall,
            mono=clock.mono, sleep=clock.sleep, max_loops=1, install_signals=False), 0)
        self.assertEqual([e["data"] for e in self.events() if e["kind"] == "context.reading"], [GOOD])

    def test_source_names_and_rejected_envelopes_cannot_bypass_validation(self):
        adapter, writer = self.adapter(), self.spool()
        for name in ("accounts-claude.jsonl", "claude-session-1.jsonl", "context-agy.jsonl", "context-claude.jsonl.extra",
                ".draining-xyz-context-claude.jsonl"):
            self.assertIsNone(adapter.source_name(name))
            (self.inbox / name).write_text(self.line())
        adapter.poll(writer, 101)
        self.assertEqual(self.events(), [])
        self.assertEqual(adapter.source_name(".draining-" + "a" * 16 + "-context-claude.jsonl"), "context-claude.jsonl")
        event = json.loads(self.line())
        for key in event:
            value = {k: v for k, v in event.items() if k != key}
            with self.subTest(key=key), self.assertRaises(ValueError):
                adapter._line(value, "context-claude.jsonl", 100)
        for changes in (dict(provenance="wrong"), dict(provenance=None), dict(kind="accounts.reading"),
                dict(v=True), dict(ts=True), dict(ts=-1), dict(ts=float("inf"))):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                adapter._line(dict(event, **changes), "context-claude.jsonl", 100)


class ContextHubTests(unittest.TestCase):
    def setUp(self):
        self.hub = load("hub_store")

    def test_oversized_window_exemption_is_only_for_context_readings(self):
        with tempfile.TemporaryDirectory() as directory:
            store = self.hub.Store(Path(directory) / "hub.sqlite")
            self.addCleanup(store.db.close)
            header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1",
                first_seq=1, last_seq=3, now=100)
            def event(seq, kind, data, adapter):
                return json.dumps(dict(v=1, kind=kind, host_id="alpha", epoch="a" * 32,
                    boot_id="boot-1", host_seq=seq, ts=99, mono=10, provenance="observed",
                    source=dict(adapter=adapter, version="1"), data=data))
            lines = [event(1, "heartbeat", dict(window=10**25), "collector"),
                event(2, "context.reading", dict(GOOD, window=10**25), "context-statusline"),
                event(3, "heartbeat", {}, "collector")]
            self.assertEqual(store.ingest("alpha", header, lines, 0, 100), (2, 1, False))
            self.assertEqual([(e["kind"], e["data"]) for e in store.events_since(0, 10)],
                [("context.reading", {k: v for k, v in GOOD.items() if k != "window"}), ("heartbeat", {})])

    def test_window_bound_at_schema_and_wire_boundaries(self):
        with tempfile.TemporaryDirectory() as directory:
            store = self.hub.Store(Path(directory) / "hub.sqlite")
            self.addCleanup(store.db.close)
            windows = (1, 10000000, 10000001, 0, -1, 10**20, 10**100)
            header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1", first_seq=1,
                last_seq=len(windows), now=100)
            lines, expected = [], []
            for seq, window in enumerate(windows, 1):
                data = dict(GOOD, window=window)
                clean = data if 1 <= window <= 10000000 else {k: v for k, v in GOOD.items() if k != "window"}
                self.assertEqual(self.hub._data("context.reading", data, adapter="context-statusline"), clean)
                self.assertEqual(data["window"], window)
                expected.append(clean)
                lines.append(json.dumps(dict(v=1, kind="context.reading", host_id="alpha", epoch="a" * 32,
                    boot_id="boot-1", host_seq=seq, ts=99, mono=10, provenance="observed",
                    source=dict(adapter="context-statusline", version="1"), data=data)))
            self.assertEqual(store.ingest("alpha", header, lines, 0, 100), (len(windows), 0, False))
            self.assertEqual([e["data"] for e in store.events_since(0, 20)], expected)

    def test_exact_schema_boundaries_and_source(self):
        for pct in (0, 12.5, 100):
            for window in (None, 1, 200000):
                data = dict(GOOD, used_percent=pct)
                if window is None:
                    data.pop("window")
                else:
                    data["window"] = window
                self.assertEqual(self.hub._data("context.reading", data, adapter="context-statusline"), data)
        for data in bad_data():
            with self.subTest(data=data), self.assertRaises(ValueError):
                self.hub._data("context.reading", data, adapter="context-statusline")
        for adapter in ("claude-hook", "codex-hook", "agy-hook", "collector", "sampler", "account-statusline", "handoff", None):
            with self.subTest(adapter=adapter), self.assertRaises(ValueError):
                self.hub._data("context.reading", GOOD, adapter=adapter)

    def test_ingest_stream_history_and_restart(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "hub.sqlite"
            store = self.hub.Store(path)
            self.addCleanup(store.db.close)
            header = dict(v=1, host_id="alpha", epoch="a" * 32, boot_id="boot-1", first_seq=1, last_seq=2, now=100)
            def event(seq, data):
                return json.dumps(dict(v=1, kind="context.reading", host_id="alpha", epoch="a" * 32,
                    boot_id="boot-1", host_seq=seq, ts=99, mono=10, provenance="inferred",
                    source=dict(adapter="context-statusline", version="1"), data=data))
            self.assertEqual(store.ingest("alpha", header, [event(1, GOOD), event(2, dict(GOOD, text="discard"))], 0, 100), (1, 1, False))
            stored = store.events_since(0, 10)
            self.assertEqual([(e["kind"], e["data"], e["provenance"]) for e in stored], [("context.reading", GOOD, "inferred")])
            self.assertNotIn("discard", json.dumps(stored))
            again = self.hub.Store(path)
            self.addCleanup(again.db.close)
            self.assertEqual(again.events_since(0, 10), stored)
