// HZ lane F2, batch 1: page hardening tests (machines view, patchHTML, scene, accounts wording).
import test from 'node:test';
import assert from 'node:assert/strict';
import { dom, fire } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { mount } from '../../skill/assets/ops/js/machines-view.js';
import { patchHTML } from '../../skill/assets/ops/js/patch-html.js';
import { sceneSVG } from '../../skill/assets/ops/js/telemetry-draw.js';
import { initial as initialState, reduce as reduceState } from '../../skill/assets/ops/js/store.js';
import { cards as cardsOf } from '../../skill/assets/ops/js/accounts-model.js';
import { networkHTML } from '../../skill/assets/ops/js/network.js';
import { networkModel } from '../../skill/assets/ops/js/telemetry-model.js';
import { mountAccountsChip } from '../../skill/assets/ops/js/accounts-panel.js';

const ctx = { view: 'machines', now: () => NOW, reducedMotion: () => false, dpr: () => 1 };
function page(hash = '') {
  const p = dom(), win = p.doc.defaultView, calls = [];
  Object.assign(win, {
    addEventListener(type, fn, options) { p.doc.addEventListener(type, fn, typeof options === 'boolean' ? options : !!options?.capture); },
    removeEventListener(type, fn, options) { p.doc.removeEventListener(type, fn, typeof options === 'boolean' ? options : !!options?.capture); },
    location: { pathname: '/view/machines', search: '?k=fixture%2Bkey&extra=keep%20me', hash },
    history: { state: { fixture: 'kept' }, replaceState(state, title, url) {
      calls.push({ state, title, url }); win.location.hash = url.slice(url.indexOf('#'));
    } },
    setTimeout() { return 1; }, clearTimeout() {},
    ResizeObserver: class { observe() {} disconnect() {} },
  });
  return { ...p, win, calls, hash(value) { win.location.hash = value; fire(p.doc, 'hashchange'); } };
}
const pressed = p => p.el.querySelectorAll('[data-machines-view]').filter(n => n.getAttribute('aria-pressed') === 'true')
  .map(n => n.dataset.machinesView);

// PG2-F1: the click guard.
test('PG2-F1 a click outside a view button changes neither the address nor the view', () => {
  const p = page('#network'), h = mount(p.el, ctx);
  try {
    h.render(fixture());
    fire(p.el.querySelector('nav'), 'click');
    fire(p.el.querySelector('[data-machines-panel="network"]'), 'click');
    assert.equal(p.calls.length, 0);
    assert.deepEqual(pressed(p), ['network']);
  } finally { h.destroy(); }
});

test('PG2-F1 a view button that sits outside the Machines element is ignored', () => {
  const p = page('#network'), h = mount(p.el, ctx);
  try {
    h.render(fixture());
    p.doc.body.setAttribute('data-machines-view', 'overview');
    fire(p.el.querySelector('nav'), 'click');
    assert.equal(p.calls.length, 0);
    assert.deepEqual(pressed(p), ['network']);
  } finally { h.destroy(); }
});

test('PG2-F1 a button naming an unknown view is ignored and does not throw', () => {
  const p = page('#network'), h = mount(p.el, ctx);
  try {
    h.render(fixture());
    const stray = p.doc.createElement('button');
    stray.setAttribute('data-machines-view', 'pipeline');
    p.el.append(stray);
    assert.doesNotThrow(() => fire(stray, 'click'));
    assert.equal(p.calls.length, 0);
    assert.deepEqual(pressed(p), ['network']);
  } finally { h.destroy(); }
});

// PG2-F3: an unknown fragment is replaced by #overview.
for (const hash of ['#pipeline', '#NETWORK', '#network?mode=lan', '#%6eetwork', '#telemetry/alpha', '#__proto__']) {
  test(`PG2-F3 unknown fragment ${hash} on load becomes #overview in the address`, () => {
    const p = page(hash), h = mount(p.el, ctx);
    try {
      h.render(fixture());
      assert.deepEqual(pressed(p), ['overview']);
      assert.equal(p.win.location.hash, '#overview');
      assert.deepEqual(p.calls.map(c => c.url), ['/view/machines?k=fixture%2Bkey&extra=keep%20me#overview']);
      assert.equal(p.calls[0].state, p.win.history.state);
    } finally { h.destroy(); }
  });
}

test('PG2-F3 an unknown fragment after a hashchange is replaced, known and empty ones are left alone', () => {
  const p = page(), h = mount(p.el, ctx);
  try {
    h.render(fixture());
    p.hash('#network'); p.hash('#accounts'); p.hash('#deploy'); p.hash('#overview'); p.hash('');
    assert.equal(p.calls.length, 0);
    p.hash('#network'); p.hash('#pipeline');
    assert.deepEqual(pressed(p), ['overview']);
    assert.equal(p.win.location.hash, '#overview');
    assert.equal(p.calls.length, 1);
  } finally { h.destroy(); }
});

// PG4-F1 to F3: the data-anim ownership declaration in patchHTML.
test('PG4-F1 a declaration that lists data-anim itself still patches normally', () => {
  const { el } = dom();
  el.innerHTML = '<svg><ellipse data-anim="data-anim rx" rx="340"/></svg>';
  const kept = el.querySelector('ellipse');
  patchHTML(el, '<svg><ellipse data-anim="rx ry" rx="150" ry="90"/></svg>');
  assert.equal(el.querySelector('ellipse'), kept);
  assert.equal(kept.getAttribute('data-anim'), 'rx ry', 'the declaration is never painter-owned');
  assert.equal(kept.getAttribute('rx'), '340', 'rx stays painter-owned');
  assert.equal(kept.getAttribute('ry'), '90');
});

