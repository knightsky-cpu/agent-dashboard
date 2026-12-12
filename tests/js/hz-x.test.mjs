// HZ lane X, batch 1: cross-lane page hardening tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { traceEvents, travellingTraces } from '../../skill/assets/ops/js/store.js';

const NOW = 5000000;

test('LG3-211-F5 B15/B16 a pulse draws only within [observedAt, observedAt + 15 s]', () => {
  const draw = (at, observedAt = 1000000) => travellingTraces(
    { hosts: {}, pulses: [{ id: 1, kind: 'handoff', host: 'alpha', at }] },
    { traceEvents: { 1: { id: 1, type: 'handoff', fromMachine: 'alpha', machine: 'beta', observedAt } } },
    at + 10).length;
  assert.equal(draw(1000000), 1, 'receipt at the observation time draws');
  assert.equal(draw(1015000), 1, 'exactly 15 s of lag still draws');
  assert.equal(draw(1015001), 0, 'a trace 15.001 s after the hand-off must not draw');
  assert.equal(draw(1016000), 0, 'a trace 16 s after the hand-off must not draw');
  assert.equal(draw(999999), 0, 'a pulse received before the observation never draws');
  assert.equal(draw(1000000, null), 0, 'no observation time never draws');
});

test('LG3-211-F5 B22 a hand-off sender resolves through a hook pid when no process or hookPids carry it', () => {
  const state = { machines: [{ id: 'alpha' }, { id: 'beta' }], hostMap: { 'source-1': 'alpha' },
    log: [{ id: 1, provenance: 'observed', kind: 'handoff', host: 'alpha', hostId: 'source-1', ts: 1,
      handoff: { from_pid: 42, from_tool: 'codex', to: 'beta', label: 'lane-1' } }] };
  const receiver = { id: 'r', machine: 'beta', name: 'lane-1' };
  const hooked = { id: 's', machine: 'alpha', hooks: [{ pid: 42 }] };
  assert.equal(traceEvents(state, [hooked, receiver])[1].fromNode, 's');
  const other = { id: 's', machine: 'alpha', hooks: [{ pid: 43 }] };
  assert.equal(traceEvents(state, [other, receiver])[1].fromNode, null);
  assert.equal(traceEvents(state, [{ ...hooked, machine: 'beta' }, receiver])[1].fromNode, null);
});

// CX2p-F2: Token Meter pending/reset/fail-text mutants M1, M2, M16, M18, M23, M24.
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { cards } from '../../skill/assets/ops/js/accounts-model.js';
import { mountAccountsPanel } from '../../skill/assets/ops/js/accounts-panel.js';
import { dom, fire } from './ops-fix-dom.mjs';

const MS = 1800000000000, T = MS / 1000;
const reading = (at = T, patch = {}) => ({ provider: 'codex', source: 'command', account: { state: 'unknown' },
  meters: [{ group: 'codex', label: 'primary', window: 10080, used_percent: 42 }], read_at: at, attempt_at: at, ...patch });
