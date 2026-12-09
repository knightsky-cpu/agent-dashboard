// Page shell (dom-shell): views plan, render loop, region mounting, header, legend, inspector,
// terminal view and accounts slot. Pure parts are tested directly; DOM parts against a tiny fake element.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { esc, hex } from '../../skill/assets/ops/js/fmt.js';
import { planFor, dirtyOf, createLoop, mountRegions, sheetHref, DIRTY, DPR_CAP, dprOf } from '../../skill/assets/ops/js/views.js';
import { pill, ageText, headerHTML, stripHTML, PILLS } from '../../skill/assets/ops/js/header.js';
import { legendHTML } from '../../skill/assets/ops/js/legend.js';
import { inspectorHTML, harnessOf, sameRef } from '../../skill/assets/ops/js/inspector.js';
import * as terminal from '../../skill/assets/ops/js/terminal-view.js';
import * as accounts from '../../skill/assets/ops/js/accounts-slot.js';

const read = name => readFileSync(new URL('../fixtures/p4/' + name, import.meta.url), 'utf8');
const json = name => JSON.parse(read(name));
const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
const deps = (() => {
  const begin = '// @pure:status begin', end = '// @pure:status end';
  const block = template.slice(template.indexOf(begin) + begin.length, template.indexOf(end));
  return vm.runInContext(block + '\n;({ liveStatus, liveBasis, badgeParts })', vm.createContext({ LIVE: true }));
})();

const NOW = Date.parse('2026-12-06T10:03:12Z');
const live = () => reduce(initial(), { type: 'live', body: json('live-basic.json'), now: NOW - 12000 }, deps);
const full = () => {
  let s = live();
  s = reduce(s, { type: 'collector', on: true }, deps);
  s = reduce(s, { type: 'snapshot', body: json('snapshot-basic.json'), now: NOW }, deps);
  s = reduce(s, { type: 'history', body: json('history-basic.json'), now: NOW }, deps);
  return s;
};
const fakeEl = () => ({ innerHTML: '', textContent: '', attrs: {}, dataset: {}, hidden: false,
  setAttribute(k, v) { this.attrs[k] = String(v); }, removeAttribute(k) { delete this.attrs[k]; } });

// ---------- views.js ----------

test('planFor: ops mounts every region with the full header', () => {
  const p = planFor('ops');
  assert.equal(p.view, 'ops');
  assert.equal(p.fit, null);
  assert.equal(p.header, 'full');
  assert.deepEqual(p.regions.map(r => r.id), ['machines', 'pipeline', 'panels', 'dock']);
  assert.equal(p.legend, true);
  assert.equal(p.inspector, true);
});

test('planFor: each focused view mounts only its area, keeps its legacy marker and has a strip header', () => {
  const want = {
    machines: [['machines', 'machines-view']],
    network: [['area', 'network']],
    pipeline: [['pipeline', 'pipeline']],
    runlog: [['panels', 'panels']],
    graph: [['dock', 'dock']],
    terminal: [['area', 'terminal-view']],
    accounts: [['area', 'accounts-slot']],
  };
  for (const [view, regions] of Object.entries(want)) {
    const p = planFor(view);
    assert.equal(p.fit, view, view);
    assert.equal(p.header, 'strip', view);
    assert.equal(p.legend, false, view);
    assert.deepEqual(p.regions.map(r => [r.id, r.module]), regions, view);
  }
  assert.deepEqual(planFor('runlog').regions[0].opts, { only: ['log'], fill: true });
  assert.deepEqual(planFor('graph').regions[0].opts, { fill: true });
  assert.equal(planFor('terminal').inspector, false);
  assert.equal(planFor('machines').inspector, true);
});

test('planFor: shell-owned regions (terminal, accounts) link no stylesheet of their own; others link theirs', () => {
  assert.equal(planFor('terminal').regions[0].css, null);
  assert.equal(planFor('accounts').regions[0].css, null);
  assert.deepEqual(planFor('ops').regions.map(r => r.css), ['machines', 'pipeline', 'panels', 'dock']);
});

test('planFor: an unknown or unreplaced view falls back to ops', () => {
  for (const v of ['__VIEW__', '', undefined, 'constructor', '__proto__']) assert.equal(planFor(v).view, 'ops');
});

test('planFor: plans are frozen copies', () => {
  assert.ok(Object.isFrozen(planFor('ops')));
  assert.ok(Object.isFrozen(planFor('ops').regions[0]));
});

