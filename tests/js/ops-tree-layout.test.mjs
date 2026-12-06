import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBands, layoutTree, route, junctions, designator } from '../../skill/assets/ops/js/tree-layout.js';

const M = id => ({ id, color: '#00e5ff' });
const A = (id, kind, machine, extra) => ({ id, name: id, kind, machine, provenance: 'reported', ...extra });
// Mirrors tests/fixtures/p4/live-basic.json: alpha holds only coord/plan/merge/human, so its band is empty.
const fixture = () => ({
  machines: ['alpha', 'bravo', 'charlie', 'delta', 'echo'].map(M),
  agents: [
    A('coord', 'coord', 'alpha'), A('plan', 'plan', 'alpha'), A('merger', 'merge', 'alpha'), A('owner', 'human', 'alpha'),
    A('b1', 'build', 'bravo'), A('b2', 'build', 'bravo'), A('r1', 'verify', 'bravo'),
    A('lane-1', 'codex', 'charlie'), A('lane-2', 'codex', 'charlie'), A('lane-3', 'codex', 'charlie'),
    A('agy-r', 'agy', 'delta'), A('r2', 'verify', 'delta'),
    A('lane-4', 'codex', 'echo'), A('b3', 'build', 'echo'),
  ],
  edges: [],
});

test('buildBands: tiers come from kind alone', () => {
  const m = fixture();
  m.agents.push(A('coord-2', 'coord', 'bravo'), A('x', 'mystery', 'bravo'), A('y', undefined, 'bravo'));
  const { tier } = buildBands(m);
  assert.deepEqual({ ...tier }, { coord: 1, plan: 2, merger: 6, owner: 0, b1: 3, b2: 3, r1: 5, 'lane-1': 3, 'lane-2': 3, 'lane-3': 3,
    'agy-r': 4, r2: 5, 'lane-4': 3, b3: 3, 'coord-2': 2, x: 3, y: 3 });
});

test('buildBands: T1 is the parentless coordinator; no coordinator means no T1', () => {
  const m = { machines: [M('alpha')], agents: [A('c-sub', 'coord', 'alpha', { parent: 'c-top' }), A('c-top', 'coord', 'alpha')] };
  const b = buildBands(m);
  assert.equal(b.top.id, 'c-top');
  assert.deepEqual({ ...b.tier }, { 'c-sub': 2, 'c-top': 1 });
  const none = buildBands({ machines: [M('alpha')], agents: [A('b1', 'build', 'alpha')] });
  assert.equal(none.top, null);
  assert.equal(none.tier.b1, 3, 'a builder is never promoted to the command column');
});

test('buildBands: one band per machine in model order; empty machine has n 0', () => {
  const m = fixture();
  m.agents.push(A('stray', 'build', 'zulu'));
  const { bands } = buildBands(m);
  const ids = xs => xs.map(a => a.id);
  assert.deepEqual(bands.map(b => b.m.id), ['alpha', 'bravo', 'charlie', 'delta', 'echo']);
  assert.deepEqual(bands.map(b => b.n), [0, 3, 3, 2, 2]);
  assert.deepEqual(ids(bands[1].t3), ['b1', 'b2']);
  assert.deepEqual(ids(bands[1].t5), ['r1']);
  assert.deepEqual(ids(bands[3].t4), ['agy-r']);
  assert.deepEqual(ids(bands[4].t3), ['b3', 'lane-4'], 'builders before Codex lanes, else model order');
  assert.ok(bands.every(b => !b.t3.some(a => a.id === 'stray')), 'an agent on an unknown machine is in no band');
});

test('buildBands: T2 rows without parents: own machine if it has agents, else the first free row with agents', () => {
  const m = fixture();
  m.agents.push(A('coord-d', 'coord', 'delta'), A('plan-2', 'plan', 'alpha'));
  const { t2, t2band } = buildBands(m);
  assert.deepEqual(t2.map(a => a.id), ['plan', 'coord-d', 'plan-2']);
  assert.deepEqual({ ...t2band }, { plan: 1, 'coord-d': 3, 'plan-2': 2 });
});