test('PG4-F2 only the old declaration governs a patch; a new one applies on insertion and the next patch', () => {
  const { el } = dom();
  patchHTML(el, '<svg><ellipse data-anim="rx" rx="340"/></svg>');
  const kept = el.querySelector('ellipse');
  // Fresh markup newly declares ry as animated.
  patchHTML(el, '<svg><ellipse data-anim="rx ry" rx="150" ry="90"/></svg>');
  assert.equal(el.querySelector('ellipse'), kept);
  assert.equal(kept.getAttribute('rx'), '340', 'old declaration protects rx');
  assert.equal(kept.getAttribute('ry'), '90', 'the new declaration does not protect ry one render early');
  assert.equal(kept.getAttribute('data-anim'), 'rx ry');
  kept.setAttribute('ry', '33');
  patchHTML(el, '<svg><ellipse data-anim="rx ry" rx="150" ry="91"/></svg>');
  assert.equal(kept.getAttribute('ry'), '33', 'now declared, ry belongs to the painter');
  const inserted = dom();
  patchHTML(inserted.el, '<svg><ellipse data-anim="rx ry" rx="150" ry="90"/></svg>');
  assert.deepEqual(['rx', 'ry'].map(a => inserted.el.querySelector('ellipse').getAttribute(a)), ['150', '90']);
});

for (const [name, sep] of [['a tab', '\t'], ['a newline', '\n'], ['a mixed run', ' \t\n ']]) {
  test(`PG4-F3 data-anim names separated by ${name} are all preserved`, () => {
    const { el } = dom();
    el.innerHTML = `<svg><rect data-anim="width${sep}height" width="40" height="20"/></svg>`;
    const kept = el.querySelector('rect');
    assert.equal(kept.getAttribute('data-anim'), `width${sep}height`);
    patchHTML(el, '<svg><rect data-anim="width height" width="1" height="2"/></svg>');
    assert.equal(el.querySelector('rect'), kept);
    assert.deepEqual(['width', 'height'].map(a => kept.getAttribute(a)), ['40', '20']);
  });
}

// PG4-F4: scene LAN lines and arcs are keyed by node id, not matched by position.
const peer = { online: true };
const sceneNodes = lan => [
  { id: 'alpha', name: 'Alpha', lan: lan.alpha, path: 'direct', peer },
  { id: 'bravo', name: 'Bravo', lan: lan.bravo, path: 'relay', peer },
  { id: 'charlie', name: 'Charlie', lan: true, path: 'none', peer },
];
const paths = el => el.querySelectorAll('path').filter(n => /tn-(lan|arc)/.test(n.className));
const describe = n => n.className.split(' ').slice(0, 2).join(' ') + (n.getAttribute('data-lan') ? '#' + n.getAttribute('data-lan') : '');

test('PG4-F4 a LAN toggle between renders leaves every path with its own node, class and dash offset', () => {
  const { el } = dom();
  patchHTML(el, sceneSVG({ nodes: sceneNodes({ alpha: true, bravo: true }), routerMs: 3 }));
  const arcs = paths(el).filter(n => n.className.startsWith('tn-arc'));
  assert.equal(arcs.length, 2);
  arcs.forEach((arc, i) => arc.setAttribute('stroke-dashoffset', String(-8 * (i + 1))));
  const [arcAlpha, arcBravo] = arcs;
  const lanCharlie = paths(el).find(n => n.getAttribute('data-lan') === 'charlie');
  // Alpha loses its LAN line, Bravo keeps it: every later path moves up by one position.
  patchHTML(el, sceneSVG({ nodes: sceneNodes({ alpha: false, bravo: true }), routerMs: 3 }));
  const after = paths(el);
  assert.deepEqual(after.map(describe), ['tn-arc direct', 'tn-lan#bravo', 'tn-arc relay', 'tn-lan#charlie']);
  const arcsAfter = after.filter(n => n.className.startsWith('tn-arc'));
  assert.ok(arcsAfter.length === 2 && arcsAfter[0] === arcAlpha && arcsAfter[1] === arcBravo, 'each arc keeps its own node');
  assert.deepEqual(arcsAfter.map(n => n.getAttribute('stroke-dashoffset')), ['-8', '-16']);
  assert.deepEqual(arcsAfter.map(n => n.className), ['tn-arc direct', 'tn-arc relay']);
  assert.equal(after.find(n => n.getAttribute('data-lan') === 'charlie'), lanCharlie, 'a LAN line keeps its node');
  assert.equal(after.filter(n => n.getAttribute('data-lan')).every(n => n.className === 'tn-lan' && n.getAttribute('stroke-dashoffset') === null), true,
    'LAN lines never take a dash offset');
  // Bravo's line returns for Alpha as well.
  patchHTML(el, sceneSVG({ nodes: sceneNodes({ alpha: true, bravo: true }), routerMs: 3 }));
  const arcsBack = paths(el).filter(n => n.className.startsWith('tn-arc'));
  assert.ok(arcsBack.length === 2 && arcsBack[0] === arcAlpha && arcsBack[1] === arcBravo, 'arcs keep their nodes when the LAN line returns');
  assert.deepEqual([arcAlpha, arcBravo].map(n => n.getAttribute('stroke-dashoffset')), ['-8', '-16']);
});

