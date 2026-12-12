"""SP1 activity rollups; invented fixtures, no sockets or real probes."""
import contextlib
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skill" / "scripts"))
import hub_store
from tests.registry_isolation import isolated_registry


@isolated_registry
class ActivityRollupTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        for target in ("snapshot.probe", "subprocess.Popen", "subprocess.run"):
            self.stack.enter_context(mock.patch(target, side_effect=AssertionError("external operation")))
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))

    def store(self, path=None):
        store = hub_store.Store(path or self.temp / "state" / "hub.sqlite")
        self.addCleanup(store.db.close)
        return store

    def add(self, store, now, kind="host.sample", data=None, host="alpha"):
        seq = store.db.execute("SELECT COALESCE(MAX(host_seq), 0) + 1 FROM events WHERE host_id=?",
                               (host,)).fetchone()[0]
        event = dict(v=1, host_id=host, epoch="a" * 32, boot_id="boot-1", host_seq=seq,
                     ts=99999, mono=1, kind=kind, provenance="observed",
                     source={"adapter": "sampler" if kind == "host.sample" else "collector", "version": "1"},
                     data={} if data is None else data)
        header = dict(v=1, host_id=host, epoch="a" * 32, boot_id="boot-1",
                      first_seq=1, last_seq=seq, now=now)
        self.assertEqual(store.ingest(host, header, [json.dumps(event)], seq - 1, now), (1, 0, False))

    def activity(self, store):
        return [tuple(row) for row in store.db.execute(
            "SELECT host_id,res,bucket,busy,events,n FROM rollups ORDER BY host_id,res,bucket")]

    def test_minute_busy_counts_groups_and_averages_samples_not_processes(self):
        store = self.store()
        self.add(store, 1, data={"procs": [
            {"tool": "codex", "act": "busy", "n": 20, "pids": [7, 8]},
            {"tool": "claude", "act": "busy"},
            {"tool": "agy", "act": "wait"}, {"tool": "codex", "act": "idle"},
            {"tool": "claude"}]})
        self.add(store, 59.5, data={"procs": [{"tool": "codex", "act": "busy"}]})
        self.add(store, 60, data={"procs": []})
        store.rollup(60)
        self.assertEqual(self.activity(store), [("alpha", 60, 0, 1.5, 0, 2)])
        store.rollup(120)
        self.assertEqual(self.activity(store), [("alpha", 60, 0, 1.5, 0, 2),
                                                ("alpha", 60, 60, 0, 0, 1)])

    def test_event_only_minutes_unknown_busy_and_empty_minutes_absent(self):
        store = self.store()
        self.add(store, 1, "turn.start", {"harness": "codex", "session_id": "s-1", "turn_id": "t-1"})
        self.add(store, 2, "heartbeat")
        self.add(store, 61, "heartbeat")
        self.add(store, 121, "turn.start", {"harness": "codex", "session_id": "s-1", "turn_id": "t-2"})
        self.add(store, 122, data={"procs": []})
        self.add(store, 181, "heartbeat", host="beta")
        store.rollup(900)
        self.assertEqual(self.activity(store), [
            ("alpha", 60, 0, None, 1, 0), ("alpha", 60, 120, 0, 1, 1),
            ("alpha", 900, 0, 0, 2, 1)])

    def test_failed_process_samples_remain_unknown_and_do_not_dilute_busy_mean(self):
        # Review 220 reproduction: unavailable process data is not idle activity.
        store = self.store()
        self.add(store, 10, data={"ok": True, "sys": {"cpu_pct": 10}, "procs": None})
        self.add(store, 70, data={"procs": [{"tool": "codex", "act": "busy"}] * 2})
        self.add(store, 80, data={"ok": True, "procs": None})
        self.add(store, 130, data={"ok": True, "procs": "unavailable"})
        store.rollup(180)
        rows = [tuple(row) for row in store.db.execute(
            "SELECT bucket,cpu_pct,busy,events,n FROM rollups ORDER BY bucket")]
        self.assertEqual(rows, [(0, 10, None, 0, 1), (60, None, 2, 0, 2),
                                (120, None, None, 0, 1)])
        store.rollup(900)
        self.assertEqual(self.activity(store)[-1], ("alpha", 900, 0, 2, 0, 4))

    def test_only_list_process_samples_contribute_to_busy_but_all_samples_keep_metrics(self):
        cases = ({}, {"procs": None}, {"procs": "unavailable"}, {"procs": {}},
                 {"procs": False}, {"procs": 7})
        for index, process_data in enumerate(cases):
            with self.subTest(process_data=process_data):
                store = self.store(self.temp / str(index) / "hub.sqlite")
                self.add(store, 1, data=dict(process_data, sys={"cpu_pct": 10},
                                            mem_used_pct=20, load=[1, 2, 3]))
                self.add(store, 61, data={"procs": [{"tool": "codex", "act": "busy"}] * 2,
                                         "sys": {"cpu_pct": 30}, "mem_used_pct": 40, "load": [3, 4, 5]})
                self.add(store, 62, data=dict(process_data, sys={"cpu_pct": 50},
                                             mem_used_pct=60, load=[5, 6, 7]))
                self.add(store, 121, data={"procs": []})
                store.rollup(900)
                rows = [tuple(row) for row in store.db.execute(
                    "SELECT bucket,cpu_pct,mem_pct,load1,busy,events,n "
                    "FROM rollups WHERE res=60 ORDER BY bucket")]
                self.assertEqual(rows, [(0, 10, 20, 1, None, 0, 1),
                                        (60, 40, 50, 4, 2, 0, 2),
                                        (120, None, None, None, 0, 0, 1)])
                self.assertAlmostEqual(self.activity(store)[-1][3], 4 / 3)

    def test_persisted_non_list_process_data_is_unknown(self):
        # Exercise the rollup guard independently of ingestion's normalization.
        for index, procs in enumerate((None, "unavailable", {}, False, 7)):
            with self.subTest(procs=procs):
                store = self.store(self.temp / str(index) / "hub.sqlite")
                self.add(store, 1, data={"procs": []})
                with store.db:
                    store.db.execute("UPDATE events SET body=? WHERE kind='host.sample'",
                                     (json.dumps({"data": {"procs": procs}}),))
                store.rollup(900)
                self.assertEqual(self.activity(store), [("alpha", 60, 0, None, 0, 1),
                                                       ("alpha", 900, 0, None, 0, 1)])

    def test_every_counted_kind_and_no_other_kind_contributes(self):
        # Persisted fixtures isolate the rollup allow-list from ingestion's schemas.
        # A removed allow-list member or any widened allow-list must fail this test.
        counted = ("tool.start", "tool.end", "turn.start", "turn.end", "turn.stop",
                   "subagent.start", "subagent.stop", "message.send", "approval.wait",
                   "task.create", "task.done", "session.start", "session.end", "handoff", "compaction")
        ignored = ("collector.start", "heartbeat", "host.vitals", "proc.start", "proc.exit",
                   "session.update", "token.usage", "adapter.unsupported", "accounts.reading",
                   "context.reading", "git.worktrees", "gap", "collector.reset", "hub.gap",
                   "unknown.kind", "tool.start.extra")
        for index, kind in enumerate(counted + ignored):
            with self.subTest(kind=kind):
                store = self.store(self.temp / str(index) / "hub.sqlite")
                self.add(store, 1, data={"procs": []})
                with store.lock, store.db:
                    store.db.execute("""INSERT INTO events (host_id,kind,ts_ingest,body)
                        VALUES (?, ?, ?, ?)""", ("alpha", kind, 2, json.dumps({"data": {}})))
                store.rollup(900)
                count = 1 if kind in counted else 0
                self.assertEqual(self.activity(store), [("alpha", 60, 0, 0, count, 1),
                                                       ("alpha", 900, 0, 0, count, 1)])

    def test_nine_hundred_weights_busy_by_samples_sums_events_and_keeps_hosts_separate(self):
        store = self.store()
        self.add(store, 1, data={"procs": [{"tool": "codex", "act": "busy"}]})
        self.add(store, 2, data={"procs": [{"tool": "codex", "act": "busy"}]})
        self.add(store, 61, data={"procs": [{"tool": "codex", "act": "busy"}] * 4})
        self.add(store, 62, "turn.start", {"harness": "codex", "session_id": "s-1", "turn_id": "t-1"})
        self.add(store, 121, "turn.start", {"harness": "codex", "session_id": "s-1", "turn_id": "t-2"})
        self.add(store, 122, "turn.start", {"harness": "codex", "session_id": "s-1", "turn_id": "t-3"})
        self.add(store, 899, "turn.start", {"harness": "codex", "session_id": "s-1", "turn_id": "t-4"}, host="beta")
        store.rollup(899)
        self.assertFalse(any(row[1] == 900 for row in self.activity(store)))
        store.rollup(900)
        coarse = [row for row in self.activity(store) if row[1] == 900]
        self.assertEqual(coarse, [("alpha", 900, 0, 2, 3, 3), ("beta", 900, 0, None, 1, 0)])
        before = self.activity(store)
        store.prune(90000)
        store.rollup(90000)
        self.assertEqual(self.activity(store), before)

    def test_migration_preserves_legacy_rows_as_unknown_and_is_idempotent(self):
        path = self.temp / "legacy.sqlite"
        with contextlib.closing(sqlite3.connect(str(path))) as db, db:
            db.execute("""CREATE TABLE rollups (host_id TEXT, res INTEGER, bucket REAL,
                cpu_pct REAL, mem_pct REAL, load1 REAL, n INTEGER,
                PRIMARY KEY(host_id, res, bucket))""")
            db.executemany("INSERT INTO rollups VALUES (?, ?, ?, ?, ?, ?, ?)",
                           [("alpha", 60, 0, 10, 20, 1, 3),
                            ("alpha", 900, 0, 30, 40, 2, 5)])
        store = self.store(path)
        columns = {row[1] for row in store.db.execute("PRAGMA table_info(rollups)")}
        self.assertTrue({"busy", "events"} <= columns, "activity columns must migrate in place")
        expected = [("alpha", 60, 0, 10, 20, 1, 3, None, None),
                    ("alpha", 900, 0, 30, 40, 2, 5, None, None)]
        self.assertEqual([tuple(row) for row in store.db.execute(
            "SELECT host_id,res,bucket,cpu_pct,mem_pct,load1,n,busy,events FROM rollups ORDER BY res")], expected)
        reopened = self.store(path)
        self.assertEqual([tuple(row) for row in reopened.db.execute(
            "SELECT host_id,res,bucket,cpu_pct,mem_pct,load1,n,busy,events FROM rollups ORDER BY res")], expected)

    def test_new_coarse_bucket_with_legacy_input_keeps_activity_unknown(self):
        store = self.store()
        self.add(store, 960, data={"sys": {"cpu_pct": 90},
                                   "procs": [{"tool": "codex", "act": "busy"}]})
        with store.db:
            store.db.execute("""INSERT INTO rollups
                (host_id,res,bucket,cpu_pct,mem_pct,load1,n) VALUES ('alpha',60,900,30,20,1,3)""")
        store.rollup(1800)
        row = store.db.execute("SELECT busy,events,n,cpu_pct FROM rollups WHERE res=900").fetchone()
        # A legacy minute is unknown, so a partial activity total is not advertised.
        self.assertEqual(tuple(row), (None, None, 4, 45))


if __name__ == "__main__":
    unittest.main()
