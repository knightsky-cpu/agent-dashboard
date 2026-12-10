// Invented machines, events and clocks only. The lead judges the visual feel.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as sp from '../../skill/assets/ops/js/spectrum.js';
import { initial } from '../../skill/assets/ops/js/store.js';
import { recording } from './pipeline-views-fixture.mjs';
import { dom, fire } from './ops-fix-dom.mjs';

const NOW = 3600000;
const state = () => ({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff', agents: [], unrecorded: [] }],
  hosts: { alpha: { sample: { procs: [] } } }, hostMap: { wire: 'alpha' } });
const stale = (s = state(), since = 3600) => ({ ...s, hosts: { alpha: { ...s.hosts.alpha, stale: true, staleSince: since } } });
const scene = (s, now = NOW, reduced = false) => sp.layoutSpectrum(sp.buildLiveSpectrum(s, now), 1440, 900, now, reduced);
const close = (a, b) => assert.ok(Math.abs(a-b) < 1e-9, `${a} != ${b}`);
// A stale but previously quiet line supplies the unchanged projected floor.
const idleHeights = (s, now = NOW, reduced = false) => {
  const flat = scene(stale(state(), now/1000), now, reduced).ridges[0].crest;
  return scene(s, now, reduced).ridges[0].crest.map((p, i) => (flat[i].y-p.y)/((flat[i].baseY-flat[i].y)/.075));
};
function paint(s, now = NOW, reduced = false, history = false) {
  const model = history ? sp.buildSpectrum(s, null, now) : sp.buildLiveSpectrum(s, now);
  const geometry = sp.layoutSpectrum(model, 1440, 900, now, reduced), rec = recording(), gradients = [];
  rec.g.createLinearGradient = (...args) => {
    const gradient = { args, stops: [], addColorStop(at, color) { this.stops.push([at, color]); } };
    gradients.push(gradient); return gradient;
  };
  sp.drawSpectrum(rec.g, model, geometry, now, reduced, null);
  // The existing terrain fill uses a vertical gradient; flow lights the stroke along time.
  const glow = rec.calls.filter(c => c.op === 'stroke' && gradients.includes(c.color) && c.color.args[0] !== c.color.args[2]);
  return { ...rec, glow, model, geometry };
}

test('SP4d connected machines with no calls sway at full opacity without inventing events or plots', () => {
  const s = state(), r = scene(s).ridges[0], heights = idleHeights(s);
  assert.equal(r.opacity, 1); assert.equal(r.points.length, 0);
  assert.ok(r.crest.every(p => p.events === .075));
  assert.ok(heights.some(h => h > .01), 'a connected quiet line must move above its flat floor');
  assert.ok(Math.max(...heights)-Math.min(...heights) > .02, 'the line gently undulates across the full width');
});

test('SP4d2 idle wave has five to seven visible crests across the live window', () => {
  for (const now of [NOW, NOW+125, NOW+999, NOW+1000, NOW+14500]) {
    const heights = idleHeights(state(), now);
    const crests = heights.filter((h, k) => k > 0 && k < heights.length-1
      && h > heights[k-1]+1e-10 && h >= heights[k+1]-1e-10);
    assert.ok(crests.length >= 5 && crests.length <= 7, `expected 5–7 idle crests, got ${crests.length}`);
  }
  assert.equal(sp.LIVE_IDLE_WAVELENGTH, 15);
});

test('SP4d2 idle amplitude is capped at .04 and a single event exceeds it by at least five times', () => {
  assert.equal(sp.LIVE_IDLE_AMPLITUDE, .04);
  const s = state();
  for (const now of [NOW, NOW+1, NOW+1750, NOW+6999, NOW+12000]) {
    const heights = idleHeights(s, now);
    assert.ok(heights.every(h => h >= -1e-10 && h <= sp.LIVE_IDLE_AMPLITUDE+1e-10));
    assert.ok(Math.max(...heights) > .0399, 'sub-second samples resolve the visible gentle crest');
  }
  s.streamActivity.wire = [[3590, 'tool.start', 1]];
  const crest = scene(s).ridges[0].crest.find(p => p.at === 3590);
  close(crest.events, .30625);
  assert.ok(crest.events-.075 >= 5*sp.LIVE_IDLE_AMPLITUDE, 'compare activity rise above the same quiet floor');
});