// PG4-F6: on phones the rings are clipped to the scene.
import { readFileSync } from 'node:fs';
const networkCSS = readFileSync(new URL('../../skill/assets/ops/network.css', import.meta.url), 'utf8');
const mediaBlock = query => {
  const start = networkCSS.indexOf('@media' + query + '{');
  assert.notEqual(start, -1, query + ' block exists');
  return networkCSS.slice(start, networkCSS.indexOf('\n}', start));
};
test('PG4-F6 the phone layout clips the scene SVG so rings cannot reach the next panels', () => {
  assert.match(mediaBlock('(max-width:600px)'), /\.tn-scene\{[^}]*overflow:hidden/);
  assert.match(networkCSS.split('@media')[0], /\.tn-scene\{[^}]*overflow:visible/, 'wider layouts keep the full-reach rings');
});

// ---- Batch 2 ----
import { cards } from '../../skill/assets/ops/js/accounts-model.js';
import { listHTML } from '../../skill/assets/ops/js/machines.js';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { dom as boardDom } from './board-dom.mjs';
import { mount as mountOverview } from '../../skill/assets/ops/js/machines.js';

// PG5-F3: the Codex weekly meter is the active one; a reading marked inactive is not.
test('PG5-F3 Codex meters are active and a server meter marked is_active false is not', () => {
  const T = NOW / 1000;
  const s = { ...initial(), machines: [{ id: 'alpha', name: 'Alpha display' }], codexAccounts: {
    alpha: { weekly: { used_percent: 42, resets_at: T + 3600 }, fiveHour: { used_percent: 7, resets_at: T + 600 }, read_at: T } } };
  const codex = cards(null, s, NOW).find(c => c.provider === 'codex');
  assert.deepEqual(codex.meters.map(m => [m.window, m.active]), [['5h', true], ['wk', true]]);
  const old = { ...s, codexAccounts: { alpha: { weekly: { used_percent: 42, resets_at: T + 3600 }, read_at: T - 3600 } } };
  assert.equal(cards(null, old, NOW).find(c => c.provider === 'codex').meters[0].active, true, 'an old reading still has an active weekly meter');
  const body = { enabled: true, providers: [{ provider: 'agy', status: 'ok', as_of: T,
    meters: [{ kind: 'weekly', percent: 10, is_active: false }, { kind: '5h', percent: 20, is_active: true }, { kind: 'weekly', percent: 30 }] }] };
  const agy = cards(body, initial(), NOW).find(c => c.provider === 'agy');
  assert.deepEqual(agy.meters.map(m => m.active), [false, true, true]);
});

// PG6-F1 and F2: disk percentage rounding and a still warning line.
const vitalsState = (data = {}, age = 0) => {
  const s = fixture(); s.vitals['wire-a'] = [envelope(200, NOW / 1000 - age, data)]; return s;
};
import { envelope } from './ops-pg-fixture.mjs';
const alphaCard = s => { const { el } = dom(); el.innerHTML = listHTML(s, { now: NOW }); return el.querySelector('[data-m="alpha"]'); };

test('PG6-F1 the disk percentage rounds to the nearest whole number, never down', () => {
  const text = d => alphaCard(vitalsState({ disk: d })).querySelector('.vitals-warnings')?.textContent;
  assert.equal(text({ used: 99.6, total: 100 }), 'Disk 100% full');
  assert.equal(text({ used: 99.4, total: 100 }), 'Disk 99% full');
  assert.equal(text({ used: 90.5, total: 100 }), 'Disk 91% full');
});

test('PG6-F2 the warning line is static: no animation hook on it or inside it', () => {
  const s = vitalsState({ disk: { used: 95, total: 100 }, temp: { cpu_c: 91 }, mem: { pressure: 'warn' } }, 60);
  const warning = alphaCard(s).querySelector('.vitals-warnings');
  assert.ok(warning);
  const html = listHTML(s, { now: NOW });
  const markup = html.match(/<p class="vitals-warnings"[^>]*>[^<]*<\/p>/)?.[0];
  assert.ok(markup, 'the warning is plain text in one paragraph');
  assert.match(warning.textContent, /Disk 95% full/);
  assert.doesNotMatch(markup, /data-w|data-anim|anim|pulse|blink/i);
  assert.equal(markup.startsWith('<p class="vitals-warnings">'), true, 'no extra attributes');
  const css = readFileSync(new URL('../../skill/assets/ops/machines.css', import.meta.url), 'utf8');
  const rule = css.split('}').filter(r => /\.vitals-warnings/.test(r)).join('}');
  assert.ok(rule.length > 0);
  assert.doesNotMatch(rule, /animation|transition/);
});

