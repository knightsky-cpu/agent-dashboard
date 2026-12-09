import test from 'node:test';
import assert from 'node:assert/strict';
import { counters, dispatch, rate, tokens, contexts, emptyText } from '../../skill/assets/ops/js/derive.js';

const ag = (status, machine = 'alpha', extra = {}) => ({ status, basis: 'observed', harness: 'claude', machine, ...extra });

test('counters tallies each status and the not-in-records nodes', () => {
  const agents = [ag('busy'), ag('busy', 'bravo'), ag('review'), ag('wait'), ag('idle'), ag('off'),
    ag('busy', 'charlie', { basis: 'inferred', notInRecords: true })];
  assert.deepEqual(counters({ agents }), { all: 7, busy: 3, review: 1, wait: 1, idle: 1, check: 0, off: 1, other: 0, notInRecords: 1 });
});

test('counters on an empty or missing state is all zero, and an unknown status counts as other', () => {
  const zero = { all: 0, busy: 0, review: 0, wait: 0, idle: 0, check: 0, off: 0, other: 0, notInRecords: 0 };
  assert.deepEqual(counters({}), zero);
  assert.deepEqual(counters(undefined), zero);
  assert.deepEqual(counters({ agents: [ag('stuck')] }), { ...zero, all: 1, other: 1 });
});

test('dispatch: par is the busy count, ser is review plus wait, totals and per machine in first-seen order', () => {
  const agents = [ag('busy', 'bravo'), ag('review', 'alpha'), ag('busy', 'alpha'), ag('wait', 'bravo'), ag('idle', 'charlie')];
  assert.deepEqual(dispatch({ agents }), {
    par: 2, ser: 2,
    machines: [
      { machine: 'bravo', n: 2, par: 1, ser: 1 },
      { machine: 'alpha', n: 2, par: 1, ser: 1 },
      { machine: 'charlie', n: 1, par: 0, ser: 0 },
    ],
  });
  assert.deepEqual(dispatch({}), { par: 0, ser: 0, machines: [] });
});

const ev = (ts, kind = 'proc.start', host = 'alpha') => ({ ts, kind, host });

test('rate is null when there are no events, never 0', () => {
  assert.equal(rate([], 1000e3), null);
  assert.equal(rate(undefined, 1000e3), null);
  assert.equal(rate([ev(100)], 1000e3), null, 'only events older than the window');
});

test('rate counts events per minute inside the window (now in ms, ts and window in seconds), boundary inclusive', () => {
  const log = [ev(939), ev(940), ev(970), ev(1000)];
  assert.equal(rate(log, 1000e3), 3);
  assert.equal(rate(log, 1000e3, 30), 4, '2 events in 30 s is 4 per minute');
  assert.equal(rate(log, 1000e3, 120), 2, '4 events in 2 min');
});

test('rate ignores heartbeat and host.sample even if a caller passes them', () => {
  assert.equal(rate([ev(990, 'heartbeat'), ev(995, 'host.sample')], 1000e3), null);
  assert.equal(rate([ev(990, 'heartbeat'), ev(995, 'session.start')], 1000e3), 1);
});

test('emptyText holds the contract strings and is frozen', () => {
  assert.equal(emptyText.events, 'No recent events');
  assert.equal(emptyText.p2, 'not reported');
  assert.equal(emptyText.collectorOff, 'Event feed not enabled yet: showing 5-second snapshots');
  assert.equal(emptyText.noCodex, 'No Codex sessions yet');
  assert.ok(Object.isFrozen(emptyText));
});

// Store session shape: state.sessions keyed host|session_id, usage = latest token.usage data.
// `input` is the newest turn's input (P1 last_input_tokens); input_tokens is the cumulative total.
const cx = (id, total, input, ctx, machine = 'alpha') =>
  ({ host: machine, harness: 'codex', sessionId: id,
    usage: { total_tokens: total, input_tokens: 10 * (input || 0) + 999999, last_input_tokens: input, context_window: ctx } });
const sessions = (...xs) => Object.fromEntries(xs.map((x) => [x.host + '|' + x.sessionId, x]));

test('tokens: Claude and agy are not reported; Codex sums the latest total per session', () => {
  const s = sessions(cx('s-1', 1200, 1000, 200000), cx('s-2', 800, 600, 100000, 'bravo'),
    { host: 'alpha', harness: 'codex', sessionId: 's-3', usage: null }, { host: 'alpha', harness: 'claude', sessionId: 's-4', usage: null });
  assert.deepEqual(tokens({ sessions: s }), [
    { harness: 'claude', label: 'Claude', total: null, sessions: null, note: 'not reported' },
    { harness: 'codex', label: 'Codex', total: 2000, sessions: 2, note: null },
    { harness: 'agy', label: 'agy', total: null, sessions: null, note: 'not reported' },
  ]);
});

