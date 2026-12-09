import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { SSE_KINDS } from '../../skill/assets/ops/js/feed.js';
import { dirtyOf } from '../../skill/assets/ops/js/views.js';
const event = (id, ts = id, host = 'wire-a') => ({ id, kind: 'host.vitals', host_id: host, ts, ts_ingest: ts,
  provenance: 'observed', data: { v: 1, cpu: { pct: id % 100 }, gw_ms: 0 } });
const snap = (vitals = [], extra = {}) => ({ store_id: 'store-a', last_id: 1000,
  hosts: { 'wire-a': { machine_id: 'alpha', vitals }, ...extra } });
const run = (s, action) => reduce(s, action, {});

test('PG1 snapshot warms last 150 per host; SSE merges without duplicates or log noise', () => {
  const events = Array.from({ length: 160 }, (_, i) => event(i + 1));
  let s = run(initial(), { type: 'snapshot', body: snap(events) });
  assert.equal(s.vitals['wire-a'].length, 150);
  assert.equal(s.vitals['wire-a'][0].id, 11);
  const before = s;
  s = run(s, { type: 'event', id: 161, kind: 'host.vitals', env: event(161), now: 161000 });
  assert.equal(before.vitals['wire-a'].at(-1).id, 160, 'immutable');
  assert.equal(s.vitals['wire-a'].at(-1).id, 161);
  assert.equal(s.vitals['wire-a'].length, 150);
  assert.deepEqual(s.log, []);
  assert.deepEqual(s.pulses, []);
  assert.ok(dirtyOf(before, s).has('machines'));
  s = run(s, { type: 'snapshot', body: snap(events), seen: 161 });
  assert.equal(s.vitals['wire-a'].at(-1).id, 161, 'late snapshot never rewinds SSE');
  assert.equal(new Set(s.vitals['wire-a'].map(e => e.id)).size, 150);
  assert.ok(SSE_KINDS.includes('host.vitals'));
});

test('PG1 vitals survive mapping arrival, stay per wire host and clear on reset/restart', () => {
  let s = run(initial(), { type: 'event', id: 1, env: event(1) });
  s = run(s, { type: 'snapshot', body: snap([], { 'wire-b': { machine_id: null, vitals: [event(2, 2, 'wire-b')] } }) });
  assert.equal(s.vitals['wire-a'][0].data.gw_ms, 0);
  assert.equal(s.hostMap['wire-a'], 'alpha');
  assert.equal(s.vitals['wire-b'][0].id, 2);
  s = run(s, { type: 'snapshot', body: { ...snap([event(3)]), store_id: 'store-b' } });
  assert.deepEqual(s.vitals['wire-a'].map(e => e.id), [3]);
  assert.deepEqual(run(s, { type: 'reset' }).vitals, {});
});

test('PG1 invalid snapshot readings are skipped; prototype-looking hosts stay own entries', () => {
  const body = snap([null, {}, { ...event(1), ts: 'later' }, { ...event(2), data: null }, event(3)]);
  const s = run(initial(), { type: 'snapshot', body });
  assert.deepEqual(s.vitals['wire-a'].map(e => e.id), [3]);
  const t = run(s, { type: 'event', id: 4, env: event(4, 4, '__proto__') });
  assert.equal(Object.getPrototypeOf(t.vitals), Object.prototype);
  assert.equal(Object.getOwnPropertyDescriptor(t.vitals, '__proto__').value[0].id, 4);
});

test('PG1 live tailnet readings retain measured history once per timestamp, bounded and reset on absence', () => {
  const live = tailnet => ({ type: 'live', body: { machines: [], network: { tailnet } } });
  let s = initial();
  for (let at = 1; at <= 160; at++) s = run(s, live({ at, peers: [{ machine: 'alpha', ms: at }] }));
  assert.equal(s.tailnetHistory.length, 150);
  assert.equal(s.network.tailnet.at, 160);
  assert.equal(run(s, live(s.network.tailnet)).tailnetHistory.length, 150);
  assert.deepEqual(run(s, live(null)).tailnetHistory, []);
});