const base = () => ({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha' }] });
const snap = (s, command) => reduce(s, { type: 'snapshot', now: MS, body: { hosts: {
  'wire-a': { machine_id: 'alpha', accounts: { codex: { command } } } } } });
const event = (s, id, r) => reduce(s, { type: 'event', id, now: MS,
  env: { kind: 'accounts.reading', host_id: 'wire-a', ts: r.attempt_at, data: r } });
const codex = (s, now = MS) => cards(null, s, now).find(c => c.provider === 'codex');
const flush = () => new Promise(r => setImmediate(r));

function harness(state = base()) {
  const { doc } = dom(), panelEl = doc.createElement('div'); doc.body.append(panelEl);
  const subs = new Set(), timeouts = new Map(); let seq = 0;
  const ctx = { now: () => MS, getState: () => state,
    subscribe: f => { subs.add(f); return () => subs.delete(f); },
    fetchJSON: async () => ({ enabled: false }),
    setTimeout: (fn, ms) => { timeouts.set(++seq, { fn, ms }); return seq; }, clearTimeout: id => timeouts.delete(id),
    setInterval: () => ++seq, clearInterval: () => {} };
  return { panelEl, ctx, update(s) { state = s; for (const f of subs) f(); },
    get state() { return state; },
    button: () => panelEl.querySelector('[data-act="refresh"]'),
    press() { const target = this.button(); fire(panelEl, 'click', { target }); } };
}

async function pending(state) {
  const h = harness(state), panel = mountAccountsPanel(h.panelEl, h.ctx);
  await flush(); h.press(); await flush();
  assert.equal(h.button().textContent, 'Reading…');
  return { h, panel };
}

test('CX2p-F2 M1 a reading attempted at the very second of the request does not finish it; one second later does', async () => {
  const { h, panel } = await pending(snap(base(), reading(T - 60)));
  try {
    h.update(event(h.state, 1, reading(T)));
    assert.equal(h.button().textContent, 'Reading…', 'equal to the request time is not newer');
    h.update(event(h.state, 2, reading(T + 1)));
    assert.equal(h.button().textContent, 'Token Meter');
  } finally { panel.destroy(); }
});

test('CX2p-F2 M2 a request after a reading stamped ahead of the page clock waits for one newer than that', async () => {
  const { h, panel } = await pending(snap(base(), reading(T + 100)));
  try {
    assert.equal(h.button().textContent, 'Reading…', 'the newest reading seen is already ahead of the request');
    h.update(event(h.state, 1, reading(T + 100, { read_at: T + 99 })));
    assert.equal(h.button().textContent, 'Reading…');
    h.update(event(h.state, 2, reading(T + 101)));
    assert.equal(h.button().textContent, 'Token Meter');
  } finally { panel.destroy(); }
});

test('CX2p-F2 M16 a newer reading that arrives in a snapshot also finishes the request', async () => {
  const { h, panel } = await pending(snap(base(), reading(T - 60)));
  try {
    h.update(snap(h.state, reading(T - 1)));
    assert.equal(h.button().textContent, 'Reading…');
    h.update(snap(h.state, reading(T + 5)));
    assert.equal(h.state.accountReadingAt, T + 5);
    assert.equal(h.button().textContent, 'Token Meter');
  } finally { panel.destroy(); }
});

test('CX2p-F2 M18 a passive Codex turn reading keeps the carried command attempt and its failure', () => {
  const failure = reading(T, { read_at: null, meters: [], error: 'timeout' });
  let s = event(event(snap(base(), reading(T - 60)), 1, reading(T - 60)), 2, failure);
  assert.deepEqual(s.codexAccounts.alpha.command, failure);
  s = reduce(s, { type: 'event', id: 3, now: MS, env: { kind: 'token.usage', host_id: 'wire-a', ts: T - 30,
    data: { harness: 'codex', session_id: 's1', observed_at: T - 30,
      rate_limits: { primary: { window_minutes: 300, used_percent: 7 }, secondary: { window_minutes: 10080, used_percent: 9 } } } } });
  assert.equal(s.codexAccounts.alpha.read_at, T - 30, 'the passive reading replaced the windows');
  assert.deepEqual(s.codexAccounts.alpha.command, failure, 'the failed attempt is carried over');
  assert.match(codex(s).asOfText, / · last check failed$/);
});

test('CX2p-F2 M23 last check failed needs an error: a newer attempt without one does not say it', () => {
  const s = snap(base(), reading(T, { read_at: T - 5 }));
  assert.equal(s.codexAccounts.alpha.command.error, undefined);
  assert.ok(s.codexAccounts.alpha.command.attempt_at > s.codexAccounts.alpha.read_at);
  assert.doesNotMatch(codex(s).asOfText, /last check failed/);
  const failed = snap(base(), reading(T, { read_at: T - 5, error: 'timeout' }));
  assert.match(codex(failed).asOfText, / · last check failed$/);
});

test('CX2p-F2 M24 a window that has reset says what the last reading was, by command or by turn', () => {
  const past = reading(T - 100, { meters: [{ group: 'codex', label: 'primary', window: 10080, used_percent: 42,
    resets_at: T - 50 }] });
  const row = c => c.meters[0];
  const command = codex(snap(base(), past), MS);
  assert.equal(row(command).resets, 'reset · no reading since');
  assert.equal(row(command).percent, null);
  const turn = reduce(snap(base(), undefined), { type: 'event', id: 1, now: MS, env: { kind: 'token.usage', host_id: 'wire-a', ts: T - 100,
    data: { harness: 'codex', session_id: 's1', observed_at: T - 100,
      rate_limits: { secondary: { window_minutes: 10080, used_percent: 9, resets_at: T - 50 } } } } });
  assert.equal(row(codex(turn, MS)).resets, 'reset · no Codex turn since');
});

// CX3-F2: the Codex identity tie-break at an equal attempt time.
const FA = '0123456789abcdef', FB = 'fedcba9876543210';
const withFp = (fingerprint, at, read, patch = {}) => reading(at, { account: { state: 'unknown', fingerprint }, read_at: read, ...patch });
const identityAfter = (...rs) => {
  let s = snap(base(), undefined);
  rs.forEach((r, i) => { s = event(s, i + 1, r); });
  return s.codexAccounts.alpha.identity;
};

test('CX3-F2 equal attempt_at: the newer read_at supplies the identity, in either arrival order', () => {
  const older = withFp(FA, T, T - 30), newer = withFp(FB, T, T - 10);
  for (const order of [[older, newer], [newer, older]]) {
    assert.deepEqual(identityAfter(...order), { fingerprint: FB, attempt_at: T, read_at: T - 10 });
  }
  assert.equal(identityAfter(withFp(FA, T, T - 10), withFp(FB, T, T - 10)).fingerprint, FA,
    'equal attempt_at and read_at: the first identity stays');
  assert.equal(identityAfter(withFp(FA, T, T - 10), withFp(FB, T + 1, T - 30)).fingerprint, FB, 'a newer attempt wins first');
  assert.equal(identityAfter(withFp(FA, T + 1, T - 30), withFp(FB, T, T - 10)).fingerprint, FA, 'an older attempt never wins on read_at');
});

// BC1-R2: a lead-recorded hand-off needs its recording host to map to a machine too.
import { buildBoard } from '../../skill/assets/ops/js/board.js';
{
  const NOWB = 1000000;
  const rowsOf = ids => ids.map(id => ({ id, name: id, color: '#00e5ff', agents: [], unrecorded: [] }));
  const declared = (host, extra = {}) => ({ id: 1, kind: 'handoff', host_id: host, provenance: 'observed',
    ts: NOWB / 1000 + 1, ts_ingest: NOWB / 1000 + 1,
    data: { from_pid: 42, from_tool: 'claude', to: 'gamma', from: 'beta', declared: true, label: 'review-lane-1', ...extra } });
  const model = (event, hostMap, ids = ['alpha', 'beta', 'gamma']) => buildBoard({ ...initial(), machines: rowsOf(ids), hostMap,
    hosts: Object.fromEntries(ids.map(id => [id, { sample: { procs: [] } }])), handoffs: [event] }, NOWB + 2000).chains;

  test('BC1-R2 a declared hand-off recorded from an unknown host draws no link', () => {
    const map = { wire: 'alpha' };
    assert.equal(model(declared('wire'), map).length, 1, 'a recording host that maps to a machine draws');
    assert.equal(model(declared('unknown'), map).length, 0, 'unmapped recording host');
    assert.equal(model(declared('wire'), { wire: 'elsewhere' }).length, 0, 'recording host maps to a machine with no row');
    assert.equal(model(declared('wire'), {}).length, 0, 'no host map at all');
  });

  test('BC1-R2 an undeclared hand-off still needs its recording host (its sender)', () => {
    const plain = { ...declared('unknown'), data: { from_pid: 42, from_tool: 'claude', to: 'gamma', label: 'review-lane-1' } };
    assert.equal(model(plain, { wire: 'alpha' }).length, 0);
  });
}
