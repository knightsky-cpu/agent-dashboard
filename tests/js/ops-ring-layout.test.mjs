import test from 'node:test';
import assert from 'node:assert/strict';
import { wrapPi, allocRing, nodeAngles, geo, fitRing, chordPts, GAP, MIN_ARC } from '../../skill/assets/ops/js/ring-layout.js';

const TAU = Math.PI * 2;
const close = (a, b, msg, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${msg}: ${a} vs ${b}`);

test('wrapPi: normalises any angle into [-PI, PI)', () => {
  close(wrapPi(0), 0, '0');
  close(wrapPi(TAU + 0.5), 0.5, 'one turn over');
  close(wrapPi(-TAU - 0.5), -0.5, 'one turn under');
  close(wrapPi(Math.PI * 1.5), -Math.PI / 2, '3/4 turn');
  close(wrapPi(Math.PI), -Math.PI, 'PI maps to -PI');
});

const FIVE = [
  { id: 'alpha', ids: ['a1', 'a2', 'a3'] },
  { id: 'bravo', ids: ['b1', 'b2'] },
  { id: 'charlie', ids: [] },
  { id: 'delta', ids: ['d1'] },
  { id: 'echo', ids: ['e1', 'e2', 'e3', 'e4'] },
];

test('allocRing: prototype gap and minimum arc, measured in agent slots', () => {
  assert.equal(GAP, 0.9);
  assert.equal(MIN_ARC, 1.6);
  const r = allocRing(FIVE);
  close(r.unit, TAU / (3 + 2 + 1.6 + 1.6 + 4 + 5 * 0.9), 'unit');
  const span = (s) => (s.a1 - s.a0) / r.unit;
  assert.deepEqual(r.list.map((s) => s.id), ['alpha', 'bravo', 'charlie', 'delta', 'echo']);
  close(span(r.list[0]), 3, 'alpha arc');
  close(span(r.list[2]), 1.6, 'empty machine gets the minimum arc');
  close(span(r.list[3]), 1.6, 'one agent still gets the minimum arc');
  close(span(r.list[4]), 4, 'echo arc');
});

test('allocRing: arcs run clockwise from the top and arcs plus gaps sum to 2PI', () => {
  const r = allocRing(FIVE);
  close(r.list[0].mid, -Math.PI / 2, 'first arc centred at -PI/2');
  let total = 0;
  r.list.forEach((s, i) => {
    assert.ok(s.a1 > s.a0, `${s.id} runs clockwise`);
    close(s.mid, (s.a0 + s.a1) / 2, `${s.id} mid`);
    const next = r.list[(i + 1) % r.list.length];
    const nextA0 = i === r.list.length - 1 ? next.a0 + TAU : next.a0;
    close(nextA0 - s.a1, GAP * r.unit, `gap after ${s.id}`);
    total += s.a1 - s.a0 + GAP * r.unit;
  });
  close(total, TAU, 'sum');
});

test('allocRing: one slot per agent, in input order, inside its machine arc', () => {
  const r = allocRing(FIVE);
  const a = r.list[0];
  close(r.ang.a1, a.a0 + 0.5 * r.unit, 'first slot');
  close(r.ang.a3, a.a0 + 2.5 * r.unit, 'third slot');
  for (const s of r.list) for (const id of s.ids) assert.ok(r.ang[id] > s.a0 && r.ang[id] < s.a1, id);
  assert.deepEqual(Object.keys(r.ang), ['a1', 'a2', 'a3', 'b1', 'b2', 'd1', 'e1', 'e2', 'e3', 'e4']);
});

test('allocRing: deterministic and does not mutate its input', () => {
  const before = JSON.stringify(FIVE);
  assert.deepEqual(allocRing(FIVE), allocRing(FIVE));
  assert.equal(JSON.stringify(FIVE), before);
});

const finiteDeep = (v, path = 'v') => {
  if (typeof v === 'number') assert.ok(Number.isFinite(v), `${path} is ${v}`);
  else if (Array.isArray(v)) v.forEach((x, i) => finiteDeep(x, `${path}[${i}]`));
  else if (v && typeof v === 'object') for (const k of Object.keys(v)) finiteDeep(v[k], `${path}.${k}`);
};

test('allocRing: no machines gives an empty ring with no NaN', () => {
  const r = allocRing([]);
  assert.deepEqual(r.list, []);
  assert.deepEqual(r.ang, Object.create(null));
  finiteDeep(r);
});

test('allocRing: an empty first machine is still centred at the top', () => {
  const r = allocRing([{ id: 'alpha', ids: [] }, { id: 'bravo', ids: ['b1', 'b2'] }]);
  close(r.list[0].mid, -Math.PI / 2, 'empty first arc mid');
  finiteDeep(r);
});

test('allocRing: a lone agent sits at the middle of its minimum arc (top node at -PI/2)', () => {
  const r = allocRing([{ id: 'alpha', ids: ['a1'] }, { id: 'bravo', ids: ['b1', 'b2'] }]);
  close(r.ang.a1, -Math.PI / 2, 'lone agent at the top');
  close(r.ang.a1, r.list[0].mid, 'lone agent at its arc mid');
});

test('nodeAngles: ring order (the roving tab order) with machine and angle per agent', () => {
  const r = allocRing(FIVE);
  const n = nodeAngles(r);
  assert.deepEqual(n.map((x) => x.id), ['a1', 'a2', 'a3', 'b1', 'b2', 'd1', 'e1', 'e2', 'e3', 'e4']);
  assert.deepEqual(n[5], { id: 'd1', machine: 'delta', a: r.ang.d1 });
  for (let i = 1; i < n.length; i++) assert.ok(n[i].a > n[i - 1].a, 'clockwise, strictly increasing');
  assert.deepEqual(nodeAngles(allocRing([])), []);
});

test('geo: radii derived from R, unit and label scale as in the prototype', () => {
  const g = geo(200);
  close(g.ns, 6.8, 'ns'); close(g.Rb, 211.8, 'Rb'); close(g.ti0, 188.2, 'ti0'); close(g.tlen, 20, 'tlen');
  close(g.Rp, 221.3, 'Rp'); close(g.Rn, 219.8, 'Rn small'); close(g.Rc, 162.2, 'Rc');
  close(geo(200, { big: true }).Rn, 242.8, 'Rn big');
  const s = geo(50);
  close(s.ns, 4.2, 'ns floor'); close(s.tlen, 10, 'tlen floor');
  const l = geo(1000);
  close(l.ns, 8, 'ns cap'); close(l.tlen, 24, 'tlen cap');
  const k = geo(200, { u: 2, tf: 1.25 });
  close(k.ns, 8.4, 'ns floor scales with u'); close(k.Rp, 200 + 8.4 + 10 + 9.5 * 2 * 1.25, 'Rp scales with u*tf');
});

test('fitRing: radius fixed point keeps the outer labels inside the square', () => {
  const f = fitRing(600, 600);
  close(f.R, 242.5, 'R');
  close(f.cx, 300, 'cx'); close(f.cy, 300, 'cy');
  close(f.lab1, f.Rp + 12, 'lab1'); close(f.lab2, f.lab1 + 11.5, 'lab2');
  close(f.lab1 + 17, 300 - 6, 'outermost label touches the padding');
  assert.equal(f.Rc, geo(f.R).Rc);
});

test('fitRing: large view measures names with the injected measure and makes room for the longest', () => {
  const seen = [];
  const measure = (t) => { seen.push(t); return t.length * 6; };
  const names = ['01  lane-1', '02  lane-22', '03  lane-333'];
  const f = fitRing(800, 800, { big: true, names, measure });
  assert.deepEqual(seen, names);
  close(f.R, 400 - 6 - (8 + 5 + 31 + 72 + 4), 'R leaves room for 72px of name');
  close(f.Rn + 72 + 4, 400 - 6, 'longest name ends at the padding');
  close(f.lab1, f.Rb + 11, 'lab1 big');
  let calls = 0;
  fitRing(800, 800, { names, measure: () => { calls++; return 10; } });
  assert.equal(calls, 0, 'small view does not measure names');
});

test('fitRing: tiny, empty or bad input stays finite with R floored at 44u', () => {
  close(fitRing(100, 100).R, 44, 'floor');
  close(fitRing(100, 100, { u: 1.5 }).R, 66, 'floor scales with u');
  finiteDeep(fitRing(0, 0));
  finiteDeep(fitRing(800, 800, { big: true, names: [], measure: () => NaN }));
  finiteDeep(fitRing(800, 800, { big: true, names: ['x'] }));
  finiteDeep(fitRing(800, 800, { big: true, names: ['x'], measure: () => 'wide' }));
  assert.deepEqual(fitRing(640, 480, { big: true, names: ['a'], measure: () => 20 }), fitRing(640, 480, { big: true, names: ['a'], measure: () => 20 }));
});

test('chordPts: quadratic chord between two angles on the chord radius, sender first', () => {
  const g = { cx: 100, cy: 50, Rc: 80 };
  const p = chordPts(-Math.PI / 2, 0, g);
  assert.equal(p.length, 45, 'default 44 steps');
  close(p[0][0], 100, 'start x'); close(p[0][1], -30, 'start y');
  close(p[44][0], 180, 'end x'); close(p[44][1], 50, 'end y');
  const k = 0.74 * Math.pow(0.5, 1.25), qx = 100 + Math.cos(-Math.PI / 4) * 80 * k, qy = 50 + Math.sin(-Math.PI / 4) * 80 * k;
  close(p[22][0], 0.25 * 100 + 0.5 * qx + 0.25 * 180, 'mid x'); close(p[22][1], 0.25 * -30 + 0.5 * qy + 0.25 * 50, 'mid y');
  assert.equal(chordPts(0, 1, g, 4).length, 5, 'custom steps');
  const opp = chordPts(0, Math.PI, g, 2);
  close(opp[1][0], 100, 'opposite nodes: control at the centre'); close(opp[1][1], 50, 'opposite y');
});

test('chordPts: bends the short way across the -PI/PI seam', () => {
  const g = { cx: 0, cy: 0, Rc: 100 };
  const m = chordPts(3, -3, g, 2)[1];
  assert.ok(m[0] < -50, `mid stays on the left side: ${m[0]}`);
  finiteDeep(chordPts(1, 1, g));
});

test('allocRing: ang is prototype-safe (a "__proto__" agent id is an own key; absent ids inherit nothing)', () => {
  const r = allocRing([{ id: 'alpha', ids: ['__proto__', 'constructor'] }, { id: 'bravo', ids: ['b1'] }]);
  assert.ok(Object.prototype.hasOwnProperty.call(r.ang, '__proto__'), '__proto__ stored as own key');
  assert.equal(typeof r.ang.__proto__, 'number');
  assert.ok(Number.isFinite(r.ang.__proto__));
  assert.equal(typeof r.ang.constructor, 'number');
  assert.equal(r.ang.toString, undefined, 'no inherited members for absent ids');
  assert.equal(r.ang.hasOwnProperty, undefined);
  assert.equal(Object.getPrototypeOf(r.ang), null);
  assert.deepEqual(Object.keys(r.ang), ['__proto__', 'constructor', 'b1']);
  assert.deepEqual(nodeAngles(r).map((n) => n.id), ['__proto__', 'constructor', 'b1']);
  finiteDeep(nodeAngles(r));
  assert.equal(({}).polluted, undefined, 'Object.prototype untouched');
});

test('allocRing: duplicate agent ids, first occurrence wins (across machines and within one), deterministically', () => {
  const r = allocRing([
    { id: 'alpha', ids: ['x', 'y', 'x'] },
    { id: 'bravo', ids: ['y', 'z'] },
    { id: 'charlie', ids: ['x'] },
  ]);
  assert.deepEqual(r.list.map((g) => g.ids), [['x', 'y'], ['z'], []], 'later duplicates are dropped from their machine');
  close(r.ang.x, r.list[0].a0 + 0.5 * r.unit, 'x keeps its first slot');
  close(r.ang.y, r.list[0].a0 + 1.5 * r.unit, 'y keeps its first slot');
  close(span(r, 2), MIN_ARC, 'machine left empty by duplicates gets the minimum arc');
  close(r.unit, TAU / (2 + MIN_ARC + MIN_ARC + 3 * GAP), 'unit counts each agent once');
  const n = nodeAngles(r);
  assert.deepEqual(n.map((a) => [a.id, a.machine]), [['x', 'alpha'], ['y', 'alpha'], ['z', 'bravo']]);
  assert.equal(new Set(n.map((a) => a.id)).size, n.length, 'node ids unique');
  assert.deepEqual(allocRing([{ id: 'alpha', ids: ['x', 'y', 'x'] }, { id: 'bravo', ids: ['y', 'z'] }, { id: 'charlie', ids: ['x'] }]), r);
});

function span(r, i) { return (r.list[i].a1 - r.list[i].a0) / r.unit; }

test('fitRing: NaN, undefined, negative or infinite sizes and scales stay finite', () => {
  for (const [W, H] of [[NaN, NaN], [undefined, undefined], [NaN, 600], [600, undefined], [-5, -5], [Infinity, 600], ['x', null]]) {
    const f = fitRing(W, H);
    finiteDeep(f);
    close(f.R, 44, `floor for ${W}x${H}`);
  }
  finiteDeep(fitRing(undefined, undefined, { u: NaN, tf: NaN }));
  finiteDeep(fitRing(600, 600, { u: -1, tf: Infinity }));
  close(fitRing(600, 600, { u: NaN, tf: -2 }).R, fitRing(600, 600).R, 'bad scales fall back to 1');
  const f = fitRing(NaN, 600);
  assert.equal(f.W, 0); assert.equal(f.H, 600); assert.equal(f.cx, 0); assert.equal(f.cy, 300);
  finiteDeep(fitRing(800, 800, { big: true, names: [undefined, null, 'ok'], measure: (t) => (t === 'ok' ? 30 : NaN) }));
});