test('buildBands: T2 rows with parents follow the row holding most children (P2)', () => {
  const m = fixture();
  m.agents.find(a => a.id === 'plan').machine = 'bravo';
  for (const id of ['lane-1', 'lane-2', 'b3']) m.agents.find(a => a.id === id).parent = 'plan';
  assert.equal(buildBands(m).t2band.plan, 2);
});

test('buildBands: no machines gives no rows and no T2 row', () => {
  const b = buildBands({ machines: [], agents: [A('plan', 'plan', 'alpha')], edges: [] });
  assert.deepEqual(b.bands, []);
  assert.deepEqual({ ...b.t2band }, { plan: null });
});

test('buildBands: no edges means no routing channels', () => {
  for (const b of buildBands(fixture()).bands) { assert.deepEqual(b.tops, []); assert.deepEqual(b.bots, []); }
});

test('buildBands: channels from a synthetic edge list (ready for P2)', () => {
  const m = fixture();
  m.edges = [
    { id: 'e1', from: 'plan', to: 'b1', type: 'delegate', provenance: 'reported' },
    { id: 'e2', from: 'coord', to: 'b2', type: 'delegate', provenance: 'reported' },
    { id: 'e3', from: 'coord', to: 'r1', type: 'message', provenance: 'inferred' },
    { id: 'e4', from: 'b1', to: 'r1', type: 'review', provenance: 'observed' },
    { id: 'e5', from: 'b2', to: 'r1', type: 'review', provenance: 'observed' },
    { id: 'e6', from: 'r1', to: 'b1', type: 'delegate', provenance: 'reported' },
  ];
  const bravo = buildBands(m).bands[1];
  assert.deepEqual(bravo.tops, ['coord', 'plan', '≈coord'], 'declared parents by tier, the inferred route last');
  assert.deepEqual(bravo.bots, [5]);
});

test('buildBands: T6 and T0 columns', () => {
  const b = buildBands(fixture());
  assert.deepEqual(b.t6.map(a => a.id), ['merger']);
  assert.deepEqual(b.t0.map(a => a.id), ['owner']);
});

// every number anywhere in the layout must be finite
function finite(v, path = 'g', seen = new Set()) {
  if (typeof v === 'number') { assert.ok(Number.isFinite(v), path + ' = ' + v); return; }
  if (!v || typeof v !== 'object' || seen.has(v)) return;
  seen.add(v);
  for (const [k, x] of Object.entries(v)) finite(x, path + '.' + k, seen);
}

test('layoutTree: no size gives null', () => {
  assert.equal(layoutTree(fixture(), 0, 300, 1), null);
  assert.equal(layoutTree(fixture(), 1440, 0, 1), null);
  assert.equal(layoutTree(fixture(), NaN, 300, 1), null);
});

test('layoutTree: P1 fixture places every agent in its column and row, with no traces', () => {
  const m = fixture(), g = layoutTree(m, 1440, 320, 1);
  finite(g);
  assert.deepEqual(Object.keys(g.N).sort(), m.agents.map(a => a.id).sort());
  const c = g.cols;
  assert.ok(c.x1 < c.x2 && c.x2 < c.x3 && c.x3r <= c.x4 && c.x4r <= c.x5 && c.x5r <= c.x6 && c.x6 < c.x0);
  assert.equal(g.N.coord.l, c.x1);
  assert.equal(g.N.plan.l, c.x2);
  assert.equal(g.N.b1.l, c.x3);
  assert.equal(g.N['agy-r'].l, c.x4);
  assert.equal(g.N.r1.l, c.x5);
  assert.equal(g.N.merger.l, c.x6);
  assert.equal(g.N.owner.l, c.x0);
  for (const b of g.bands) for (const a of [...b.t3, ...b.t4, ...b.t5]) {
    const n = g.N[a.id];
    assert.ok(n.t >= b.y0 && n.b <= b.y1, a.id + ' inside its row');
    assert.equal(n.band, b);
  }
  assert.equal(g.N.plan.cy, g.bands[1].cy, 'plan sits level with the first row that has agents');
  assert.deepEqual(g.E, []);
  assert.deepEqual(g.J, []);
  assert.ok(g.N.r1.r <= 1440 && g.N.owner.r <= 1440, 'fits the width');
});