test('SP4d idle flow is deterministic, travels from TIME to the far edge, and never jumps at a second boundary', () => {
  const s = state(), a = idleHeights(s), b = idleHeights(s, NOW+1000);
  assert.deepEqual(scene(s), scene(s)); assert.notDeepEqual(a, b);
  const p = scene(s, NOW+999).ridges[0].crest, q = scene(s, NOW+1000).ridges[0].crest;
  assert.ok(Math.max(...p.map((v, i) => Math.abs(v.y-q[i].y))) < .01);
});

test('SP4d2 idle wave shifts toward the far edge by exactly the event stream distance', () => {
  const s = state(); s.streamActivity.wire = [[3585, 'session.start', 1]];
  const before = scene(s, NOW+3000).ridges[0];
  const heights = idleHeights(state(), NOW+3000);
  // At 3603 s the window starts at 3513 s, so the crest and event at 3585 s
  // share vertex 288. Each second of stream travel moves four vertices left.
  const start = 288;
  assert.ok(heights[start] > heights[start-1] && heights[start] > heights[start+1]);
  close(before.points[0].x, before.crest[start].x);
  for (const [elapsed, shift] of [[250, 1], [1000, 4], [1750, 7], [15000, 60]]) {
    const after = scene(s, NOW+3000+elapsed).ridges[0];
    const moved = idleHeights(state(), NOW+3000+elapsed);
    for (let k = 0; k < moved.length-shift; k++) close(moved[k], heights[k+shift]);
    assert.ok(moved[start-shift] > moved[start-shift-1] && moved[start-shift] > moved[start-shift+1]);
    close(after.points[0].x, after.crest[start-shift].x);
    const distance = before.crest[start].x-after.crest[start-shift].x;
    assert.ok(distance > 0, 'the idle crest travels left from TIME');
    close(distance, before.points[0].x-after.points[0].x);
  }
});

test('SP4d activity crests and start plots ride on the same idle wave without changing measured heights', () => {
  const s = state(); s.streamActivity.wire = [[3590, 'session.start', 1]];
  const live = scene(s).ridges[0], flat = scene(stale(s)).ridges[0], quiet = scene(state()).ridges[0];
  const baseline = scene(stale()).ridges[0];
  for (let k = 0; k < live.crest.length; k++) {
    close(live.crest[k].events, flat.crest[k].events);
    close(flat.crest[k].y-live.crest[k].y, baseline.crest[k].y-quiet.crest[k].y);
  }
  assert.ok(live.points[0].y < flat.points[0].y);
  const vertex = live.crest.find(p => p.at === live.points[0].at);
  close(live.points[0].y, vertex.y); close(live.points[0].events, vertex.events);
});

test('SP4d disconnected channels stay dim, have no idle motion, and keep the exact stale activity cutoff', () => {
  const s = state(); s.streamActivity.wire = [[3590, 'session.start', 1], [3598, 'subagent.start', 2]];
  const off = stale(s, 3595), a = scene(off).ridges[0];
  assert.equal(a.opacity, .3); assert.deepEqual(a.points.map(p => p.id), [1]);
  assert.ok(a.crest.filter(p => p.at > 3595).every(p => p.events === null && p.y === p.baseY));
  assert.ok(idleHeights(stale()).every(h => Math.abs(h) < 1e-10));
  assert.equal(paint(off).glow.length, 0);
  const missing = scene(stale(s, null)).ridges[0];
  assert.ok(missing.crest.every(p => p.events === null && p.y === p.baseY));
  // Historical samples retain their positions as the stream window moves.
  const b = scene(off, NOW+1000).ridges[0];
  for (let k = 4; k < a.crest.length; k++) close(a.crest[k].events, b.crest[k-4].events);
});

