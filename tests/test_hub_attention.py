"""Attention controls against invented, validated envelopes and an offline database."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from tests.registry_isolation import isolated_registry

ROOT = Path(__file__).resolve().parents[1]


@isolated_registry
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

    def add(self, kind, now=100000, host='alpha', stored=False, **fields):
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
                     source=dict(adapter='collector', version='1'), data=d if stored else self.hub._data(kind, d))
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
        self.assertEqual(len(selects), 4)
        for query in selects:
            plan = ' '.join(r[3] for r in self.store.db.execute('EXPLAIN QUERY PLAN ' + query))
            self.assertIn('USING INDEX', plan)
            self.assertNotIn('SCAN events', plan)
            self.assertNotIn('TEMP B-TREE', plan)
            self.assertIn('LIMIT', query.upper())

    def test_closer_requires_host_time_at_least_wait_time(self):
        wait = self.add('approval.wait', now=99990)
        self.add('tool.end', now=99989)
        self.assertEqual(self.snap()['attention_closers'], [])
        closer = self.add('tool.end', now=99990)
        self.assertEqual(self.snap()['attention_closers'],
                         [dict(wait_id=wait, closer_id=closer, closer_ts=99989)])
        self.add('tool.end', now=99988)
        self.assertEqual(self.snap()['attention_closers'][0]['closer_id'], closer)

    def test_session_end_closes_all_agent_scopes(self):
        waits = [self.add('approval.wait'), self.add('approval.wait', agent_id='child-1')]
        closer = self.add('session.end')
        self.assertEqual({c['wait_id']: c['closer_id'] for c in self.snap()['attention_closers']},
                         {w: closer for w in waits})

    def test_subagent_events_close_parent_and_child_waits(self):
        for kind in ('subagent.start', 'subagent.stop'):
            for explicit in (False, True):
                with self.subTest(kind=kind, explicit=explicit):
                    session = 'parent-' + str(self.seq)
                    # agy child sessions carry an explicit parent; synthetic stored
                    # wait envelopes exercise that query scope without expanding ingress.
                    harness = 'agy' if explicit else 'claude'
                    parent = self.add('approval.wait', session_id=session, harness=harness, stored=explicit)
                    child_session = 'child-' + str(self.seq) if explicit else session
                    child_id = child_session if explicit else 'child-1'
                    child = self.add('approval.wait', session_id=child_session, harness=harness, stored=explicit,
                                     **({} if explicit else dict(agent_id=child_id)))
                    fields = dict(session_id=child_session, agent_id=child_id, harness=harness)
                    if explicit:
                        fields['parent'] = session
                    closer = self.add(kind, **fields)
                    matches = {c['wait_id']: c['closer_id'] for c in self.snap()['attention_closers']}
                    self.assertEqual(matches.get(parent), closer)
                    self.assertEqual(matches.get(child), closer)

    def test_future_ingest_is_outside_window(self):
        now = self.add('approval.wait')
        self.add('approval.wait', now=100001)
        self.assertEqual([e['id'] for e in self.snap()['attention']], [now])

    def test_session_scoped_nonclosers_do_not_answer_wait(self):
        wait = self.add('approval.wait')
        self.add('compaction', trigger='auto')
        self.add('session.update', pid=101)
        self.assertEqual(self.snap()['attention_closers'], [])
        self.assertIn(wait, [e['id'] for e in self.snap()['attention']])

    def test_only_waits_have_closers(self):
        for kind in ('task.done', 'turn.stop', 'session.end'):
            with self.subTest(kind=kind):
                self.add(kind)
                self.add('tool.end')
                self.assertEqual(self.snap()['attention_closers'], [])

    def test_harness_isolation_when_both_actor_ids_are_empty(self):
        self.add('approval.wait')
        self.add('tool.start', harness='codex')
        rows = self.store.events_since(0, 100)
        self.assertNotIn('agent_id', rows[0]['data'])
        self.assertNotIn('agent_id', rows[1]['data'])
        self.assertEqual(self.snap()['attention_closers'], [])

    def test_earlier_id_cannot_close_even_with_equal_or_newer_host_time(self):
        for stamp in (99999, 100000):
            with self.subTest(stamp=stamp):
                session = 'scope-' + str(self.seq)
                self.add('tool.end', now=stamp, session_id=session)
                wait = self.add('approval.wait', now=99999, session_id=session)
                self.assertNotIn(wait, [c['wait_id'] for c in self.snap()['attention_closers']])

    def test_parent_lifecycle_closers_require_host_harness_and_session(self):
        wait = self.add('approval.wait')
        for fields in (dict(host='bravo'), dict(harness='codex'), dict(session_id='session-2')):
            self.add('subagent.start', agent_id='child-1', **fields)
            self.assertEqual(self.snap()['attention_closers'], [])
        closer = self.add('subagent.stop', agent_id='child-1')
        self.assertEqual(self.snap()['attention_closers'],
                         [dict(wait_id=wait, closer_id=closer, closer_ts=99999)])

    def test_parent_closer_requires_later_id_and_nondecreasing_host_time(self):
        self.add('subagent.start', now=100000, agent_id='child-1')
        wait = self.add('approval.wait', now=100000)
        self.assertEqual(self.snap()['attention_closers'], [])
        self.add('subagent.stop', now=99999, agent_id='child-1')
        self.assertEqual(self.snap()['attention_closers'], [])
        closer = self.add('subagent.stop', now=100000, agent_id='child-1')
        self.assertEqual(self.snap()['attention_closers'],
                         [dict(wait_id=wait, closer_id=closer, closer_ts=99999)])