test('tokens with no Codex sessions says so instead of 0, and accepts sessions as an array', () => {
  assert.deepEqual(tokens({})[1], { harness: 'codex', label: 'Codex', total: null, sessions: 0, note: 'No Codex sessions yet' });
  assert.equal(tokens({ sessions: [cx('s-1', 50, 40, 1000)] })[1].total, 50);
});

test('contexts: Codex % is last_input_tokens over context window, prefixed with ≈, fullest first; Claude and agy not available', () => {
  const s = sessions(cx('s-1', 1200, 1000, 200000), cx('s-2', 0, 60000, 100000, 'bravo'), cx('s-3', 5, 5, 0), cx('s-4', 1, undefined, 1000));
  assert.deepEqual(contexts({ sessions: s }), [
    { harness: 'codex', session: 's-2', machine: 'bravo', pct: 60, text: '≈ 60%' },
    { harness: 'codex', session: 's-1', machine: 'alpha', pct: 1, text: '≈ 1%' },
    { harness: 'claude', session: null, machine: null, pct: null, text: 'No Claude context reading yet', estimate: false },
    { harness: 'agy', session: null, machine: null, pct: null, text: 'agy does not report context', estimate: false },
  ]);
});

test('contexts clamps to 0..100 and breaks ties by session id', () => {
  const rows = contexts({ sessions: sessions(cx('s-b', 0, 50, 100), cx('s-a', 0, 50, 100), cx('s-c', 0, 900, 100), cx('s-d', 0, -5, 100)) });
  assert.deepEqual(rows.filter((r) => r.harness === 'codex').map((r) => [r.session, r.pct]),
    [['s-c', 100], ['s-a', 50], ['s-b', 50], ['s-d', 0]]);
});

test('selectors are pure: inputs are not mutated and results repeat', () => {
  const state = { agents: [ag('busy'), ag('wait', 'bravo')], sessions: sessions(cx('s-2', 1, 2, 10), cx('s-1', 1, 5, 10)), log: [ev(990)] };
  const before = JSON.stringify(state);
  for (const f of [counters, dispatch, tokens, contexts]) assert.deepEqual(f(state), f(state));
  assert.equal(rate(state.log, 1000e3), rate(state.log, 1000e3));
  assert.equal(JSON.stringify(state), before);
});

test('counters and dispatch read the store shape: machines[].agents plus machines[].unrecorded', () => {
  const state = { machines: [
    { id: 'alpha', agents: [{ name: 'lane-1', status: 'busy', basis: { basis: 'observed' } }, { name: 'lane-2', status: 'review' }], unrecorded: [] },
    { id: 'bravo', agents: [], unrecorded: [{ name: 'scratch-lane', tool: 'claude', status: 'busy', provenance: 'inferred' }] },
    { id: 'charlie' },
  ] };
  assert.deepEqual(counters(state), { all: 3, busy: 2, review: 1, wait: 0, idle: 0, check: 0, off: 0, other: 0, notInRecords: 1 });
  assert.deepEqual(dispatch(state).machines, [
    { machine: 'alpha', n: 2, par: 1, ser: 1 },
    { machine: 'bravo', n: 1, par: 1, ser: 0 },
    { machine: 'charlie', n: 0, par: 0, ser: 0 },
  ]);
});

// ---- fix round: selectors fed by the real store, built from tests/fixtures/p4

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';

const fixture = (name) => readFileSync(new URL('../fixtures/p4/' + name, import.meta.url), 'utf8');
const storeDeps = (() => {
  const t = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
  const begin = '// @pure:status begin', end = '// @pure:status end';
  const block = t.slice(t.indexOf(begin) + begin.length, t.indexOf(end));
  return vm.runInContext(block + '\n;({ liveStatus, liveBasis, badgeParts })', vm.createContext({ LIVE: true }));
})();
const NOW_MS = 1796551400000;
// The fixtures are P1-shaped: flat envelopes, and hosts map to machines through /snapshot machine_id.
const fromStore = (upTo = Infinity) => {
  let s = reduce(initial(), { type: 'live', body: JSON.parse(fixture('live-basic.json')), now: NOW_MS }, storeDeps);
  s = reduce(s, { type: 'snapshot', body: JSON.parse(fixture('snapshot-basic.json')), now: NOW_MS }, storeDeps);
  for (const l of fixture('events-basic.jsonl').trim().split('\n')) {
    const e = JSON.parse(l);
    if (e.id > upTo) break;
    s = reduce(s, { type: 'event', id: e.id, kind: e.kind, env: e, now: NOW_MS }, storeDeps);
  }
  return s;
};

