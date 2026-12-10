// PV1: invented metadata only. Canvas records verify behaviour; final look and motion need visual review.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import * as b from '../../skill/assets/ops/js/board.js';
import { PIPELINE_VIEWS, pipelineViewOf, viewLinkHTML } from '../../skill/assets/ops/js/views.js';
import { TRACE_LIFE } from '../../skill/assets/ops/js/store.js';
import { recording, viewState, withTool, NOW, SIZES, crowdState, region } from './pipeline-views-fixture.mjs';
import { dom, fire } from './board-dom.mjs';
const model = (s = viewState(), now = NOW) => b.buildBoard(s, now);
function traceState() {
  const s = viewState(); s.hosts.bravo.stale = false;
  s.machines[1].agents = [{ name: 'reviewer-9', kind: 'verify', status: 'busy', procs: [] }];
  s.hostMap = { wire: 'alpha' };
  s.log = [{ id: 1, kind: 'handoff', host: 'alpha', hostId: 'wire', ts: NOW / 1000, ts_ingest: NOW / 1000,
    provenance: 'observed', handoff: { from_pid: 42, from_tool: 'codex', to: 'bravo', label: 'reviewer-9' } }];
  s.pulses = [{ id: 1, kind: 'handoff', host: 'alpha', at: NOW }];
  return s;
}
test('PV1 Board remains the default beside Spectrum and Circuit falls back; no Circuit module remains', () => {
  assert.deepEqual(PIPELINE_VIEWS, ['board', 'spectrum']);
  assert.equal(pipelineViewOf('#circuit'), 'board');
  const html = viewLinkHTML('pipeline', p => p + '?k=demo', 'circuit');
  assert.deepEqual([...html.matchAll(/>(Board|Spectrum|Circuit|Run Log)</g)].map(x => x[1]), ['Board', 'Spectrum', 'Run Log']);
  assert.match(html, /#board"[^>]*aria-current="page"/);
  assert.equal(existsSync(new URL('../../skill/assets/ops/js/circuit.js', import.meta.url)), false);
});
test('PV1 lines visit exactly occupied stages; idle line is thin, off agents never occupy nodes', () => {
  const m = model(), g = b.layoutBoard(m, 669, 700), a = g.rows[0];
  assert.deepEqual(a.points.map(p => p.stage), ['plan', 'build', 'review']);
  assert.equal(a.busy, true); assert.equal(g.rows[1].busy, false);
  assert.equal(g.rows[0].nodes.find(n => n.stage === 'merge').agents.length, 0);
  assert.equal(g.rows[0].nodes.find(n => n.stage === 'review').waiting, true);
  const s = viewState(); s.machines[0].agents = s.machines[0].agents.filter(a => a.status === 'off');
  const empty = b.layoutBoard(model(s), 669, 700).rows[0];
  assert.deepEqual(empty.points, []); assert.equal(empty.busy, false);
});
test('PV1 pulses move only on busy, fresh lines; reduced motion has a repeatable still frame', () => {
  const s = viewState(); s.hosts.charlie.stale = true;
  const m = model(s), G = b.layoutBoard(m, 669, 700);
  const moving = b.flowEffects(m, G, NOW + 200, false);
  assert.deepEqual(moving.pulses.map(p => p.machine), ['alpha', 'alpha']);
  assert.notDeepEqual(moving.pulses, b.flowEffects(m, G, NOW + 500, false).pulses);
  assert.deepEqual(b.flowEffects(m, G, NOW, true).pulses, []);
  const a = recording(), c = recording();
  b.drawBoard(a.g, m, G, NOW, true); b.drawBoard(c.g, m, G, NOW + 700, true);
  assert.deepEqual(a.calls, c.calls);
  const idle = viewState(); for (const x of idle.machines) for (const a of x.agents) a.status = 'idle';
  assert.deepEqual(b.flowEffects(model(idle), b.layoutBoard(model(idle), 669, 700), NOW, false).pulses, []);
});
test('PV1 hand-off uses observed live trace lifetime and furthest source / receiving stage endpoints', () => {
  const s = traceState(), m = model(s, NOW + 500), G = b.layoutBoard(m, 669, 700);
  assert.equal(m.handoffs.length, 1);
  const h = G.handoffs[0];
  assert.equal(h.from.stage, 'review'); assert.equal(h.from.machine, 'alpha');
  assert.equal(h.to.stage, 'review'); assert.equal(h.to.machine, 'bravo');
  assert.notEqual(h.from.y, h.to.y);
  const f = b.flowEffects(m, G, NOW + 1100, false).handoffs[0]; assert.ok(f.arrival > 0);
  assert.equal(model(s, NOW + TRACE_LIFE).handoffs.length, 0);
  for (const change of [s => { s.log = []; }, s => { s.pulses = []; }, s => { s.log[0].provenance = 'inferred'; },
    s => { s.hostMap = {}; }, s => { s.hosts.bravo.stale = true; }, s => { s.pulses[0].at = NOW + 1; },
    s => { s.log[0].ts = (NOW - 16000) / 1000; }]) {
    const s = traceState(); change(s); assert.equal(model(s).handoffs.length, 0);
  }
  const unknown = traceState(); unknown.log[0].handoff.label = 'unknown';
  const g = b.layoutBoard(model(unknown), 669, 700);
  assert.equal(g.handoffs[0].to.stage, 'merge', 'unknown receiver uses next stage after B furthest occupied node');
  const none = traceState(); none.machines[0].agents = [];
  assert.equal(b.layoutBoard(model(none), 669, 700).handoffs.length, 0, 'no source node is invented');
});
test('PV1 footer counts, row badges, cards and keyboard mirror use the same agents', () => {
  const m = model();
  assert.deepEqual([m.counts.busy, m.counts.agents, m.counts.reviews, m.counts.waiting], [2, 8, 1, 1]);
  const selections = [['machine:alpha', 6], ['node:alpha:build', 2], ['reviews', 1], ['blocked', 1]];
  for (const [key, n] of selections) {
    const card = b.boardCard(m, key); assert.equal(card.agents.length, n, key);
    const html = b.boardCardHTML(card);
    for (const a of card.agents) {
      assert.ok(html.includes(a.name)); assert.ok(html.includes(a.stage === 'you' ? 'approval' : a.stage));
      assert.ok(html.includes(a.harness)); assert.ok(html.includes(a.lane || 'no worktree link'));
      assert.ok(html.includes(b.ageText(a.ageS))); assert.ok(html.includes('data-board-inspect="' + a.key + '"'));
    }
  }
  assert.equal(b.boardCard(m, 'node:alpha:merge').agents.length, 0);
  assert.equal(b.boardCard(m, 'machine:missing'), null);
  const html = b.accessibleHTML(m);
  for (const [key] of selections) assert.ok(html.includes('data-board-key="' + key + '"'));
  for (const a of m.rows.flatMap(r => r.all)) assert.ok(html.includes(a.key));
  assert.doesNotMatch(html, /dry dock|data-board-key="bay:|data-board-key="wait:/i);
  const s = viewState(); s.machines[0].agents[0].name = '<img src=x>'; s.machines[0].agents[0].title = 'PRIVATE TASK';
  assert.match(b.boardCardHTML(b.boardCard(model(s), 'machine:alpha')), /&lt;img src=x&gt;/);
  assert.doesNotMatch(b.boardCardHTML(b.boardCard(model(s), 'machine:alpha')), /<img|PRIVATE TASK|style=/);
});
test('PV1b Reviews counts active reviewers and excludes off reviewers from the footer and card', () => {
  const s = viewState();
  s.machines[0].agents.push(
    { name: 'reviewer-busy', kind: 'verify', status: 'busy', procs: [] },
    { name: 'reviewer-off', kind: 'verify', status: 'off', procs: [] });
  const m = model(s), rec = recording();
  assert.equal(m.counts.reviews, 2);
  assert.deepEqual(b.boardCard(m, 'reviews').agents.map(a => a.name).sort(), ['reviewer-1', 'reviewer-busy']);
  b.drawBoard(rec.g, m, b.layoutBoard(m, 669, 700), NOW, true);
  assert.ok(rec.calls.some(c => c.op === 'text' && c.text === 'Reviews 2'));
  assert.match(b.accessibleHTML(m), />Reviews 2</);
});
test('PV1b Blocked counts waits alone even when an observed tool failure is present', () => {
  const s = withTool(viewState(), { ok: false });
  let m = model(s);
  assert.equal(m.counts.failures, 1); assert.equal(m.counts.waiting, 1);
  assert.deepEqual(b.boardCard(m, 'blocked').agents.map(a => a.name), ['reviewer-1']);
  s.machines[0].agents.find(a => a.name === 'reviewer-1').status = 'idle';
  m = model(s);
  assert.equal(m.counts.failures, 1); assert.equal(m.counts.waiting, 0);
  assert.deepEqual(b.boardCard(m, 'blocked').agents, []);
  const rec = recording(); b.drawBoard(rec.g, m, b.layoutBoard(m, 669, 700), NOW, true);
  assert.ok(rec.calls.some(c => c.op === 'text' && c.text === 'Blocked 0'));
});
test('PV1b agent cards display the observed tool alongside the selected agent metadata', () => {
  const s = viewState(); s.machines[0].agents[0].hooks[0].currentTool = 'Edit';
  const m = model(s), key = 'pod:alpha|agent|builder-1';
  for (const selection of ['machine:alpha', 'node:alpha:build', 'flow', key]) {
    const { el } = dom(); el.innerHTML = b.boardCardHTML(b.boardCard(m, selection));
    const row = el.querySelector('[data-board-inspect="' + key + '"]').closest('li');
    assert.equal(row.querySelector('b').textContent, 'builder-1');
    assert.match(row.querySelector('.pv-agent').textContent, /codex · Edit · busy/);
  }
});
test('PV1b observed hand-offs within the same machine never draw a cross-lane curve', () => {
  const s = traceState();
  assert.equal(model(s).handoffs.length, 1, 'the observed cross-machine control is live');
  s.log[0].handoff.to = 'alpha'; s.log[0].handoff.label = 'reviewer-1';
  const m = model(s);
  assert.deepEqual(m.handoffs, []);
  assert.deepEqual(b.layoutBoard(m, 669, 700).handoffs, []);
});
test('PV1b Blocked footer is red above zero and returns to normal with no waits', () => {
  const s = viewState();
  for (const [status, label, color] of [['wait', 'Blocked 1', '#ff3b5c'], ['idle', 'Blocked 0', '#e8ecff']]) {
    s.machines[0].agents.find(a => a.name === 'reviewer-1').status = status;
    const m = model(s), rec = recording();
    b.drawBoard(rec.g, m, b.layoutBoard(m, 669, 700), NOW, true);
    assert.equal(rec.calls.find(c => c.op === 'text' && c.text === label)?.color, color);
  }
});
for (const [w, h] of SIZES) test(`PV1 frame and targets fit ${w}x${h}, five rows and crowded keyboard overflow`, () => {
  const s = viewState(); s.machines.push(...s.machines.slice(0, 2).map((m, i) => ({ ...m, id: 'extra-' + i })));
  const [W, H] = region(w, h), m = model(s), g = b.layoutBoard(m, W, H);
  assert.equal(g.rows.length, 5); assert.equal(g.moreMachines, 0);
  for (const r of g.rows) {
    assert.equal(r.nodes.length, 4); assert.ok(r.badges.length <= 3);
    assert.ok(r.h >= 44);
  }
  for (const t of g.items) assert.ok(t.x >= 0 && t.y >= 0 && t.x + t.w <= W + .01 && t.y + t.h <= H + .01);
  const { g: c, calls } = recording(); b.drawBoard(c, m, g, NOW, true);
  for (const word of ['PLAN', 'BUILD', 'REVIEW', 'MERGE', 'Flow 3 / 15', 'Reviews 2', 'Blocked 2']) assert.ok(calls.some(c => c.text === word), word);
  assert.doesNotMatch(calls.filter(c => c.op === 'text').map(c => c.text).join(' '), /NEEDS YOU|DRY|branch data not available/);
  const crowd = model(crowdState()), layout = b.layoutBoard(crowd, W, H);
  assert.ok(layout.moreMachines > 0);
  assert.equal((b.accessibleHTML(crowd).match(/data-board-key="pod:/g) || []).length, 2100);
});
function mounted(reduced = false, nodeLists = false) {
  const x = dom({ nodeLists }); x.doc.defaultView.scrollY = 0; let now = NOW, selected = [];
  const invalidations = [];
  x.doc.defaultView.performance = { now: () => now };
  x.el.clientWidth = 669; x.el.clientHeight = 700;
  const handle = b.mount(x.el, { now: () => now, reducedMotion: () => reduced, openInspector: r => selected.push(r), invalidate: reason => invalidations.push(reason) });
  handle.render(viewState());
  return { ...x, handle, selected, invalidations, tick: t => { now += t; } };
}
test('PV1b NodeList results preserve list focus while render updates summary and canvas', () => {
  const x = mounted(false, true), rec = recording();
  try {
    const canvas = x.el.querySelector('canvas'); canvas.getContext = () => rec.g;
    const key = 'pod:alpha|agent|builder-1';
    const list = x.el.querySelector('ol');
    assert.equal(list.querySelectorAll('[data-board-key]').find, undefined);
    x.el.querySelector('[data-board-key="' + key + '"]').focus();
    const next = viewState(); next.machines[0].agents[0].status = 'idle';
    assert.doesNotThrow(() => x.handle.render(next));
    assert.equal(x.doc.activeElement, list.querySelector('[data-board-key="' + key + '"]'));
    assert.equal(x.doc.activeElement.focusOptions.preventScroll, true);
    assert.match(x.el.querySelector('[data-board-summary]').textContent, /8 agents, 1 busy/);
    assert.ok(rec.calls.some(c => c.op === 'text' && c.text === 'Flow 1 / 8'));
    const count = rec.calls.length; x.invalidations.length = 0; x.tick(16);
    assert.doesNotThrow(() => x.handle.render(next), 'unchanged animation frame also restores list focus');
    assert.ok(rec.calls.length > count); assert.deepEqual(x.invalidations, ['pulses']);
  } finally { x.handle.destroy(); }
});
for (const close of ['button', 'Escape']) test('PV1b NodeList card close via ' + close + ' restores focus and invalidates', () => {
  const x = mounted(false, true);
  try {
    const key = 'reviews';
    fire(x.el.querySelector('[data-board-key="' + key + '"]'), 'keydown', { key: 'Enter' });
    const card = x.el.querySelector('.pv-card');
    assert.equal(card.hidden, false); assert.equal(x.el.querySelector('ol').inert, true);
    x.invalidations.length = 0;
    assert.doesNotThrow(() => close === 'button'
      ? fire(x.el.querySelector('[data-board-close]'), 'click')
      : fire(card, 'keydown', { key: 'Escape' }));
    assert.equal(card.hidden, true); assert.equal(x.el.querySelector('ol').inert, false);
    assert.equal(x.doc.activeElement, x.el.querySelector('[data-board-key="' + key + '"]'));
    assert.equal(x.doc.activeElement.focusOptions.preventScroll, true);
    assert.deepEqual(x.invalidations, ['ui']);
  } finally { x.handle.destroy(); }
});
test('PV1b NodeList card refresh restores the focused Inspect agent and keeps it usable', () => {
  const x = mounted(false, true);
  try {
    fire(x.el.querySelector('[data-board-key="machine:alpha"]'), 'keydown', { key: 'Enter' });
    const key = 'pod:alpha|agent|builder-1';
    x.el.querySelector('[data-board-inspect="' + key + '"]').focus();
    const next = viewState(); next.machines[0].agents[0].hooks[0].currentTool = 'Edit';
    assert.doesNotThrow(() => x.handle.render(next));
    const replacement = x.el.querySelector('[data-board-inspect="' + key + '"]');
    assert.equal(x.doc.activeElement, replacement); assert.equal(replacement.focusOptions.preventScroll, true);
    assert.match(x.el.querySelector('[data-board-card]').textContent, /codex · Edit/);
    assert.equal(x.el.querySelector('.pv-card').hidden, false);
    fire(replacement, 'keydown', { key: 'Enter' });
    assert.deepEqual(x.selected, [{ type: 'agent', machine: 'alpha', name: 'builder-1', kbd: true }]);
    assert.equal(x.el.querySelector('.pv-card').hidden, true);
  } finally { x.handle.destroy(); }
});
test('PV1 machine, node, Reviews and Blocked taps open refreshable top-centre cards with inspector links', () => {
  const x = mounted();
  try {
    for (const key of ['machine:alpha', 'node:alpha:build', 'reviews', 'blocked']) {
      const button = x.el.querySelectorAll('[data-board-key]').find(b => b.dataset.boardKey === key);
      fire(button, 'keydown', { key: 'Enter' });
      const card = x.el.querySelector('.pv-card'); assert.equal(card.hidden, false);
      assert.equal(card.getAttribute('role'), 'dialog');
      assert.ok(card.querySelectorAll('[data-board-inspect]').length);
      fire(card.querySelector('[data-board-inspect]'), 'click'); assert.ok(x.selected.at(-1)?.kbd);
      fire(x.el.querySelector('[data-board-close]'), 'click'); assert.equal(card.hidden, true);
      assert.equal(x.doc.activeElement.dataset.boardKey, key);
    }
    fire(x.el.querySelector('[data-board-key="machine:alpha"]'), 'keydown', { key: 'Enter' });
    const s = viewState(); s.machines[0].agents[0].status = 'idle'; x.handle.render(s);
    assert.equal(x.el.querySelector('.pv-card').hidden, false);
    fire(x.el.querySelector('.pv-card'), 'keydown', { key: 'Escape' }); assert.equal(x.el.querySelector('.pv-card').hidden, true);
    const G = x.handle.geometry(), node = G.rows[0].nodes[1], cv = x.el.querySelector('canvas');
    const xy = { clientX: node.x, clientY: node.y, pointerId: 1, detail: 1 };
    fire(cv, 'pointerdown', xy); fire(cv, 'pointermove', { ...xy, clientY: node.y + 30 }); fire(x.doc, 'scroll');
    fire(cv, 'pointerup', xy); fire(cv, 'click', xy); assert.equal(x.el.querySelector('.pv-card').hidden, true);
    x.tick(400); fire(cv, 'pointerdown', xy); fire(cv, 'pointerup', xy); fire(cv, 'click', xy);
    assert.equal(x.el.querySelector('.pv-card').hidden, false);
    assert.match(x.el.querySelector('.pv-card').textContent, /build/);
  } finally { x.handle.destroy(); }
  assert.equal(x.el.children.length, 0); assert.equal(x.doc.captureHandlers.pointerdown.size, 0);
});
test('PV1 sparkline retains last 12 feed readings, never animation frames; focus and canvas dimensions survive', () => {
  const x = mounted();
  try {
    const cv = x.el.querySelector('canvas'), button = x.el.querySelector('[data-board-key="pod:alpha|agent|builder-1"]');
    button.focus(); const s = viewState(); x.handle.render(s);
    const n = x.handle.history().length;
    for (let i = 0; i < 20; i++) { x.tick(16); x.handle.render(s); }
    assert.equal(x.handle.history().length, n);
    for (let i = 0; i < 14; i++) { const s = viewState(); s.machines[0].agents[0].status = i % 2 ? 'busy' : 'idle'; x.handle.render(s); }
    assert.equal(x.handle.history().length, 12); assert.deepEqual(x.handle.history().slice(-2), [1, 2]);
    assert.equal(x.doc.activeElement.dataset.boardKey, button.dataset.boardKey);
    assert.deepEqual([cv.width, cv.height], [669, 700]);
    x.handle.resize(366, 374); assert.deepEqual([cv.width, cv.height], [366, 374]);
  } finally { x.handle.destroy(); }
});
test('PV1 painters use canvas; dynamic markup attributes are declared in data-anim', () => {
  const x = mounted();
  try {
    fire(x.el.querySelector('[data-board-key="reviews"]'), 'keydown', { key: 'Enter' });
    assert.ok(x.el.querySelector('.pv-card').getAttribute('data-anim').split(/\s+/).includes('style'));
    const css = readFileSync(new URL('../../skill/assets/ops/pipeline.css', import.meta.url), 'utf8');
    assert.match(css, /\.pv-card\s*\{[^}]*position:fixed[^}]*top:[^}]*left:50%/);
    assert.match(css, /prefers-reduced-motion:reduce/);
    assert.match(css, /\.pv-card\[hidden\]/);
  } finally { x.handle.destroy(); }
});
test('PV1 a single occupied stage receives travelling pulses from the left edge', () => {
  const s = viewState(); s.hosts.bravo.stale = false;
  const m = model(s), g = b.layoutBoard(m, 366, 374);
  const first = b.flowEffects(m, g, NOW, false).pulses.find(p => p.machine === 'charlie');
  const next = b.flowEffects(m, g, NOW + 500, false).pulses.find(p => p.machine === 'charlie');
  assert.notEqual(first.x, next.x);
});
test('PV1 five rows fit the phone inner frame and badges stay inside each row', () => {
  const s = viewState(); s.machines.push(...s.machines.slice(0, 2).map((m, i) => ({ ...m, id: 'extra-' + i })));
  const m = model(s), G = b.layoutBoard(m, 366, 374), rec = recording();
  assert.equal(G.rows.length, 5); b.drawBoard(rec.g, m, G, NOW, true);
  for (const r of G.rows) {
    const badges = rec.calls.filter(c => c.op === 'roundRect' && c.args[2] === 20 && c.args[1] >= r.y && c.args[1] < r.y + r.h);
    assert.ok(badges.length);
    for (const c of badges) assert.ok(c.args[1] + c.args[3] <= r.y + r.h, 'badge stays in row');
  }
});
