// Real collector -> hub envelopes through the existing page reducers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { cards, codexLimits } from '../../skill/assets/ops/js/accounts-model.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const generator = `
import importlib.util, json, os, tempfile
from pathlib import Path

def load(name):
    spec = importlib.util.spec_from_file_location(name, Path('skill/scripts') / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

collector, hub = load('collector'), load('hub_store')
result = []
for timestamp in (None, 'invalid-time', '1969-12-31T23:59:59Z', '2027-01-15T07:59:00Z'):
    with tempfile.TemporaryDirectory() as folder:
        home = Path(folder)
        (home / 'config.json').write_text(json.dumps(dict(host_id='alpha')))
        path = home / 'rollouts/2027/01/15/rollout-synthetic.jsonl'
        path.parent.mkdir(parents=True)
        meta = dict(type='session_meta', payload=dict(id='synthetic-a', cli_version='0.synthetic'))
        token = dict(type='event_msg', payload=dict(type='token_count', rate_limits={
            'primary': dict(used_percent=12, window_minutes=10080, resets_at=1800002000)}))
        if timestamp is not None:
            token['timestamp'] = timestamp
        path.write_text(json.dumps(meta) + '\\n' + json.dumps(token) + '\\n')
        os.utime(path, (1800000000, 1800000000))
        spool = collector.Spool(home, 'boot-1')
        try:
            collector.CodexRollouts(home / 'rollouts').poll(spool, 1800000000)
            lines = [line for part in sorted((home / 'spool').glob('*.jsonl')) for line in part.read_text().splitlines()]
            store = hub.Store(home / 'hub.sqlite')
            try:
                header = dict(v=1, host_id='alpha', epoch=spool.state['epoch'], boot_id='boot-1', first_seq=1,
                              last_seq=spool.state['host_seq'], now=1800000000)
                store.ingest('alpha', header, lines, 0, 1800000000)
                result.append(store.events_since(0, 100))
            finally:
                store.db.close()
        finally:
            spool.close()
print(json.dumps(result))
`;

test('AI1c: unknown source time keeps poll ts; real envelopes never produce a 1970 Codex card', () => {
  const done = spawnSync('python3', ['-I', '-c', generator],
    { cwd: root, encoding: 'utf8', timeout: 120000 });
  assert.equal(done.status, 0, done.stderr);
  const cases = JSON.parse(done.stdout);
  assert.equal(cases.length, 4);
  for (const [index, events] of cases.entries()) {
    const token = events.find(e => e.kind === 'token.usage');
    assert.equal(token.ts, 1800000000);
    let state = reduce({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha' }] },
      { type: 'snapshot', body: { hosts: { alpha: { machine_id: 'alpha' } } }, now: 1800000000000 }, {});
    state = reduce(state, { type: 'history', body: { events }, now: 1800000000000 }, {});
    assert.equal(codexLimits(state)[0].ts, 1800000000000);
    const card = cards(null, state, 1800000000000).find(c => c.provider === 'codex');
    assert.equal(card.status, 'ok');
    assert.equal(card.asOf, index === 3 ? 1799999940000 : 1800000000000);
    assert.match(card.asOfText, index === 3 ? /, 1 min ago/ : /under 1 min ago/);
  }
});
