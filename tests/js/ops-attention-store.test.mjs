import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce, hookMachines } from '../../skill/assets/ops/js/store.js';
import { createFeed } from '../../skill/assets/ops/js/feed.js';

const NOW = 100000000;
const run = (s, a) => reduce(s, a, {});
const event = (id, kind = 'approval.wait', extra = {}) => ({ id, kind, host_id: 'wire-a',
  ts: 99900 + id, ts_ingest: 99900 + id, provenance: 'observed',
  data: { harness: 'claude', session_id: 'session-1', hook_pid: 101, tool_name: 'Read', ...extra } });
const snap = (attention = [event(1)], attention_closers = [], last_id = 1000) => ({ store_id: 'store-a', last_id,
  hosts: { 'wire-a': { machine_id: 'alpha' } }, attention, attention_closers });
const load = body => run({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [] }] }, { type: 'snapshot', body, now: NOW });
const waiting = s => hookMachines(s)[0].agents.some(a => a.badge?.text === 'Waiting for approval');

test('AI1 D1 actual fresh feed backfills past 400 vitals ids and keeps approval badge', async () => {
  let state = { ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [] }] };
  const paths = [];
  const feed = createFeed({ fetch: async path => { paths.push(path); return { ok: true, json: async () =>
    path === '/snapshot' ? snap() : path.startsWith('/history') ? { events: Array.from({length:400}, (_,i) =>
      ({ ...event(601+i, 'host.vitals'), data: {} })), next: 1000 } : { machines: [] } }; },
    EventSource: class { addEventListener() {} close() {} }, onAction: a => { if (a.type !== 'live') state = run(state, a); },
    now: () => NOW, withKey: p => p, setTimeout: () => 1, clearTimeout() {} });
  feed.start();
  for (let i=0;i<30;i++) await Promise.resolve();
  feed.stop();
  assert.ok(paths.includes('/history?since=600&limit=1000'));
  assert.equal(state.lastId, 1000);
  assert.equal(waiting(state), true);
  assert.equal(state.awaiting[0].id, 1);
});

test('AI1 snapshot closer clears old wait without advancing feed cursor or adding log entries', () => {
  const s = load(snap([event(1)], [{wait_id:1, closer_id:900, closer_ts:99999}]));
  assert.equal(waiting(s), false);
  assert.equal(s.lastId, 0);
  assert.deepEqual(s.log, []);
});

test('AI1 live closer wins over a stale repeated snapshot; unrelated scopes never close', () => {
  let s = load(snap());
  for (const data of [{session_id:'session-2'}, {harness:'codex'}, {agent_id:'child-1'}]) {
    const e = event(s.lastId+1001, 'tool.start', data);
    s = run(s, {type:'event', id:e.id, env:e, now:NOW});
    assert.equal(waiting(s), true);
  }
  const e = event(5000, 'tool.end');
  s = run(s, {type:'event', id:e.id, env:e, now:NOW});
  assert.equal(waiting(s), false);
  s = run(s, {type:'snapshot', body:snap(), seen:0, now:NOW});
  assert.equal(waiting(s), false);
  assert.deepEqual(run(s, {type:'reset'}).attention, []);
});

test('AI1 snapshot attention expires, resets on store restart and rehomes when mapping arrives', () => {
  let s = load({...snap(), hosts:{}});
  assert.equal(s.awaiting.length, 1);
  s = run(s, {type:'snapshot', body:snap(), now:NOW});
  assert.equal(waiting(s), true);
  s = run(s, {type:'snapshot', body:snap([]), now:NOW});
  assert.equal(waiting(s), false);
  s = run(s, {type:'snapshot', body:{...snap([]), store_id:'store-b'}, now:NOW});
  assert.deepEqual(s.attention, []);
});

test('AI1 snapshot wait arriving after its live closer stays answered in both badge and inbox state', () => {
  let s = load(snap([]));
  const e = event(1001, 'tool.end');
  s = run(s, {type:'event',id:e.id,env:e,now:NOW});
  s = run(s, {type:'snapshot',body:snap(),seen:0,now:NOW});
  assert.equal(waiting(s),false);
  assert.equal(s.attentionClosers.find(c=>c.wait_id===1)?.closer_id,1001);
});

test('AI1 snapshot kind fields preserve lowercase structured error types', () => {
  const s = load(snap([event(1,'turn.stop',{ok:false,error_type:'tool-error'})]));
  assert.equal(s.attention[0].data.error_type,'tool-error');
});
