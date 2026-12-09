import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initial, reduce, TRACE_LIFE } from '../../skill/assets/ops/js/store.js';
import { contexts } from '../../skill/assets/ops/js/accounts-model.js';
import { contexts as panelContexts } from '../../skill/assets/ops/js/derive.js';
import * as dock from '../../skill/assets/ops/js/dock.js';
import { SSE_KINDS } from '../../skill/assets/ops/js/feed.js';
import { contextHTML } from '../../skill/assets/ops/js/panels.js';
import { dom } from './board-dom.mjs';

const NOW = 1800000000000, AGE = 30 * 60 * 1000;
const reading = (id, session, pct, ts = NOW, provenance = 'observed', host = 'wire-a') => ({
  id, kind: 'context.reading', host_id: host, ts: ts / 1000, ts_ingest: NOW / 1000, provenance,
  data: { harness: 'claude', session_id: session, used_percent: pct, window: 200000 },
});
const apply = (s, e, now = NOW) => reduce(s, { type: 'event', id: e.id, env: e, now });
const base = () => ({ ...initial(), hostMap: { 'wire-a': 'alpha', 'wire-b': 'beta' },
  machines: [{ id: 'alpha', name: 'Alpha', agents: [] }, { id: 'beta', name: 'Beta', agents: [] }] });
const claude = s => contexts(s).filter(r => r.provider === 'claude');

