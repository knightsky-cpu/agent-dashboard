// dock.js (the mission graph dock), tree-view.js and ring-view.js: the pure helpers are tested here.
// Canvas drawing and the DOM wiring inside mount() are covered by the headless checks (.tmp/shots.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { esc } from '../../skill/assets/ops/js/fmt.js';
import { dockHeight } from '../../skill/assets/ops/js/tiers.js';
import { buildModel as pipelineModel } from '../../skill/assets/ops/js/pipeline.js';
import { layoutTree } from '../../skill/assets/ops/js/tree-layout.js';
import { allocRing } from '../../skill/assets/ops/js/ring-layout.js';
import {
  agentId, graphModel, selectedId, effState, dockSize, headerCounts, summary, lastEvent, pulseFx, newPulses,
  glyph, SUB, PULSE_LIFE, STILL_LIFE, NO_FLIGHT, mount,
} from '../../skill/assets/ops/js/dock.js';
import { chipHTML, columnTags, treeOpts, KEY_TREE } from '../../skill/assets/ops/js/tree-view.js';
import {
  ringInput, portRanges, arcsHTML, chipsHTML, readoutHTML, tipHTML, nodeLabel, sideFit, isBig, KEY_RING, TALKERS,
  levels, remember,
} from '../../skill/assets/ops/js/ring-view.js';

const read = name => readFileSync(new URL('../fixtures/p4/' + name, import.meta.url), 'utf8');
const json = name => JSON.parse(read(name));
const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
const deps = (() => {
  const begin = '// @pure:status begin', end = '// @pure:status end';
  const block = template.slice(template.indexOf(begin) + begin.length, template.indexOf(end));
  return vm.runInContext(block + '\n;({ liveStatus, liveBasis, badgeParts })', vm.createContext({ LIVE: true }));
})();
const src = name => readFileSync(new URL('../../skill/assets/ops/js/' + name, import.meta.url), 'utf8');
const css = readFileSync(new URL('../../skill/assets/ops/dock.css', import.meta.url), 'utf8');

const NOW = Date.parse('2026-12-06T10:03:12Z');
const events = read('events-basic.jsonl').trim().split('\n').map(l => JSON.parse(l));
const byId = Object.fromEntries(events.map(e => [e.id, e]));
const live = (body = json('live-basic.json')) => reduce(initial(), { type: 'live', body, now: NOW }, deps);
const snap = (s = live()) => reduce(s, { type: 'snapshot', body: json('snapshot-basic.json'), now: NOW }, deps);
// Fixture lines are flat P1 envelopes (plus id, ts_ingest); feed.js sends them as {type: 'event', id, kind, env}.
const ev = (s, e, now = NOW) => reduce(s, { type: 'event', id: e.id, kind: e.kind, env: e, now }, deps);
const full = () => reduce(snap(reduce(live(), { type: 'collector', on: true }, deps)), { type: 'history', body: json('history-basic.json'), now: NOW }, deps);
const ag = (m, name) => m.agents.find(a => a.name === name);

/* ---------------------------------------------------------------- dock.js: the model ---------------------------------------------------------------- */

test('model: every record and every unrecorded proc is one agent; ids match the pipeline cards', () => {
  const m = graphModel(snap());
  assert.equal(m.agents.length, 15);
  assert.deepEqual(m.machines.map(x => x.id), ['alpha', 'bravo', 'charlie', 'delta', 'echo']);
  assert.equal(ag(m, 'builder-1').id, agentId('bravo', 'builder-1'));
  assert.equal(ag(m, 'scratch-lane').id, agentId('bravo', 'scratch-lane', true));
  const p = pipelineModel(snap());
  assert.deepEqual(m.agents.map(a => a.id).sort(), p.ports.map(c => c.id).sort());
});

test('model: port numbers are the pipeline port numbers, so a port reads the same on the bus and the ring', () => {
  const m = graphModel(snap()), p = pipelineModel(snap());
  for (const c of p.ports) assert.equal(m.byId[c.id].pn, c.pn, c.name);
  for (const x of m.machines) {
    const pns = x.ids.map(id => m.byId[id].port);
    assert.deepEqual(pns, pns.slice().sort((a, b) => a - b), x.id + ' ids are in port order');
  }
});