test('dirtyOf: maps changed state slices to the contract dirty keys', () => {
  const a = initial();
  assert.deepEqual([...dirtyOf(a, a)], []);
  const s = reduce(a, { type: 'live', body: json('live-basic.json'), now: NOW }, deps);
  const d = dirtyOf(a, s);
  assert.ok(d.has('machines') && d.has('agents'));
  assert.ok(!d.has('log'));
  const h = reduce(reduce(s, { type: 'snapshot', body: json('snapshot-basic.json'), now: NOW }, deps),
    { type: 'history', body: json('history-basic.json'), now: NOW }, deps);
  const d2 = dirtyOf(s, h);
  assert.ok(d2.has('hosts') && d2.has('log'));
  const off = reduce(s, { type: 'collector', on: false }, deps);
  const d3 = dirtyOf(s, off);
  assert.ok(d3.has('log') && d3.has('pulses'), 'collector-off empty state must reach bus, log and graph');
  for (const k of [...d, ...d2, ...d3]) assert.ok(DIRTY.includes(k), k);
  assert.ok(DIRTY.every(k => ['machines', 'agents', 'log', 'pulses', 'hosts', 'ui'].includes(k)));
});

test('dirtyOf: a new pulse marks pulses; sessions mark agents', () => {
  const s = full();
  const env = JSON.parse(read('events-basic.jsonl').trim().split('\n')[20]);
  const t = reduce({ ...s, lastId: 0, pulses: [] }, { type: 'event', id: 999, kind: 'proc.start',
    env: { ...env, kind: 'proc.start', provenance: 'observed', host_id: 'alpha', data: { pid: 1, tool: 'claude', label: 'x' } }, now: NOW }, deps);
  assert.ok(dirtyOf(s, t).has('pulses'));
  assert.ok(dirtyOf({ ...s, sessions: {} }, s).has('agents'));
});

test('createLoop: coalesces requests into one frame and draws nothing while hidden', () => {
  const queued = [];
  let hidden = false, frames = 0;
  const loop = createLoop({ raf: f => (queued.push(f), queued.length), isHidden: () => hidden, frame: () => { frames++; } });
  loop.request(); loop.request(); loop.request();
  assert.equal(queued.length, 1);
  queued.shift()(16);
  assert.equal(frames, 1);
  hidden = true;
  loop.request();
  assert.equal(queued.length, 0, 'no frame is requested while hidden');
  hidden = false;
  loop.request();
  assert.equal(queued.length, 1);
  hidden = true;
  queued.shift()(32);
  assert.equal(frames, 1, 'a frame that lands while hidden draws nothing');
  hidden = false;
  loop.request();
  assert.equal(queued.length, 1, 'a frame skipped while hidden is requested again later');
});

test('createLoop: a throwing frame does not stop later frames', () => {
  const queued = [];
  let n = 0;
  const loop = createLoop({ raf: f => queued.push(f), isHidden: () => false, frame: () => { n++; throw new Error('x'); } });
  loop.request(); queued.shift()(1);
  loop.request(); assert.equal(queued.length, 1); queued.shift()(2);
  assert.equal(n, 2);
  assert.equal(loop.errors(), 2);
});

test('dprOf caps the device pixel ratio at 1.5', () => {
  assert.equal(DPR_CAP, 1.5);
  assert.equal(dprOf(3), 1.5);
  assert.equal(dprOf(1), 1);
  assert.equal(dprOf(undefined), 1);
  assert.equal(dprOf(NaN), 1);
});

test('sheetHref carries the key only when there is one', () => {
  assert.equal(sheetHref('chrome', ''), '/ops/assets/chrome.css');
  assert.equal(sheetHref('chrome', '?k=a%2Bb'), '/ops/assets/chrome.css?k=a%2Bb');
});

test('mountRegions: a missing module shows a small note instead of crashing', async () => {
  const els = { machines: fakeEl(), pipeline: fakeEl() };
  const sheets = [];
  const plan = planFor('ops');
  const mounted = await mountRegions(plan, {
    el: id => els[id] || null,
    importer: name => name === 'machines'
      ? Promise.resolve({ mount: (el, ctx) => { el.innerHTML = 'M:' + ctx.view; return { render() {}, resize() {}, destroy() {} }; } })
      : Promise.reject(new Error('404')),
    addSheet: n => sheets.push(n),
    ctx: r => ({ view: 'ops', opts: r.opts }),
  });
  assert.equal(els.machines.innerHTML, 'M:ops');
  assert.match(els.pipeline.innerHTML, /module missing/);
  assert.match(els.pipeline.innerHTML, /pipeline\.js/);
  assert.deepEqual(sheets, ['machines'], 'a stylesheet is linked only for a module that mounted');
  assert.equal(mounted.length, 2, 'regions without an element are skipped');
  for (const m of mounted) {
    assert.equal(typeof m.render, 'function');
    assert.equal(typeof m.resize, 'function');
    assert.equal(typeof m.destroy, 'function');
  }
});