test('LC1c context rows carry mapped ids and render collision-safe machine names and colours', () => {
  let s = { ...base(), hostMap: { 'wire-a': 'm1', 'wire-b': 'beta', m1: 'beta' },
    machines: [{ id: 'm1', name: 'beta', color: '#112233', agents: [] },
      { id: 'beta', name: 'Other Machine', color: '#445566', agents: [] }] };
  s = apply(s, reading(1, 'claude-a', 25));
  s = apply(s, reading(2, 'claude-b', 30, NOW, 'observed', 'wire-b'));
  s = apply(s, { id: 3, kind: 'token.usage', host_id: 'wire-a', ts: NOW / 1000,
    data: { harness: 'codex', session_id: 'codex-a', last_input_tokens: 50, context_window: 100 } });
  assert.equal(s.sessions['wire-a|claude-a'].host, 'm1');
  assert.equal(s.sessions['wire-a|codex-a'].host, 'm1');
  for (const select of [contexts, panelContexts]) {
    assert.equal(select(s).find(r => r.session === 'claude-a').machine, 'm1');
    assert.equal(select(s).find(r => r.session === 'codex-a').machine, 'm1');
  }
  const html = contextHTML(s);
  const rows = html.match(/<div class="cr[\s\S]*?<\/div>/g);
  assert.match(rows.find(r => /claude-a/.test(r)), /data-c="#112233"[\s\S]*Claude · beta · claude-a/);
  assert.match(rows.find(r => /claude-b/.test(r)), /data-c="#445566"[\s\S]*Claude · Other Machine · claude-b/);
  assert.match(rows.find(r => /codex ·/.test(r)), /data-c="#112233"[\s\S]*codex · beta/);
});

test('LC1c Claude ties follow display names then session with locale-independent order', () => {
  const s = { machines: [{ id: 'm1', name: 'beta' }, { id: 'm2', name: 'Alpha' }, { id: 'm3', name: 'Zeta' }], sessions: {
    a: { machine: '', host: 'm1', harness: 'claude', sessionId: 'same', contextTs: 10, context: { used_percent: 25 } },
    b: { host: 'm2', harness: 'claude', sessionId: 'a', contextTs: 10, context: { used_percent: 25 } },
    c: { machine: 'm2', host: 'm1', harness: 'claude', sessionId: 'Z', contextTs: 10, context: { used_percent: 25 } },
    d: { host: 'm3', harness: 'claude', sessionId: 'middle', contextTs: 10, context: { used_percent: 25 } },
  } };
  assert.deepEqual(claude(s).map(r => r.session), ['Z', 'a', 'middle', 'same']);
  assert.deepEqual(claude(s).map(r => r.machine), ['m2', 'm2', 'm3', 'm1']);
});

test('LC1c panel uses rounded hot threshold and escapes short Claude session labels', () => {
  for (const [percent, hot] of [[79.4, false], [79.6, true], [80, true], [100, true]]) {
    const s = { ...base(), sessions: { a: { host: 'alpha', harness: 'claude', sessionId: '<&"\'name-long',
      contextTs: 10, context: { used_percent: percent } } } };
    const html = contextHTML(s);
    assert.equal(/<i class="hot"/.test(html), hot, String(percent));
    assert.match(html, /&lt;&amp;&quot;&#39;name…/);
    assert.doesNotMatch(html, /<&|name-long/);
  }
});

test('LC1b main panel labels and caps Claude gauges newest first, with inferred-only dashes', () => {
  let s = base();
  for (let i = 0; i < 10; i++) s = apply(s, reading(i + 1, `session${i}-long`, 20 + i,
    NOW + i * 1000, i === 8 ? 'inferred' : 'observed', i % 2 ? 'wire-a' : 'wire-b'));
  const html = contextHTML(s);
  assert.equal((html.match(/Claude ·/g) || []).length, 6);
  assert.doesNotMatch(html, /Claude context<\/span>/);
  const rows = html.match(/<div class="cr[\s\S]*?<\/div>/g).filter(r => /class="gb"/.test(r));
  assert.equal(rows.length, 6);
  for (let i = 0; i < 6; i++) {
    const n = 9 - i;
    assert.match(rows[i], new RegExp(`session${n}…`));
    assert.match(rows[i], new RegExp(n % 2 ? 'Alpha' : 'Beta'));
    assert.match(rows[i], new RegExp(`data-w="${20 + n}"`));
    assert.doesNotMatch(rows[i], /class="cr na/);
    if (n === 8) { assert.match(rows[i], /class="cr dsh"/); assert.match(rows[i], /≈ 28%/); }
    else { assert.doesNotMatch(rows[i], /dsh|≈/); assert.match(rows[i], new RegExp(`${20 + n}%`)); }
  }
  assert.match(contextHTML(base()), /No Claude context reading yet/);
  assert.match(contextHTML(base()), /agy does not report context/);
});

test('LC1b Claude context timestamp ties use machine then session consistently', () => {
  let s = apply(base(), reading(1, 'session-z', 25, NOW, 'observed', 'wire-b'));
  s = apply(s, reading(2, 'session-z', 25));
  s = apply(s, reading(3, 'session-a', 25));
  assert.deepEqual(claude(s).map(r => [r.machine, r.session]),
    [['alpha', 'session-a'], ['alpha', 'session-z'], ['beta', 'session-z']]);
});

test('LC1b dock ignores null pulses while a handoff is travelling', () => {
  const { el, doc } = dom();
  doc.defaultView.setTimeout = () => 1;
  doc.defaultView.clearTimeout = () => {};
  const handle = dock.mount(el, { ui: { state: 'collapsed', mode: 'holo' }, now: () => NOW });
  try {
    const s = base();
    s.log = [{ id: 1, kind: 'handoff', host: 'alpha', hostId: 'wire-a', provenance: 'observed', ts: NOW / 1000,
      handoff: { from_pid: 12, from_tool: 'claude', to: 'beta', label: 'lane-1' } }];
    s.pulses = [null, { id: 1, kind: 'handoff', host: 'alpha', at: NOW }];
    assert.equal(dock.flightCount(s, null, NOW), 1);
    assert.doesNotThrow(() => handle.render(s, new Set(['machines', 'pulses'])));
  } finally { handle.destroy(); }
});

test('LC1 keeps newest context per host/session, sorts newest first and marks only computed percentages', () => {
  let s = apply(base(), reading(1, 'session-a', 25));
  s = apply(s, reading(2, 'session-b', 40, NOW + 1000, 'inferred'));
  s = apply(s, reading(3, 'session-a', 30, NOW + 2000));
  s = apply(s, reading(4, 'session-a', 10, NOW - 1000));
  s = apply(s, reading(5, 'session-a', 50, NOW, 'observed', 'wire-b'));
  assert.deepEqual(claude(s), [
    { provider: 'claude', machine: 'alpha', session: 'session-a', percent: 30, text: '30%', estimate: false },
    { provider: 'claude', machine: 'alpha', session: 'session-b', percent: 40, text: '≈ 40%', estimate: true },
    { provider: 'claude', machine: 'beta', session: 'session-a', percent: 50, text: '50%', estimate: false },
  ]);
  assert.deepEqual(panelContexts(s).filter(r => r.harness === 'claude').map(r => r.text), ['30%', '≈ 40%', '50%']);
});

for (const type of ['error', 'history', 'snapshot']) test(`LC1 Claude context shares Codex expiry on ${type}`, () => {
  const s = apply(base(), reading(1, 'session-a', 25));
  assert.equal(claude(reduce(s, { type, what: 'live', body: {}, now: NOW + AGE - 1 }))[0].percent, 25);
  assert.equal(claude(reduce(s, { type, what: 'live', body: {}, now: NOW + AGE }))[0].text, 'No Claude context reading yet');
});
test('LC1 history, session end, empty text and agy wording', () => {
  let s = reduce(base(), { type: 'history', body: { events: [reading(1, 'session-a', 0)] }, now: NOW });
  assert.equal(claude(s)[0].text, '0%');
  s = apply(s, { ...reading(2, 'session-a', 0), kind: 'session.end' });
  assert.equal(claude(s)[0].text, 'No Claude context reading yet');
  assert.equal(contexts(s).find(r => r.provider === 'agy').text, 'agy does not report context');
  assert.ok(SSE_KINDS.includes('context.reading'));
});
test('LC1 rejects malformed context at the page boundary and hides unmapped wire ids', () => {
  for (const patch of [{ used_percent: NaN }, { used_percent: true }, { used_percent: -1 }, { used_percent: 101 }, { harness: 'agy' }]) {
    const e = reading(1, 'session-a', 25); e.data = { ...e.data, ...patch };
    assert.equal(claude(apply(base(), e))[0].percent, null);
  }
  const s = apply(base(), reading(1, 'session-a', 100, NOW, 'observed', 'unmapped-wire'));
  assert.equal(claude(s)[0].machine, null);
  assert.match(contextHTML(s), /Claude · unknown machine · session-/);
  assert.doesNotMatch(contextHTML(s), /unmapped-wire/);
});
test('LC1 a context update keeps the existing session agent and status', () => {
  const s = { ...base(), sessions: { 'wire-a|session-a': { host: 'alpha', hostId: 'wire-a', harness: 'claude',
    sessionId: 'session-a', agent: 'lane-1', status: 'busy', lastSeenMs: NOW } } };
  const after = apply(s, reading(1, 'session-a', 25));
  assert.equal(after.sessions['wire-a|session-a'].agent, 'lane-1');
  assert.equal(after.sessions['wire-a|session-a'].status, 'busy');
});

test('LC1 dock count follows only travelling handoff traces including expiry and reduced motion', () => {
  assert.equal(typeof dock.flightCount, 'function');
  const s = { hosts: {}, pulses: [{ id: 1, kind: 'handoff', host: 'alpha', at: NOW },
    { id: 2, kind: 'message.send', host: 'alpha', at: NOW }] };
  const selection = { traceEvents: {
    1: { id: 1, type: 'handoff', fromMachine: 'alpha', machine: 'beta', observedAt: NOW },
    2: { id: 2, type: 'message.send', fromMachine: 'alpha', machine: 'beta', observedAt: NOW },
  } };
  assert.equal(dock.flightCount(s, selection, NOW), 1);
  assert.equal(dock.flightCount(s, selection, NOW + TRACE_LIFE), 0);
  assert.equal(dock.flightCount(s, selection, NOW + TRACE_LIFE, true), 1);
  assert.equal(dock.flightCount(s, selection, NOW + 1300, true), 0);
  assert.equal(dock.flightCount({ ...s, hosts: { beta: { stale: true } } }, selection, NOW), 0);
  assert.equal(dock.flightCount(s, null, NOW), 0);
});
test('LC1 page files have no future P2 wording', () => {
  for (const file of ['accounts-model', 'accounts-panel', 'derive', 'dock', 'holo-view', 'ring-view', 'legend', 'panels', 'inspector']) {
    const source = readFileSync(new URL(`../../skill/assets/ops/js/${file}.js`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /(?:until|arrive with|wait for) P2/i, file);
  }
});