// PG7-F2: the phone's column is compared with a lab machine's column, not with itself.
for (const tracks of [2, 4]) test(`PG7-F2 with ${tracks} tracks the phone stacks into its first-seen ordinal's lab column`, () => {
  const { el, doc } = boardDom();
  el.className = 'mcol mgrid';
  doc.defaultView.getComputedStyle = () => ({ gridTemplateColumns: Array(tracks).fill('300px').join(' ') });
  const api = mountOverview(el, { view: 'machines' });
  try {
    api.render({ machines: ['alpha', 'bravo', 'charlie', 'delta'].map(id => ({ id, agents: [] })),
      presenceMachines: [{ id: 'phone', name: 'Pocket', presence: { state: 'online', os: 'iOS' } }] });
    const columnOf = id => el.children.indexOf(el.querySelector(`[data-m="${id}"]`).parentElement);
    assert.equal(columnOf('phone'), columnOf('alpha'), 'the fifth card shares the first card column');
    assert.notEqual(columnOf('phone'), columnOf('bravo'));
    assert.equal(el.children.length, tracks, 'no extra phone column');
    assert.equal(columnOf('phone') === columnOf('charlie'), tracks === 2, 'ordinal 2 shares a column only when there are two tracks');
  } finally { api.destroy(); }
});

// LG3-211-F4: dock timers and link wording around an active hand-off (ring trace timer, Links wording, reduced-motion expiry).
import * as dockModule from '../../skill/assets/ops/js/dock.js';
const HNOW = 2000000;
const hproc = (label, pid) => ({ label, pids: [pid], tool: 'codex', act: 'busy' });
const hstate = () => ({ ...initial(), machines: ['alpha', 'beta'].map(id => ({ id, agents: [], unrecorded: [] })),
  hosts: { alpha: { sample: { procs: [hproc('sender', 42)] } }, beta: { sample: { procs: [hproc('lane-1', 70)] } } },
  hostMap: { 'source-1': 'alpha', 'source-2': 'beta' } });
const hsend = (s, { id = 1, kind = 'handoff', data = { from_pid: 42, from_tool: 'codex', to: 'beta', label: 'lane-1' } } = {}) =>
  reduce(s, { type: 'event', id, now: HNOW, env: { host_id: 'source-1', kind, data, ts: HNOW / 1000, ts_ingest: HNOW / 1000, provenance: 'observed' } });
function dockAt({ mode = 'ring', reduced = false, at = HNOW } = {}) {
  const { el, doc } = boardDom();
  const timers = [], clock = { at };
  doc.defaultView.setTimeout = (fn, ms) => { timers.push(ms); return timers.length; };
  doc.defaultView.clearTimeout = () => {};
  const handle = dockModule.mount(el, { view: 'graph', ui: { state: 'expanded', mode }, now: () => clock.at, reducedMotion: () => reduced,
    invalidate() {}, setGraphSelection() {} });
  // Draw once at the hand-off, then again at `later` ms, once the nodes have finished entering; return that second draw's timers.
  const draw = (st, later = 1100) => { handle.render(st); timers.length = 0; clock.at = at + later; handle.render(st); return [...timers]; };
  return { el, handle, timers, clock, draw };
}
const text = (el, sel) => el.querySelector(sel)?.textContent;

test('LG3-211-F4 B4 a Ring with a travelling trace repaints every 16 ms; Holo, reduced motion and no trace do not', () => {
  const s = hsend(hstate());
  const run = (opts, st = s, later) => { const d = dockAt(opts); try { return d.draw(st, later); } finally { d.handle.destroy(); } };
  assert.ok(run({ mode: 'ring' }).includes(16), 'ring + trace animates');
  assert.equal(run({ mode: 'holo' }).includes(16), false, 'holo does not use the ring timer');
  assert.equal(run({ mode: 'ring', reduced: true }).includes(16), false, 'reduced motion never animates');
  assert.equal(run({ mode: 'ring' }, hstate()).includes(16), false, 'no trace, no animation timer');
  assert.equal(run({ mode: 'ring' }, s, 1250).includes(16), false, 'an expired trace stops the timer');
});

test('LG3-211-F4 B6 observed-links wording follows edges only; an active hand-off alone does not switch it on', () => {
  const sub = d => text(d.el, '.dk-sub');
  const summaryOf = d => text(d.el, '.dk-sum');
  const handoff = hsend(hstate());
  let d = dockAt({ mode: 'ring' });
  try {
    d.handle.render(handoff);
    assert.doesNotMatch(sub(d) ?? '', /observed links/);
    assert.doesNotMatch(summaryOf(d) ?? '', /delegate and message links/);
    assert.equal(d.el.querySelector('.dk-cts')?.title, 'hand-offs in flight: 1');
  } finally { d.handle.destroy(); }
  let linked = hsend(hstate(), { id: 1, kind: 'tool.start', data: { harness: 'claude', session_id: 'session-1', hook_pid: 42, tool_name: 'Read', tool_use_id: 'use-1' } });
  linked = hsend(linked, { id: 2, kind: 'subagent.start', data: { harness: 'claude', session_id: 'session-1', hook_pid: 42, agent_id: 'child-1', agent_type: 'builder' } });
  linked = hsend(linked, { id: 3 });
  d = dockAt({ mode: 'ring' });
  try {
    d.handle.render(linked);
    assert.match(sub(d), /observed links/);
    assert.match(summaryOf(d), /delegate and message links/);
    d.handle.render(handoff);
    assert.doesNotMatch(sub(d), /observed links/, 'links wording leaves with the edge while the hand-off is still in flight');
    assert.doesNotMatch(summaryOf(d), /delegate and message links/);
  } finally { d.handle.destroy(); }
});