test('model: harness, tiers input and provenance; unrecorded procs are inferred, records reported', () => {
  const m = graphModel(snap());
  assert.equal(ag(m, 'Owner').harness, 'person');
  assert.equal(ag(m, 'lane-1').harness, 'codex');
  assert.equal(ag(m, 'agy-reviewer').harness, 'agy');
  assert.equal(ag(m, 'Coordinator').harness, 'claude');
  const u = ag(m, 'scratch-lane');
  assert.equal(u.inferred, true);
  assert.equal(u.provenance, 'inferred');
  assert.equal(u.kind, 'build');
  assert.equal(ag(m, 'builder-1').provenance, 'reported');
  assert.equal(ag(m, 'builder-1').inferred, false);
  assert.deepEqual(m.tree.edges, [], 'no edges in P1');
  assert.deepEqual(Object.keys(m.tree.agents[0]).sort(), ['harness', 'id', 'kind', 'machine', 'name', 'provenance']);
  assert.deepEqual(m.tree.machines.map(x => x.id), ['alpha', 'bravo', 'charlie', 'delta', 'echo']);
});

test('model: status fill is the machine colour when busy, the status colour otherwise; colours through hex', () => {
  const body = json('live-basic.json');
  body.machines[1].color = 'red;background:url(x)';
  const m = graphModel(live(body));
  assert.equal(ag(m, 'Coordinator').fill, '#00e5ff');
  assert.equal(ag(m, 'reviewer-1').status, 'wait');
  assert.equal(ag(m, 'reviewer-1').fill, '#ff7a2f');
  assert.match(m.machines[1].color, /^#[0-9a-f]{6}$/i);
  assert.equal(ag(m, 'builder-1').fill, m.machines[1].color);
});

test('model: a stale host carries "stale since HH:MM"; host is never read; no machines gives an empty model', () => {
  const m = graphModel(snap());
  const e = m.machines.find(x => x.id === 'echo');
  assert.equal(e.stale, true);
  assert.match(e.staleText, /^stale since \d\d:\d\d$/);
  assert.equal(ag(m, 'builder-3').stale, true);
  assert.equal(m.machines.find(x => x.id === 'alpha').stale, false);
  assert.doesNotMatch(JSON.stringify(m), /example-host/);
  const z = graphModel(live(json('live-empty.json')));
  assert.deepEqual(z.agents, []);
  assert.deepEqual(z.machines, []);
  assert.deepEqual(graphModel(undefined).agents, []);
});

test('model: the tree input lays out with tree-layout, and the ring input allocates with ring-layout', () => {
  const m = graphModel(snap());
  const g = layoutTree(m.tree, 1400, 300, 1, {});
  for (const a of m.agents) assert.ok(g.N[a.id], 'placed: ' + a.name);
  const r = allocRing(ringInput(m));
  assert.equal(Object.keys(r.ang).length, 15);
  assert.deepEqual(r.list.map(x => x.id), ['alpha', 'bravo', 'charlie', 'delta', 'echo']);
});

test('selectedId: the inspector ref maps to an agent id; machines, events and junk to null', () => {
  assert.equal(selectedId({ type: 'agent', machine: 'bravo', name: 'builder-1' }), agentId('bravo', 'builder-1'));
  assert.equal(selectedId({ type: 'unrecorded', machine: 'bravo', name: 'scratch-lane' }), agentId('bravo', 'scratch-lane', true));
  assert.equal(selectedId({ type: 'machine', id: 'bravo' }), null);
  assert.equal(selectedId(null), null);
  assert.equal(selectedId('x'), null);
});

/* ---------------------------------------------------------------- dock.js: state and size ---------------------------------------------------------------- */

test('LP5b F4: the scrolling focused graph never collapses or maximises; ops retains both states', () => {
  assert.equal(effState({ state: 'collapsed' }, false), 'collapsed');
  assert.equal(effState({ state: 'collapsed' }, true), 'expanded');
  assert.equal(effState({ state: 'max' }, true), 'expanded');
  assert.equal(effState({ state: 'max' }, false), 'max');
  assert.equal(effState({ state: 'expanded' }, true), 'expanded');
  assert.equal(effState({ state: 'bogus' }, false), 'expanded');
  assert.equal(effState(null, false), 'expanded');
});

test('LP5b F4: focused Max is hidden and cannot make the header inert or steal focus, including hash state', () => {
  for (const view of ['graph', 'ops']) {
    const doc = { hidden: true };
    const node = () => {
      const children = new Map();
      return { ownerDocument: doc, dataset: {}, hidden: false, inert: false, style: { setProperty() {} },
        innerHTML: '', textContent: '', clientWidth: 0, clientHeight: 0, offsetHeight: 0,
        classList: { add() {}, remove() {}, toggle() {} },
        setAttribute() {}, addEventListener() {}, removeEventListener() {},
        contains(other) { return other === this || [...children.values()].some(n => n.contains(other)); },
        querySelector(s) { if (!children.has(s)) children.set(s, node()); return children.get(s); },
        querySelectorAll: () => [], focus() { doc.activeElement = this; } };
    };
    const el = node(), header = node(), insp = node();
    insp.id = 'insp';
    el.parentElement = { children: [header, el, insp] };
    doc.documentElement = node(); doc.activeElement = header;
    doc.defaultView = { innerWidth: 669, innerHeight: 786, setTimeout: () => 1, clearTimeout() {},
      addEventListener() {}, removeEventListener() {}, getComputedStyle: () => ({ fontSize: '16px' }) };
    const ctx = { view, ui: { state: 'max', mode: 'tree' } }; // also covers an initial #state=max
    const handle = mount(el, ctx);
    handle.render({}, new Set(['ui']));
    assert.equal(el.querySelector('.dk-max').hidden, view === 'graph', view + ' Max visibility');
    assert.equal(header.inert, view === 'ops', view + ' header accessibility');
    assert.equal(doc.activeElement, view === 'graph' ? header : el, view + ' focus');
    ctx.ui = { state: 'expanded', mode: 'tree' };
    handle.render({}, new Set(['ui']));
    assert.equal(header.inert, false);
    handle.destroy();
    assert.equal(header.inert, false);
  }
});

test('dockSize: expanded uses tiers.dockHeight; the body is the total minus header and footer', () => {
  const ui = { mode: 'tree', state: 'expanded', h: { tree: 0, ring: 0 } };
  const o = { ui, fill: false, vw: 1440, vh: 900, rem: 16, headerH: 52, footH: 40, bodyW: 1400 };
  const s = dockSize(o);
  const want = dockHeight({ mode: 'tree', state: 'expanded', h: ui.h, w: 1440, chrome: 0, bodyW: 1400, headerH: 52 }, 900, 16);
  assert.equal(s.total, want.height);
  assert.equal(s.body, want.height - 52 - 40 - 1);
  assert.equal(s.low, want.low);
  assert.equal(s.cap, want.cap);
  assert.equal(s.dockVar, s.total);
  assert.equal(s.state, 'expanded');
});

test('dockSize: a tall header adds its extra chrome; a user height is kept, clamped', () => {
  const ui = { mode: 'ring', state: 'expanded', h: { tree: 0, ring: 5000 } };
  const s = dockSize({ ui, fill: false, vw: 1440, vh: 900, rem: 16, headerH: 120, footH: 40, bodyW: 1400 });
  assert.equal(s.total, s.cap, 'clamped to the cap');
  const t = dockSize({ ui: { ...ui, h: { ring: 0 } }, fill: false, vw: 1440, vh: 900, rem: 16, headerH: 120, footH: 40, bodyW: 1400 });
  const base = dockHeight({ mode: 'ring', state: 'expanded', h: {}, w: 1440, chrome: 0 }, 900, 16).height;
  assert.equal(t.total, Math.min(t.cap, base + (120 + 40 - 92)));
});

test('dockSize: collapsed is the strip; max is the viewport and leaves --dock-h alone; fill is sized by CSS', () => {
  const ui = { mode: 'tree', state: 'collapsed', h: {} };
  const c = dockSize({ ui, fill: false, vw: 382, vh: 562, rem: 16, headerH: 44, footH: 0, bodyW: 360 });
  assert.equal(c.total, 45);
  assert.equal(c.body, 0);
  assert.equal(c.dockVar, 45);
  const m = dockSize({ ui: { ...ui, state: 'max' }, fill: false, vw: 382, vh: 562, rem: 16, headerH: 44, footH: 0, bodyW: 360 });
  assert.equal(m.state, 'max');
  assert.equal(m.total, null);
  assert.equal(m.dockVar, null);
  const f = dockSize({ ui, fill: true, vw: 382, vh: 562, rem: 16, headerH: 44, footH: 0, bodyW: 360 });
  assert.equal(f.state, 'expanded');
  assert.equal(f.total, null);
  assert.equal(f.dockVar, 0);
  const bad = dockSize({ ui: { mode: 'tree', state: 'expanded', h: {} }, fill: false, vw: NaN, vh: undefined, rem: 'x', headerH: null, footH: NaN });
  assert.ok(Number.isFinite(bad.total) && Number.isFinite(bad.body) && bad.body >= 0);
});

/* ---------------------------------------------------------------- dock.js: header text ---------------------------------------------------------------- */

test('headerCounts: busy and waiting only (no held, no in-flight in P1)', () => {
  const c = headerCounts(snap());
  assert.deepEqual(Object.keys(c).sort(), ['busy', 'waiting']);
  assert.equal(c.waiting, graphModel(snap()).agents.filter(a => a.status === 'wait').length);
  assert.ok(c.busy >= 5);
  assert.deepEqual(headerCounts(undefined), { busy: 0, waiting: 0 });
  assert.match(NO_FLIGHT, /n\/a until P2/);
});

test('summary: a sentence for screen readers, naming the view and the state, honest about P2', () => {
  const t = summary('ring', 'max', { busy: 3, waiting: 1 });
  assert.match(t, /^Ring view, maximised: 3 busy, 1 waiting\./);
  assert.match(t, /P2/);
  assert.match(summary('tree', 'collapsed', { busy: 0, waiting: 0 }), /^Tree view, collapsed: 0 busy, 0 waiting\./);
  assert.ok(SUB.tree && SUB.ring);
  assert.doesNotMatch(SUB.ring, /every declared route is a chord/);
});

test('lastEvent: the newest log entry, machine by name, text escaped; empty and collector-off states', () => {
  const s = full();
  const l = lastEvent(s, esc);
  const last = s.log[s.log.length - 1];
  assert.match(l.html, new RegExp('#' + last.id));
  assert.ok(l.text.includes(last.text));
  assert.equal(lastEvent(live(), esc).text, 'No recent events');
  const off = reduce(live(), { type: 'collector', on: false }, deps);
  assert.equal(lastEvent(off, esc).text, 'Event feed not enabled yet: showing 15-second snapshots');
  const evil = { ...s, log: [{ id: 9, ts: 1, host: '<b>', kind: 'x', provenance: 'observed', text: '<img src=x>' }] };
  assert.doesNotMatch(lastEvent(evil, esc).html, /<img|<b>&/);
  assert.match(lastEvent(evil, esc).html, /&lt;img src=x&gt;/);
  const inf = { ...s, log: [{ id: 9, ts: 1, host: 'delta', kind: 'proc.exit', provenance: 'inferred', text: 'agy x exited' }] };
  assert.match(lastEvent(inf, esc).html, /≈/);
});

/* ---------------------------------------------------------------- dock.js: pulses ---------------------------------------------------------------- */

test('pulseFx: an observed pid-joined event pulses its agent; others pulse their machine; progress 0..1', () => {
  let s = full();
  s = ev(s, { ...byId[15], id: 100 }, NOW); // history holds ids 1..45; a live event comes after
  const m = graphModel(s);
  const fx = pulseFx(s, m, NOW + PULSE_LIFE / 2, false);
  assert.ok(fx.length >= 1);
  for (const f of fx) {
    assert.ok(f.k >= 0 && f.k <= 1);
    assert.equal(f.still, false);
    if (f.kind === 'agent') assert.ok(m.byId[f.id]);
    else assert.ok(m.machines.some(x => x.id === f.id));
  }
  assert.deepEqual(pulseFx(s, m, NOW + PULSE_LIFE + 1, false), [], 'gone after its life');
});

test('pulseFx: reduced motion is a still highlight; stale hosts and unknown targets never pulse', () => {
  const s = full();
  const m = graphModel(s);
  const p = at => ({ ...s, pulses: [{ id: 50, kind: 'proc.start', host: 'echo', agent: null, at }, { id: 51, kind: 'proc.start', host: 'alpha', agent: 'Coordinator', at },
    { id: 52, kind: 'proc.start', host: 'zulu', agent: null, at }, { id: 53, kind: 'proc.start', host: 'alpha', agent: 'nobody', at }] });
  const fx = pulseFx(p(NOW), m, NOW + 10, false);
  assert.deepEqual(fx.map(f => [f.kind, f.id]), [['agent', agentId('alpha', 'Coordinator')], ['machine', 'alpha']]);
  const rm = pulseFx(p(NOW), m, NOW + PULSE_LIFE + 10, true);
  assert.ok(rm.length === 2 && rm.every(f => f.still && f.k === 1), 'still, and it lasts STILL_LIFE');
  assert.deepEqual(pulseFx(p(NOW), m, NOW + STILL_LIFE + 10, true), []);
  assert.deepEqual(pulseFx(undefined, m, NOW, false), []);
});

test('newPulses: the live dot blinks only for a new pulse (observed events only), never on backfill or a reset', () => {
  const s = full();
  assert.equal(s.pulses.length, 0, 'history never animates');
  const a = newPulses(s, 0, NOW);
  assert.equal(a.blink, false);
  const s2 = ev(s, { ...byId[15], id: 100 }, NOW);
  const b = newPulses(s2, a.last, NOW + 50);
  assert.equal(b.blink, true);
  assert.equal(b.last, 100);
  assert.equal(newPulses(s2, b.last, NOW + 60).blink, false);
  const inferredOnly = ev(s, { ...byId[32], id: 101 }, NOW);
  assert.equal(newPulses(inferredOnly, a.last, NOW).blink, false, 'an inferred event never blinks the dot');
  assert.equal(newPulses(s2, 0, NOW + 60000).blink, false, 'an old pulse seen late does not blink');
  assert.equal(newPulses({ ...s2, lastId: 3 }, 100, NOW).last, 0, 'ids restart after a reset');
});

test('glyph: harness shapes, colours through hex, inferred dashed orange', () => {
  assert.match(glyph('claude', '#00e5ff'), /<circle /);
  assert.match(glyph('codex', '#00e5ff'), /<polygon /);
  assert.match(glyph('agy', '#00e5ff'), /rotate\(45\)/);
  assert.match(glyph('person', '#00e5ff'), /<rect (?![^>]*rotate)/);
  assert.match(glyph('claude', 'x" onload="y'), /fill="#00e5ff"/);
  assert.match(glyph('claude', '#00e5ff', true), /stroke="#ff7a2f"[^>]*stroke-dasharray/);
});

/* ---------------------------------------------------------------- tree-view.js ---------------------------------------------------------------- */

test('tree chip: a button with glyph, designator and name; inferred dashed with "≈ inferred, not in records"; escaped', () => {
  const m = graphModel(snap());
  const h = chipHTML(ag(m, 'builder-1'), esc);
  assert.match(h, /^<button type="button" class="nd s-busy prov-reported"/);
  assert.match(h, /data-id="bravo\|agent\|builder-1"/);
  assert.match(h, /aria-haspopup="dialog"/);
  assert.match(h, /<span class="dz">BUILDER-1<\/span>/, 'the full name: an 8-character designator would make builder-1 and builder-2 identical');
  assert.match(h, /<span class="nn">busy<\/span>/, 'the second line is the status, not the name again');
  assert.match(chipHTML(ag(m, 'lane-2'), esc), /<span class="nn">≈ in review<\/span>/, 'an inferred status basis keeps its ≈');
  const u = chipHTML(ag(m, 'scratch-lane'), esc);
  assert.match(u, /prov-inferred/);
  assert.match(u, /≈ inferred, not in records/);
  assert.match(u, /aria-label="[^"]*inferred, not in records/);
  const stale = chipHTML(ag(m, 'builder-3'), esc);
  assert.match(stale, /class="nd [^"]*\bstale\b/);
  assert.match(stale, /aria-label="[^"]*stale since/);
  const evil = { ...ag(m, 'builder-1'), name: '<img src=x onerror=1>', machineName: '"><b>' };
  assert.doesNotMatch(chipHTML(evil, esc), /<img|"><b>/);
});

