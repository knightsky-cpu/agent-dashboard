import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { cards } from '../../skill/assets/ops/js/accounts-model.js';
import { mount as mountHeader, headerHTML, stripHTML } from '../../skill/assets/ops/js/header.js';
import { mountAccountsPanel } from '../../skill/assets/ops/js/accounts-panel.js';
import { dom, fire } from './ops-fix-dom.mjs';

const NOW = 1800000000000, T = NOW / 1000;
const reading = (at = T, patch = {}) => ({ provider: 'codex', source: 'command', account: { state: 'unknown' },
  meters: [{ group: 'codex', label: 'primary', window: 10080, used_percent: 42 }], read_at: at, attempt_at: at, ...patch });
const base = () => ({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha' }] });
const snap = (s, command, session) => reduce(s, { type: 'snapshot', now: NOW, body: { hosts: {
  'wire-a': { machine_id: 'alpha', accounts: { codex: { command, session } } },
} } });
const event = (s, id, r) => reduce(s, { type: 'event', id, now: NOW,
  env: { kind: 'accounts.reading', host_id: 'wire-a', ts: r.attempt_at, data: r } });
const codex = s => cards(null, s, NOW).find(c => c.provider === 'codex');

test('CX2p keeps newest Codex command attempt, prefers newer good source, and preserves last good on failure', () => {
  let s = snap(base(), reading(T - 10), reading(T - 20, { source: 'session', meters: [
    { group: 'codex', label: 'primary', window: 10080, used_percent: 12 }] }));
  assert.deepEqual(s.codexAccounts.alpha.command, reading(T - 10));
  assert.equal(codex(s).meters[0].percent, 42);
  assert.match(codex(s).asOfText, /as of/);
  assert.doesNotMatch(codex(s).asOfText, /last Codex turn/);
  s = event(s, 1, reading(T, { read_at: null, meters: [], error: 'timeout' }));
  assert.equal(codex(s).meters[0].percent, 42);
  assert.match(codex(s).asOfText, / · last check failed$/);
  s = snap(s, reading(T - 5));
  assert.equal(s.codexAccounts.alpha.command.error, 'timeout');
  s = snap(s, undefined, reading(T + 1, { source: 'session' }));
  assert.doesNotMatch(codex(s).asOfText, /last check failed/);
  assert.match(codex(s).asOfText, /last Codex turn/);
});

test('CX2p command ties use read_at, history matches SSE, and wire extras stay out', () => {
  let s = snap(base(), reading(T, { read_at: null, meters: [], error: 'timeout' }));
  const good = reading(T, { read_at: T - 1, extra: 'discard-me', account: { state: 'unknown', extra: 'discard-me' } });
  s = reduce(s, { type: 'history', now: NOW, body: { events: [{ id: 1, kind: 'accounts.reading',
    host_id: 'wire-a', ts: T, data: good }] } });
  assert.equal(s.codexAccounts.alpha.command.read_at, T - 1);
  assert.doesNotMatch(JSON.stringify(s.codexAccounts), /discard-me/);
  s = event(s, 2, reading(T, { read_at: null, meters: [], error: 'timeout' }));
  assert.equal(s.codexAccounts.alpha.command.read_at, T - 1);
  for (const bad of [reading(T, { source: 'statusline' }), reading(T, { attempt_at: 'bad' }), reading(T, { meters: [{}] })]) {
    assert.deepEqual(snap(base(), bad).codexAccounts, {});
  }
});

const flush = () => new Promise(r => setImmediate(r));
function harness() {
  const { el, doc } = dom(), panelEl = doc.createElement('div'); doc.body.append(panelEl);
  let state = base();
  const subs = new Set(), timeouts = new Map(), intervals = new Map(), requests = [];
  let seq = 0;
  const ctx = { now: () => NOW, getState: () => state,
    subscribe: f => { subs.add(f); return () => subs.delete(f); },
    fetchJSON: async path => { requests.push(path); return { enabled: false }; },
    setTimeout: (fn, ms) => { timeouts.set(++seq, { fn, ms }); return seq; }, clearTimeout: id => timeouts.delete(id),
    setInterval: (fn, ms) => { intervals.set(++seq, { fn, ms }); return seq; }, clearInterval: id => intervals.delete(id) };
  return { el, panelEl, ctx, requests, timeouts, intervals, subs,
    update(s) { state = s; for (const f of subs) f(); }, get state() { return state; } };
}
const click = (el, sel) => { const target = el.querySelector(sel); assert.ok(target, sel); fire(target.closest('.token-meter-slot') || el, 'click', { target }); };

test('CX2p Token Meter exists on full, focused and data-free headers', () => {
  for (const html of [headerHTML(base(), NOW), stripHTML(base(), NOW), stripHTML(base(), NOW, { feed: false })]) {
    assert.match(html, /<button[^>]*title="Token Meter"[^>]*>Token Meter<\/button>/);
  }
});

test('CX2p header tap shares request/busy state with panel until a newer reading, preserving nodes on rerender', async () => {
  const h = harness(), header = mountHeader(h.el, h.ctx), panel = mountAccountsPanel(h.panelEl, h.ctx);
  try {
    await flush();
    click(h.el, '[data-act="token-meter"]'); await flush();
    assert.equal(h.requests.filter(p => p === '/accounts.json?refresh=1').length, 1);
    const button = h.el.querySelector('[data-act="token-meter"]');
    assert.equal(button.textContent, 'Reading…'); assert.ok(button.hasAttribute('disabled'));
    assert.equal(button.getAttribute('aria-busy'), 'true');
    assert.match(h.panelEl.textContent, /Requested/); assert.doesNotMatch(h.panelEl.textContent, /Refreshed/);
    header.render(h.state); click(h.panelEl, '[data-act="refresh"]'); await flush();
    assert.equal(h.requests.filter(p => p.includes('refresh=1')).length, 1);
    assert.equal(h.el.querySelector('[data-act="token-meter"]'), button);
    h.update(snap(h.state, reading(T - 1))); // old cached reading does not finish the request
    assert.equal(button.textContent, 'Reading…');
    h.update(event(h.state, 1, reading(T + 1)));
    assert.equal(button.textContent, 'Token Meter'); assert.equal(button.hasAttribute('disabled'), false);
    assert.doesNotMatch(h.panelEl.textContent, /Requested|Refreshed/);
  } finally { header.destroy(); panel.destroy(); }
  assert.equal(h.timeouts.size, 0); assert.equal(h.subs.size, 0);
});

test('CX2p initial snapshot triggers once, no timer refresh, panel request ends at 20 seconds', async () => {
  const h = harness(), header = mountHeader(h.el, h.ctx), panel = mountAccountsPanel(h.panelEl, h.ctx);
  try {
    await flush(); assert.equal(h.requests.filter(p => p.includes('refresh=1')).length, 0);
    h.update(snap(h.state, reading(T - 60))); await flush();
    assert.equal(h.requests.filter(p => p.includes('refresh=1')).length, 1);
    h.update(snap(h.state, reading(T - 50))); await flush();
    assert.equal(h.requests.filter(p => p.includes('refresh=1')).length, 1);
    assert.deepEqual([...h.timeouts.values()].map(t => t.ms), [20000]);
    for (const t of [...h.timeouts.values()]) t.fn();
    assert.equal(h.el.querySelector('[data-act="token-meter"]').textContent, 'Token Meter');
    for (const t of h.intervals.values()) t.fn(); await flush();
    assert.equal(h.requests.filter(p => p.includes('refresh=1')).length, 1);
    click(h.panelEl, '[data-act="refresh"]'); await flush();
    assert.match(h.panelEl.textContent, /Requested/);
    for (const t of [...h.timeouts.values()]) t.fn();
    assert.doesNotMatch(h.panelEl.textContent, /Requested|Refreshed/);
  } finally { header.destroy(); panel.destroy(); }
});

test('CX2p header-only mount does not poll; failed requests wait for the deadline and destruction clears it', async () => {
  const h = harness(); h.ctx.feed = false;
  h.ctx.fetchJSON = async path => { h.requests.push(path); throw new Error('synthetic failure'); };
  const header = mountHeader(h.el, h.ctx);
  try {
    await flush(); assert.deepEqual(h.requests, []); assert.equal(h.intervals.size, 0);
    click(h.el, '[data-act="token-meter"]'); await flush();
    assert.equal(h.el.querySelector('[data-act="token-meter"]').textContent, 'Reading…');
    assert.equal(h.timeouts.size, 1);
  } finally { header.destroy(); }
  assert.equal(h.timeouts.size, 0);
});

test('CX2p live readings from each provider complete a panel request; unrelated and old events do not', async () => {
  for (const provider of ['claude', 'agy', 'codex']) {
    const h = harness(); h.update(snap(h.state, reading(T - 5)));
    const panel = mountAccountsPanel(h.panelEl, h.ctx);
    try {
      await flush(); click(h.panelEl, '[data-act="refresh"]'); await flush();
      h.update(event(h.state, 1, reading(T - 1, { provider })));
      assert.match(h.panelEl.textContent, /Requested/);
      h.update(reduce(h.state, { type: 'event', id: 2, now: NOW,
        env: { kind: 'heartbeat', host_id: 'wire-a', ts: T + 1, data: {} } }));
      assert.match(h.panelEl.textContent, /Requested/);
      h.update(event(h.state, 3, reading(T + 1, { provider, meters: [], read_at: null, error: 'timeout' })));
      assert.doesNotMatch(h.panelEl.textContent, /Requested|Refreshed/);
    } finally { panel.destroy(); }
  }
});

test('CX2p header reserves stable button width and makes space on narrow focused headers', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../../skill/assets/ops/chrome.css', import.meta.url), 'utf8');
  assert.match(css, /\.token-meter\{[^}]*width:7rem/);
  assert.match(css, /\.token-meter-slot\{[^}]*flex:none/);
  assert.match(css, /@media \(max-width:519\.98px\)\{[^}]*\.hdr-strip \.strip-n,[^}]*\.hdr-strip \.clock[^}]*display:none/);
});

