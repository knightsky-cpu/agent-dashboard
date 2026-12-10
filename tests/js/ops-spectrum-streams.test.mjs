// Invented events only. Bloom and the visual feel of motion need the lead's inspection.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as sp from '../../skill/assets/ops/js/spectrum.js';
import { initial, reduce, ACTIVITY_KINDS } from '../../skill/assets/ops/js/store.js';
import { viewState, recording, SIZES, region } from './pipeline-views-fixture.mjs';
import { dom, fire } from './board-dom.mjs';
import { dom as patchDOM } from './ops-fix-dom.mjs';
import { mount as pipeline } from '../../skill/assets/ops/js/pipeline.js';
const NOW = 3602500;
const event = (id, kind, at = 3601, data = {}, wire = 'wire', now = NOW) => ({ type: 'event', id, kind, now,
  env: { kind, host_id: wire, ts: 1, ts_ingest: at, data, provenance: 'observed' } });
const start = () => ({ ...initial(), ...viewState(), hostMap: { wire: 'alpha', other: 'alpha', third: 'charlie', unknown: null } });
function measured() {
  return reduce(start(), { type: 'history', now: NOW, body: { events: [
    { ...event(1, 'heartbeat', 3000).env, id: 1 },
    { ...event(2, 'tool.start', 3596).env, id: 2 },
    { ...event(3, 'tool.end', 3601).env, id: 3 },
  ] } });
}
// SP4c replaces slice counts, carried busy readings, busy points and arrival
// sparks. Their event/wave/plot contracts live in ops-spectrum-sp4c.test.mjs.
function mounted({ reduced = false, patched = false, storage = new Map(), asPipeline = false, state = measured() } = {}) {
  const x = patched ? patchDOM() : dom({ nodeLists: true }), raf = new Map(), timers = new Map();
  let time = NOW, next = 0, view = 'spectrum';
  const win = x.doc.defaultView;
  win.sessionStorage = { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v) };
  win.requestAnimationFrame = fn => { raf.set(++next, fn); return next; }; win.cancelAnimationFrame = id => raf.delete(id);
  win.setTimeout = (fn, ms) => { timers.set(++next, { fn, ms }); return next; }; win.clearTimeout = id => timers.delete(id);
  x.el.clientWidth = 669; x.el.clientHeight = 700;
  const ctx = { now: () => time, reducedMotion: () => reduced, view: 'pipeline', pipelineView: () => view };
  const handle = (asPipeline ? pipeline : sp.mount)(x.el, ctx); handle.render(state);
  return { ...x, handle, ctx, raf, timers, storage, setReduced: v => { reduced = v; }, setTime: t => { time = t; },
    switchView: v => { view = v; handle.render(measured()); }, frame() { const work = [...raf.values()]; raf.clear(); for (const fn of work) fn(time); } };
}
test('SP3 defaults Live, switches to unchanged 60 min and persists the session; keyboard and no flicker', () => {
  const x = mounted({ patched: true });
  try {
    assert.equal(x.handle.model().mode, 'live');
    assert.equal(x.el.querySelector('[data-spectrum-note]').textContent, 'Height: Run Log activity, live · points: agents starting · live 90 s');
    assert.match(x.handle.model().summary, /live 90 s/);
    assert.match(x.handle.model().summary, /Run Log activity, live · points: agents starting/);
    const live = x.el.querySelector('[data-spectrum-mode="live"]'), history = x.el.querySelector('[data-spectrum-mode="60"]');
    assert.equal(live.getAttribute('aria-pressed'), 'true');
    assert.match(live.getAttribute('data-anim'), /aria-pressed/);
    const cv = x.el.querySelector('canvas'); live.focus();
    const writes = [], set = live.setAttribute.bind(live);
    live.setAttribute = (k,v) => { if (k === 'aria-pressed') writes.push(String(v)); set(k,v); };
    const s = measured(); s.machines[0].name = 'Renamed'; x.handle.render(s);
    assert.equal(x.el.querySelector('canvas'), cv); assert.equal(x.el.querySelector('[data-spectrum-mode="live"]'), live);
    assert.ok(writes.every(v => v === 'true'));
    fire(history, 'keydown', { key: 'Enter' });
    assert.equal(x.handle.model().rows[0].minutes.length, 60); assert.equal(history.getAttribute('aria-pressed'), 'true');
    assert.match(x.el.querySelector('[data-spectrum-note]').textContent, /events\/min/);
    assert.equal(x.doc.activeElement, live);
    const y = mounted({ storage: x.storage });
    try { assert.equal(y.handle.model().rows[0].minutes.length, 60); fire(y.el.querySelector('[data-spectrum-mode="live"]'), 'click'); assert.equal(y.handle.model().mode, 'live'); }
    finally { y.handle.destroy(); }
  } finally { x.handle.destroy(); }
});
test('SP3 owns one animation loop only while mounted and visible, resumes current time, and stops on view change', () => {
  const x = mounted();
  try {
    assert.equal(x.raf.size, 1); x.handle.render(measured()); assert.equal(x.raf.size, 1);
    x.setTime(NOW+17); x.frame(); assert.equal(x.raf.size, 1);
    x.doc.hidden = true; fire(x.doc, 'visibilitychange'); assert.equal(x.raf.size, 0); assert.equal(x.timers.size, 0);
    const scene = x.handle.geometry(); x.setTime(NOW+7000); x.handle.render(measured()); assert.equal(x.handle.geometry(), scene);
    x.doc.hidden = false; fire(x.doc, 'visibilitychange'); assert.equal(x.raf.size, 1); assert.equal(x.handle.model().current, 3609);
  } finally { x.handle.destroy(); }
  assert.equal(x.raf.size, 0); assert.equal(x.timers.size, 0);
  const y = mounted({ asPipeline: true });
  try { assert.equal(y.raf.size, 1); y.switchView('board'); assert.equal(y.raf.size, 0); y.switchView('spectrum'); assert.equal(y.raf.size, 1); }
  finally { y.handle.destroy(); }
});
test('SP3 reduced motion schedules one still redraw each second, never RAF or twinkle', () => {
  const x = mounted({ reduced: true });
  try {
    assert.equal(x.raf.size, 0); assert.equal(x.timers.size, 1);
    const first = x.handle.geometry(), timer = [...x.timers.values()][0]; assert.equal(timer.ms, 1000);
    x.setTime(NOW+100); x.handle.render(measured()); assert.equal(x.handle.geometry(), first);
    x.timers.clear(); x.setTime(NOW+1000); timer.fn(); assert.equal(x.timers.size, 1);
    assert.ok(x.handle.geometry().ridges.flatMap(r => r.points).every(p => p.strength === 1));
    x.doc.hidden = true; fire(x.doc, 'visibilitychange'); assert.equal(x.timers.size, 0);
    x.doc.hidden = false; fire(x.doc, 'visibilitychange'); assert.equal(x.timers.size, 1);
    x.setReduced(false); x.handle.render(measured()); assert.equal(x.timers.size, 0); assert.equal(x.raf.size, 1);
  } finally { x.handle.destroy(); }
});
for (const [w,h] of SIZES) test(`SP3 stream keeps mesh and bloom with finite geometry at ${w}x${h}`, () => {
  const m = sp.buildLiveSpectrum(measured(), NOW), [W,H] = region(w,h), scene = sp.layoutSpectrum(m,W,H,NOW,false);
  for (const r of scene.ridges) { assert.equal(r.mesh.length, 7); assert.ok(r.crest.every(p => Number.isFinite(p.x) && Number.isFinite(p.y))); }
  const rec = recording(); sp.drawSpectrum(rec.g,m,scene,NOW,false,null);
  assert.ok(rec.calls.some(c => c.op === 'stroke' && c.width === 9));
});
test('SP3 reduced redraw limit preserves immediate card/list updates and resize; hidden updates survive a quick resume', () => {
  const x = mounted({ reduced: true, patched: true });
  try {
    const before = x.handle.geometry(), cv = x.el.querySelector('canvas');
    const s = measured(); s.machines[0].name = 'Renamed'; x.setTime(NOW+100); x.handle.render(s);
    assert.match(x.el.querySelector('[data-spectrum-key="alpha"]').textContent, /Renamed/);
    assert.equal(x.handle.geometry(), before);
    x.handle.resize(382,430); assert.equal(cv.width,382); assert.equal(x.handle.geometry().width,382);
    fire(x.el.querySelector('[data-spectrum-key="alpha"]'),'click');
    assert.match(x.el.querySelector('.sp-modes').getAttribute('data-anim'), /inert/);
    assert.equal(x.el.querySelector('.sp-modes').inert, true);
    fire(x.el.querySelector('.pv-card'),'keydown',{ key:'Escape' }); assert.equal(x.el.querySelector('.sp-modes').inert,false);
    x.doc.hidden=true; fire(x.doc,'visibilitychange');
    const hidden = measured(); hidden.machines[0].name='After hidden'; x.setTime(NOW+200); x.handle.render(hidden);
    x.doc.hidden=false; fire(x.doc,'visibilitychange');
    assert.match(x.el.querySelector('[data-spectrum-key="alpha"]').textContent,/After hidden/);
  } finally { x.handle.destroy(); }
});
test('SP3 session choice survives remount even when browser storage is unavailable', () => {
  const x = mounted();
  Object.defineProperty(x.doc.defaultView, 'sessionStorage', { get() { throw new Error('unavailable'); } });
  fire(x.el.querySelector('[data-spectrum-mode="60"]'),'click'); x.handle.destroy();
  const h = sp.mount(x.el,x.ctx);
  try { h.render(measured()); assert.equal(h.model().rows[0].minutes.length,60); }
  finally { h.destroy(); }
});
// Catches review M25 through the mounted frame path, with no new state/event.
test('SP3c mounted stream rebuilds on a second boundary before the one-second rebuild interval', () => {
  const x = mounted();
  try {
    x.handle.resize(1440, 900);
    assert.equal(x.handle.model().current, 3602);
    x.setTime(3602999); x.frame();
    const before = x.handle.geometry().ridges[0].crest;
    x.setTime(3603000); x.frame();
    assert.equal(x.handle.model().current, 3603);
    const after = x.handle.geometry().ridges[0].crest;
    assert.ok(Math.max(...before.map((p,i) => Math.abs(p.y-after[i].y))) < 1, 'no backwards crest jump');
    x.setTime(3603100); x.frame();
    assert.equal(x.handle.model().rows[0].events.length, 2);
  } finally { x.handle.destroy(); }
});