test('SP4d soft glow follows the idle line, stays faint, and travels even without calls', () => {
  const a = paint(state()), b = paint(state(), NOW+1000);
  assert.ok(a.glow.length > 0, 'connected quiet lines need a soft travelling stroke glow');
  assert.notDeepEqual(a.glow.map(c => c.color.stops), b.glow.map(c => c.color.stops));
  for (const c of a.glow) {
    assert.equal(c.alpha, 1);
    assert.deepEqual(c.path.filter(p => ['moveTo', 'lineTo'].includes(p.op)).map(p => p.args),
      a.geometry.ridges[0].crest.map(p => [p.x, p.y]));
    const alphas = c.color.stops.map(([, color]) => Number(/,([^,]+)\)$/.exec(color)[1]));
    assert.ok(alphas.every(alpha => alpha >= 0 && alpha <= .2));
    assert.ok(Math.max(...alphas) > .05 && Math.min(...alphas) < .01);
  }
});

test('SP4d reduced motion freezes idle shape and glow while real activity still moves with hub time', () => {
  const s = state(), a = scene(s, NOW, true).ridges[0], b = scene(s, NOW+2000, true).ridges[0];
  assert.ok(idleHeights(s, NOW, true).some(h => h > .01), 'reduced motion retains the still idle wave');
  assert.deepEqual(a.crest.map(p => p.y), b.crest.map(p => p.y));
  const first = paint(s, NOW, true), later = paint(s, NOW+2000, true);
  const glowData = rec => rec.glow.map(c => ({ path: c.path, args: c.color.args, stops: c.color.stops }));
  assert.ok(first.glow.length > 0); assert.deepEqual(glowData(first), glowData(later));
  s.streamActivity.wire = [[3590, 'session.start', 1]];
  const p = scene(s, NOW, true).ridges[0].points[0], q = scene(s, NOW+2000, true).ridges[0].points[0];
  assert.ok(q.x < p.x); close(p.events, q.events); assert.equal(q.strength, 1);
});

test('SP4d sixty-minute stale marking and painting remain unchanged with no live glow', () => {
  const s = stale(); s.activitySince = { wire: 3400 };
  const { model, geometry, glow } = paint(s, NOW, true, true);
  assert.equal(model.rows[0].stale, true); assert.match(model.rows[0].staleText, /no data since/);
  assert.equal(geometry.ridges[0].opacity, .3); assert.equal(glow.length, 0);
  assert.equal(model.rows[0].minutes.at(-1).events, null);
});

test('SP4d mounted idle frames preserve painter attributes and canvas identity through real patches', () => {
  const x = dom(), raf = new Map(); let next = 0, now = NOW;
  x.doc.defaultView.requestAnimationFrame = fn => { raf.set(++next, fn); return next; };
  x.doc.defaultView.cancelAnimationFrame = id => raf.delete(id);
  x.el.clientWidth = 669; x.el.clientHeight = 700;
  const h = sp.mount(x.el, { now: () => now, reducedMotion: () => false });
  try {
    h.render(state());
    const canvas = x.el.querySelector('canvas'), button = x.el.querySelector('[data-spectrum-key="alpha"]');
    const before = h.geometry().ridges[0].crest;
    fire(button, 'keydown', { key: 'Enter' });
    const writes = [], set = button.setAttribute.bind(button);
    button.setAttribute = (key, value) => { if (['style', 'aria-pressed'].includes(key)) writes.push([key, String(value)]); set(key, value); };
    now += 1000; const s = state(); s.machines[0].name = 'Renamed'; h.render(s);
    assert.notDeepEqual(before.map(p => p.y), h.geometry().ridges[0].crest.map(p => p.y));
    assert.equal(x.el.querySelector('canvas'), canvas); assert.deepEqual([canvas.width, canvas.height], [669, 700]);
    assert.match(canvas.getAttribute('data-anim'), /width height style/);
    assert.equal(x.el.querySelector('[data-spectrum-key="alpha"]'), button);
    assert.match(button.getAttribute('data-anim'), /aria-pressed style/);
    assert.ok(writes.filter(([key]) => key === 'aria-pressed').every(([, value]) => value === 'true'));
    assert.ok(writes.filter(([key]) => key === 'style').every(([, value]) => value !== ''));
    x.doc.hidden = true; fire(x.doc, 'visibilitychange'); assert.equal(raf.size, 0);
  } finally { h.destroy(); }
  assert.equal(raf.size, 0);
});
