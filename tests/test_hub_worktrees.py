"""PW2 hub validation, durable latest inventories and authenticated snapshots."""
import ast
import copy
import json
import sqlite3
import unittest

from unittest.mock import patch

from tests import test_hub_store as base
from tests import test_hub_routes as routes
from tests.test_collector_worktrees import data, hostile_data, invalid_heads
from tests.test_collector_syntax import violations, ROOT


class WorktreeStoreTests(unittest.TestCase):
    setUp = base.StoreTests.setUp
    open_store = base.StoreTests.open_store
    event = base.StoreTests.event
    header = base.StoreTests.header
    ingest = base.StoreTests.ingest

    def inventory(self, seq=1, value=None, epoch="a" * 32, host="alpha"):
        return self.event(seq, "git.worktrees", data() if value is None else value,
                          epoch=epoch, host_id=host, source={"adapter": "sampler", "version": "1"})

    def test_commit_fields_revalidated_and_refusals_counted_without_losing_latest(self):
        store = self.open_store()
        value = data()
        value['repos'][0]['main_head'] = '0123abc'
        value['repos'][0]['worktrees'][0]['head'] = 'abcdef0'
        self.assertEqual(self.ingest(store, [self.inventory(value=value)]), (1, 0, False))
        bad = [self.inventory(i, v) for i, v in enumerate(invalid_heads(), 2)]
        self.assertEqual(self.ingest(store, bad, self.header(last=27), since=1), (0, 26, False))
        self.assertEqual(store.snapshot(100, 3)['hosts']['alpha']['worktrees'], value)

    def test_hub_revalidates_every_field_without_repair_and_keeps_prior_inventory(self):
        store = self.open_store()
        self.assertEqual(self.ingest(store, [self.inventory()]), (1, 0, False))
        for seq, value in enumerate(hostile_data(), 2):
            with self.subTest(value=value):
                event = self.inventory(seq)
                event["data"] = value
                self.assertEqual(self.ingest(store, [event], self.header(last=seq), since=seq-1),
                                 (0, 1, False))
                self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"], data())
        self.assertNotIn("/private", json.dumps(store.events_since(0, 1000)))

    def test_wt_is_revalidated_in_samples_and_unknown_source_is_refused(self):
        store = self.open_store()
        bad = self.inventory()
        bad["source"]["adapter"] = "collector"
        self.assertEqual(self.ingest(store, [bad]), (0, 1, False))
        for seq, value in enumerate(("/private/name", "g" * 12, True, "a" * 13), 2):
            event = self.event(seq, "host.sample", {"procs": [{"tool": "codex", "wt": value}]})
            self.assertEqual(self.ingest(store, [event], self.header(last=seq), since=seq-1),
                             (0, 1, False))
        event = self.event(6, "host.sample", {"procs": [{"tool": "codex", "wt": "a" * 12}]})
        self.assertEqual(self.ingest(store, [event], self.header(last=6), since=5), (1, 0, False))
        self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["latest_sample"]["procs"][0]["wt"], "a" * 12)

    def test_lowercase_links_null_links_and_null_head_time(self):
        store = self.open_store()
        for seq, wt in enumerate((None, "a" * 12, "A" * 12, [], {}, 1, "a" * 11, ""), 1):
            event = self.event(seq, "host.sample", {"procs": [{"tool": "codex", "wt": wt}]})
            expected = (1, 0, False) if seq <= 2 else (0, 1, False)
            self.assertEqual(self.ingest(store, [event], self.header(last=seq), since=seq-1), expected)
            if seq <= 2:
                self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["latest_sample"], event["data"])
        value = data()
        value["repos"][0]["worktrees"][0].update(branch=None, detached="b" * 7, head_mtime=None)
        self.assertEqual(self.ingest(store, [self.inventory(9, value)], self.header(last=9), since=8),
                         (1, 0, False))
        self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"], value)

    def test_exact_inventory_boundaries_are_accepted(self):
        store = self.open_store()
        value = {"repos": []}
        for index in range(40):
            repo = copy.deepcopy(data()["repos"][0])
            repo["repo"] = "r" * 64
            repo["worktrees"] = [dict(repo["worktrees"][0], id="%012x" % (index * 5 + n),
                                      name="n" * 64, branch="b" * 120) for n in range(5)]
            value["repos"].append(repo)
        self.assertEqual(self.ingest(store, [self.inventory(value=value)]), (1, 0, False))
        self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"], value)

    def test_minimum_names_branches_and_legacy_samples_remain_valid(self):
        store = self.open_store()
        value = data()
        value["repos"][0]["repo"] = "r"
        value["repos"][0]["worktrees"][0].update(name="n", branch="b")
        self.assertEqual(self.ingest(store, [self.inventory(value=value)]), (1, 0, False))
        self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"], value)
        for seq, sample in enumerate(({}, {"procs": None}, {"procs": {}},
                                      {"procs": [None, {}, "legacy"]}), 2):
            self.assertEqual(self.ingest(store, [self.event(seq, "host.sample", sample)],
                                         self.header(last=seq), since=seq-1), (1, 0, False))
            expected = dict(sample)
            if "procs" in sample:
                expected["procs"] = [] if isinstance(sample["procs"], list) else None
            self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["latest_sample"], expected)
        empty = {"repos": [{"repo": "lab", "main_head": None, "worktrees": []}]}
        self.assertEqual(self.ingest(store, [self.inventory(6, empty)], self.header(last=6), since=5),
                         (1, 0, False))
        self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"], empty)

    def test_duplicate_sequence_kind_swap_cannot_create_inventory(self):
        store = self.open_store()
        self.assertEqual(self.ingest(store, [self.event()]), (1, 0, False))
        self.assertEqual(self.ingest(store, [self.inventory()]), (0, 0, False))
        self.assertIsNone(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"])

    def test_inventories_do_not_cross_hosts_with_unequal_sequences(self):
        store = self.open_store()
        self.assertEqual(self.ingest(store, [self.inventory()]), (1, 0, False))
        header = dict(self.header(last=9), host_id="beta")
        event = self.inventory(9, {"repos": []}, host="beta")
        self.assertEqual(store.ingest("beta", header, [json.dumps(event)], 0, 100), (1, 0, False))
        hosts = store.snapshot(100, 3)["hosts"]
        self.assertEqual(hosts["alpha"]["worktrees"], data())
        self.assertEqual(hosts["beta"]["worktrees"], {"repos": []})
        reset = dict(self.header(epoch="b" * 32), host_id="beta")
        self.assertEqual(store.ingest("beta", reset, [], 9, 100), (0, 0, True))
        hosts = store.snapshot(100, 3)["hosts"]
        self.assertEqual(hosts["alpha"]["worktrees"], data())
        self.assertIsNone(hosts["beta"]["worktrees"])

    def test_latest_is_host_epoch_and_sequence_scoped_durable_and_independent_of_samples(self):
        store = self.open_store()
        self.ingest(store, [self.event()])
        self.assertIsNone(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"])
        self.ingest(store, [self.inventory(3)], self.header(last=3), since=1)
        changed = data()
        changed["repos"][0]["worktrees"][0]["branch"] = "p4/next"
        # An older unseen event and duplicate replay cannot replace the newest inventory.
        self.ingest(store, [self.inventory(2, changed)], self.header(last=3), since=1)
        self.ingest(store, [self.inventory(3, changed)], self.header(last=3), since=1)
        self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"], data())
        self.ingest(store, [self.event(4, "host.sample", {"ok": True})], self.header(last=4), since=3)
        other_header = dict(self.header(), host_id="beta")
        store.ingest("beta", other_header, [json.dumps(self.inventory(host="beta", value={"repos": []}))], 0, 100)
        store.db.close()
        store = self.open_store()
        view = store.snapshot(100, 3)
        self.assertEqual(view["hosts"]["alpha"]["worktrees"], data())
        self.assertEqual(view["hosts"]["beta"]["worktrees"], {"repos": []})
        view["hosts"]["alpha"]["worktrees"]["repos"].clear()
        self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"], data())
        self.ingest(store, [], self.header(epoch="b" * 32), since=4)
        self.assertIsNone(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"])
        self.ingest(store, [self.inventory(epoch="b" * 32, value={"repos": []})],
                    self.header(epoch="b" * 32))
        self.assertEqual(store.snapshot(100, 3)["hosts"]["alpha"]["worktrees"], {"repos": []})

    def test_existing_database_is_migrated_without_losing_latest_sample(self):
        path = self.temp / "old.sqlite"
        connection = sqlite3.connect(str(path))
        connection.execute("""CREATE TABLE hosts (host_id TEXT PRIMARY KEY, epoch TEXT,
            last_seq INTEGER DEFAULT 0, boot_id TEXT, last_ok REAL, last_error TEXT,
            stale_since REAL, offset_s REAL, offsets_json TEXT DEFAULT '[]', latest_sample TEXT,
            latest_sample_seq INTEGER, latest_sample_ts REAL, rollup_wm_60 REAL, rollup_wm_900 REAL)""")
        connection.execute("INSERT INTO hosts (host_id, latest_sample) VALUES ('alpha', ?)",
                           (json.dumps({"ok": True}),))
        connection.commit()
        connection.close()
        store = self.open_store(path)
        host = store.snapshot(100, 3)["hosts"]["alpha"]
        self.assertEqual(host["latest_sample"], {"ok": True})
        self.assertIsNone(host["worktrees"])

    def test_lane_sources_and_tests_follow_python39_syntax(self):
        paths = [ROOT / "skill/scripts" / name for name in ("probe.py", "collector.py", "hub_store.py", "live.py")]
        paths += sorted((ROOT / "tests").glob("test_*worktrees.py"))
        for path in paths:
            source = path.read_text()
            ast.parse(source, feature_version=(3, 9))
            self.assertEqual(violations(source), [], path.name)

    def test_collectors_cannot_forge_hub_inference_and_refusals_are_counted(self):
        store = self.open_store()
        for seq, adapter in enumerate(('handoff', 'sampler', 'hub', 'collector'), 1):
            event = self.event(seq, 'handoff', {'to_host': 'beta', 'label': 'build-lane-1', 'inferred': True},
                               provenance='inferred', source={'adapter': adapter, 'version': '1'})
            self.assertEqual(self.ingest(store, [event], self.header(last=seq), since=seq-1), (0, 1, False))
        self.assertEqual(store.snapshot(100, 3)['handoffs'], [])


class SnapshotWorktreeTests(unittest.TestCase):
    setUp = routes.HubRouteTests.setUp
    store = routes.HubRouteTests.store
    hub = routes.HubRouteTests.hub
    handler = routes.HubRouteTests.handler
    assert_status = routes.HubRouteTests.assert_status

    def test_snapshot_exposes_only_validated_worktrees_behind_existing_checks(self):
        store = self.hub()
        header = {"v": 1, "host_id": "alpha", "epoch": "a" * 32, "boot_id": "boot-1",
                  "first_seq": 1, "last_seq": 1, "now": 100.0}
        event = {"v": 1, "kind": "git.worktrees", "host_id": "alpha", "epoch": "a" * 32,
                 "boot_id": "boot-1", "host_seq": 1, "ts": 100, "mono": 20,
                 "provenance": "observed", "source": {"adapter": "sampler", "version": "1"}, "data": data()}
        store.ingest("alpha", header, [json.dumps(event)], 0, 100)
        for key, host, status in ((True, "alpha", 200), (False, "alpha", 404), (True, "other", 404)):
            handler = self.handler("/snapshot", key=key, host=host)
            handler.do_GET()
            self.assert_status(handler, status)
            if status == 200:
                result = json.loads(handler.wfile.getvalue())["hosts"]["alpha"]
                self.assertEqual(result["worktrees"], data())
                self.assertEqual(result["machine_id"], "lane-1")

    def test_snapshot_serves_inferred_flag_with_existing_authentication(self):
        store = self.hub()
        store._ensure_host('alpha', 100)
        store._hub_event('alpha', {'epoch': 'a'*32, 'boot_id': 'boot-1'}, 'handoff',
                         {'to_host': 'beta', 'label': 'build-lane-1', 'inferred': True},
                         100, provenance='inferred')
        for key, host, status in ((True, 'alpha', 200), (False, 'alpha', 404), (True, 'other', 404)):
            handler = self.handler('/snapshot', key=key, host=host)
            with routes.mock.patch.object(routes.live.time, 'time', return_value=100):
                handler.do_GET()
            self.assert_status(handler, status)
            if status == 200:
                link = json.loads(handler.wfile.getvalue())['handoffs'][0]
                self.assertEqual(link['provenance'], 'inferred')
                self.assertEqual(link['data'], {'to_host': 'beta', 'label': 'build-lane-1', 'inferred': True})