test('mountRegions: a module whose mount throws also degrades to the note', async () => {
  const el = fakeEl();
  const [m] = await mountRegions(planFor('machines'), {
    el: () => el, importer: async () => ({ mount() { throw new Error('boom'); } }), addSheet() {}, ctx: () => ({}),
  });
  assert.match(el.innerHTML, /module missing|could not start/);
  m.render(initial(), new Set(['machines']));
});

// ---------- header.js ----------

test('pill: live, snapshot, collector off and stale', () => {
  const s = live();
  assert.equal(pill(s, NOW).id, 'snapshot');
  assert.equal(pill({ ...s, collector: true }, NOW).id, 'live');
  const off = pill(reduce(s, { type: 'collector', on: false }, deps), NOW);
  assert.equal(off.id, 'off');
  assert.equal(off.title, 'Event feed not enabled yet: showing 5-second snapshots');
  const stale = pill({ ...s, collector: true, liveAt: NOW - 60000, errors: { live: NOW } }, NOW);
  assert.equal(stale.id, 'stale');
  assert.equal(pill(initial(), NOW).id, 'stale', 'no data yet is not live');
  for (const k of Object.keys(PILLS)) assert.equal(typeof PILLS[k].label, 'string');
});

test('ageText: data age from the record time, falls back to receipt time', () => {
  assert.equal(ageText(live(), NOW), 'updated 12 s ago');
  assert.equal(ageText({ ...live(), updated: 'nonsense' }, NOW), 'updated 12 s ago');
  assert.equal(ageText(initial(), NOW), 'no data yet');
});

test('headerHTML: agent count, counters incl. check and other, accounts slot, no host field', () => {
  const s = full();
  const html = headerHTML(s, NOW, { esc, search: '' });
  assert.match(html, /14 agents/);
  assert.match(html, /on the lab network/);
  assert.match(html, /data-t="busy"/);
  assert.match(html, /id="hdr-acct"/);
  assert.match(html, /updated 12 s ago/);
  assert.match(html, /1 host stale/);
  assert.doesNotMatch(html, /example-host/);
  const odd = { ...s, machines: [{ id: 'z', name: 'Z', agents: [{ name: 'a', status: 'check' }, { name: 'b', status: 'mystery' }], unrecorded: [] }] };
  const h2 = headerHTML(odd, NOW, { esc, search: '' });
  assert.match(h2, /data-t="check">1</);
  assert.match(h2, /data-t="other">1</);
});

test('headerHTML escapes data text', () => {
  const s = { ...live(), network: { phrase: '<img src=x>' } };
  assert.doesNotMatch(headerHTML(s, NOW, { esc, search: '' }), /<img/);
});

test('headerHTML on /ops links the focused views with the key; stripHTML has no navigation', () => {
  const h = headerHTML(live(), NOW, { esc, search: '?k=abc' });
  assert.match(h, /href="\/view\/machines\?k=abc"/);
  const strip = stripHTML(live(), NOW, { esc, view: 'graph' });
  assert.doesNotMatch(strip, /<a /);
  assert.doesNotMatch(strip, /<nav/);
  assert.match(strip, /updated 12 s ago/);
  assert.match(strip, /Snapshot|Live|Stale|Collector off/i);
});

// ---------- legend.js ----------

test('legendHTML: provenance group explains solid, outlined and dashed ≈', () => {
  const html = legendHTML();
  assert.match(html, /Provenance/);
  assert.match(html, /observed, solid/);
  assert.match(html, /reported, outlined/);
  assert.match(html, /≈ inferred, not in records, dashed/);
  assert.match(html, /Status/);
  assert.match(html, /Harness/);
  assert.match(html, /check/);
  assert.match(html, /data-lg="holo"/);
  assert.match(html, /data-lg="ring"/);
});

// ---------- inspector.js ----------

const ix = (s, ref) => inspectorHTML(s, ref, { esc, hex, now: NOW });

test('inspector: agent shows machine, provenance badge with explanation and retained-history note for links', () => {
  const html = ix(full(), { type: 'agent', machine: 'alpha', name: 'Coordinator' });
  assert.match(html, /<h2>Coordinator<\/h2>/);
  assert.match(html, /Alpha/);
  assert.match(html, /Seen directly|From the coordinator records|Guessed by a heuristic/);
  assert.match(html, /No observed links in this history window/);
  assert.doesNotMatch(html, /example-host/);
});