// Catches failing to clear the reduced-motion canvas throttle in either selection path.
for (const close of ['Escape', 'button', 'toggle']) test(`SP3c reduced motion repaints solo and ${close} immediately`, () => {
  const s = measured(), x = mounted({ reduced: true, state: s });
  try {
    const canvas = x.el.querySelector('canvas'), rec = recording();
    canvas.getContext = () => rec.g;
    x.setTime(NOW+100);
    const before = x.handle.geometry();
    fire(x.el.querySelector('[data-spectrum-key="alpha"]'), 'click');
    x.handle.render(s);
    assert.ok(x.handle.geometry() !== before, 'solo repaints within the same second');
    assert.ok(rec.calls.some(c => c.op === 'stroke' && c.alpha === .15), 'other ridges dim immediately');
    const soloed = x.handle.geometry(); rec.calls.length = 0;
    if (close === 'Escape') fire(x.el.querySelector('.pv-card'), 'keydown', { key: 'Escape' });
    else fire(x.el.querySelector(close === 'button' ? '[data-spectrum-close]' : '[data-spectrum-key="alpha"]'), 'click');
    x.handle.render(s);
    assert.equal(x.handle.solo(), null);
    assert.ok(x.handle.geometry() !== soloed, 'close repaints within the same second');
    assert.ok(rec.calls.some(c => c.op === 'stroke' && c.alpha === 1));
    assert.ok(!rec.calls.some(c => c.op === 'stroke' && c.alpha === .15));
  } finally { x.handle.destroy(); }
});