test('LG3-211-F4 B8 under reduced motion a still trace is cleared by timers at 1300 ms, not the 1250 ms animated life', () => {
  const s = hsend(hstate());
  const at = (opts, later) => { const d = dockAt(opts); try { d.handle.render(s); d.timers.length = 0; d.clock.at = HNOW + later; d.handle.render(s); return [...d.timers]; } finally { d.handle.destroy(); } };
  const still = at({ mode: 'ring', reduced: true }, 100);
  assert.ok(still.includes(1200), 'flight count clears at pulse + 1300 ms');
  assert.ok(still.includes(1230), 'the still highlight is invalidated 30 ms after it ends');
  const animated = at({ mode: 'ring', reduced: false }, 100);
  assert.ok(animated.includes(1150), 'animated hand-off clears at pulse + 1250 ms');
  assert.equal(animated.includes(1200) || animated.includes(1230), false);
  // After the still life nothing is scheduled and the trace is gone.
  const d = dockAt({ mode: 'ring', reduced: true });
  try {
    d.handle.render(s);
    d.timers.length = 0; d.clock.at = HNOW + 1300; d.handle.render(s);
    assert.equal(d.el.querySelector('.dk-cts')?.title, 'hand-offs in flight: 0');
    assert.equal(d.timers.includes(30) || d.timers.some(t => t >= 1000 && t < 1300), false);
  } finally { d.handle.destroy(); }
});

// LC-216-F1 and F2: Accounts context rows, machine label and colour.
import { mountAccountsPanel } from '../../skill/assets/ops/js/accounts-panel.js';
import { PAL } from '../../skill/assets/ops/js/fmt.js';
import { contextHTML } from '../../skill/assets/ops/js/panels.js';
function accountsRows(state, rows) {
  const el = { innerHTML: '', addEventListener() {}, removeEventListener() {},
    querySelectorAll() { return []; } };
  const model = { cards: () => [], chip: () => 'Accounts', contexts: () => rows };
  const ctx = { fetchJSON: () => new Promise(() => {}), getState: () => state, subscribe: () => () => {}, openPanel() {},
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}, now: () => 1000, model };
  const p = mountAccountsPanel(el, ctx);
  const html = el.innerHTML;
  p.destroy();
  return html;
}

test('LC-216-F1 a row for an unmapped host reads "unknown machine" and never the raw host id', () => {
  const state = { machines: [{ id: 'alpha', name: 'Alpha', color: '#112233' }], hosts: { 'wire-zulu': { stale: false } } };
  const html = accountsRows(state, [{ provider: 'claude', machine: null, session: 'session-zulu-1', percent: 30, text: '30%', estimate: false }]);
  assert.match(html, /unknown machine · session-…/);
  assert.doesNotMatch(html, /wire-zulu|session-zulu-1/);
  assert.doesNotMatch(html, /Alpha/);
});

test('LC-216-F2 a machine with no colour gets the same palette colour in Accounts as on /ops', () => {
  const state = { ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [] }, { id: 'bravo', name: 'Bravo', agents: [] }, { id: 'charlie', name: 'Charlie', color: '#123456', agents: [] }],
    hostMap: { 'wire-a': 'alpha', 'wire-b': 'bravo' },
    sessions: { a: { host: 'bravo', machine: 'bravo', harness: 'claude', sessionId: 'session-b-1', contextTs: 5, context: { used_percent: 40 } } } };
  const rows = [{ provider: 'claude', machine: 'bravo', session: 'session-b-1', percent: 40, text: '40%', estimate: false },
    { provider: 'claude', machine: 'charlie', session: 'session-c-1', percent: 20, text: '20%', estimate: false }];
  const html = accountsRows(state, rows);
  assert.match(html, new RegExp(`data-c="${PAL[1]}"[\\s\\S]*Bravo · session-`));
  assert.match(html, /data-c="#123456"[\s\S]*Charlie · session-/);
  // The /ops Context panel gives the same machine the same colour.
  const ops = contextHTML(state);
  assert.match(ops, new RegExp(`data-c="${PAL[1]}"><span class="n">.*Claude · Bravo`));
});

// MA1-1: the header chip on Machines moves to Accounts without adding a history entry, like the view buttons.
import vm from 'node:vm';
const mainSource = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
function chipPage(start = '#overview') {
  const p = dom(), win = p.doc.defaultView;
  const stack = [start]; let at = 0;
  const set = (h, push) => { if (push) { stack.length = at + 1; stack.push(h); at++; } else stack[at] = h; };
  const location = { pathname: '/view/machines', search: '?k=fixture%2Bkey',
    get hash() { return stack[at]; }, set hash(v) { set(v, true); fire(p.doc, 'hashchange'); }, assign() { throw new Error('no navigation'); } };
  const writes = [];
  const history = { state: { kept: true }, replaceState(state, title, url) { writes.push({ state, url }); set(url.slice(url.indexOf('#')), false); },
    back() { if (at > 0) { at--; fire(p.doc, 'hashchange'); } } };
  Object.assign(win, { location, history,
    addEventListener(type, fn) { p.doc.addEventListener(type, fn); }, removeEventListener(type, fn) { p.doc.removeEventListener(type, fn); },
    setTimeout() { return 1; }, clearTimeout() {}, ResizeObserver: class { observe() {} disconnect() {} } });
  const sandbox = { doc: p.doc, location, history, plan: { view: 'machines' }, search: location.search,
    Event: class { constructor(type) { this.type = type; } }, dispatchEvent: e => fire(p.doc, e.type),
    esc: v => v, hex: v => v, setUi() {}, select() {}, selected() {}, openInspector() {},
    fetchJSON() {}, addSheet() {}, keepPlace() {}, subscribe() {}, state: fixture(), withKey: path => path, ui: {} };
  const shared = vm.runInNewContext(mainSource.slice(mainSource.indexOf('const shared = {'), mainSource.indexOf('// ---------- the page frame')) + '\nshared', sandbox);
  return { ...p, win, stack, writes, shared, back: () => history.back(), get at() { return at; } };
}
test('MA1-1 the Machines chip replaces the address, shows Accounts and leaves no extra history entry', async () => {
  const p = chipPage();
  const h = mount(p.el, { view: 'machines', now: () => NOW, reducedMotion: () => true, fetchJSON: async () => ({}), getState: () => fixture(),
    subscribe: () => () => {}, importer: async () => ({ mountAccountsPanel: () => ({}) }) });
  try {
    p.shared.openPanel();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pressed(p).join(), 'accounts', 'the Accounts view is showing');
    assert.deepEqual(p.stack, ['#accounts'], 'one entry, replaced, not pushed');
    assert.deepEqual(p.writes, [{ state: { kept: true }, url: '/view/machines?k=fixture%2Bkey#accounts' }], 'path, key and saved state are kept');
    p.back();
    assert.deepEqual(p.stack, ['#accounts'], 'Back has nothing of ours to step through');
    // Already on Accounts: the chip changes nothing.
    p.shared.openPanel();
    assert.deepEqual(p.stack, ['#accounts']);
    assert.equal(pressed(p).join(), 'accounts');
  } finally { h.destroy(); }
});