test('tokens and contexts read Codex usage from the store sessions (fixtures)', () => {
  const s = fromStore();
  assert.deepEqual(tokens(s)[1], { harness: 'codex', label: 'Codex', total: 277000, sessions: 1, note: null });
  const row = contexts(s).find((r) => r.harness === 'codex');
  assert.equal(row.text, '≈ 44%', 'last_input_tokens 88000 of 200000, not the cumulative 246000');
  assert.equal(row.machine, 'charlie');
  assert.equal(row.session, 'cccccccc-0000-4000-8000-000000000001');
});

test('rate takes now in epoch ms, like the store actions and Date.now()', () => {
  const s = fromStore();
  const lastTs = Math.max(...s.log.map((e) => e.ts));
  assert.equal(typeof rate(s.log, lastTs * 1000 + 10000), 'number');
  assert.equal(rate([ev(990)], 1000 * 1000), 1);
});

test('rate is null for a non-positive window or a non-finite now', () => {
  for (const now of [10, 10000]) {
    assert.equal(rate([ev(10)], now, 0), null);
    assert.equal(rate([ev(10)], now, -5), null);
  }
  assert.equal(rate([ev(10)], NaN), null);
  assert.equal(rate([ev(10)], undefined), null);
});

test('counters: check has its own bucket and anything else counts as other, so buckets sum to all (store state)', () => {
  const c = counters(fromStore());
  const sum = c.busy + c.review + c.wait + c.idle + c.check + c.off + c.other;
  assert.equal(sum, c.all);
  assert.equal(c.notInRecords, c.all - 14);
  assert.deepEqual(counters({ agents: [ag('check'), ag('stuck'), {}] }),
    { all: 3, busy: 0, review: 0, wait: 0, idle: 0, check: 1, off: 0, other: 2, notInRecords: 0 });
});

// ---- alignment with the committed P1 contract (compat report F4, F14)

test('F4 contexts: the % uses last_input_tokens (newest turn), never the cumulative input_tokens', () => {
  const usage = { total_tokens: 277000, input_tokens: 246000, last_input_tokens: 88000, context_window: 200000 };
  const rows = contexts({ sessions: { 'charlie|s-1': { host: 'charlie', harness: 'codex', sessionId: 's-1', usage } } });
  assert.deepEqual(rows[0], { harness: 'codex', session: 's-1', machine: 'charlie', pct: 44, text: '≈ 44%' });
});

test('F4 contexts: a Codex session without last_input_tokens shows no row', () => {
  const usage = { total_tokens: 48000, input_tokens: 41000, context_window: 200000 };
  const rows = contexts({ sessions: { 'charlie|s-1': { host: 'charlie', harness: 'codex', sessionId: 's-1', usage } } });
  assert.deepEqual(rows.map((r) => r.harness), ['claude', 'agy']);
  assert.equal(tokens({ sessions: { 'charlie|s-1': { host: 'charlie', harness: 'codex', sessionId: 's-1', usage } } })[1].total, 48000,
    'tokens still count the session');
});

test('F4 contexts on the fixtures: every token.usage stays within the window (cumulative input would read 100%)', () => {
  for (const [upTo, text] of [[21, '≈ 12%'], [39, '≈ 31%'], [43, '≈ 44%']]) {
    assert.equal(contexts(fromStore(upTo)).find((r) => r.harness === 'codex').text, text, String(upTo));
  }
});

test('F14 rate counts by ts_ingest (hub clock) when present, else by ts', () => {
  // The host clock runs 300 s behind: by ts both events are outside the window, by ts_ingest inside.
  const log = [{ ts: 690, ts_ingest: 990, kind: 'proc.start' }, { ts: 695, ts_ingest: 995, kind: 'turn.end' }];
  assert.equal(rate(log, 1000e3), 2);
  // And the other way round: a host clock ahead of the hub does not pull old events into the window.
  assert.equal(rate([{ ts: 990, ts_ingest: 600, kind: 'proc.start' }], 1000e3), null);
  assert.equal(rate([{ ts: 990, ts_ingest: null, kind: 'proc.start' }], 1000e3), 1, 'no ts_ingest: falls back to ts');
});

test('F14 rate on the store log (fixtures) uses each entry ts_ingest', () => {
  const s = fromStore();
  const last = Math.max(...s.log.map((e) => e.ts_ingest));
  const inWindow = s.log.filter((e) => e.ts_ingest >= last + 1 - 60).length;
  assert.equal(rate(s.log, (last + 1) * 1000), inWindow);
});