test('CX2p real feed waits for its first snapshot, renders cached cards, and requests with the page key only once', async () => {
  const { createFeed } = await import('../../skill/assets/ops/js/feed.js');
  const { withKey } = await import('../../skill/assets/ops/js/fmt.js');
  const h = harness(), calls = [], timers = new Map(); let seq = 0, resolveSnapshot;
  const cached = { last_id: 0, hosts: { 'wire-a': { machine_id: 'alpha', accounts: { codex: { command: reading(T - 60) } } } } };
  const fetchJSON = path => {
    calls.push(path);
    if (path.startsWith('/snapshot')) return new Promise(resolve => { resolveSnapshot = resolve; });
    if (path.startsWith('/history')) return Promise.resolve({ events: [], next: 0 });
    return Promise.resolve({ enabled: false, machines: [] });
  };
  h.ctx.fetchJSON = path => fetchJSON(withKey(path, '?k=demo&unrelated=discard'));
  const header = mountHeader(h.el, h.ctx), panel = mountAccountsPanel(h.panelEl, h.ctx);
  const feed = createFeed({ fetch: async path => ({ ok: true, json: () => fetchJSON(path) }),
    EventSource: class { addEventListener() {} close() {} }, withKey, search: '?k=demo&unrelated=discard',
    now: () => NOW, setTimeout: (fn, ms) => { timers.set(++seq, { fn, ms }); return seq; }, clearTimeout: id => timers.delete(id),
    onAction: action => { if (action.type === 'snapshot') h.update(reduce(h.state, action)); } });
  try {
    feed.start(); await flush();
    assert.equal(calls.some(p => p.includes('refresh=1')), false);
    resolveSnapshot(cached); await flush();
    assert.deepEqual(calls.filter(p => p.includes('refresh=1')), ['/accounts.json?refresh=1&k=demo']);
    assert.match(h.panelEl.textContent, /42%/);
    h.update(reduce(h.state, { type: 'reset' })); h.update(snap(h.state, reading(T - 10))); await flush();
    assert.equal(calls.filter(p => p.includes('refresh=1')).length, 1, 'a reset does not repeat the load refresh');
    for (const t of h.intervals.values()) t.fn(); await flush();
    assert.equal(calls.filter(p => p.includes('refresh=1')).length, 1);
    click(h.panelEl, '[data-act="refresh"]'); await flush();
    assert.equal(calls.filter(p => p.includes('refresh=1')).length, 1, 'busy state prevents duplicate requests');
  } finally { feed.stop(); header.destroy(); panel.destroy(); }
});