// MA1-3: the views and mounts are parallel arrays; each view's button must produce that view's own panel.
test('MA1-3 each Machines view mounts its own content in its own panel, and a swap fails rather than hangs', async () => {
  const p = page(), marker = { mountAccountsPanel(el) { el.innerHTML = '<i data-own="accounts"></i>'; return { update() {}, destroy() {} }; } };
  const h = mount(p.el, { ...ctx, fetchJSON: async () => ({}), getState: () => fixture(), subscribe: () => () => {}, importer: async () => marker });
  const own = {
    overview: n => n.querySelector('[data-m]') !== null,
    network: n => n.className.includes('pg-network'),
    accounts: n => n.querySelector('[data-own="accounts"]') !== null,
    deploy: n => n.className.includes('pg-deploy'),
  };
  const run = (async () => {
    for (const view of Object.keys(own)) {
      fire(p.el.querySelector(`[data-machines-view="${view}"]`), 'click');
      await new Promise(resolve => setImmediate(resolve));
      h.render(fixture());
      for (const [name, check] of Object.entries(own)) {
        const panel = p.el.querySelector(`[data-machines-panel="${name}"]`);
        if (name === view) assert.ok(check(panel), view + ' panel holds the ' + view + ' view');
        else assert.ok(!check(panel) || panel.hidden, name + ' content never appears as the ' + view + ' view');
      }
    }
  })();
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Machines views timed out')), 5000); });
  try { await Promise.race([run, limit]); } finally { clearTimeout(timer); h.destroy(); }
});

// AC1-A10, AC1-A12, CX2q-A2, CX3-F1: reading-selection boundaries in accounts-model.
const NT = NOW / 1000, FP = '0123456789abcdef';
const accts = () => ({ ...initialState(), machines: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }] });
const snapHosts = (a, b = {}) => reduceState(accts(), { type: 'snapshot', now: NOW, body: { hosts: {
  'wire-a': { machine_id: 'alpha', accounts: a }, 'wire-b': { machine_id: 'beta', accounts: b } } } });
const claudeReading = (patch = {}) => ({ provider: 'claude', source: 'command',
  account: { state: 'signed_in', email_masked: 'u•••@e•••.example', plan: 'pro' },
  meters: [{ group: 'weekly', label: 'all', window: '7d', used_percent: 37 }], read_at: NT, attempt_at: NT, ...patch });
const claudeCardsOf = s => cardsOf(null, s, NOW).filter(c => c.provider === 'claude');
const statuslineMeters = pct => ({ source: 'statusline', account: { state: 'unknown' }, meters: [{ group: 'weekly', label: 'all', window: '7d', used_percent: pct }],
  read_at: NT - 10, attempt_at: NT - 10 });
const failedCommand = patch => claudeReading({ account: { state: 'unknown' }, meters: [], read_at: null, error: 'timeout', ...patch });

test('AC1-A10 a failed command attempt stamped the same second as the statusline reading does not hide it', () => {
  const s = snapHosts({ claude: { statusline: claudeReading(statuslineMeters(88)), command: failedCommand({ attempt_at: NT - 10 }) } });
  const [card] = claudeCardsOf(s);
  assert.equal(card.status, 'ok');
  assert.equal(card.meters[0].percent, 88);
});

test('AC1-A12 a newer command reading that is only identity_unverified is not a failure and does not hide the statusline', () => {
  const s = snapHosts({ claude: { statusline: claudeReading(statuslineMeters(88)), command: failedCommand({ error: 'identity_unverified', attempt_at: NT }) } });
  const cs = claudeCardsOf(s);
  assert.equal(cs.length, 1);
  assert.equal(cs[0].status, 'ok');
  assert.equal(cs[0].meters[0].percent, 88);
  // The same reading with a real error does win, so the check above tests the error kind and not the age.
  const real = snapHosts({ claude: { statusline: claudeReading(statuslineMeters(88)), command: failedCommand({ attempt_at: NT }) } });
  assert.equal(claudeCardsOf(real)[0].status, 'error');
});