test('layoutTree: an empty machine gets a thin row', () => {
  const g = layoutTree(fixture(), 1440, 320, 1);
  const h = b => b.y1 - b.y0;
  assert.ok(h(g.bands[0]) < h(g.bands[1]) * 0.5, 'alpha is thin');
  assert.equal(h(g.bands[1]), h(g.bands[2]));
  for (let i = 1; i < g.bands.length; i++) assert.ok(g.bands[i].y0 >= g.bands[i - 1].y1, 'rows do not overlap');
});

test('layoutTree: column width is capped and the gaps take the slack', () => {
  const g = layoutTree(fixture(), 6000, 320, 1);
  assert.equal(g.cw, 160);
  assert.ok(g.gx > 16, 'gaps scaled up');
  assert.equal(layoutTree(fixture(), 6000, 320, 1, { big: true }).cw, 200);
  assert.equal(layoutTree(fixture(), 12000, 640, 2).cw, 320, 'the cap scales with u');
});

test('layoutTree: deterministic and pure', () => {
  const m = fixture(), before = JSON.stringify(m);
  const strip = g => JSON.parse(JSON.stringify(g, (k, v) => (k === 'band' ? v && v.m.id : v)));
  assert.deepEqual(strip(layoutTree(m, 1200, 300, 1)), strip(layoutTree(fixture(), 1200, 300, 1)));
  assert.equal(JSON.stringify(m), before, 'model not mutated');
});

test('layoutTree: no NaN with 0 agents, 0 machines, or both', () => {
  for (const m of [{ machines: [M('alpha'), M('bravo')], agents: [], edges: [] },
    { machines: [], agents: fixture().agents, edges: [] }, { machines: [], agents: [], edges: [] }, {}, null]) {
    const g = layoutTree(m, 900, 240, 1);
    assert.ok(g, 'a layout');
    finite(g);
  }
  const g = layoutTree({ machines: [], agents: fixture().agents }, 900, 240, 1);
  assert.ok(g.N.coord && g.N.plan && g.N.merger && g.N.owner, 'rowless tiers still placed');
  assert.equal(g.N.b1, undefined, 'a T3 agent needs a row');
});

test('layoutTree: T2 agents sharing a row are stacked, not overlapped (coverage)', () => {
  const m = fixture();
  m.machines = [M('bravo')];
  m.agents.push(A('plan-2', 'plan', 'bravo'));
  const g = layoutTree(m, 1440, 400, 1), p = g.N.plan, q = g.N['plan-2'];
  assert.equal(p.l, q.l);
  assert.ok(p.b <= q.t || q.b <= p.t);
});

test('layoutTree: very narrow keeps a minimum chip width and reports the content width (coverage)', () => {
  const g = layoutTree(fixture(), 200, 300, 1);
  finite(g);
  assert.equal(g.cw, 24);
  assert.ok(g.contentW > 200);
});

const E = (id, from, to, type, provenance = 'reported') => ({ id, from, to, type, provenance });
const P2_EDGES = [
  E('d-plan', 'coord', 'plan', 'delegate'), E('d-merge', 'coord', 'merger', 'delegate'), E('d-b1', 'plan', 'b1', 'delegate'),
  E('rv', 'b1', 'r1', 'review', 'observed'), E('mg', 'r1', 'merger', 'merge', 'observed'), E('ap', 'merger', 'owner', 'approve'),
  E('inf', 'coord', 'r1', 'message', 'inferred'), E('back', 'merger', 'coord', 'message'), E('jump', 'agy-r', 'r1', 'review'),
  E('ghost', 'coord', 'nobody', 'delegate'),
];
const orthogonal = pts => pts.slice(1).every((p, i) => p[0] === pts[i][0] || p[1] === pts[i][1]);

