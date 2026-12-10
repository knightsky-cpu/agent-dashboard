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


class InferenceTests(unittest.TestCase):
    setUp = base.StoreTests.setUp
    open_store = base.StoreTests.open_store
    event = base.StoreTests.event
    header = base.StoreTests.header

    def test_worked_clone_infers_build_with_sender_host_id(self):
        store = self.open_store()
        for host, kind in (('alpha', 'linked'), ('beta', 'clone')):
            value = data()
            value['repos'][0]['worktrees'][0].update(
                kind=kind, branch='mn/lane-1', head='aaaaaaa')
            event = self.event(1, 'git.worktrees', value, host_id=host,
                               source={'adapter': 'sampler', 'version': '1'})
            header = dict(self.header(), host_id=host)
            self.assertEqual(store.ingest(host, header, [json.dumps(event)], 0, 100), (1, 0, False))
        event = self.event(2, 'host.sample', {'procs': [{'tool': 'codex', 'wt': 'a'*12}]},
                           host_id='beta', source={'adapter': 'sampler', 'version': '1'})
        header = dict(self.header(last=2), host_id='beta')
        self.assertEqual(store.ingest('beta', header, [json.dumps(event)], 1, 100), (1, 0, False))
        links = store.snapshot(100, 3)['handoffs']
        self.assertEqual(len(links), 1, 'a worked lane clone must infer a build hand-off')
        self.assertEqual(links[0]['host_id'], 'alpha')
        self.assertEqual(links[0]['data'], {'to_host': 'beta', 'label': 'build-lane-1', 'inferred': True})
        self.assertEqual(links[0]['provenance'], 'inferred')
        self.assertEqual(links[0]['source'], {'adapter': 'hub', 'version': '1'})
        self.assertIsNone(links[0]['host_seq'])

    def publish(self, store, host, kind, value, now=100, epoch='a' * 32):
        seq = store.last_seq(host) + 1
        header = dict(self.header(last=seq, epoch=epoch), host_id=host)
        event = self.event(seq, kind, value, host_id=host, epoch=epoch,
                           source={'adapter': 'sampler', 'version': '1'})
        self.assertEqual(store.ingest(host, header, [json.dumps(event)], seq - 1, now),
                         (1, 0, False))
        return event

    def repo(self, kind='linked', branch='mn/lane-1', head='aaaaaaa', main=None, wt='a'*12):
        value = data()
        value['repos'][0]['main_head'] = main
        value['repos'][0]['worktrees'][0].update(
            kind=kind, branch=branch, head=head, id=wt,
            detached=head if branch is None else None)
        return value

    def inventory(self, store, host, **kwargs):
        return self.publish(store, host, 'git.worktrees', self.repo(**kwargs))

    def worked(self, store, host, wt='a'*12):
        return self.publish(store, host, 'host.sample',
                            {'procs': [] if wt is None else [{'tool': 'codex', 'wt': wt}]})

    def links(self, store):
        return [(e['host_id'], e['data']['to_host'], e['data']['label'])
                for e in reversed(store.snapshot(100, 3)['handoffs'])]

    def test_build_requires_unique_home_other_machine_clone_and_matching_process_link(self):
        for scenario in ('no-home', 'ambiguous', 'no-link', 'wrong-link', 'linked', 'same-host'):
            with self.subTest(scenario=scenario):
                store = self.open_store(self.temp / scenario / 'hub.sqlite')
                if scenario != 'no-home':
                    self.inventory(store, 'alpha')
                if scenario == 'ambiguous':
                    self.inventory(store, 'gamma', kind='main')
                host = 'alpha' if scenario == 'same-host' else 'beta'
                self.inventory(store, host, kind='linked' if scenario == 'linked' else 'clone')
                if scenario != 'no-link':
                    self.worked(store, host, wt='b'*12 if scenario == 'wrong-link' else 'a'*12)
                self.assertEqual(self.links(store), [])

    def test_default_branches_and_empty_lanes_are_ignored(self):
        for branch in ('main', 'master', 'HEAD', 'dev', 'develop', 'mn/___'):
            with self.subTest(branch=branch):
                store = self.open_store(self.temp / branch.replace('/', '-') / 'hub.sqlite')
                self.inventory(store, 'alpha', branch=branch)
                self.inventory(store, 'beta', kind='clone', branch=branch)
                self.worked(store, 'beta')
                self.assertEqual(self.links(store), [])

    def test_lane_normalization_build_once_across_replays_and_restart(self):
        store = self.open_store()
        branch = 'mn/La_Ne.1' + 'X'*50
        self.inventory(store, 'alpha', kind='main', branch=branch)
        self.worked(store, 'beta')
        self.inventory(store, 'beta', kind='clone', branch=branch)
        label = 'build-lane1' + 'x'*35
        self.assertEqual(self.links(store), [('alpha', 'beta', label)])
        self.worked(store, 'beta')
        self.inventory(store, 'beta', kind='clone', branch=branch)
        store = self.open_store()
        self.worked(store, 'beta')
        self.assertEqual(self.links(store), [('alpha', 'beta', label)])
        events = [e for e in store.events_since(0, 100) if e['kind'] == 'handoff']
        self.assertEqual(len(events), 1)
        self.assertTrue(events[0]['data']['inferred'])

    def test_review_uses_home_head_and_last_builder_as_sender(self):
        store = self.open_store()
        self.inventory(store, 'alpha', head='1111111')
        self.inventory(store, 'beta', kind='clone', head='aaaaaaa')
        self.worked(store, 'beta')
        self.inventory(store, 'gamma', kind='clone', branch=None, head='aaaaaaa')
        self.worked(store, 'gamma')
        self.assertEqual(self.links(store), [('alpha', 'beta', 'build-lane-1')])
        self.inventory(store, 'gamma', kind='clone', branch=None, head='1111111')
        self.assertEqual(self.links(store), [('alpha', 'beta', 'build-lane-1'),
                                             ('beta', 'gamma', 'review-lane-1')])
        self.worked(store, 'gamma')
        store = self.open_store()
        self.inventory(store, 'gamma', kind='clone', branch=None)
        self.assertEqual(len(self.links(store)), 2)

    def test_f2_review_without_build_is_never_inferred(self):
        for scenario in ('valid', 'unworked', 'linked', 'branch', 'wrong-wt', 'null-head'):
            with self.subTest(scenario=scenario):
                store = self.open_store(self.temp / scenario / 'hub.sqlite')
                self.inventory(store, 'alpha', head=None if scenario == 'null-head' else 'aaaaaaa')
                self.inventory(store, 'beta', kind='linked' if scenario == 'linked' else 'clone',
                               branch='mn/other' if scenario == 'branch' else None)
                if scenario != 'unworked':
                    self.worked(store, 'beta', wt='b'*12 if scenario == 'wrong-wt' else 'a'*12)
                self.assertEqual(self.links(store), [])

    def test_latest_home_report_can_supersede_builder_and_unknown_head_cannot_review(self):
        store = self.open_store()
        self.inventory(store, 'alpha')
        self.inventory(store, 'beta', kind='clone')
        self.worked(store, 'beta')
        self.inventory(store, 'alpha', head=None)
        self.inventory(store, 'gamma', kind='clone', branch=None)
        self.worked(store, 'gamma')
        self.assertEqual(len(self.links(store)), 1)
        self.inventory(store, 'alpha', head='bbbbbbb')
        self.assertEqual(len(self.links(store)), 1)
        self.inventory(store, 'gamma', kind='clone', branch=None, head='bbbbbbb')
        self.assertEqual(self.links(store)[-1], ('beta', 'gamma', 'review-lane-1'))

    def test_last_of_multiple_worked_builders_sends_review_but_build_is_only_emitted_once(self):
        store = self.open_store()
        self.inventory(store, 'alpha')
        for host in ('beta', 'gamma'):
            self.inventory(store, host, kind='clone')
            self.worked(store, host)
        self.inventory(store, 'delta', kind='clone', branch=None)
        self.worked(store, 'delta')
        self.assertEqual(self.links(store), [('alpha', 'beta', 'build-lane-1'),
                                             ('gamma', 'delta', 'review-lane-1')])

    def test_home_machine_can_also_host_a_detached_review_clone(self):
        store = self.open_store()
        value = self.repo()
        reviewer = dict(value['repos'][0]['worktrees'][0], id='b'*12, kind='clone',
                        branch=None, detached='aaaaaaa')
        value['repos'][0]['worktrees'].append(reviewer)
        self.publish(store, 'alpha', 'git.worktrees', value)
        self.inventory(store, 'beta', kind='clone')
        self.worked(store, 'beta')
        self.worked(store, 'alpha', wt='b'*12)
        self.assertEqual(self.links(store), [('alpha', 'beta', 'build-lane-1'),
                                             ('beta', 'alpha', 'review-lane-1')])

    def reviewed(self, store):
        self.inventory(store, 'alpha')
        self.inventory(store, 'beta', kind='clone')
        self.worked(store, 'beta')
        self.inventory(store, 'gamma', kind='clone', branch=None)
        self.worked(store, 'gamma')

    def test_merge_requires_inferred_review_and_matching_home_main_then_emits_once(self):
        store = self.open_store()
        self.inventory(store, 'alpha', main='aaaaaaa')
        self.inventory(store, 'beta', kind='clone')
        self.worked(store, 'beta')
        self.assertEqual(self.links(store), [('alpha', 'beta', 'build-lane-1')])
        # A recorded review uses machine ids and must never affect hub inference.
        event = self.event(3, 'handoff', {'from_pid': 42, 'from_tool': 'claude',
                            'to': 'lane-2', 'label': 'review-lane-1'}, host_id='beta',
                            source={'adapter': 'handoff', 'version': '1'})
        header = dict(self.header(last=3), host_id='beta')
        self.assertEqual(store.ingest('beta', header, [json.dumps(event)], 2, 100), (1, 0, False))
        self.inventory(store, 'alpha', main='aaaaaaa')
        inferred = [e for e in store.snapshot(100, 3)['handoffs'] if e['provenance'] == 'inferred']
        self.assertEqual(len(inferred), 1)
        self.inventory(store, 'alpha', main='bbbbbbb')
        self.inventory(store, 'gamma', kind='clone', branch=None)
        self.worked(store, 'gamma')
        self.assertEqual(len([e for e in store.snapshot(100, 3)['handoffs'] if e['provenance'] == 'inferred']), 2)
        self.inventory(store, 'alpha', main='aaaaaaa')
        merges = [e for e in store.snapshot(100, 3)['handoffs'] if e['data']['label'] == 'merge-lane-1']
        self.assertEqual([(e['host_id'], e['data']) for e in merges], [
            ('gamma', {'to_host': 'alpha', 'label': 'merge-lane-1', 'inferred': True})])
        self.inventory(store, 'alpha', main='aaaaaaa')
        store = self.open_store()
        self.worked(store, 'beta')
        self.assertEqual(len([e for e in store.snapshot(100, 3)['handoffs'] if e['data']['label'] == 'merge-lane-1']), 1)

    def test_new_build_head_after_merge_starts_another_chain_without_replaying_old_evidence(self):
        store = self.open_store()
        self.reviewed(store)
        self.inventory(store, 'alpha', main='aaaaaaa')
        self.assertEqual(len(self.links(store)), 3)
        self.inventory(store, 'beta', kind='clone')
        self.worked(store, 'beta')
        self.assertEqual(len(self.links(store)), 3, 'same active build is not a new chain')
        self.inventory(store, 'alpha', head='bbbbbbb', main='aaaaaaa')
        self.inventory(store, 'beta', kind='clone', head='bbbbbbb')
        self.assertEqual(self.links(store)[-1], ('alpha', 'beta', 'build-lane-1'))
        self.assertEqual(len(self.links(store)), 4)
        self.inventory(store, 'gamma', kind='clone', branch=None, head='bbbbbbb')
        self.inventory(store, 'alpha', head='bbbbbbb', main='bbbbbbb')
        self.assertEqual(self.links(store), [('alpha', 'beta', 'build-lane-1'),
            ('beta', 'gamma', 'review-lane-1'), ('gamma', 'alpha', 'merge-lane-1')] * 2)

    def test_newly_worked_clone_after_merge_can_start_another_chain(self):
        store = self.open_store()
        self.reviewed(store)
        self.inventory(store, 'alpha', main='aaaaaaa')
        self.worked(store, 'beta', wt=None)
        self.worked(store, 'gamma', wt=None)
        self.worked(store, 'beta')
        self.assertEqual(self.links(store)[-1], ('alpha', 'beta', 'build-lane-1'))
        self.assertEqual(len(self.links(store)), 4)

    def test_reviewer_and_builder_may_stop_reporting_worktrees_without_losing_sender(self):
        store = self.open_store()
        self.inventory(store, 'alpha')
        self.inventory(store, 'beta', kind='clone')
        self.worked(store, 'beta')
        self.publish(store, 'beta', 'git.worktrees', {'repos': []})
        self.inventory(store, 'gamma', kind='clone', branch=None)
        self.worked(store, 'gamma')
        self.publish(store, 'gamma', 'git.worktrees', {'repos': []})
        self.inventory(store, 'alpha', main='aaaaaaa')
        self.assertEqual(self.links(store), [('alpha', 'beta', 'build-lane-1'),
            ('beta', 'gamma', 'review-lane-1'), ('gamma', 'alpha', 'merge-lane-1')])

    def test_idle_previous_builder_cannot_replace_the_home_head(self):
        store = self.open_store()
        self.inventory(store, 'alpha')
        self.inventory(store, 'beta', kind='clone')
        self.worked(store, 'beta')
        self.worked(store, 'beta', wt=None)
        self.inventory(store, 'beta', kind='clone', head='bbbbbbb')
        self.inventory(store, 'gamma', kind='clone', branch=None)
        self.worked(store, 'gamma')
        self.assertEqual(self.links(store)[-1], ('beta', 'gamma', 'review-lane-1'))
        self.assertEqual(len(self.links(store)), 2)

    def test_legacy_persisted_inventory_does_not_break_sampling_during_upgrade(self):
        store = self.open_store()
        old = self.repo()
        del old['repos'][0]['main_head']
        del old['repos'][0]['worktrees'][0]['head']
        event = self.event(1, 'git.worktrees', old, source={'adapter': 'sampler', 'version': '1'})
        with store.db:
            store._ensure_host('alpha', 100)
            store._insert(event, 100)
            store.db.execute('UPDATE hosts SET epoch=?, boot_id=?, last_seq=1, '
                             'latest_worktrees=?, latest_worktrees_seq=1 WHERE host_id=?',
                             ('a'*32, 'boot-1', json.dumps(old), 'alpha'))
        self.worked(store, 'alpha')
        self.assertEqual(self.links(store), [])

    def test_a_worked_clone_on_the_home_machine_is_not_a_build_destination(self):
        store = self.open_store()
        value = self.repo()
        value['repos'][0]['worktrees'].append(dict(value['repos'][0]['worktrees'][0],
                                                  kind='clone', id='b'*12))
        self.publish(store, 'alpha', 'git.worktrees', value)
        self.worked(store, 'alpha', wt='b'*12)
        self.assertEqual(self.links(store), [])

    def test_a_worked_clone_on_another_branch_does_not_build_this_lane(self):
        store = self.open_store()
        self.inventory(store, 'alpha')
        self.inventory(store, 'beta', kind='clone', branch='mn/other')
        self.worked(store, 'beta')
        self.assertEqual(self.links(store), [])

    def test_multiple_home_worktrees_on_one_machine_are_not_ambiguous(self):
        store = self.open_store()
        value = self.repo(kind='main')
        value['repos'][0]['worktrees'].append(dict(value['repos'][0]['worktrees'][0],
                                                  kind='linked', id='b'*12))
        self.publish(store, 'alpha', 'git.worktrees', value)
        self.inventory(store, 'beta', kind='clone')
        self.worked(store, 'beta')
        self.assertEqual(self.links(store), [('alpha', 'beta', 'build-lane-1')])

    def test_old_unseen_inventory_and_replays_cannot_change_latest_inference(self):
        store = self.open_store()
        self.inventory(store, 'alpha')
        self.worked(store, 'beta')
        newest = self.event(3, 'git.worktrees', self.repo(kind='clone'), host_id='beta',
                            source={'adapter': 'sampler', 'version': '1'})
        header = dict(self.header(last=3), host_id='beta')
        self.assertEqual(store.ingest('beta', header, [json.dumps(newest)], 1, 100), (1, 0, False))
        older = dict(newest, host_seq=2, data=self.repo(kind='clone', head='bbbbbbb'))
        self.assertEqual(store.ingest('beta', header, [json.dumps(older), json.dumps(newest)], 1, 100), (1, 0, False))
        self.inventory(store, 'gamma', kind='clone', branch=None, head='bbbbbbb')
        self.worked(store, 'gamma')
        self.assertEqual(len(self.links(store)), 1)
        self.inventory(store, 'gamma', kind='clone', branch=None)
        self.assertEqual(self.links(store)[-1], ('beta', 'gamma', 'review-lane-1'))

    def test_latest_inventory_and_its_report_order_survive_event_pruning(self):
        store = self.open_store()
        self.inventory(store, 'alpha', head='aaaaaaa')
        self.inventory(store, 'beta', kind='clone', head='1111111')
        store.prune(100 + 31*86400)
        store = self.open_store()
        self.worked(store, 'beta')
        self.inventory(store, 'gamma', kind='clone', branch=None)
        self.worked(store, 'gamma')
        self.assertEqual(self.links(store), [('alpha', 'beta', 'build-lane-1'),
                                             ('beta', 'gamma', 'review-lane-1')])

    def test_only_latest_inventory_and_sample_in_a_pull_can_infer_a_step(self):
        for changing in ('git.worktrees', 'host.sample'):
            with self.subTest(changing=changing):
                store = self.open_store(self.temp / changing / 'hub.sqlite')
                self.inventory(store, 'alpha')
                if changing == 'git.worktrees':
                    self.worked(store, 'beta')
                    values = (self.repo(kind='clone'), self.repo(kind='clone', branch='mn/other'))
                else:
                    self.inventory(store, 'beta', kind='clone')
                    values = ({'procs': [{'tool': 'codex', 'wt': 'a'*12}]}, {'procs': []})
                events = [self.event(seq, changing, value, host_id='beta',
                                     source={'adapter': 'sampler', 'version': '1'})
                          for seq, value in enumerate(values, 2)]
                header = dict(self.header(last=3), host_id='beta')
                self.assertEqual(store.ingest('beta', header, [json.dumps(e) for e in events], 1, 100),
                                 (2, 0, False))
                self.assertEqual(self.links(store), [], 'superseded pull evidence must not create a link')

    def test_f1_builder_resend_cannot_rewind_home_head_and_merge_at_base(self):
        store = self.open_store()
        self.inventory(store, 'alpha', head='aaaaaaa', main='aaaaaaa')
        self.inventory(store, 'beta', kind='clone', head='aaaaaaa')
        self.worked(store, 'beta')
        self.inventory(store, 'alpha', head='bbbbbbb', main='aaaaaaa')
        self.inventory(store, 'gamma', kind='clone', branch=None, head='bbbbbbb')
        self.worked(store, 'gamma')
        self.assertEqual(self.links(store), [('alpha', 'beta', 'build-lane-1'),
                                           ('beta', 'gamma', 'review-lane-1')])
        self.inventory(store, 'beta', kind='clone', head='aaaaaaa')
        self.assertEqual(len(self.links(store)), 2)
        self.inventory(store, 'alpha', head='bbbbbbb', main='bbbbbbb')
        self.assertEqual(self.links(store)[-1], ('gamma', 'alpha', 'merge-lane-1'))

    def test_f2_main_already_at_review_head_does_not_merge(self):
        store = self.open_store()
        self.inventory(store, 'alpha', main='aaaaaaa')
        self.inventory(store, 'beta', kind='clone')
        self.worked(store, 'beta')
        self.inventory(store, 'gamma', kind='clone', branch=None)
        self.worked(store, 'gamma')
        self.assertEqual(len(self.links(store)), 2)
        self.inventory(store, 'alpha', main='aaaaaaa')
        self.assertEqual(len(self.links(store)), 2)
        store = self.open_store()
        self.inventory(store, 'alpha', main='aaaaaaa')
        self.assertEqual(len(self.links(store)), 2)

    def test_review_and_merge_have_hub_provenance_source_and_no_host_sequence(self):
        store = self.open_store()
        self.reviewed(store)
        self.inventory(store, 'alpha', main='bbbbbbb')
        self.assertEqual(len(self.links(store)), 2)
        self.inventory(store, 'alpha', main='aaaaaaa')
        events = [e for e in reversed(store.snapshot(100, 3)['handoffs'])]
        self.assertEqual([e['data']['label'] for e in events],
                         ['build-lane-1', 'review-lane-1', 'merge-lane-1'])
        for event in events:
            self.assertEqual(event['provenance'], 'inferred')
            self.assertEqual(event['source'], {'adapter': 'hub', 'version': '1'})
            self.assertIsNone(event['host_seq'])
            self.assertEqual(set(event['data']), {'to_host', 'label', 'inferred'})
            self.assertIs(event['data']['inferred'], True)

    def test_f4_shared_commit_of_built_lanes_is_ambiguous(self):
        for order in (('lane-1', 'lane-2'), ('lane-2', 'lane-1')):
            with self.subTest(order=order):
                store = self.open_store(self.temp / order[0] / 'hub.sqlite')
                value = self.repo(branch='mn/' + order[0])
                value['repos'][0]['worktrees'].append(dict(
                    value['repos'][0]['worktrees'][0], id='b'*12, branch='mn/' + order[1]))
                self.publish(store, 'alpha', 'git.worktrees', value)
                self.inventory(store, 'beta', kind='clone', branch='mn/' + order[0])
                self.worked(store, 'beta')
                self.inventory(store, 'delta', kind='clone', branch='mn/' + order[1])
                self.worked(store, 'delta')
                self.inventory(store, 'gamma', kind='clone', branch=None)
                self.worked(store, 'gamma')
                self.assertEqual({step[2] for step in self.links(store)},
                                 {'build-lane-1', 'build-lane-2'})
                self.inventory(store, 'alpha', branch='mn/' + order[0], main='aaaaaaa')
                self.assertFalse(any(step[2].startswith('merge-') for step in self.links(store)))

    def test_shared_head_with_unbuilt_lane_does_not_block_a_built_lane_review(self):
        store = self.open_store()
        value = self.repo()
        value['repos'][0]['worktrees'].append(dict(
            value['repos'][0]['worktrees'][0], id='b'*12, branch='mn/lane-2'))
        self.publish(store, 'alpha', 'git.worktrees', value)
        self.inventory(store, 'beta', kind='clone')
        self.worked(store, 'beta')
        self.inventory(store, 'gamma', kind='clone', branch=None)
        self.worked(store, 'gamma')
        self.assertEqual(self.links(store), [('alpha', 'beta', 'build-lane-1'),
                                           ('beta', 'gamma', 'review-lane-1')])

    def chain_states(self, store):
        row = store.db.execute("SELECT value FROM meta WHERE key='inferred_chains'").fetchone()
        return json.loads(row[0]) if row else {}

    def test_unchanged_resends_and_sample_metrics_do_not_run_inference(self):
        store = self.open_store()
        self.inventory(store, 'alpha')
        self.inventory(store, 'beta', kind='clone')
        self.worked(store, 'beta')
        with patch.object(store, '_infer_handoffs', wraps=store._infer_handoffs) as infer:
            self.inventory(store, 'beta', kind='clone')
            self.worked(store, 'beta')
            self.publish(store, 'beta', 'host.sample', {'procs': [
                {'tool': 'codex', 'wt': 'a'*12, 'cpu': 12},
                {'tool': 'claude', 'wt': 'a'*12}]})
            self.assertEqual(infer.call_count, 0)
            self.worked(store, 'beta', wt=None)
            self.assertEqual(infer.call_count, 1)
            self.inventory(store, 'alpha', head='bbbbbbb')
            self.assertEqual(infer.call_count, 2)

    def test_inference_state_cap_evicts_the_least_recently_seen_lane(self):
        store = self.open_store()
        value = self.repo(branch='mn/lane-00')
        item = value['repos'][0]['worktrees'][0]
        value['repos'][0]['worktrees'] = [dict(item, id='%012x' % i, branch='mn/lane-%02d' % i)
                                       for i in range(64)]
        self.publish(store, 'alpha', 'git.worktrees', value)
        self.assertEqual(len(self.chain_states(store)), 64)
        self.publish(store, 'beta', 'git.worktrees', self.repo(branch='mn/lane-00'), now=101)
        self.publish(store, 'gamma', 'git.worktrees', self.repo(branch='mn/lane-new'), now=102)
        states = self.chain_states(store)
        self.assertEqual(len(states), 64)
        self.assertIn('mn/lane-00', states)
        self.assertIn('mn/lane-new', states)
        self.assertEqual(sum('mn/lane-%02d' % i not in states for i in range(1, 64)), 1)
        store = self.open_store()
        self.assertEqual(self.chain_states(store), states)

    def test_branch_absent_from_reports_expires_at_24_hours_even_if_its_old_inventory_remains(self):
        for remove_inventory in (False, True):
            with self.subTest(remove_inventory=remove_inventory):
                store = self.open_store(self.temp / str(remove_inventory) / 'hub.sqlite')
                self.inventory(store, 'alpha')
                if remove_inventory:
                    self.publish(store, 'alpha', 'git.worktrees', {'repos': []}, now=101)
                self.publish(store, 'beta', 'git.worktrees', self.repo(branch='mn/other'), now=86499.999)
                self.assertIn('mn/lane-1', self.chain_states(store))
                self.publish(store, 'beta', 'git.worktrees', self.repo(branch='mn/other', head='bbbbbbb'), now=86500)
                self.assertNotIn('mn/lane-1', self.chain_states(store))
                self.publish(store, 'beta', 'git.worktrees', self.repo(branch='mn/other', head='ccccccc'), now=86501)
                self.assertNotIn('mn/lane-1', self.chain_states(store))

    def test_inventory_resend_refreshes_seen_without_reinference(self):
        store = self.open_store()
        self.inventory(store, 'alpha')
        with patch.object(store, '_infer_handoffs', wraps=store._infer_handoffs) as infer:
            self.publish(store, 'alpha', 'git.worktrees', self.repo(), now=86500)
            self.assertEqual(infer.call_count, 0)
        self.publish(store, 'beta', 'git.worktrees', self.repo(branch='mn/other'), now=86501)
        self.assertIn('mn/lane-1', self.chain_states(store))
        self.publish(store, 'beta', 'git.worktrees', self.repo(branch='mn/other', head='bbbbbbb'), now=172900)
        self.assertNotIn('mn/lane-1', self.chain_states(store))

    def test_complete_chain_expires_24_hours_after_merge_despite_recent_reports(self):
        store = self.open_store()
        self.reviewed(store)
        self.inventory(store, 'alpha', main='aaaaaaa')
        self.publish(store, 'alpha', 'git.worktrees', self.repo(main='aaaaaaa'), now=86499.999)
        self.assertIn('mn/lane-1', self.chain_states(store))
        self.publish(store, 'alpha', 'git.worktrees', self.repo(main='aaaaaaa'), now=86500)
        self.assertNotIn('mn/lane-1', self.chain_states(store))

    def test_changed_then_restored_inventory_in_one_pull_does_not_run_inference(self):
        store = self.open_store()
        self.inventory(store, 'alpha')
        events = [self.event(seq, 'git.worktrees', value,
                            source={'adapter': 'sampler', 'version': '1'})
                  for seq, value in ((2, self.repo(head='bbbbbbb')), (3, self.repo()))]
        with patch.object(store, '_infer_handoffs', wraps=store._infer_handoffs) as infer:
            self.assertEqual(store.ingest('alpha', self.header(last=3),
                [json.dumps(e) for e in events], 1, 100), (2, 0, False))
            self.assertEqual(infer.call_count, 0)

    def test_zero_timestamp_inventory_does_not_refresh_itself_during_other_reports(self):
        store = self.open_store()
        self.publish(store, 'alpha', 'git.worktrees', self.repo(), now=0)
        self.publish(store, 'beta', 'git.worktrees', self.repo(branch='mn/other'), now=86399)
        self.publish(store, 'beta', 'git.worktrees', self.repo(branch='mn/other', head='bbbbbbb'), now=86400)
        self.assertNotIn('mn/lane-1', self.chain_states(store))

    def test_retention_prune_expires_chains_when_no_host_reports_arrive(self):
        store = self.open_store()
        self.reviewed(store)
        self.inventory(store, 'alpha', main='aaaaaaa')
        store.prune(86499.999)
        self.assertIn('mn/lane-1', self.chain_states(store))
        store.prune(86500)
        self.assertEqual(self.chain_states(store), {})

    def test_legacy_inference_state_without_timestamps_gets_bounded_retention(self):
        store = self.open_store()
        with store.db:
            store.db.execute("INSERT INTO meta (key, value) VALUES ('inferred_chains', ?)",
                             (json.dumps({'mn/lane-1': {'home': 'alpha', 'merged': True}}),))
        self.publish(store, 'alpha', 'heartbeat', {}, now=100)
        self.assertEqual(self.chain_states(store)['mn/lane-1']['seen'], 100)
        self.assertEqual(self.chain_states(store)['mn/lane-1']['merged_at'], 100)
        self.publish(store, 'alpha', 'heartbeat', {}, now=86500)
        self.assertEqual(self.chain_states(store), {})

    def test_legacy_inventory_timestamp_is_initialized_once_without_refreshing_old_reports(self):
        store = self.open_store()
        self.inventory(store, 'alpha')
        with store.db:
            store.db.execute('UPDATE hosts SET latest_worktrees_ts=NULL WHERE host_id=?', ('alpha',))
        self.publish(store, 'beta', 'git.worktrees', self.repo(branch='mn/other'), now=86399)
        self.publish(store, 'beta', 'git.worktrees', self.repo(branch='mn/other', head='bbbbbbb'), now=86500)
        self.assertNotIn('mn/lane-1', self.chain_states(store))