test('CX2q-A2 a Codex command whose failed attempt shares its read second does not say the last check failed', () => {
  const equal = snapHosts({ codex: { command: { provider: 'codex', source: 'command', account: { state: 'unknown', fingerprint: FP },
    meters: [{ group: 'codex', label: 'primary', window: 10080, used_percent: 40 }], read_at: NT - 30, attempt_at: NT - 30, error: 'timeout' } } });
  assert.equal(cardsOf(null, equal, NOW).find(c => c.provider === 'codex').asOfText, 'as of under 1 min ago');
  const later = snapHosts({ codex: { command: { provider: 'codex', source: 'command', account: { state: 'unknown', fingerprint: FP },
    meters: [{ group: 'codex', label: 'primary', window: 10080, used_percent: 40 }], read_at: NT - 30, attempt_at: NT - 29, error: 'timeout' } } });
  assert.equal(cardsOf(null, later, NOW).find(c => c.provider === 'codex').asOfText, 'as of under 1 min ago · last check failed');
});

test('CX3-F1 machines that share a Codex fingerprint and hold only failed attempts build no card and do not throw', () => {
  const failed = { provider: 'codex', source: 'command', account: { state: 'unknown', fingerprint: FP }, meters: [], read_at: null, attempt_at: NT, error: 'timeout' };
  const s = snapHosts({ codex: { command: failed } }, { codex: { command: failed } });
  let cs;
  assert.doesNotThrow(() => { cs = cardsOf(null, s, NOW).filter(c => c.provider === 'codex'); });
  assert.deepEqual(cs.map(c => [c.status, c.note]), [['none', 'No Codex reading yet']]);
});

