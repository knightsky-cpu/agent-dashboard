"""Synthetic store tests: never run a probe or start an external process."""
import ast
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import re
import stat
import sys
import tempfile
import threading
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill" / "scripts"))
import snapshot


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        for target in ("snapshot.probe", "snapshot.subprocess.run",
                       "subprocess.Popen", "subprocess.run"):
            self.stack.enter_context(mock.patch(
                target, side_effect=AssertionError("external operation forbidden")))
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        path = ROOT / "skill" / "scripts" / "hub_store.py"
        self.assertTrue(path.exists(), "H1 must provide the store module")
        spec = importlib.util.spec_from_file_location("hub_store", path)
        self.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)

    def open_store(self, path=None):
        store = self.module.Store(path or self.temp / "state" / "hub.sqlite")
        self.addCleanup(store.db.close)
        return store

    def header(self, first=1, last=1, epoch="a" * 32):
        return {"v": 1, "host_id": "alpha", "epoch": epoch,
                "boot_id": "boot-1", "first_seq": first, "last_seq": last,
                "now": 100.0}

    def event(self, seq=1, kind="heartbeat", data=None, **changes):
        event = {"v": 1, "kind": kind, "host_id": "alpha", "epoch": "a" * 32,
                 "boot_id": "boot-1", "host_seq": seq, "ts": 100.0, "mono": 20.0,
                 "provenance": "observed", "source": {"adapter": "collector", "version": "1"},
                 "data": {} if data is None else data}
        event.update(changes)
        return event

    def ingest(self, store, events, header=None, since=0, now=100.0):
        return store.ingest("alpha", header or self.header(),
                            [json.dumps(event) for event in events], since, now)

    def host(self, store):
        return store.db.execute("SELECT * FROM hosts WHERE host_id='alpha'").fetchone()

    def bodies(self, store):
        return [json.loads(row[0]) for row in store.db.execute("SELECT body FROM events ORDER BY id")]

    def fixture(self):
        lines = (ROOT / "tests" / "fixtures" / "contract" / "read-v1.jsonl").read_bytes().splitlines()
        return json.loads(lines[0]), lines[1:]

    def test_open_secures_existing_parent_and_database_and_enables_wal(self):
        parent = self.temp / "state"
        parent.mkdir(mode=0o755)
        parent.chmod(0o755)
        store = self.open_store(parent / "hub.sqlite")
        self.assertEqual(stat.S_IMODE(parent.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((parent / "hub.sqlite").stat().st_mode), 0o600)
        self.assertEqual(store.db.execute("PRAGMA journal_mode").fetchone()[0], "wal")
        names = {row[0] for row in store.db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'")}
        self.assertTrue({"hosts", "events", "rollups"}.issubset(names))

    def test_open_creates_missing_parent(self):
        self.open_store()
        self.assertTrue((self.temp / "state" / "hub.sqlite").is_file())

    def test_store_identity_is_persistent_and_unique_to_database(self):
        store = self.open_store()
        identity = store.snapshot(100.0, 3).get("store_id")
        self.assertIsInstance(identity, str, "snapshot needs a persistent store identity")
        self.assertRegex(identity, r"^[0-9a-f]{16}$")
        self.assertEqual(store.db.execute("SELECT value FROM meta WHERE key='store_id'").fetchone()[0],
                         identity)
        reopened = self.open_store(self.temp / "state" / "hub.sqlite")
        self.assertEqual(reopened.snapshot(100.0, 3)["store_id"], identity)
        separate = self.open_store(self.temp / "separate" / "hub.sqlite")
        self.assertNotEqual(separate.snapshot(100.0, 3)["store_id"], identity)

    def test_token_usage_preserves_only_integer_last_input_tokens(self):
        store = self.open_store()
        for seq, value in enumerate((123, True, "123", 1.5), 1):
            self.ingest(store, [self.event(seq, "token.usage", {"last_input_tokens": value})],
                        self.header(last=seq), since=seq - 1)
        self.assertEqual([body["data"] for body in self.bodies(store)],
                         [{"last_input_tokens": 123}, {}, {}, {}])

    def test_open_secures_preexisting_database_with_world_readable_mode(self):
        path = self.temp / "state" / "hub.sqlite"
        store = self.open_store(path)
        self.ingest(store, [self.event()])
        store.db.close()
        path.chmod(0o644)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o644)
        reopened = self.open_store(path)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual([body["host_seq"] for body in self.bodies(reopened)], [1])

    def test_fixture_ingests_eight_events_without_gap_and_duplicates_are_ignored(self):
        store = self.open_store()
        header, lines = self.fixture()
        self.assertEqual(store.ingest("alpha", header, lines, 39, 200.0), (8, 0, False))
        self.assertEqual(len(self.bodies(store)), 8)
        self.assertEqual(self.host(store)["last_seq"], 47)
        self.assertEqual(store.ingest("alpha", header, lines, 39, 201.0), (0, 0, False))
        self.assertEqual(len(self.bodies(store)), 8)

    def test_fixture_since_zero_records_gap_one_through_thirty_nine(self):
        store = self.open_store()
        header, lines = self.fixture()
        self.assertEqual(store.ingest("alpha", header, lines, 0, 200.0), (8, 0, False))
        bodies = self.bodies(store)
        self.assertEqual(bodies[0]["kind"], "gap")
        self.assertEqual(bodies[0]["data"], {"from_seq": 1, "to_seq": 39})
        self.assertIsNone(bodies[0]["host_seq"])
        self.assertIsNone(bodies[0]["mono"])
        self.assertEqual(bodies[0]["ts"], 200.0)
        self.assertEqual(bodies[0]["source"], {"adapter": "hub", "version": "1"})

    def test_same_epoch_gap_and_reply_boot_id_are_recorded(self):
        store = self.open_store()
        self.ingest(store, [self.event()])
        header = self.header(first=5, last=5)
        header["boot_id"] = "boot-2"
        self.assertEqual(self.ingest(store, [self.event(5)], header, since=1), (1, 0, False))
        self.assertEqual(self.bodies(store)[1]["data"], {"from_seq": 2, "to_seq": 4})
        self.assertEqual(self.host(store)["boot_id"], "boot-2")

    def test_repeated_empty_spool_records_gap_once_and_advances_cursor(self):
        store = self.open_store()
        self.ingest(store, [self.event(seq) for seq in range(1, 11)], self.header(last=10))
        header = self.header(first=61, last=60)
        for _ in range(3):
            since = self.host(store)["last_seq"]
            self.assertEqual(self.ingest(store, [], header, since=since), (0, 0, False))
            self.assertEqual(self.host(store)["last_seq"], 60)
        gaps = [body["data"] for body in self.bodies(store) if body["kind"] == "gap"]
        self.assertEqual(gaps, [{"from_seq": 11, "to_seq": 60}])

    def test_rejected_trailing_line_advances_cursor_without_repull(self):
        store = self.open_store()
        self.assertEqual(self.ingest(store, [self.event(), self.event(2, kind="gap")],
                                     self.header(last=2)), (1, 1, False))
        self.assertEqual(self.host(store)["last_seq"], 2)

    def test_empty_reply_keeps_since_without_immediate_repull(self):
        store = self.open_store()
        self.assertEqual(self.ingest(store, [], self.header(first=1, last=10), since=4),
                         (0, 0, False))
        self.assertEqual(self.host(store)["last_seq"], 4)
        self.assertEqual(self.ingest(store, [], self.header(first=5, last=4), since=4),
                         (0, 0, False))

    def test_since_above_header_in_same_epoch_keeps_cursor_and_stores_nothing(self):
        store = self.open_store()
        self.ingest(store, [self.event(10)], self.header(last=10), since=9)
        before = self.bodies(store)
        for events in ([], [self.event(5), self.event(11)]):
            with self.subTest(events=bool(events)):
                self.assertEqual(self.ingest(store, events, self.header(last=5), since=10),
                                 (0, len(events), False))
                self.assertEqual(self.host(store)["last_seq"], 10)
                self.assertEqual(self.bodies(store), before)

    def test_partial_reply_requests_repull_and_out_of_range_seq_cannot_advance_cursor(self):
        store = self.open_store()
        self.assertEqual(self.ingest(store, [self.event(), self.event(99)],
                                     self.header(last=3)), (1, 1, True))
        self.assertEqual(self.host(store)["last_seq"], 1)

    def test_repull_requires_progress_but_a_gap_counts_as_progress(self):
        store = self.open_store()
        for lines in ([], [b"broken"], [json.dumps(self.event(3))]):
            self.assertEqual(store.ingest("alpha", self.header(last=2), lines, 0, 100.0),
                             (0, len(lines), False))
            self.assertEqual(self.host(store)["last_seq"], 0)
        self.assertEqual(store.ingest("alpha", self.header(first=2, last=3), [], 0, 100.0),
                         (0, 0, True))
        self.assertEqual(self.host(store)["last_seq"], 1)
        self.assertEqual(store.ingest("alpha", self.header(first=2, last=3), [], 1, 100.0),
                         (0, 0, False))
        self.assertEqual([body["kind"] for body in self.bodies(store)], ["gap"])

    def test_epoch_reset_discards_reply_then_repull_records_exactly_one_reset(self):
        store = self.open_store()
        self.ingest(store, [self.event(500, "host.sample", {"ok": True})],
                    self.header(first=500, last=500), since=499)
        header = self.header(last=50, epoch="b" * 32)
        events = [self.event(seq, epoch="b" * 32) for seq in range(1, 51)]
        self.assertEqual(self.ingest(store, events, header, since=10), (0, 0, True))
        row = self.host(store)
        self.assertEqual(row["last_seq"], 0)
        for key in ("latest_sample", "latest_sample_seq", "latest_sample_ts"):
            self.assertIsNone(row[key])
        self.assertEqual(len(self.bodies(store)), 2)
        events[2] = self.event(3, "host.sample", {"ok": True, "cores": 2}, epoch="b" * 32)
        self.assertEqual(self.ingest(store, events, header), (50, 0, False))
        self.assertEqual(sum(e["kind"] == "collector.reset" for e in self.bodies(store)), 1)
        self.assertEqual(json.loads(self.host(store)["latest_sample"]), {"ok": True, "cores": 2})
        self.assertEqual(self.host(store)["latest_sample_seq"], 3)

    def test_epoch_reset_since_zero_ingests_normally_and_preserves_gap(self):
        store = self.open_store()
        self.ingest(store, [self.event()])
        self.assertEqual(self.ingest(store, [self.event(3, epoch="b" * 32)],
                                     self.header(first=3, last=3, epoch="b" * 32)), (1, 0, False))
        self.assertEqual([e["kind"] for e in self.bodies(store)],
                         ["heartbeat", "collector.reset", "gap", "heartbeat"])

    def test_latest_sample_only_moves_forward_in_same_epoch(self):
        store = self.open_store()
        self.ingest(store, [self.event(5, "host.sample", {"cores": 5})],
                    self.header(last=5))
        self.ingest(store, [self.event(3, "host.sample", {"cores": 3})],
                    self.header(last=5))
        self.assertEqual(json.loads(self.host(store)["latest_sample"]), {"cores": 5})

    def test_unknown_envelope_and_data_keys_are_removed_and_strings_retruncated(self):
        store = self.open_store()
        event = self.event(cwd="synthetic-folder")
        self.assertEqual(self.ingest(store, [event]), (1, 0, False))
        self.assertNotIn("cwd", self.bodies(store)[0])
        event = self.event(2, "host.sample", {"cwd": "synthetic-folder", "mem_note": "x" * 250,
                                            "sys": {"note": "y" * 250}})
        self.assertEqual(self.ingest(store, [event], self.header(last=2), since=1), (1, 0, False))
        data = self.bodies(store)[1]["data"]
        self.assertNotIn("cwd", data)
        self.assertEqual(data["mem_note"], "x" * 200)
        self.assertEqual(data["sys"]["note"], "y" * 200)

    def test_bad_headers_raise_without_events_or_marking_success(self):
        cases = [dict(host_id="beta"), dict(epoch="bad"), dict(v=2), dict(v=True),
                 dict(boot_id=4), dict(boot_id="x" * 65), dict(first_seq=True),
                 dict(last_seq=True), dict(first_seq=3, last_seq=1),
                 dict(last_seq=10 ** 18), dict(now=float("inf")), dict(now=float("nan"))]
        for index, changes in enumerate(cases):
            with self.subTest(changes=changes):
                store = self.open_store(self.temp / str(index) / "hub.sqlite")
                header = self.header()
                header.update(changes)
                with self.assertRaises(self.module.BadHeader):
                    self.ingest(store, [self.event()], header)
                self.assertEqual(self.bodies(store), [])
                self.assertIsNone(self.host(store)["last_ok"])
                self.assertEqual(self.host(store)["last_error"], "bad header")

    def test_nonfinite_ingest_time_is_bad_header(self):
        store = self.open_store()
        with self.assertRaises(self.module.BadHeader):
            self.ingest(store, [], now=float("nan"))
        self.assertEqual(self.bodies(store), [])

    def test_header_strings_must_be_utf8_storable_and_record_bad_header(self):
        store = self.open_store()
        for field in ("boot_id", "host_id", "epoch"):
            with self.subTest(field=field):
                header = dict(self.header(), **{field: "\ud800"})
                with self.assertRaises(self.module.BadHeader):
                    self.ingest(store, [self.event()], header)
                self.assertEqual(self.bodies(store), [])
                self.assertEqual(self.host(store)["last_error"], "bad header")
                self.assertIsNone(self.host(store)["last_ok"])
                self.assertIsNone(self.host(store)["epoch"])

    def assert_rejected(self, repull=False, **changes):
        store = self.open_store()
        self.assertEqual(self.ingest(store, [self.event(**changes)]), (0, 1, repull))
        self.assertEqual(self.bodies(store), [])

    def test_reject_hub_kind(self):
        self.assert_rejected(kind="gap")

    def test_reject_wrong_host(self):
        self.assert_rejected(host_id="beta")

    def test_reject_wrong_epoch(self):
        self.assert_rejected(epoch="b" * 32)

    def test_reject_sequence_at_or_below_since(self):
        store = self.open_store()
        self.assertEqual(self.ingest(store, [self.event()], self.header(last=2), since=1),
                         (0, 1, False))

    def test_reject_sequence_above_header(self):
        store = self.open_store()
        self.assertEqual(self.ingest(store, [self.event(2)]), (0, 1, False))
        self.assertEqual(self.host(store)["last_seq"], 0)

    def test_reject_nonincreasing_sequences(self):
        store = self.open_store()
        self.assertEqual(self.ingest(store, [self.event(2), self.event(1)], self.header(last=2)),
                         (1, 1, False))

    def test_reject_bool_where_number_is_required(self):
        self.assert_rejected(host_seq=True)

    def test_reject_nan(self):
        self.assert_rejected(ts=float("nan"))

    def test_reject_infinity_even_inside_sample(self):
        self.assert_rejected(kind="host.sample", data={"sys": {"cpu_pct": float("inf")}})

    def test_reject_three_hundred_kib_line(self):
        self.assert_rejected(data={"padding": "x" * (300 * 1024)})

    def test_reject_sample_nested_seven_deep(self):
        data = {"sys": {"a": {"b": {"c": {"d": {"e": {"f": 1}}}}}}}
        self.assert_rejected(kind="host.sample", data=data)

    def test_data_dictionary_keys_are_strings_capped_at_two_hundred_without_truncation(self):
        for index, location in enumerate((lambda value: {"sys": value},
                                           lambda value: {"procs": [{"tool": "codex", "nested": value}]})):
            with self.subTest(location=index):
                store = self.open_store(self.temp / str(index) / "hub.sqlite")
                data = location({"x" * 201: 1})
                self.assertEqual(self.ingest(store, [self.event(kind="host.sample", data=data)]),
                                 (0, 1, False))
                self.assertEqual(self.bodies(store), [])
                allowed = location({"x" * 200: "y" * 201})
                self.assertEqual(self.ingest(store, [self.event(2, "host.sample", allowed)],
                                             self.header(last=2), since=1), (1, 0, False))
                self.assertEqual(self.bodies(store)[0]["data"], location({"x" * 200: "y" * 200}))
        for kind in ("heartbeat", "host.sample"):
            store = self.open_store(self.temp / kind / "hub.sqlite")
            self.assertEqual(self.ingest(store, [self.event(kind=kind, data={"x" * 201: 1})]),
                             (0, 1, False))
            self.assertEqual(self.bodies(store), [])
        with self.assertRaises(ValueError):
            self.module._data("host.sample", {"sys": {7: "value"}})

    def test_reject_sample_over_sixty_four_kib_after_cleaning(self):
        self.assert_rejected(kind="host.sample", data={"procs": ["x" * 200] * 400})

    def test_reject_overlong_source_adapter(self):
        self.assert_rejected(source={"adapter": "x" * 65, "version": "1"})

    def test_required_envelope_fields_and_required_proc_data_are_validated(self):
        cases = [dict(v=True), dict(ts=True), dict(mono=False), dict(boot_id=5),
                 dict(provenance="guessed"), dict(source=[]), dict(data=[]),
                 dict(kind="proc.start", data={"pid": True, "start": 10.0,
                                               "tool": "codex", "label": "lane-1"})]
        for index, changes in enumerate(cases):
            with self.subTest(changes=changes):
                store = self.open_store(self.temp / str(index) / "hub.sqlite")
                self.assertEqual(self.ingest(store, [self.event(**changes)]), (0, 1, False))
                self.assertEqual(self.bodies(store), [])

    def test_optional_token_parts_are_dropped_and_only_known_rate_limit_fields_survive(self):
        store = self.open_store()
        data = {"harness": "codex", "session_id": "synthetic-session", "total_tokens": True,
                "input_tokens": 8, "cwd": "synthetic-folder", "output_tokens": "bad",
                "rate_limits": {"primary": {"used_percent": 2.5, "window_minutes": False,
                                             "resets_at": 200, "cwd": "synthetic-folder"},
                                "unexpected": {"used_percent": 8}}}
        self.assertEqual(self.ingest(store, [self.event(kind="token.usage", data=data)]), (1, 0, False))
        self.assertEqual(self.bodies(store)[0]["data"],
                         {"harness": "codex", "session_id": "synthetic-session", "input_tokens": 8,
                          "rate_limits": {"primary": {"used_percent": 2.5, "resets_at": 200}}})

    def test_token_usage_omits_empty_rate_limits_and_empty_windows(self):
        cases = [({}, {}),
                 ({"primary": {}, "secondary": {}}, {}),
                 ({"primary": {"window_minutes": False},
                   "secondary": {"used_percent": "bad", "resets_at": None}}, {}),
                 ({"primary": {"used_percent": 0}, "secondary": {}},
                  {"rate_limits": {"primary": {"used_percent": 0}}}),
                 ({"primary": {}, "secondary": {"window_minutes": 0, "resets_at": 0}},
                  {"rate_limits": {"secondary": {"window_minutes": 0, "resets_at": 0}}}),
                 ({"unexpected": {"used_percent": 1}}, {}),
                 (None, {}), ([], {})]
        for index, (limits, expected) in enumerate(cases):
            with self.subTest(limits=limits):
                store = self.open_store(self.temp / str(index) / "hub.sqlite")
                self.assertEqual(self.ingest(store, [self.event(kind="token.usage", data={
                    "rate_limits": limits})]), (1, 0, False))
                self.assertEqual(self.bodies(store)[0]["data"], expected)

    def test_remaining_collector_data_shapes_and_optional_claude_strings(self):
        store = self.open_store()
        cases = [("session.start", {"harness": "codex", "session_id": "s", "version": "1"}),
                 ("session.update", {"harness": "claude", "pid": 7, "name": 9}),
                 ("session.end", {"harness": "claude", "pid": 7}),
                 ("turn.start", {"harness": "codex", "session_id": "s", "turn_id": "t"}),
                 ("turn.end", {"harness": "codex", "session_id": "s", "turn_id": "t", "duration_ms": 4}),
                 ("adapter.unsupported", {"adapter": "codex-rollout", "reason": "line too long"})]
        events = [self.event(i + 1, kind, data) for i, (kind, data) in enumerate(cases)]
        self.assertEqual(self.ingest(store, events, self.header(last=6)), (6, 0, False))
        self.assertEqual(self.bodies(store)[1]["data"]["name"], "")
        self.assertEqual(self.bodies(store)[2]["data"]["status"], "")

    def test_malformed_json_and_nonobjects_are_rejected_without_poisoning_transaction(self):
        store = self.open_store()
        lines = [b"{", b"[]", b"null", b"\xff", json.dumps(self.event()).encode()]
        self.assertEqual(store.ingest("alpha", self.header(), lines, 0, 100.0), (1, 4, False))

    def test_transaction_rolls_back_if_line_source_raises(self):
        store = self.open_store()
        def lines():
            yield json.dumps(self.event())
            raise RuntimeError("synthetic reader failure")
        with self.assertRaises(RuntimeError):
            store.ingest("alpha", self.header(last=2), lines(), 0, 100.0)
        self.assertEqual(self.bodies(store), [])
        self.assertEqual(store.db.execute("SELECT COUNT(*) FROM hosts").fetchone()[0], 0)

    def test_ingest_from_multiple_threads_uses_one_connection_safely(self):
        store = self.open_store()
        errors = []
        def ingest():
            try:
                self.ingest(store, [self.event()])
            except Exception as error:
                errors.append(error)
        threads = [threading.Thread(target=ingest) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=5)
            self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(len(self.bodies(store)), 1)

    def test_readers_can_run_while_reply_lines_are_parsed_and_validated(self):
        for stage in ("parse", "validate"):
            with self.subTest(stage=stage):
                store = self.open_store(self.temp / stage / "hub.sqlite")
                entered, release, read_done = threading.Event(), threading.Event(), threading.Event()
                errors, reads = [], []
                original = getattr(self.module, "_envelope" if stage == "validate" else "_parse_int")

                def slow(*args):
                    entered.set()
                    if not release.wait(5):
                        raise AssertionError("validation release timed out")
                    return original(*args)

                def ingest():
                    try:
                        self.ingest(store, [self.event()])
                    except Exception as error:
                        errors.append(error)

                def read():
                    try:
                        reads.append(store.snapshot(100.0, 3))
                    except Exception as error:
                        errors.append(error)
                    finally:
                        read_done.set()

                target = "_envelope" if stage == "validate" else "_parse_int"
                with mock.patch.object(self.module, target, side_effect=slow):
                    writer = threading.Thread(target=ingest)
                    reader = threading.Thread(target=read)
                    writer.start()
                    try:
                        self.assertTrue(entered.wait(5))
                        reader.start()
                        completed_before_release = read_done.wait(0.5)
                    finally:
                        release.set()
                        writer.join(timeout=5)
                        if reader.ident is not None:
                            reader.join(timeout=5)
                    self.assertFalse(writer.is_alive())
                    self.assertFalse(reader.is_alive())
                self.assertTrue(completed_before_release, "reply validation held the store lock")
                self.assertEqual(errors, [])
                self.assertEqual(reads, [{"last_id": 0, "store_id": store.store_id(), "attention": [], "attention_closers": [], "handoffs": [], "hosts": {},
                                          "deploy": {"collector_code": store.collector_code}}])
                self.assertEqual(len(self.bodies(store)), 1)

    def test_record_error_stores_short_kind_without_marking_host_ok(self):
        store = self.open_store()
        store.record_error("alpha", "timeout", 100.0)
        self.assertEqual(self.host(store)["last_error"], "timeout")
        self.assertIsNone(self.host(store)["last_ok"])
        self.assertEqual(self.host(store)["stale_since"], 100.0)
        for kind in ("bad header", "not initialized", "refused", "exit -9", "exit 255"):
            store.record_error("alpha", kind, 110.0)
            self.assertEqual(self.host(store)["last_error"], kind)
        for kind in ("x" * 100, "error synthetic-folder/secret", "timeout\nextra"):
            with self.assertRaises(ValueError):
                store.record_error("alpha", kind, 120.0)
        self.assertEqual(self.host(store)["last_error"], "exit 255")

    def test_configured_host_id_is_validated_before_every_public_write(self):
        store = self.open_store()
        self.ingest(store, [self.event()])
        before = store.snapshot(100.0, 3)
        changes = store.db.total_changes
        for method in ("ingest", "record_error", "mark_ok"):
            for host_id in (None, 7, [], "", "Alpha", "alpha\n", "x" * 33):
                with self.subTest(method=method, host_id=host_id):
                    with self.assertRaises(ValueError) as raised:
                        if method == "ingest":
                            store.ingest(host_id, self.header(), [], 0, 100.0)
                        elif method == "record_error":
                            store.record_error(host_id, "timeout", 100.0)
                        else:
                            store.mark_ok(host_id, 100.0, 100.0, 100.0, 100.0)
                    self.assertNotIsInstance(raised.exception, self.module.BadHeader)
                    self.assertEqual(store.db.total_changes, changes)
                    self.assertEqual(store.snapshot(100.0, 3), before)
                    self.assertEqual(len(self.bodies(store)), 1)

    def test_mark_ok_uses_midpoint_offsets_and_discards_roundtrips_over_two_seconds(self):
        store = self.open_store()
        store.record_error("alpha", "timeout", 90.0)
        store.mark_ok("alpha", 101.0, 100.0, 102.0, 96.0)
        self.assertEqual(self.host(store)["last_ok"], 101.0)
        self.assertIsNone(self.host(store)["stale_since"])
        self.assertEqual(self.host(store)["offset_s"], 5.0)
        store.mark_ok("alpha", 105.0, 103.0, 105.1, 0.0)
        self.assertEqual(self.host(store)["last_ok"], 105.0)
        self.assertEqual(json.loads(self.host(store)["offsets_json"]), [5.0])

    def test_mark_ok_median_keeps_only_last_twenty_offsets(self):
        store = self.open_store()
        for offset in range(25):
            store.mark_ok("alpha", 200.0, 200.0, 200.0, 200.0 - offset)
        self.assertEqual(json.loads(self.host(store)["offsets_json"]), list(range(5, 25)))
        self.assertEqual(self.host(store)["offset_s"], 14.5)

    def test_mark_ok_rejects_nonfinite_times_without_changing_success_or_offsets(self):
        store = self.open_store()
        store.mark_ok("alpha", 100.0, 100.0, 100.0, 100.0)
        before = tuple(self.host(store))
        for values in ((float("nan"), 100.0, 100.0, 100.0),
                       (100.0, float("inf"), 100.0, 100.0),
                       (100.0, 100.0, 100.0, float("nan"))):
            with self.assertRaises(ValueError):
                store.mark_ok("alpha", *values)
            self.assertEqual(tuple(self.host(store)), before)

    def test_snapshot_empty_shape_and_never_successful_host_creation_time(self):
        store = self.open_store()
        self.assertEqual(store.snapshot(100.0, 3),
                         {"last_id": 0, "store_id": store.store_id(), "attention": [], "attention_closers": [], "handoffs": [], "hosts": {},
                          "deploy": {"collector_code": store.collector_code}})
        store.record_error("alpha", "timeout", 100.0)
        store.record_error("alpha", "timeout", 110.0)
        self.assertEqual(store.snapshot(120.0, 3), {"last_id": 0, "store_id": store.store_id(), "attention": [], "attention_closers": [], "handoffs": [],
            "deploy": {"collector_code": store.collector_code}, "hosts": {
            "alpha": {"last_seq": 0, "stale": True, "stale_since": 100.0,
                      "offset_s": None, "sample_fresh": False, "latest_sample": None, "worktrees": None,
                      "vitals": [], "collector": None, "harness": {}}}})

    def test_snapshot_derives_pull_staleness_at_three_intervals(self):
        store = self.open_store()
        store.mark_ok("alpha", 100.0, 100.0, 100.0, 100.0)
        fresh = store.snapshot(109.0, 3)["hosts"]["alpha"]
        self.assertFalse(fresh["stale"])
        self.assertIsNone(fresh["stale_since"])
        stale = store.snapshot(109.001, 3)["hosts"]["alpha"]
        self.assertTrue(stale["stale"])
        self.assertEqual(stale["stale_since"], 109.0)
        self.assertIsNone(self.host(store)["stale_since"])
        store.mark_ok("alpha", 110.0, 110.0, 110.0, 110.0)
        self.assertFalse(store.snapshot(110.0, 3)["hosts"]["alpha"]["stale"])

    def test_sample_freshness_uses_offset_and_ninety_second_boundary_independently(self):
        store = self.open_store()
        self.ingest(store, [self.event(kind="host.sample", data={"ok": True})])
        store.mark_ok("alpha", 110.0, 110.0, 110.0, 100.0)
        host = store.snapshot(200.0, 3)["hosts"]["alpha"]
        self.assertTrue(host["stale"])
        self.assertTrue(host["sample_fresh"])
        self.assertEqual(host["latest_sample"], {"ok": True})
        self.assertEqual(store.snapshot(200.0, 3)["last_id"], 1)
        self.assertFalse(store.snapshot(200.001, 3)["hosts"]["alpha"]["sample_fresh"])

    def test_snapshot_returns_independent_samples_and_supports_other_threads(self):
        store = self.open_store()
        self.ingest(store, [self.event(kind="host.sample", data={"sys": {"cores": [1]}})])
        first = store.snapshot(100.0, 3)
        first["hosts"]["alpha"]["latest_sample"]["sys"]["cores"].append(2)
        results = []
        thread = threading.Thread(target=lambda: results.append(store.snapshot(100.0, 3)))
        thread.start()
        thread.join(timeout=5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(results[0]["hosts"]["alpha"]["latest_sample"], {"sys": {"cores": [1]}})

    def test_event_reads_include_envelope_id_ingest_time_and_respect_cursor_and_limit(self):
        store = self.open_store()
        self.assertEqual(store.id_range(), (0, 0))
        self.assertEqual(store.events_since(0, 5), [])
        self.ingest(store, [self.event(), self.event(2), self.event(3)], self.header(last=3), now=120.0)
        self.assertEqual(store.id_range(), (1, 3))
        self.assertEqual(store.events_since(1, 1), [dict(self.event(2), id=2, ts_ingest=120.0)])
        self.assertEqual([e["id"] for e in store.events_since(1, 20)], [2, 3])
        self.assertEqual(store.events_since(3, 20), [])
        self.assertEqual(store.events_since(0, 0), [])

    def test_event_reads_from_other_threads_are_detached_and_strictly_serializable(self):
        store = self.open_store()
        self.ingest(store, [self.event(kind="host.sample", data={"mem_note": "line\nnext"})])
        events = []
        thread = threading.Thread(target=lambda: events.extend(store.events_since(0, 10)))
        thread.start()
        thread.join(timeout=5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(len(events), 1)
        self.assertIn("line\\nnext", json.dumps(events, allow_nan=False))
        events[0]["data"]["mem_note"] = "changed"
        self.assertEqual(store.events_since(0, 1)[0]["data"]["mem_note"], "line\nnext")

    def sample(self, store, seq, now, cpu=None, mem=None, load=None):
        self.ingest(store, [self.event(seq, "host.sample", {
            "sys": {"cpu_pct": cpu}, "mem_used_pct": mem, "load": [load]}, ts=now)],
            self.header(last=seq), since=seq - 1, now=now)

    def rollups(self, store):
        return [tuple(row) for row in store.db.execute(
            "SELECT host_id,res,bucket,cpu_pct,mem_pct,load1,n FROM rollups ORDER BY res, bucket")]

    def test_rollup_only_closed_buckets_numeric_means_nulls_and_weighted_nine_hundred(self):
        store = self.open_store()
        self.sample(store, 1, 1.0, cpu=10, mem=None, load=1)
        self.sample(store, 2, 2.0, cpu=30, mem=60, load=3)
        self.sample(store, 3, 61.0, cpu=80, mem=90, load=5)
        self.sample(store, 4, 121.0, cpu=True, mem="bad", load=None)
        store.rollup(59.0)
        self.assertEqual(self.rollups(store), [])
        store.rollup(60.0)
        self.assertEqual(self.rollups(store), [("alpha", 60, 0.0, 20.0, 60.0, 2.0, 2)])
        store.rollup(899.0)
        self.assertEqual(len(self.rollups(store)), 3)
        self.assertEqual(self.rollups(store)[2], ("alpha", 60, 120.0, None, None, None, 1))
        store.rollup(900.0)
        self.assertEqual(self.rollups(store)[3], ("alpha", 900, 0.0, 40.0, 70.0, 3.0, 4))
        self.assertEqual(self.host(store)["rollup_wm_60"], 840.0)
        self.assertEqual(self.host(store)["rollup_wm_900"], 0.0)

    def test_rollup_then_prune_past_day_then_rollup_preserves_old_buckets(self):
        store = self.open_store()
        self.sample(store, 1, 1.0, cpu=10, mem=None, load=1)
        self.sample(store, 2, 2.0, cpu=30, mem=60, load=3)
        store.rollup(900.0)
        before = self.rollups(store)
        self.assertEqual(before[0], ("alpha", 60, 0.0, 20.0, 60.0, 2.0, 2))
        store.prune(90000.0)
        self.assertEqual(store.events_since(0, 100), [])
        store.rollup(90000.0)
        self.assertEqual(self.rollups(store), before)

    def test_late_samples_behind_watermark_do_not_rewrite_closed_buckets(self):
        store = self.open_store()
        self.sample(store, 1, 1.0, cpu=10)
        store.rollup(120.0)
        before = self.rollups(store)
        self.sample(store, 2, 2.0, cpu=90)
        store.rollup(900.0)
        self.assertEqual(self.rollups(store)[0], before[0])
        self.assertEqual(self.rollups(store)[1], ("alpha", 900, 0.0, 10.0, None, None, 1))

    def test_prune_strict_event_boundaries_and_id_range(self):
        store = self.open_store()
        now = 4000000.0
        self.sample(store, 1, now - 86400 - 0.001, cpu=1)
        self.sample(store, 2, now - 86400, cpu=2)
        self.ingest(store, [self.event(3)], self.header(last=3), since=2, now=now - 30 * 86400 - 0.001)
        self.ingest(store, [self.event(4)], self.header(last=4), since=3, now=now - 30 * 86400)
        store.prune(now)
        self.assertEqual([e["host_seq"] for e in store.events_since(0, 100)], [2, 4])
        self.assertEqual(store.id_range(), (2, 4))
        store.prune(now + 366 * 86400)
        self.assertEqual(store.id_range(), (0, 0))

    def test_prune_strict_rollup_boundaries(self):
        store = self.open_store()
        now = 40000000
        self.sample(store, 1, 60, cpu=10)
        store.rollup(900)
        with store.lock, store.db:
            store.db.execute("DELETE FROM rollups")
            for res, days in ((60, 30), (900, 365)):
                boundary = now - days * 86400
                for bucket in (boundary - 0.001, boundary):
                    store.db.execute("""INSERT INTO rollups
                        (host_id,res,bucket,cpu_pct,mem_pct,load1,n) VALUES (?, ?, ?, ?, ?, ?, ?)""",
                                     ("alpha", res, bucket, 1, 2, 3, 1))
        store.prune(now)
        self.assertEqual([(row[1], row[2]) for row in self.rollups(store)],
                         [(60, now - 30 * 86400), (900, now - 365 * 86400)])

    def test_rollup_uses_ingest_time_not_host_clock_and_persists_watermarks(self):
        path = self.temp / "state" / "hub.sqlite"
        store = self.open_store(path)
        self.ingest(store, [self.event(kind="host.sample", data={"sys": {"cpu_pct": 10}},
                                      ts=90000.0)], now=1.0)
        store.rollup(60.0)
        self.assertEqual(self.rollups(store), [("alpha", 60, 0.0, 10.0, None, None, 1)])
        reopened = self.open_store(path)
        self.assertEqual(self.host(reopened)["rollup_wm_60"], 0.0)
        reopened.rollup(900.0)
        self.assertEqual(self.rollups(reopened)[0], ("alpha", 60, 0.0, 10.0, None, None, 1))

    def test_storage_failure_rolls_back_whole_ingest_instead_of_rejecting_one_event(self):
        store = self.open_store()
        store.db.execute("""CREATE TRIGGER synthetic_failure BEFORE INSERT ON events
            WHEN NEW.host_seq = 2 BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END""")
        with self.assertRaises(sqlite3.DatabaseError):
            self.ingest(store, [self.event(), self.event(2)], self.header(last=2))
        self.assertEqual(self.bodies(store), [])
        self.assertEqual(store.snapshot(100.0, 3),
                         {"last_id": 0, "store_id": store.store_id(), "attention": [], "attention_closers": [], "handoffs": [], "hosts": {},
                          "deploy": {"collector_code": store.collector_code}})

    def test_sqlite_integer_overflow_rejects_one_line_and_next_pull_is_unaffected(self):
        for index, timestamp in enumerate((10 ** 20, 2 ** 63, -(2 ** 63) - 1)):
            for kind in ("heartbeat", "host.sample"):
                with self.subTest(timestamp=timestamp, kind=kind):
                    store = self.open_store(self.temp / str(index) / kind / "hub.sqlite")
                    events = [self.event(), self.event(2, kind, ts=timestamp), self.event(3)]
                    self.assertEqual(self.ingest(store, events, self.header(last=3)), (2, 1, False))
                    self.assertEqual(self.host(store)["last_seq"], 3)
                    self.assertIsNone(self.host(store)["latest_sample"])
                    self.assertEqual(self.ingest(store, [self.event(4)], self.header(last=4),
                                                 since=3), (1, 0, False))
                    self.assertEqual([body["host_seq"] for body in self.bodies(store)], [1, 3, 4])
        store = self.open_store(self.temp / "boundaries" / "hub.sqlite")
        self.assertEqual(self.ingest(store, [self.event(ts=2 ** 63 - 1),
                                             self.event(2, ts=-(2 ** 63))],
                                     self.header(last=2)), (2, 0, False))

    def test_sample_with_six_nested_containers_is_accepted(self):
        store = self.open_store()
        data = {"sys": {"a": {"b": {"c": {"d": {"e": 1}}}}}}
        self.assertEqual(self.ingest(store, [self.event(kind="host.sample", data=data)]), (1, 0, False))
        self.assertEqual(self.bodies(store)[0]["data"], data)

    def test_exponent_overflow_in_optional_token_number_is_rejected(self):
        store = self.open_store()
        event = self.event(kind="token.usage", data={"rate_limits": {"primary": {"used_percent": 1.0}}})
        line = json.dumps(event).replace('"used_percent": 1.0', '"used_percent": 1e999')
        self.assertEqual(store.ingest("alpha", self.header(), [line], 0, 100.0), (0, 1, False))
        self.assertEqual(self.bodies(store), [])

    def test_integer_parser_is_bounded_and_only_rebuilt_bodies_are_serialized(self):
        store = self.open_store()
        valid = self.event(extra="discarded")
        with mock.patch.object(self.module.json, "loads", wraps=json.loads) as loads:
            with mock.patch.object(self.module, "_json", wraps=self.module._json) as serialize:
                self.assertEqual(self.ingest(store, [valid]), (1, 0, False))
        hook = loads.call_args.kwargs.get("parse_int")
        self.assertIsNotNone(hook, "every event line must supply a bounded parse_int hook")
        self.assertEqual(hook("9" * 20), int("9" * 20))
        for literal in ("9" * 21, "9" * 10000, "-" + "9" * 21):
            with self.subTest(length=len(literal)):
                self.assertIs(hook(literal), self.module._INTEGER_TOO_LONG)
        self.assertTrue(serialize.call_args_list)
        for call in serialize.call_args_list:
            self.assertNotIn("extra", call.args[0])
        oversized = json.dumps(self.event(2, extra=0)).replace('"extra": 0', '"extra": ' + "9" * 10000)
        self.assertEqual(store.ingest("alpha", self.header(last=2), [oversized], 1, 100.0),
                         (0, 1, False))
        self.assertEqual(self.host(store)["last_seq"], 2)
        for index, suffix in enumerate(('"extra": 1e999', '"extra": {"nested": [1e999]}')):
            with self.subTest(nonfinite=index):
                line = json.dumps(self.event(2, extra=0)).replace('"extra": 0', suffix)
                self.assertEqual(store.ingest("alpha", self.header(last=2), [line], 1, 100.0),
                                 (0, 1, False))
        self.assertEqual([body["host_seq"] for body in self.bodies(store)], [1])

    def test_oversized_integer_rejection_preserves_valid_sequence_cursor(self):
        store = self.open_store()
        for seq, field in enumerate(("extra", "data", "host_seq"), 1):
            event = self.event(seq)
            event[field] = {"nested": [0]} if field == "data" else 0
            line = json.dumps(event).replace('0', '9' * 10000, 1) if field == "host_seq" else None
            if field != "host_seq":
                line = json.dumps(event).replace(': 0', ': ' + '9' * 10000)
                if field == "data":
                    line = json.dumps(event).replace('[0]', '[' + '9' * 10000 + ']')
            expected_cursor = seq if field != "host_seq" else seq - 1
            self.assertEqual(store.ingest("alpha", self.header(last=seq), [line], seq - 1, 100.0),
                             (0, 1, False))
            self.assertEqual(self.host(store)["last_seq"], expected_cursor)
        self.assertEqual(self.bodies(store), [])

    def test_large_finite_offsets_keep_a_finite_even_median(self):
        store = self.open_store()
        for _ in range(2):
            store.mark_ok("alpha", 100.0, 100.0, 100.0, -1e308)
        self.assertEqual(self.host(store)["offset_s"], 1e308)
        json.dumps(store.snapshot(100.0, 3), allow_nan=False)

    def test_python39_syntax_guard_for_present_lane_files(self):
        def issues(source):
            try:
                tree = ast.parse(source)
            except SyntaxError:
                return ["syntax"]
            found = []
            for node in ast.walk(tree):
                if type(node).__name__ == "Match":
                    found.append("match")
                if isinstance(node, (ast.With, ast.AsyncWith)) and len(node.items) > 1:
                    segment = ast.get_source_segment(source, node)
                    if re.match(r"(?:async\s+)?with\s*\(", segment):
                        found.append("parenthesized with")
                annotations = []
                if isinstance(node, ast.arg) and node.annotation is not None:
                    annotations.append(node.annotation)
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.returns is not None:
                    annotations.append(node.returns)
                if isinstance(node, ast.AnnAssign):
                    annotations.append(node.annotation)
                for annotation in annotations:
                    if any(isinstance(part, ast.BinOp) and isinstance(part.op, ast.BitOr)
                           for part in ast.walk(annotation)):
                        found.append("union annotation")
            return found
        # Coverage mandated by the design; the examples prove the guard can detect each ban.
        for source in ("match x:\n    case 1: pass\n", "with (a(), b()):\n    pass\n",
                       "def f(x: int | str) -> int: pass\n", "x: int | str = 1\n"):
            self.assertTrue(issues(source))
        paths = list((ROOT / "skill" / "scripts").glob("hub_*.py"))
        paths.append(ROOT / "skill" / "scripts" / "live.py")
        paths.append(ROOT / "skill" / "scripts" / "snapshot.py")
        paths += list((ROOT / "tests").glob("test_hub_*.py"))
        for path in paths:
            with self.subTest(file=path.name):
                self.assertEqual(issues(path.read_text()), [])


if __name__ == "__main__":
    unittest.main()
