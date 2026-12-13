// Cross-branch check (align-accounts, F2/F4): P1-shaped flat envelopes go through the p4/ops store
// (store.reduce) and then accounts-model.cards / contexts. Runs only once p4/ops is merged; until then
// it is skipped with an explicit reason, so this branch still tests alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { cards, contexts } from '../../skill/assets/ops/js/accounts-model.js';

const storeUrl = new URL('../../skill/assets/ops/js/store.js', import.meta.url);
const SKIP = existsSync(fileURLToPath(storeUrl)) ? false : 'store.js arrives with p4/ops';

// The status functions the store takes as deps, from the template's status block (as status.test.mjs).
function deps() {
  const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
  const begin = '// @pure:status begin';
  const block = template.slice(template.indexOf(begin) + begin.length, template.indexOf('// @pure:status end'));
  const ctx = vm.createContext({ LIVE: true });
  return vm.runInContext(block + '\n;({ liveStatus, liveBasis, badgeParts, actLabel })', ctx);
}

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0); // ms
const T = NOW / 1000; // envelope ts are epoch seconds
const EPOCH = '0123456789abcdef0123456789abcdef';

// The flat stored envelope (p1-design §3, §7) plus "id" and "ts_ingest", exactly as /history and SSE carry it.
const env = (id, kind, seq, ts, data, extra = {}) => ({
  v: 1, kind, host_id: 'h-alpha', epoch: EPOCH, boot_id: 'boot-1', host_seq: seq, ts, mono: 100 + seq,
  provenance: 'observed', source: { adapter: 'codex-rollout', version: '1' }, data, id, ts_ingest: ts + 0.4, ...extra,
});
const EVENTS = [
  env(11, 'session.start', 1, T - 1500, { harness: 'codex', session_id: 's-x1', version: '0.1' }),
  // A hub event: host_seq and mono null, ts = ingest time, source hub.
  env(12, 'gap', null, T - 1000, { from_seq: 2, to_seq: 3 }, { mono: null, source: { adapter: 'hub', version: '1' } }),
  env(13, 'token.usage', 4, T - 720, {
    harness: 'codex', session_id: 's-x1', total_tokens: 2100000, input_tokens: 2000000, output_tokens: 100000,
    context_window: 256000, last_input_tokens: 64000,
    rate_limits: {
      primary: { used_percent: 12, window_minutes: 300, resets_at: Math.round(T + 600) },
      secondary: { used_percent: 96, window_minutes: 10080, resets_at: Math.round(T + 5 * 86400) },
    },
  }),
];
const SNAPSHOT = { last_id: 10, store_id: '00112233aabbccdd', hosts: { 'h-alpha': {
  machine_id: 'alpha', last_seq: 4, stale: false, stale_since: null, offset_s: 0.1, sample_fresh: true, latest_sample: null } } };

function check(state, machine, machineId = machine) {
  const codex = cards(null, state, NOW).find((c) => c.provider === 'codex');
  assert.equal(codex.status, 'ok');
  assert.equal(codex.asOfText, `from the last Codex reading on ${machine}, 12 min ago`);
  assert.deepEqual(codex.account, { email: null, plan: null, org: null });
  assert.deepEqual(codex.meters.map((m) => [m.label, m.text, m.level, m.resets]), [
    ['Five hour', '12%', 'ok', 'resets in 10 min'],
    ['Weekly window', '96%', 'orange', 'resets in 5 d'],
  ]);
  const row = contexts(state).find((c) => c.provider === 'codex');
  assert.deepEqual([row.machine, row.session, row.text], [machineId, 's-x1', '≈ 25%']); // never 2000000 / 256000
  assert.ok(!/h-alpha/.test(JSON.stringify(codex)), 'the raw host_id is never the label');
}

test('cross: SSE-shaped event actions through store.reduce give the Codex card', { skip: SKIP }, async () => {
  const { initial, reduce } = await import(storeUrl.href);
  const d = deps();
  let s = reduce({ ...initial(), machines: [{ id: 'alpha', name: 'alpha' }] }, { type: 'snapshot', body: SNAPSHOT, now: NOW }, d);
  // feed.js emits each SSE message as {type: 'event', id, kind: <event name>, env: <parsed data>}.
  for (const e of EVENTS) s = reduce(s, { type: 'event', id: e.id, kind: e.kind, env: e, now: NOW }, d);
  check(s, 'alpha');
});

test('cross: a /history body of flat envelopes through store.reduce gives the same card', { skip: SKIP }, async () => {
  const { initial, reduce } = await import(storeUrl.href);
  const d = deps();
  let s = reduce({ ...initial(), machines: [{ id: 'alpha', name: 'alpha' }] }, { type: 'snapshot', body: SNAPSHOT, now: NOW }, d);
  s = reduce(s, { type: 'history', body: { events: EVENTS, next: 13 }, now: NOW }, d);
  check(s, 'alpha');
});

test('cross: a host with no snapshot mapping has no account card but retains unknown context', { skip: SKIP }, async () => {
  const { initial, reduce } = await import(storeUrl.href);
  const d = deps();
  let s = initial();
  for (const e of EVENTS) s = reduce(s, { type: 'event', id: e.id, kind: e.kind, env: e, now: NOW }, d);
  const c = cards(null, s, NOW).find(c => c.provider === 'codex');
  assert.equal(c.note, 'No Codex reading yet');
  assert.deepEqual(c.meters, []);
  assert.equal(contexts(s).find(c => c.provider === 'codex').machine, null);
});