// FP1-5: the shared Refresh cooldown with the chip and two panels mounted on one context. After TM1 the chip
// carries no Refresh control, so the shared state is exercised across the panels and the chip together.
function refreshEl() {
  const listeners = [];
  return { innerHTML: '', querySelectorAll: () => [], addEventListener: (t, fn) => { if (t === 'click') listeners.push(fn); },
    removeEventListener(t, fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    click(act) { const hit = { getAttribute: n => (n === 'data-act' ? act : null) };
      for (const fn of [...listeners]) fn({ target: { closest: sel => (sel === '[data-act]' ? hit : null) } }); } };
}
const refreshDisabled = el => /<button[^>]*data-act="refresh"[^>]*disabled/.test(el.innerHTML);
const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
test('FP1-5 one Refresh click cools every mounted Refresh control, fetches once and re-enables them together', async () => {
  const fetched = [], timeouts = new Map(); let next = 1;
  const ctx = { fetchJSON: async path => { fetched.push(path); return { enabled: true }; }, getState: () => ({}), subscribe: () => () => {},
    setInterval: () => next++, clearInterval() {}, now: () => 1000,
    setTimeout: (fn, ms) => { const id = next++; timeouts.set(id, { fn, ms }); return id; }, clearTimeout: id => timeouts.delete(id),
    model: { cards: () => [], chip: () => 'Accounts', contexts: () => [] } };
  const chip = refreshEl(), a = refreshEl(), b = refreshEl();
  const mounted = [mountAccountsChip(chip, ctx), mountAccountsPanel(a, ctx), mountAccountsPanel(b, ctx)];
  await settle();
  assert.equal(refreshDisabled(a) || refreshDisabled(b), false, 'idle: both panel buttons are live');
  assert.doesNotMatch(chip.innerHTML, /data-act="refresh"/, 'the chip has no Refresh control');
  a.click('refresh');
  await settle();
  assert.equal(fetched.filter(p => p.includes('refresh=1')).length, 1);
  assert.equal(refreshDisabled(a), true, 'the clicked panel is cooling');
  assert.equal(refreshDisabled(b), true, 'the other panel is cooling too');
  b.click('refresh');
  await settle();
  assert.equal(fetched.filter(p => p.includes('refresh=1')).length, 1, 'no second fetch from the other control during the cooldown');
  const [cool] = [...timeouts.values()];
  assert.equal(timeouts.size, 1); assert.equal(cool.ms, 20000);
  cool.fn(); timeouts.clear();
  assert.equal(refreshDisabled(a) || refreshDisabled(b), false, 'both come back together');
  mounted.forEach(m => m.destroy());
});

// PG1-191F2/F4: the stale-tailnet threshold is exactly 60 s, and a measured key expiry of 0 is shown.
test('PG1-191F2 a tailnet reading exactly 60 s old is fresh and 61 s old is stale', () => {
  const at = age => { const s = fixture(); s.network.tailnet.at = NOW / 1000 - age; return s; };
  for (const [age, stale] of [[0, false], [59, false], [60, false], [61, true]]) {
    assert.equal(networkModel(at(age), NOW).stale, stale, `${age} s old`);
    assert.equal(networkHTML(at(age), 'both', NOW).includes('Stale tailnet reading'), stale, `${age} s old: warning text`);
  }
});
test('PG1-191F4 a measured key_expiry_days of 0 reads "0 days" while a missing one reads a dash', () => {
  const rowFor = value => { const s = fixture(); s.network.tailnet.peers[0].key_expiry_days = value;
    return networkHTML(s, 'tailnet', NOW).match(/Key expiry<\/[^>]*>(?:<[^>]*>)*([^<]*)/)?.[1]; };
  assert.equal(rowFor(0), '0 days');
  assert.equal(rowFor(12), '12 days');
  assert.equal(rowFor(null), '—');
});

// PG2-F1 (rest): clicking the already active view button does not remount the view.
test('PG2-F1 clicking the active view button keeps the mounted view and its panel content', () => {
  const p = page('#network'), handle = mount(p.el, ctx);
  handle.render(fixture());
  const panel = p.el.querySelector('[data-machines-panel="network"]');
  const marker = p.doc.createElement('i');
  panel.append(marker);
  const button = p.el.querySelectorAll('[data-machines-view]').find(n => n.dataset.machinesView === 'network');
  fire(button, 'click');
  assert.equal(panel.contains(marker), true, 'the view was not torn down and rebuilt');
  assert.deepEqual(pressed(p), ['network']);
  handle.destroy();
});

// PG2-F2: a conditional node inserted before a canvas must not replace the canvas (its pixels are the painter's).
test('PG2-F2 a node inserted before a canvas leaves the same canvas element, size and pixels', () => {
  const { el } = dom();
  patchHTML(el, '<section><div data-key="a">A</div><canvas></canvas></section>');
  const canvas = el.querySelector('canvas');
  canvas.setAttribute('width', '300'); canvas.setAttribute('height', '150'); canvas.painted = 'pixels';
  patchHTML(el, '<section><p class="late">state-dependent</p><div data-key="a">A</div><canvas></canvas></section>');
  assert.equal(el.querySelector('canvas'), canvas, 'the canvas element is reused');
  assert.equal(canvas.painted, 'pixels');
  assert.deepEqual(['width', 'height'].map(a => canvas.getAttribute(a)), ['300', '150'], 'the painter owns the backing size');
  assert.equal(el.querySelectorAll('canvas').length, 1);
  assert.ok(el.querySelector('.late'), 'the new node is present');
  patchHTML(el, '<section><p class="late">state-dependent</p><div data-key="a">A</div><canvas></canvas></section>');
  assert.equal(el.querySelector('canvas'), canvas, 'a repeat patch keeps it too');
});

// PG2-F2 (hazard): removing or changing a state-dependent node BEFORE a canvas must not replace the canvas.
test('PG2-F2 removing a node before an unkeyed canvas keeps the same canvas, size and pixels', () => {
  const { el } = dom();
  patchHTML(el, '<section><p>x</p><div>A</div><canvas></canvas></section>');
  const canvas = el.querySelector('canvas');
  canvas.setAttribute('width', '300'); canvas.setAttribute('height', '150'); canvas.painted = 'pixels';
  patchHTML(el, '<section><div>A</div><canvas></canvas></section>');
  assert.ok(el.querySelector('canvas') === canvas, 'the canvas element is reused after a preceding node is removed');
  assert.equal(canvas.painted, 'pixels');
  assert.deepEqual(['width', 'height'].map(a => canvas.getAttribute(a)), ['300', '150']);
  assert.equal(el.querySelectorAll('canvas').length, 1);
  patchHTML(el, '<section><b>y</b><i>z</i><div>A</div><canvas></canvas></section>');
  patchHTML(el, '<section><div>A</div><canvas></canvas></section>');
  assert.ok(el.querySelector('canvas') === canvas, 'still the same canvas after the preceding nodes change type and count');
  assert.equal(el.querySelectorAll('canvas').length, 1);
});

// RV-F2-1: the canvas search starts at the current position; an earlier, already-placed canvas is never taken again.
test('RV-F2-1 two unkeyed sibling canvases keep their identity and order when a node before them is removed', () => {
  const { el } = dom();
  patchHTML(el, '<p>x</p><canvas class="base"></canvas><canvas class="fx"></canvas>');
  const [base, fx] = el.querySelectorAll('canvas');
  base.painted = 'base-pixels'; fx.painted = 'fx-pixels';
  patchHTML(el, '<canvas class="base"></canvas><canvas class="fx"></canvas>');
  const after = el.querySelectorAll('canvas');
  assert.equal(after.length, 2, 'both canvases remain');
  assert.ok(after[0] === base, 'first canvas is the same element');
  assert.ok(after[1] === fx, 'second canvas is the same element');
  assert.equal(base.painted, 'base-pixels');
  assert.equal(fx.painted, 'fx-pixels');
  assert.deepEqual(after.map(n => n.getAttribute('class')), ['base', 'fx']);
});

// RV-F2-2: an unkeyed fresh canvas never takes a keyed old canvas.
test('RV-F2-2 an unkeyed canvas appearing before a keyed canvas leaves the keyed one with its key and node', () => {
  const { el } = dom();
  patchHTML(el, '<canvas data-key="k" class="k"></canvas>');
  const keyed = el.querySelector('canvas');
  keyed.painted = 'keyed-pixels';
  patchHTML(el, '<canvas class="plain"></canvas><canvas data-key="k" class="k"></canvas>');
  const after = el.querySelectorAll('canvas');
  assert.equal(after.length, 2, 'both canvases present');
  assert.ok(after[0] !== keyed, 'the unkeyed canvas is a new node');
  assert.ok(after[1] === keyed, 'the keyed canvas keeps its node');
  assert.equal(keyed.getAttribute('data-key'), 'k');
  assert.equal(keyed.painted, 'keyed-pixels');
  assert.equal(after[0].getAttribute('class'), 'plain');
});
