"""Attention controls against invented, validated envelopes and an offline database."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class AttentionTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('attention_hub', ROOT / 'skill/scripts/hub_store.py')
        self.hub = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.hub)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = self.hub.Store(Path(self.temp.name) / 'hub.sqlite')
        self.addCleanup(self.store.db.close)
        self.seq = 0

    def add(self, kind, now=100000, host='alpha', **fields):
        self.seq += 1
        d = dict(harness='claude', session_id='session-1', hook_pid=101)
        d.update(fields)
        if kind == 'task.done':
            d['task_id'] = 'task-1'
        if kind == 'session.end':
            d['pid'] = 101
        if kind in ('tool.start', 'tool.end'):
            d.update(tool_name='Read', tool_use_id='use-1')
        if kind == 'tool.end':
            d['ok'] = True
        if kind.startswith('subagent.'):
            d.update(agent_type='builder')
            d.setdefault('agent_id', 'child-1')
        if kind == 'message.send':
            d.update(tool_use_id='use-1', recipient='lane-2')
        if kind == 'task.create':
            d['task_id'] = 'task-1'
        if kind == 'turn.stop' and 'ok' not in d and d['harness'] == 'claude':
            d['ok'] = False
        if kind == 'heartbeat':
            d = {}
        d['prompt'] = 'invented private content'
        event = dict(v=1, kind=kind, host_id=host, epoch='a' * 32, boot_id='boot-1',
                     host_seq=self.seq, ts=now-1, mono=1, provenance='observed',
                     source=dict(adapter='collector', version='1'), data=self.hub._data(kind, d))
        self.store._insert(event, now)
        return self.store.id_range()[1]

    def snap(self, now=100000):
        return self.store.snapshot(now, 5)

    def test_exact_attention_kind_set_and_clean_history_envelopes(self):
        expected = []
        for kind in sorted(self.hub.COLLECTOR_KINDS):
            if kind in ('approval.wait', 'turn.stop', 'task.done', 'session.end'):
                expected.append(self.add(kind))
            else:
                # All other kinds must stay out, even when inserted as stored telemetry.
                self.seq += 1
                self.store._insert(dict(kind=kind, host_id='alpha', epoch='a'*32,
                    host_seq=self.seq, ts=99999, provenance='observed', data={}), 100000)
        self.add('turn.stop', ok=True)
        self.add('turn.stop', harness='codex')
        rows = self.snap().get('attention', [])
        self.assertEqual([r['id'] for r in rows], expected[::-1])
        history = {e['id']: e for e in self.store.events_since(0, 100)}
        self.assertEqual(rows, [history[i] for i in expected[::-1]])
        self.assertNotIn('prompt', json.dumps(rows))

    def test_ingest_window_boundary_not_host_clock(self):
        self.add('approval.wait', now=13599)
        boundary = self.add('approval.wait', now=13600)
        latest = self.add('task.done', now=100000)
        self.assertEqual([r['id'] for r in self.snap().get('attention', [])], [latest, boundary])
        self.assertEqual(self.snap(186401).get('attention'), [])

    def test_two_hundred_newest_by_ingest_then_id(self):
        ids = [self.add('task.done', now=99999+i/1000) for i in range(203)]
        self.assertEqual([r['id'] for r in self.snap().get('attention', [])], ids[-200:][::-1])

    def test_closers_require_each_identity_dimension_and_later_id(self):
        self.add('tool.start', now=99990, agent_id='agent-1')
        wait = self.add('approval.wait', now=99991, agent_id='agent-1')
        for fields in (dict(host='bravo'), dict(harness='codex'), dict(session_id='session-2'),
                       dict(agent_id='agent-2'), dict(agent_id=None)):
            fields = dict(agent_id='agent-1', **{k:v for k,v in fields.items() if k != 'agent_id'}) if 'agent_id' not in fields else fields
            if fields.get('agent_id') is None:
                fields.pop('agent_id')
            self.add('tool.start', **fields)
        self.assertEqual(self.snap().get('attention_closers'), [])
        closer = self.add('tool.end', agent_id='agent-1')
        newest = self.add('turn.stop', agent_id='agent-1', ok=True)
        self.assertEqual(self.snap().get('attention_closers'),
                         [dict(wait_id=wait, closer_id=newest, closer_ts=99999)])
        self.assertGreater(newest, closer)

    def test_every_close_wait_kind_and_nonclosers(self):
        for kind in ('tool.start', 'tool.end', 'subagent.start', 'subagent.stop',
                     'message.send', 'task.create', 'task.done', 'turn.stop', 'session.end'):
            with self.subTest(kind=kind):
                # Session telemetry has no agent_id in its cleaned schema.
                fields = {} if kind == 'session.end' else dict(agent_id='child-1')
                wait = self.add('approval.wait', **fields)
                closer = self.add(kind, **fields)
                matches = {x['wait_id']: x['closer_id'] for x in self.snap().get('attention_closers', [])}
                self.assertEqual(matches.get(wait), closer)
        wait = self.add('approval.wait', session_id='isolated')
        self.add('heartbeat')
        self.add('approval.wait', session_id='isolated')
        self.assertNotIn(wait, {x['wait_id'] for x in self.snap().get('attention_closers', [])})

    def test_snapshot_queries_are_indexed_and_bounded_with_large_unrelated_history(self):
        for _ in range(1000):
            self.add('heartbeat')
        self.add('approval.wait')
        self.add('tool.start')
        queries = []
        self.store.db.set_trace_callback(queries.append)
        self.snap()
        self.store.db.set_trace_callback(None)
        selects = [q for q in queries if q.lstrip().upper().startswith('SELECT') and 'FROM events' in q and 'body' in q]
        self.assertGreaterEqual(len(selects), 2)
        for query in selects:
            plan = ' '.join(r[3] for r in self.store.db.execute('EXPLAIN QUERY PLAN ' + query))
            self.assertIn('USING INDEX', plan)
            self.assertNotIn('SCAN events', plan)
            self.assertNotIn('TEMP B-TREE', plan)
            self.assertIn('LIMIT', query.upper())
