"""BC1 declared metadata and bounded snapshot reads; invented offline inputs only."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase

ROOT = Path(__file__).resolve().parents[1]
LEGACY = dict(from_pid=42, from_tool='claude', to='beta', label='build-lane-1')
DECLARED = dict(LEGACY, **{'from': 'alpha', 'declared': True})


def invalid_optional():
    for value in (None, True, False, 1, [], {}, '', 'Alpha', 'a'*33, '../alpha',
                  'alpha.local', '192-0-2-1', 'fd00::1'):
        yield dict(DECLARED, **{'from': value})
    for value in (None, False, 1, 0, 'true', [], {}):
        yield dict(DECLARED, declared=value)
    yield dict(LEGACY, declared=True)
    yield dict(DECLARED, extra='discard-marker')
    for key in LEGACY:
        yield {k: v for k, v in DECLARED.items() if k != key}


class DeclaredCollectorTests(CollectorCase):
    def test_optional_schema_and_spool_privacy_roundtrip(self):
        self.config()
        writer = self.spool()
        valid = [LEGACY, DECLARED, dict(LEGACY, **{'from': 'alpha'}),
                 dict(DECLARED, **{'from': 'a'}), dict(DECLARED, **{'from': 'b'*32})]
        for data in valid:
            self.assertEqual(self.collector._handoff_data(data), data)
            writer.emit('handoff', data, 1000, 10, adapter='handoff')
        events = [json.loads(line) for path in sorted((self.home/'spool').glob('*.jsonl'))
                  for line in path.read_text().splitlines()]
        self.assertEqual([e['data'] for e in events], valid)
        spec = importlib.util.spec_from_file_location('bc1_roundtrip', ROOT/'skill/scripts/hub_store.py')
        hub = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hub)
        store = hub.Store(self.home/'hub.sqlite')
        self.addCleanup(store.db.close)
        first = events[0]
        header = {key: first[key] for key in ('v', 'host_id', 'epoch', 'boot_id')}
        header.update(first_seq=1, last_seq=len(events), now=1000)
        self.assertEqual(store.ingest('alpha', header, [json.dumps(e) for e in events], 0, 1000),
                         (len(events), 0, False))
        self.assertEqual([e['data'] for e in store.snapshot(1000, 5)['handoffs']], valid[::-1])
        with patch.object(self.collector, 'USER_NAMES', {'invented-person'}):
            with self.assertRaises(self.collector.EventRefused):
                writer.emit('handoff', dict(DECLARED, **{'from': 'invented-person'}), 1000, 10, adapter='handoff')
        self.assertEqual(writer.state['host_seq'], len(valid))

    def test_invalid_optional_fields_refused_and_counted(self):
        self.config()
        inbox = self.home/'inbox'
        inbox.mkdir(mode=0o700)
        bad = list(invalid_optional())
        (inbox/'handoff.jsonl').write_text(''.join(json.dumps(d)+'\n' for d in [*bad, DECLARED]))
        writer = self.spool()
        self.collector.HandoffInbox(inbox, mono=lambda: 10).poll(writer, 1000)
        self.assertEqual(writer.state['inbox_refused']['handoff_inbox'], len(bad))
        events = [json.loads(line) for path in (self.home/'spool').glob('*.jsonl') for line in path.read_text().splitlines()]
        self.assertEqual([e['data'] for e in events if e['kind'] == 'handoff'], [DECLARED])
        for data in bad:
            with self.subTest(data=data), self.assertRaises(ValueError):
                self.collector._handoff_data(data)
            with self.subTest(data=data), self.assertRaises(self.collector.EventRefused):
                writer.emit('handoff', data, 1000, 10, adapter='handoff')


class DeclaredHubTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('bc1_hub', ROOT/'skill/scripts/hub_store.py')
        self.hub = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.hub)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = self.hub.Store(Path(self.temp.name)/'hub.sqlite')
        self.addCleanup(self.store.db.close)
        self.seq = 0

    def add(self, now, kind='handoff'):
        self.seq += 1
        event = dict(v=1, kind=kind, host_id='alpha', epoch='a'*32, boot_id='boot-1',
                     host_seq=self.seq, ts=7, mono=1, provenance='observed',
                     source=dict(adapter='handoff', version='1'), data=DECLARED if kind == 'handoff' else {})
        self.store._insert(event, now)
        return self.store.id_range()[1]

    def test_optional_schema_exact_types_keys_and_machine_bounds(self):
        for data in (LEGACY, DECLARED, dict(LEGACY, **{'from': 'alpha'}),
                     dict(DECLARED, **{'from': 'a'}), dict(DECLARED, **{'from': 'b'*32})):
            self.assertEqual(self.hub._data('handoff', data, adapter='handoff'), data)
        for data in invalid_optional():
            with self.subTest(data=data), self.assertRaises(ValueError):
                self.hub._data('handoff', data, adapter='handoff')

    def test_snapshot_window_uses_ingest_inclusive_boundaries_and_kind(self):
        self.add(13599)
        boundary = self.add(13600)
        newest = self.add(100000)
        self.add(100001)
        self.add(100000, 'heartbeat')
        rows = self.store.snapshot(100000, 5).get('handoffs', [])
        self.assertEqual([e['id'] for e in rows], [newest, boundary])
        history = {e['id']: e for e in self.store.events_since(0, 100)}
        self.assertEqual(rows, [history[newest], history[boundary]])
        self.assertEqual(self.store.snapshot(186402, 5)['handoffs'], [])

    def test_snapshot_order_cap_and_indexed_bounded_query(self):
        for _ in range(500):
            self.add(100000, 'heartbeat')
        ids = [self.add(99999 + (i % 3)/10) for i in range(205)]
        expected = sorted(ids, key=lambda n: (99999 + ((n-501) % 3)/10, n), reverse=True)[:200]
        queries = []
        self.store.db.set_trace_callback(queries.append)
        rows = self.store.snapshot(100000, 5).get('handoffs', [])
        self.store.db.set_trace_callback(None)
        self.assertEqual([r['id'] for r in rows], expected)
        query = next(q for q in queries if 'FROM events' in q and "kind = 'handoff'" in q)
        plan = ' '.join(r[3] for r in self.store.db.execute('EXPLAIN QUERY PLAN '+query))
        self.assertIn('USING INDEX events_handoffs', plan)
        self.assertNotIn('TEMP B-TREE', plan)
        self.assertIn('LIMIT 200', query)


if __name__ == '__main__':
    unittest.main()