test('route: synthetic P2 edges become orthogonal traces from sender to recipient', () => {
  const m = fixture();
  m.edges = P2_EDGES;
  const g = layoutTree(m, 1440, 400, 1), N = g.N;
  assert.deepEqual(g.E.map(x => x.e.id), P2_EDGES.slice(0, -1).map(e => e.id), 'an edge to an unknown agent is dropped');
  assert.equal(g.byId.rv.e.id, 'rv');
  for (const x of g.E) {
    assert.ok(orthogonal(x.pts), x.e.id + ' orthogonal');
    assert.equal(x.P.pts, x.pts);
    assert.ok(x.P.len > 0, x.e.id + ' has length');
  }
  const pts = id => g.byId[id].pts, bravo = g.bands[1];
  assert.deepEqual(pts('d-plan'), [[N.coord.r, N.coord.cy], [g.X1, N.coord.cy], [g.X1, N.plan.cy], [N.plan.l, N.plan.cy]]);
  assert.deepEqual(pts('d-merge')[1], [N.coord.cx, g.railT], 'delegate to T6 runs on the top rail');
  assert.equal(pts('d-b1')[2][1], bravo.ch.plan, 'delegate drops through its row channel');
  assert.equal(pts('rv')[1][1], bravo.rv[5], 'same-row review runs below the chips');
  assert.equal(pts('mg')[1][0], g.XM);
  assert.equal(pts('inf')[1][1], bravo.ch['≈coord'], 'the inferred route has its own channel');
  assert.deepEqual(pts('back').at(-1)[1], N.coord.b, 'back-message lands on the recipient');
  assert.equal(pts('jump')[2][1], g.railJ, 'anything else jumps via the rail');
  assert.equal(route(g, E('x', 'coord', 'nobody', 'delegate')), null);
});

test('junctions: a pad where traces of one type and provenance meet from three or more directions', () => {
  const tr = (id, type, pts, provenance = 'reported') => ({ e: { id, type, provenance }, pts, col: '#8f9cff' });
  const J = junctions([
    tr('a', 'delegate', [[0, 0], [10, 0], [10, 10]]),        // corner at (10,0): W and S
    tr('b', 'delegate', [[0, 0], [10, 0], [20, 0], [20, 5]]), // passes through (10,0): adds E
    tr('c', 'review', [[10, -10], [10, 0], [10, 10]]),         // other type: ignored
    tr('d', 'delegate', [[10, -10], [10, 0], [10, 10]], 'inferred'), // inferred: ignored
  ]);
  assert.equal(J.length, 1);
  const j = J[0];
  assert.deepEqual([j.x, j.y, j.type, j.inf], [10, 0, 'delegate', false]);
  assert.deepEqual([...j.dirs].sort(), ['E', 'S', 'W']);
  assert.deepEqual([...j.edges].sort(), ['a', 'b']);
  assert.deepEqual(junctions([]), []);
});

test('junctions: routed P2 edges produce pads only where a fan-out exists', () => {
  const m = fixture();
  m.edges = [E('d1', 'plan', 'b1', 'delegate'), E('d2', 'plan', 'b2', 'delegate'), E('d3', 'plan', 'r1', 'delegate')];
  const g = layoutTree(m, 1440, 400, 1);
  assert.ok(g.J.length >= 1, 'the plan channel fans out to the row');
  assert.ok(g.J.every(j => j.type === 'delegate' && j.y === g.bands[1].ch.plan));
});

test('designator: generated from the name, else the id; no lookup table', () => {
  assert.equal(designator({ id: 'x1', name: 'builder-1' }), 'BUILDER-');
  assert.equal(designator({ id: 'x2', name: 'lane 4' }), 'LANE-4');
  assert.equal(designator({ id: 'r-2', name: '' }), 'R-2');
  assert.equal(designator({ id: 'coord', name: 'Coordinator' }), 'COORDINA', 'a sample id earns no special designator');
  assert.equal(designator({}), '?');
});

test('layoutTree: chip font sizes are derived from the chip box', () => {
  const g = layoutTree(fixture(), 1440, 320, 1), f = g.fonts;
  finite(f);
  assert.ok(f.gs >= 9 && f.gs <= 15);
  assert.ok(f.dzf >= 8 && f.dzf <= 12.5);
  assert.ok(f.nnf >= 7.5 && f.nnf <= 9);
  assert.equal(typeof f.compact, 'boolean');
  const t = layoutTree(fixture(), 382, 200, 1, { touch: true }).fonts;
  assert.ok(t.dzf >= 11 && t.nnf >= 11, 'the touch tier keeps type legible');
});