test('inspector: inferred status is dashed with ≈', () => {
  const html = ix(full(), { type: 'agent', machine: 'charlie', name: 'lane-2' });
  assert.match(html, /pvb dsh/);
  assert.match(html, /≈ inferred/);
});

test('inspector: a pulsed agent names its source event id', () => {
  const s = full();
  const t = { ...s, pulses: [{ id: 21, kind: 'session.start', host: 'alpha', agent: 'Coordinator', session: null, at: NOW }] };
  assert.match(ix(t, { type: 'agent', machine: 'alpha', name: 'Coordinator' }), /source event #21/);
  assert.match(ix(full(), { type: 'agent', machine: 'alpha', name: 'Coordinator', eventId: 7 }), /source event #7/);
});

test('inspector: unrecorded process is inferred, machine and event refs work, unknown ref is null', () => {
  const s = full();
  const u = ix(s, { type: 'unrecorded', machine: 'bravo', name: 'scratch-lane' });
  assert.match(u, /scratch-lane/);
  assert.match(u, /not in records/);
  assert.match(u, /pvb dsh/);
  const m = ix(s, { type: 'machine', id: 'echo' });
  assert.match(m, /Echo/);
  assert.match(m, /stale since/);
  assert.doesNotMatch(m, /example-host/);
  const e = ix(s, { type: 'event', id: 21 });
  assert.match(e, /#21/);
  assert.equal(ix(s, { type: 'agent', machine: 'alpha', name: 'nobody' }), null);
  assert.equal(ix(s, null), null);
});

test('inspector escapes data text and colours', () => {
  const s = live();
  const bad = { ...s, machines: [{ ...s.machines[0], name: '<b>x</b>', color: 'red;x', agents: [{ ...s.machines[0].agents[0], name: '<i>a</i>' }] }] };
  const html = ix(bad, { type: 'agent', machine: 'alpha', name: '<i>a</i>' });
  assert.doesNotMatch(html, /<i>a<\/i>|<b>x<\/b>|red;x/);
});

test('harnessOf and sameRef', () => {
  assert.equal(harnessOf('codex'), 'codex');
  assert.equal(harnessOf('agy'), 'agy');
  assert.equal(harnessOf('human'), 'person');
  assert.equal(harnessOf('build'), 'claude');
  assert.ok(sameRef({ type: 'agent', machine: 'a', name: 'b' }, { type: 'agent', machine: 'a', name: 'b', eventId: 3 }));
  assert.ok(!sameRef({ type: 'agent', machine: 'a', name: 'b' }, { type: 'machine', id: 'a' }));
  assert.ok(!sameRef(null, { type: 'machine', id: 'a' }));
});

test('stripHTML without a feed (/view/terminal): no pill, no agent count, no data age; just the view and the clock', () => {
  const h = stripHTML(null, NOW, { esc, view: 'terminal', feed: false });
  assert.match(h, /strip-t">terminal</);
  assert.match(h, /data-hk="clock"/);
  assert.doesNotMatch(h, /pill|agents|data-hk="age"|no data yet|Stale/);
});

// ---------- terminal-view.js ----------

test('terminal view: a static note when TERMINAL_ORIGIN is not configured (D44 a: never hosts a terminal)', () => {
  assert.equal(terminal.TERMINAL_ORIGIN, '');
  const el = fakeEl();
  const v = terminal.mount(el, { esc });
  assert.match(el.innerHTML, /Terminal: open it from its own secure origin \(not configured on this server\)/);
  assert.doesNotMatch(el.innerHTML, /Track 3|<a |<iframe|<form/i);
  v.render(initial(), new Set()); v.resize(100, 100); v.destroy();
  assert.equal(el.innerHTML, '');
});

test('terminal view: a configured https origin becomes one static link, without the page key', () => {
  const h = terminal.terminalHTML('https://term.example.test', '?k=secret');
  assert.match(h, /<a href="https:\/\/term\.example\.test\/" rel="noopener noreferrer"/);
  assert.doesNotMatch(h, /secret|k=/);
  assert.doesNotMatch(h, /<iframe|<form|<script/i);
});

test('terminal view: anything but an https origin counts as not configured', () => {
  for (const o of ['', 'http://term.example.test', 'javascript:alert(1)', 'https://u:p@x.test', '//x.test', 'https://x.test/path', null]) {
    assert.match(terminal.terminalHTML(o), /not configured on this server/, String(o));
  }
});

// ---------- accounts-slot.js ----------

const acctCtx = () => ({ esc, fetchJSON: async () => ({}), getState: () => initial(), subscribe: () => () => {}, openPanel() {} });

test('accounts slot: shows "Accounts panel not installed" when the import fails, links no stylesheet', async () => {
  const el = fakeEl(), sheets = [];
  const v = accounts.mount(el, { ...acctCtx(), importer: () => Promise.reject(new Error('404')), addSheet: n => sheets.push(n) });
  await v.ready;
  assert.match(el.innerHTML, /Accounts panel not installed/);
  assert.deepEqual(sheets, []);
  v.render(initial(), new Set()); v.destroy();
});

test('accounts slot: mounts the panel with the contract ctx and links accounts.css after success', async () => {
  const el = fakeEl(), sheets = [], calls = [];
  const mod = {
    mountAccountsPanel(e, c) { calls.push(['panel', e, Object.keys(c).sort()]); return { update() { calls.push('update'); }, destroy() { calls.push('destroy'); } }; },
    mountAccountsChip(e, c) { calls.push(['chip', e]); return { update() {}, destroy() {} }; },
  };
  const v = accounts.mount(el, { ...acctCtx(), importer: async () => mod, addSheet: n => sheets.push(n) });
  await v.ready;
  assert.deepEqual(calls[0][2], ['fetchJSON', 'getState', 'keepPlace', 'openPanel', 'subscribe']);
  assert.equal(calls[0][1], el);
  assert.deepEqual(sheets, ['accounts']);
  v.render(initial(), new Set(['agents']));
  assert.ok(calls.includes('update'));
  v.destroy();
  assert.ok(calls.includes('destroy'));
  const chipEl = fakeEl();
  const c = accounts.mountChip(chipEl, { ...acctCtx(), importer: async () => mod, addSheet() {} });
  await c.ready;
  assert.equal(calls.find(x => x[0] === 'chip')[1], chipEl);
});

test('accounts slot: chip stays empty (no note) when the panel is missing', async () => {
  const el = fakeEl();
  const c = accounts.mountChip(el, { ...acctCtx(), importer: () => Promise.reject(new Error('404')), addSheet() {} });
  await c.ready;
  assert.equal(el.innerHTML, '');
  c.render(initial(), new Set()); c.destroy();
});

test('accounts slot: a module without the expected exports counts as not installed', async () => {
  const el = fakeEl();
  const v = accounts.mount(el, { ...acctCtx(), importer: async () => ({}), addSheet() {} });
  await v.ready;
  assert.match(el.innerHTML, /Accounts panel not installed/);
});

// LG2: the actual status strip advertises the feed cadence in every state.
test('LG2 status strip describes five-second polling with and without the collector', () => {
  const s = { ...live(), liveAt: NOW };
  assert.match(stripHTML({ ...s, collector: true }, NOW), /machines poll every 5 s/);
  assert.match(stripHTML({ ...s, collector: null }, NOW), /Polling \/live.json every 5 s/);
  assert.match(stripHTML({ ...s, collector: false }, NOW), /showing 5-second snapshots/);
  assert.equal(pill({ ...s, collector: true }, NOW + 45000).id, 'live');
  assert.equal(pill({ ...s, collector: true }, NOW + 45001).id, 'stale');
});

// Evaluate the real wording modules with a different feed cadence: a hard-coded
// header or empty-state interval must not silently disagree with the poll timer.
test('LG2 all poll wording follows the feed constant', async () => {
  const feedURL = 'data:text/javascript,export const LIVE_MS = 7000;';
  const moduleURL = (name, imports) => {
    const base = new URL('../../skill/assets/ops/js/' + name, import.meta.url);
    const source = readFileSync(base, 'utf8').replace(/from '(\.\/[^']+)'/g,
      (_, path) => "from '" + (imports[path] || new URL(path, base).href) + "'");
    return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  };
  const storeURL = moduleURL('store.js', { './feed.js': feedURL });
  const deriveURL = moduleURL('derive.js', { './feed.js': feedURL, './store.js': storeURL });
  const headerURL = moduleURL('header.js', { './feed.js': feedURL, './derive.js': deriveURL });
  const { PILLS: pills } = await import(headerURL);
  assert.match(pills.live.title, /machines poll every 7 s/);
  assert.match(pills.snapshot.title, /Polling \/live.json every 7 s/);
  assert.match(pills.off.title, /showing 7-second snapshots/);
  const { initial: start, reduce: update } = await import(storeURL);
  const off = update(start(), { type: 'collector', on: false }, {});
  assert.equal(off.notice, 'Event feed not enabled yet: showing 7-second snapshots');
});