test('tree column tags: full names when they fit, short ones otherwise, in flow order', () => {
  const cols = { x1: 0, x2: 100, x3: 200, x3r: 400, x4: 410, x4r: 500, x5: 510, x5r: 600, x6: 620, x0: 720 };
  const wide = columnTags(cols, 90, 10, t => t.length * 5);
  assert.deepEqual(wide.map(t => t.text), ['COMMAND', 'COORDINATION', 'BUILDERS · CODEX LANES', 'FIRST PASS', 'VERDICT', 'MERGE', 'OWNER APPROVAL']);
  const narrow = columnTags(cols, 20, 2, t => t.length * 5);
  assert.equal(narrow[0].text, 'CMD');
  assert.ok(narrow.every(t => Number.isFinite(t.x)));
});

test('tree options: big in max, touch below a desktop; the key says there are no routes until P2', () => {
  assert.deepEqual(treeOpts(1440, 'expanded'), { big: false, touch: false });
  assert.deepEqual(treeOpts(1440, 'max'), { big: true, touch: false });
  assert.deepEqual(treeOpts(669, 'expanded'), { big: false, touch: true });
  assert.match(KEY_TREE, /P2/);
  assert.match(KEY_TREE, /≈ inferred, not in records/);
});

/* ---------------------------------------------------------------- ring-view.js ---------------------------------------------------------------- */

