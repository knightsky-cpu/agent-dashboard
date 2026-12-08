import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { contexts, tokens } from '../../skill/assets/ops/js/derive.js';
import { contexts as accountsContexts } from '../../skill/assets/ops/js/accounts-model.js';
import { dirtyOf } from '../../skill/assets/ops/js/views.js';
const NOW = 1800000000000, AGE = 30 * 60 * 1000;
const event = (id, session, ts = NOW, kind = 'token.usage', harness = 'codex') => ({ id, kind, host_id: 'alpha', ts: ts / 1000, ts_ingest: ts / 1000,
  provenance: 'observed', data: { harness, session_id: session, total_tokens: 100, last_input_tokens: session === 'live' ? 40 : 95, context_window: 100 } });
const apply = (s, e, now = NOW) => reduce(s, { type: 'event', id: e.id, env: e, now });
const ids = s => contexts(s).filter(r => r.harness === 'codex').map(r => r.session);
const accountIds = s => accountsContexts(s).filter(r => r.provider === 'codex').map(r => r.session);
test('page-3: session.end immediately removes usage from both panels and totals', () => {
  let s = apply(initial(), event(1, 'finished'));
  s = apply(s, event(2, 'live'));
  s = apply(s, event(3, 'finished', NOW, 'session.end'));
  assert.deepEqual(ids(s), ['live']); assert.deepEqual(accountIds(s), ['live']);
  assert.equal(tokens(s).find(r => r.harness === 'codex').total, 100);
  assert.equal(Object.keys(s.sessions).length, 1);
});
for (const type of ['live', 'snapshot', 'history', 'event', 'error']) test(`page-3: ${type} expires sessions at 30 minutes unseen and invalidates token views`, () => {
  let s = initial(); for (let id = 1; id <= 6; id++) s = apply(s, event(id, `old-${id}`));
  s = apply(s, event(7, 'live', NOW + AGE - 1), NOW + AGE - 1);
  assert.equal(ids(s).length, 7, 'not expired before boundary');
  const body = type === 'live' ? { machines: [] } : type === 'snapshot' ? { hosts: {} } : { events: [] };
  const after = type === 'event' ? apply(s, event(8, 'live', NOW + AGE, 'tool.start'), NOW + AGE)
    : reduce(s, { type, body, what: 'live', now: NOW + AGE });
  assert.deepEqual(ids(after), ['live']); assert.deepEqual(accountIds(after), ['live']);
  assert.equal(dirtyOf(s, after).has('agents'), true);
});
test('page-3: ongoing session events refresh lifetime; host clock offset uses ingest time; old history is not revived', () => {
  const fresh = { ...event(1, 'live', NOW - AGE * 2), ts_ingest: NOW / 1000 };
  let s = apply(initial(), fresh);
  s = apply(s, event(2, 'live', NOW + AGE - 1, 'turn.start'), NOW + AGE - 1);
  s = reduce(s, { type: 'history', body: { events: [event(3, 'old', NOW - AGE)] }, now: NOW + AGE });
  assert.deepEqual(ids(s), ['live']); assert.deepEqual(accountIds(s), ['live']);
  s = reduce(s, { type: 'error', what: 'live', now: NOW + 2 * AGE - 1 });
  assert.deepEqual(ids(s), []);
});
test('page-3: absent timestamps use receipt time without losing usage timestamp semantics', () => {
  const e = { ...event(1, 'live'), ts: null, ts_ingest: null };
  let s = apply(initial(), e); assert.equal(s.sessions['alpha|live'].usageTs, null);
  s = reduce(s, { type: 'history', body: { events: [] }, now: NOW + AGE });
  assert.deepEqual(ids(s), []);
});
test('page-3: expiry leaves partial graph-only reducer state usable without a sessions slice', () => {
  const { sessions, ...s } = initial();
  const e = { ...event(1, 'live', NOW, 'heartbeat'), data: {} };
  const after = apply(s, e);
  assert.equal(after.lastId, 1); assert.equal(after.sessions, undefined);
});