// Catches using page time for the live window, scroll or arrival fade.
for (const skew of [-3250, 3250]) test(`SP4c mounted live uses hub time with a ${skew}ms offset and local receipt fade`, () => {
  const received = NOW, ingest = (received+skew)/1000;
  const base = start(); base.hosts.alpha.offset = 0;
  const action = event(1, 'session.start', ingest, {}, 'wire', received); action.env.ts = ingest-1;
  const s = reduce(base, action), x = mounted({ state: s });
  try {
    assert.equal(x.handle.model().current, Math.floor(ingest));
    assert.equal(x.handle.model().rows[0].events.length, 1);
    assert.equal(x.handle.model().events.length, 1);
    assert.equal(x.handle.geometry().ridges[0].points.length, 1);
    assert.equal(x.handle.geometry().ridges[0].points[0].fade, 0);
    assert.deepEqual(x.handle.geometry().ridges,
      sp.layoutSpectrum(x.handle.model(), 669, 700, received+skew, false, received).ridges);
    x.setTime(received+150); x.frame();
    assert.equal(x.handle.geometry().ridges[0].points[0].fade, .5);
    assert.deepEqual(x.handle.geometry().ridges,
      sp.layoutSpectrum(x.handle.model(), 669, 700, received+150+skew, false, received+150).ridges);
    fire(x.el.querySelector('[data-spectrum-mode="60"]'), 'click');
    assert.equal(x.handle.model().current, 3600, '60-minute mode retains the SP2 page clock');
  } finally { x.handle.destroy(); }
});

// Both wires contribute activity once; host.sample creates neither hills nor plots.
test('SP4c sums two wires of activity mapped to one machine without plotting busy samples', () => {
  let s = reduce(start(), event(1, 'session.start', 3601));
  s = reduce(s, event(2, 'subagent.start', 3602, {}, 'other'));
  s = reduce(s, event(3, 'host.sample', 3602, { procs: [{ act:'busy' }] }, 'other'));
  const m = sp.buildLiveSpectrum(s, NOW);
  assert.equal(m.rows[0].events.length, 2);
  assert.equal(sp.layoutSpectrum(m, 669, 700, NOW, false).ridges[0].points.length, 2);
});

// Clock estimation adjusts terrain time, not the local reduced-motion redraw rate.
test('SP3c a changed hub offset preserves the one-second reduced-motion paint limit', () => {
  const s = measured(), x = mounted({ state: s, reduced: true });
  try {
    const before = x.handle.geometry();
    const updated = reduce(s, event(4, 'tool.start', 3605.6, {}, 'wire', NOW+100));
    x.setTime(NOW+100); x.handle.render(updated);
    assert.equal(x.handle.model().current, 3605, 'model follows the updated estimate');
    assert.ok(x.handle.geometry() === before, 'clock correction cannot add an early still redraw');
    x.setTime(NOW+1000); x.handle.render(updated);
    assert.ok(x.handle.geometry() !== before, 'redraw occurs after one local second');
  } finally { x.handle.destroy(); }
});
