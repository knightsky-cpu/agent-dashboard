"""Four-field hand-offs through invented inboxes and an offline hub."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests.test_collector_spool import CollectorCase
from tests.test_collector_run import FakeClock
from tests.test_collector_sampler import fake_probe

ROOT = Path(__file__).resolve().parents[1]
GOOD = dict(from_pid=42, from_tool='codex', to='beta', label='lane-1')


def invalid_data():
    yield None
    yield []
    for key in GOOD:
        yield {k: v for k, v in GOOD.items() if k != key}
        for value in (None, True, False, [], {}):
            yield dict(GOOD, **{key: value})
    for value in (0, -1, 1.5, '42', 2147483648):
        yield dict(GOOD, from_pid=value)
    for value in ('', 'agent', 'Codex', 'codex-helper'):
        yield dict(GOOD, from_tool=value)
    for value in ('', 'Beta', 'a' * 33, '../beta', 'beta.local', '192-0-2-1'):
        yield dict(GOOD, to=value)
    for value in ('', 'a' * 65, '../lane', 'lane\n1', '192.0.2.1', '192.0-2-1', 'fd00::1', 'x@example.invalid'):
        yield dict(GOOD, label=value)
    yield dict(GOOD, text='invented-discard-marker')


class HandoffCollectorTests(CollectorCase):
    def setUp(self):
        super().setUp()
        self.config()
        self.inbox = self.home / 'inbox'
        self.inbox.mkdir(mode=0o700)

    def events(self):
        return [json.loads(line) for path in sorted((self.home / 'spool').glob('*.jsonl'))
                for line in path.read_bytes().splitlines()]

    def adapter(self):
        self.assertTrue(hasattr(self.collector, 'HandoffInbox'), 'handoff inbox adapter missing')
        return self.collector.HandoffInbox(self.inbox, mono=lambda: 10)

    def test_inbox_emits_once_with_only_four_fields_and_restarts_cleanly(self):
        (self.inbox / 'handoff.jsonl').write_text(json.dumps(GOOD) + '\n')
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        self.assertEqual([(e['kind'], e['data']) for e in self.events()], [('handoff', GOOD)])
        self.assertEqual(self.events()[0]['source']['adapter'], 'handoff')
        self.assertEqual(self.events()[0]['ts'], 1000)
        self.assertEqual(list(self.inbox.iterdir()), [])
        writer.close()
        self.adapter().poll(self.spool(), 1001)
        self.assertEqual(len(self.events()), 1)

    def test_each_invalid_field_is_refused_counted_consumed_then_good_line_arrives(self):
        bad = list(invalid_data())
        rows = bad + [GOOD]
        (self.inbox / 'handoff.jsonl').write_text(''.join(json.dumps(row) + '\n' for row in rows))
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        self.assertEqual(writer.state.get('inbox_refused', {}).get('handoff_inbox'), len(bad))
        self.assertEqual([e['data'] for e in self.events() if e['kind'] == 'handoff'], [GOOD])
        self.assertNotIn('invented-discard-marker', json.dumps(self.events()))
        diagnostics = [e for e in self.events() if e['kind'] == 'adapter.unsupported']
        self.assertEqual(len(diagnostics), len(bad))
        self.assertTrue(all(e['source']['adapter'] == 'handoff' and e['data'] ==
            dict(adapter='handoff', reason='missing or mistyped field') for e in diagnostics))
        adapter.poll(writer, 1001)
        self.assertEqual(writer.state['inbox_refused']['handoff_inbox'], len(bad))

    def test_hook_adapters_cannot_emit_handoff_or_reserve_a_sequence(self):
        writer = self.spool()
        for adapter in ('codex-hook', 'agy-hook', 'claude-hook', 'collector', 'sampler', 'codex-rollout', None):
            with self.subTest(adapter=adapter, layer='clean'), self.assertRaises(ValueError):
                self.collector._clean_data('handoff', GOOD, adapter=adapter)
            with self.subTest(adapter=adapter, layer='emit'), self.assertRaises(self.collector.EventRefused):
                writer.emit('handoff', GOOD, 1000, 10, adapter=adapter)
        self.assertEqual(writer.state['host_seq'], 0)
        self.assertEqual(self.events(), [])

    def test_restart_rejects_nonobject_handoff_state_and_prunes_bad_checkpoints(self):
        writer = self.spool()
        baseline = dict(writer.state)
        writer.close()
        for bad in (None, [], 'bad', 1):
            (self.home / 'state.json').write_text(json.dumps(dict(baseline, handoff_inbox=bad)))
            with self.subTest(bad=bad), self.assertRaisesRegex(RuntimeError, 'state unreadable'):
                self.spool()
        entry = dict(offset=1, dev=2, ino=3, size=4, mtime_ns=5, quiet_since=1000)
        valid = {'handoff.jsonl': entry, '.draining-0123456789abcdef-handoff.jsonl': entry}
        bad = {'claude-other.jsonl': entry, 'handoff-other.jsonl': entry,
               'bad': None, '.draining-abcdef-handoff.jsonl': entry,
               '.draining-1111111111111111-handoff.jsonl': dict(entry, offset=-1),
               '.draining-2222222222222222-handoff.jsonl': dict(entry, extra=True)}
        (self.home / 'state.json').write_text(json.dumps(dict(baseline, handoff_inbox={**valid, **bad})))
        restarted = self.spool()
        self.assertEqual(restarted.state['handoff_inbox'], valid)
        self.assertEqual(json.loads((self.home / 'state.json').read_text())['handoff_inbox'], valid)

    def test_spool_revalidates_direct_emits_and_privacy_backstop(self):
        writer = self.spool()
        for bad in invalid_data():
            with self.subTest(bad=bad), self.assertRaises(self.collector.EventRefused):
                writer.emit('handoff', bad, 1000, 10, adapter='handoff')
        with patch.object(self.collector, 'USER_NAMES', {'invented-person'}):
            for bad in (dict(GOOD, label='invented-person'), dict(GOOD, to='invented-person')):
                with self.assertRaises(self.collector.EventRefused):
                    writer.emit('handoff', bad, 1000, 10, adapter='handoff')
        self.assertEqual(writer.state['host_seq'], 0)
        for tool in ('claude', 'codex', 'agy'):
            writer.emit('handoff', dict(GOOD, from_tool=tool), 1000, 10, adapter='handoff')
        self.assertEqual([e['data']['from_tool'] for e in self.events()], ['claude', 'codex', 'agy'])

    def test_inbox_schema_refuses_each_bad_field_before_the_privacy_backstop(self):
        self.assertTrue(hasattr(self.collector, '_handoff_data'))
        self.assertEqual(self.collector._handoff_data(GOOD), GOOD)
        for bad in invalid_data():
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.collector._handoff_data(bad)
        for tool in ('claude', 'codex', 'agy'):
            for pid in (1, 2147483647):
                good = dict(from_pid=pid, from_tool=tool, to='b' * 32, label='a' * 64)
                self.assertEqual(self.collector._handoff_data(good), good)

    def test_only_own_source_and_draining_source_are_read_partial_line_waits(self):
        raw = (json.dumps(GOOD) + '\n').encode()
        (self.inbox / 'claude-other.jsonl').write_bytes(raw)
        (self.inbox / 'handoff-other.jsonl').write_bytes(raw)
        path = self.inbox / 'handoff.jsonl'
        path.write_bytes(raw[:-1])
        writer, adapter = self.spool(), self.adapter()
        adapter.poll(writer, 1000)
        self.assertEqual(self.events(), [])
        with path.open('ab') as stream:
            stream.write(b'\n')
        adapter.poll(writer, 1001)
        private = self.inbox / '.draining-0123456789abcdef-handoff.jsonl'
        private.write_bytes(raw)
        adapter.poll(writer, 1002)
        self.assertEqual(len(self.events()), 2)
        self.assertTrue((self.inbox / 'handoff-other.jsonl').exists())
        self.assertTrue((self.inbox / 'claude-other.jsonl').exists())

    def test_collector_loop_polls_handoff_source_without_a_real_probe(self):
        (self.inbox / 'handoff.jsonl').write_text(json.dumps(GOOD) + '\n')
        clock = FakeClock()
        self.assertEqual(self.collector.run(home=self.home, probe_mod=fake_probe(), darwin=False,
            claude_dir=self.home / 'claude', codex_root=self.home / 'codex', boot_id_value='boot-alpha',
            start_key=lambda pid: '250', start_value=lambda key: 1000, clock=clock.wall,
            mono=clock.mono, sleep=clock.sleep, max_loops=1, install_signals=False), 0)
        self.assertEqual([e['data'] for e in self.events() if e['kind'] == 'handoff'], [GOOD])


class HandoffHubTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('synthetic_handoff_hub', ROOT / 'skill/scripts/hub_store.py')
        self.hub = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.hub)

    def test_hook_adapters_cannot_ingest_handoff(self):
        for adapter in ('codex-hook', 'agy-hook', 'claude-hook', 'collector', 'sampler', 'codex-rollout', None):
            with self.subTest(adapter=adapter), self.assertRaises(ValueError):
                self.hub._data('handoff', GOOD, adapter=adapter)
            with self.subTest(adapter=adapter, layer='ingest'), tempfile.TemporaryDirectory() as directory:
                store = self.hub.Store(Path(directory) / 'hub.sqlite')
                try:
                    header = dict(v=1, host_id='alpha', epoch='a' * 32, boot_id='boot-1',
                                  first_seq=1, last_seq=1, now=1000.0)
                    row = dict(v=1, kind='handoff', host_id='alpha', epoch='a' * 32,
                        boot_id='boot-1', host_seq=1, ts=999.0, mono=10.0, provenance='observed',
                        source=dict(adapter=adapter, version='1'), data=GOOD)
                    self.assertEqual(store.ingest('alpha', header, [json.dumps(row)], 0, 1000), (0, 1, False))
                    self.assertEqual(store.events_since(0, 100), [])
                finally:
                    store.db.close()

    def test_hub_accepts_exact_fields_and_refuses_every_malformed_field(self):
        self.assertEqual(self.hub._data('handoff', GOOD, adapter='handoff'), GOOD)
        for tool in ('claude', 'codex', 'agy'):
            for pid in (1, 2147483647):
                good = dict(from_pid=pid, from_tool=tool, to='b' * 32, label='a' * 64)
                self.assertEqual(self.hub._data('handoff', good, adapter='handoff'), good)
        for bad in invalid_data():
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.hub._data('handoff', bad, adapter='handoff')

    def test_refusal_diagnostic_from_handoff_inbox_is_accepted_without_content(self):
        data = dict(adapter='handoff', reason='missing or mistyped field')
        self.assertEqual(self.hub._data('adapter.unsupported', data), data)

    def test_ingest_stream_history_and_restart_preserve_handoff(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'hub.sqlite'
            store = self.hub.Store(path)
            self.addCleanup(store.db.close)
            rows = [GOOD, dict(GOOD, from_pid=False), dict(GOOD, text='invented-discard-marker')]
            header = dict(v=1, host_id='alpha', epoch='a' * 32, boot_id='boot-1',
                          first_seq=1, last_seq=3, now=1000.0)
            lines = [json.dumps(dict(v=1, kind='handoff', host_id='alpha', epoch='a' * 32,
                boot_id='boot-1', host_seq=i, ts=999.0, mono=10.0, provenance='observed',
                source=dict(adapter='handoff', version='1'), data=d)) for i, d in enumerate(rows, 1)]
            self.assertEqual(store.ingest('alpha', header, lines, 0, 1000), (1, 2, False))
            history = store.events_since(0, 100)
            self.assertEqual([(e['kind'], e['data']) for e in history], [('handoff', GOOD)])
            self.assertEqual(store.stream_events_since(0, 100), history)
            again = self.hub.Store(path)
            self.addCleanup(again.db.close)
            self.assertEqual(again.events_since(0, 100), history)


if __name__ == '__main__':
    unittest.main()