test('coverage: a person harness is T0 whatever its kind; a short area stays finite', () => {
  const m = fixture();
  m.agents.push(A('p', 'build', 'bravo', { harness: 'person' }));
  assert.equal(buildBands(m).tier.p, 0);
  const g = layoutTree(m, 951, 150, 1);
  finite(g);
  assert.equal(g.labH, 0, 'a short area drops the column tags');
});

// --- fix round: reviewer findings ---

test('fix: a missing or unknown provenance is inferred (own ≈ channel, inferred route); declared stays declared', () => {
  const m = fixture();
  m.edges = [{ id: 'n', from: 'coord', to: 'b1', type: 'delegate' }, E('g', 'plan', 'b2', 'delegate', 'guess'),
    E('d', 'coord', 'r1', 'delegate', 'declared')];
  assert.deepEqual(buildBands(m).bands[1].tops, ['coord', '≈coord', '≈plan']);
  const g = layoutTree(m, 1440, 400, 1), bravo = g.bands[1], pts = id => g.byId[id].pts;
  assert.equal(pts('n')[1][1], bravo.ch['≈coord'], 'no provenance routes on its own channel');
  assert.equal(pts('g')[1][1], bravo.ch['≈plan'], 'an unknown provenance routes on its own channel');
  assert.equal(pts('d')[2][1], bravo.ch.coord, 'declared routes through the declared channel');
  const tr = (id, provenance, pts) => ({ e: { id, type: 'delegate', provenance }, pts, col: '#8f9cff' });
  const J = junctions([tr('a', 'reported', [[0, 0], [10, 0], [10, 10]]), tr('b', undefined, [[0, 0], [10, 0], [20, 0], [20, 5]])]);
  assert.deepEqual(J, [], 'a missing provenance never joins a declared pad');
});

test('fix: ids named like Object.prototype members stay finite and are placed', () => {
  const m = fixture();
  m.agents.push(A('__proto__', 'merge', 'alpha'), A('toString', 'build', 'bravo'));
  m.edges = ['constructor', 'toString', '__proto__', 'hasOwnProperty'].flatMap(k =>
    [E('f-' + k, k, 'b1', 'delegate'), E('t-' + k, 'coord', k, 'delegate')]);
  const g = layoutTree(m, 1440, 400, 1);
  finite(g);
  assert.ok(Object.hasOwn(g.N, '__proto__') && g.N['__proto__'].l === g.cols.x6, 'a __proto__ agent is placed in T6');
  assert.ok(Object.hasOwn(g.N, 'toString') && g.N.toString.band === g.bands[1] && g.N.toString.r <= g.cols.x3r + 1e-6, 'toString is a bravo builder');
  assert.equal(g.tier['__proto__'], 6);
  assert.equal(Object.hasOwn(g.N, 'constructor'), false);
  assert.deepEqual(g.E.map(x => x.e.id).sort(), ['f-__proto__', 'f-toString', 't-__proto__', 't-toString']);
  assert.equal(route(g, E('x', 'constructor', 'b1', 'delegate')), null);
  assert.equal(g.byId.constructor, undefined, 'edge lookup has no inherited members');
});

test('fix: a person-harness coordinator is never T1; the next parentless coordinator is', () => {
  const m = fixture();
  m.agents.find(a => a.id === 'coord').harness = 'person';
  m.agents.push(A('coord-2', 'coord', 'bravo'));
  const b = buildBands(m);
  assert.equal(b.top.id, 'coord-2');
  assert.equal(b.tier.coord, 0);
  const g = layoutTree(m, 1440, 400, 1);
  assert.equal(g.N.coord.l, g.cols.x0);
  assert.equal(g.N['coord-2'].l, g.cols.x1);
});

test('fix: when every coordinator has a parent, the first one is T1 (documented fallback)', () => {
  const b = buildBands({ machines: [M('alpha')], agents: [A('c1', 'coord', 'alpha', { parent: 'c2' }), A('c2', 'coord', 'alpha', { parent: 'c1' })] });
  assert.equal(b.top.id, 'c1');
  assert.equal(b.tier.c2, 2);
});