test('ring: port ranges compress runs; arcs list every machine with busy and waiting counts', () => {
  assert.equal(portRanges([1, 2, 3, 5]), 'ports 01–03, 05');
  assert.equal(portRanges([]), 'no ports');
  assert.equal(portRanges([7]), 'ports 07');
  const m = graphModel(snap());
  const h = arcsHTML(m, esc);
  for (const x of ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']) assert.match(h, new RegExp('<b>' + x + '</b>'));
  assert.match(h, /stale since \d\d:\d\d/);
  assert.match(h, /<u [^>]*class="inf"/, 'the unrecorded proc is dashed orange (.sgr .blk u.inf in dock.css)');
  assert.doesNotMatch(h, /example-host/);
});

test('ring: busy and waiting chips are buttons for the inspector; empty lists say so', () => {
  const m = graphModel(snap());
  const busy = m.agents.filter(a => a.status === 'busy');
  const h = chipsHTML(busy, agentId('alpha', 'Coordinator'), esc);
  assert.equal((h.match(/<button type="button" class="chip/g) || []).length, busy.length);
  assert.match(h, /class="chip on"[^>]*data-go="alpha\|agent\|Coordinator"/);
  assert.equal(chipsHTML([], null, esc, 'Nobody is waiting.'), '<p class="none">Nobody is waiting.</p>');
  const evil = chipsHTML([{ ...busy[0], name: '<script>' }], null, esc);
  assert.doesNotMatch(evil, /<script>/);
});

test('ring: the core readout shows busy and waiting, the event rate or "No recent events", never in flight', () => {
  const h = readoutHTML({ busy: 7, waiting: 2 }, null);
  assert.match(h, /07<\/b><span>busy/);
  assert.match(h, /02<\/b><span>waiting/);
  assert.match(h, /No recent events/);
  assert.doesNotMatch(h, /in flight|on hold/);
  assert.match(readoutHTML({ busy: 0, waiting: 0 }, 3), /3 ev\/min/);
  assert.match(readoutHTML({ busy: 0, waiting: 0 }, null, 'Event feed not enabled yet: showing 15-second snapshots'), /Event feed not enabled yet/);
});

test('ring: tooltip and node label name the port, machine, kind and status; inferred and stale are said', () => {
  const m = graphModel(snap());
  const u = ag(m, 'scratch-lane');
  assert.match(tipHTML(u, esc), /≈ inferred, not in records/);
  assert.match(nodeLabel(u), /^Port \d\d, scratch-lane, .* on Bravo, .*inferred, not in records\. Enter opens the inspector\.$/);
  assert.match(nodeLabel(ag(m, 'builder-3')), /stale since/);
  assert.doesNotMatch(tipHTML({ ...u, name: '<i>' }, esc), /<i>/);
});

test('ring: the side column goes beside the ring when 14rem fits, giving up at most 10% of the square; else it stacks', () => {
  assert.deepEqual(sideFit(1400, 400, 16), { sq: 400, stack: false });
  const d = sideFit(800, 600, 16);
  assert.equal(d.stack, false);
  assert.equal(d.sq, 800 - 224);
  assert.ok(d.sq >= Math.floor(600 * 0.9));
  assert.deepEqual(sideFit(669, 560, 16), { sq: 560, stack: true }, 'more than a 10% give: the column stacks');
  assert.deepEqual(sideFit(382, 500, 16), { sq: 382, stack: true });
  assert.deepEqual(sideFit(0, 0, 16), { sq: 140, stack: true });
});

test('ring: big view only when the stage is large (or maximised and fairly large)', () => {
  assert.equal(isBig('expanded', 400, 400, 1), false);
  assert.equal(isBig('expanded', 700, 620, 1), true);
  assert.equal(isBig('max', 560, 480, 1), true);
  assert.equal(isBig('expanded', 560, 480, 1), false);
});

test('ring: activity levels come only from observed pulses joined to an agent, last minute, 0..6', () => {
  const seen = new Map();
  const st = { lastId: 10, pulses: [{ id: 1, host: 'alpha', agent: 'Coordinator', at: NOW - 1000 }, { id: 2, host: 'alpha', agent: null, at: NOW }] };
  remember(seen, st);
  remember(seen, st);
  const lv = levels(seen, NOW);
  assert.equal(lv[agentId('alpha', 'Coordinator')], 1, 'the same pulse is counted once');
  assert.equal(Object.keys(lv).length, 1);
  assert.deepEqual(levels(seen, NOW + 61000), {});
  for (let i = 3; i < 20; i++) remember(seen, { lastId: 30, pulses: [{ id: i, host: 'alpha', agent: 'Coordinator', at: NOW }] });
  assert.equal(levels(seen, NOW)[agentId('alpha', 'Coordinator')], 6);
});

test('ring: the key and the talkers are honest about P1', () => {
  assert.equal(TALKERS, 'No traffic until P2');
  assert.match(KEY_RING, /≈ inferred, not in records/);
  assert.match(KEY_RING, /P2/);
  assert.doesNotMatch(KEY_RING, /bead|hand-off, message or approval/);
});

/* ---------------------------------------------------------------- source rules ---------------------------------------------------------------- */

test('source rules: no own rAF loop, DPR capped, no remote fonts, no infinite CSS animation', () => {
  for (const f of ['dock.js', 'tree-view.js', 'ring-view.js']) {
    const s = src(f);
    assert.doesNotMatch(s, /requestAnimationFrame\(/, f + ' leaves the frame loop to main.js');
    assert.doesNotMatch(s, /https?:\/\//, f);
  }
  for (const f of ['tree-view.js', 'ring-view.js']) assert.match(src(f), /1\.5/, f + ' caps the DPR');
  assert.doesNotMatch(css, /infinite/);
  assert.doesNotMatch(css, /@import|url\(\s*['"]?https?:/);
  assert.match(css, /prefers-reduced-motion/);
});
