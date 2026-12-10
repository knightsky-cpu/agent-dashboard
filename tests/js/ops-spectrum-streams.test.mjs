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
test('SP3b bins by ingest time in 90 one-second slices, counts only SP1 kinds, deduplicates beyond log truncation', () => {
  let s = start(), id = 0;
  for (const kind of ACTIVITY_KINDS) s = reduce(s, event(++id, kind, 3599.99));
  for (const kind of ['host.sample', 'heartbeat', 'proc.start', 'token.usage', 'gap', 'collector.reset', 'other']) s = reduce(s, event(++id, kind));
  for (let n = 0; n < 450; n++) s = reduce(s, event(++id, 'tool.start'));
  assert.equal(reduce(s, event(id, 'tool.start')), s);
  const m = sp.buildLiveSpectrum(s, NOW), a = m.rows[0];
  assert.equal(m.mode, 'live'); assert.equal(m.current, 3602); assert.equal(m.maxEvents, 450);
  assert.equal(a.slices.length, 90); assert.equal(a.slices[0].bucket, 3513);
  assert.deepEqual(a.slices.at(-4), { bucket: 3599, events: 15, busy: null });
  assert.deepEqual(a.slices.at(-2), { bucket: 3601, events: 450, busy: null });
  assert.equal(a.slices.at(-1).events, 0);
  assert.equal(a.slices.at(-5).events, null, 'unwatched slices stay gaps');
  assert.ok(s.log.length <= 400); assert.deepEqual(s.streamActivity.wire, [[3599, 15], [3601, 450]]);
  const next = reduce(s, event(++id, 'tool.end', 3605));
  assert.deepEqual(next.streamActivity.wire.at(-1), [3605, 1]);
});
test('SP3b latest busy counts use only valid procs, combine mapped wires, and never borrow the latest snapshot', () => {
  let s = start(), id = 0;
  for (const procs of [null, undefined, {}, [{ act: 'busy' }, { act: 'busy' }], [], [{ act: 'idle' }]]) {
    s = reduce(s, event(++id, 'host.sample', 3601, { procs }));
  }
  s = reduce(s, event(++id, 'host.sample', 3602, { procs: [{ act: 'busy' }] }, 'other'));
  s = reduce(s, event(++id, 'tool.start', 3602, {}, 'other'));
  s = reduce(s, event(++id, 'tool.start', 3602, {}, 'unknown'));
  const m = sp.buildLiveSpectrum(s, NOW);
  assert.deepEqual(m.rows[0].slices.at(-1), { bucket: 3602, events: 1, busy: 1 });
  assert.equal(m.rows[2].slices.at(-1).busy, null);
  assert.deepEqual(s.streamBusy.wire, [[3601, 0, 3601]]);
  const moved = { ...s, hostMap: { ...s.hostMap, wire: 'charlie' } };
  assert.equal(sp.buildLiveSpectrum(moved, NOW).rows[2].slices.at(-1).busy, 0);
});
test('SP3 observed quiet slices have floor, unwatched slices and stale live edge stay gaps; reset and expiry are bounded', () => {
  let s = measured();
  const a = sp.buildLiveSpectrum(s, NOW).rows[0];
  assert.equal(a.slices[0].events, 0); assert.equal(a.slices.at(-1).busy, null);
  assert.equal(sp.buildLiveSpectrum(start(), NOW).rows[0].slices.at(-1).events, null);
  s.hosts.alpha.stale = true; s.hosts.alpha.staleSince = 3600;
  const stale = sp.buildLiveSpectrum(s, NOW).rows[0];
  assert.equal(stale.opacity, .3); assert.match(stale.staleText, /no data since/);
  assert.equal(stale.slices.at(-1).events, null);
  const reset = reduce(s, { type: 'reset', now: NOW });
  assert.deepEqual(reset.streamActivity, {}); assert.deepEqual(reset.streamBusy, {}); assert.deepEqual(reset.streamSparks, []);
  const expired = reduce(s, { type: 'error', what: 'history', now: NOW + 91000 });
  assert.deepEqual(expired.streamActivity, {});
  for (let n = 0; n < 110; n++) s = reduce(s, event(10+n, 'host.sample', 3600+n, { procs: [] }, 'wire', (3600+n)*1000));
  assert.ok(s.streamBusy.wire.length <= 109);
  const phone = reduce(s, { type: 'live', now: NOW, body: { machines: [{ id: 'alpha', presence: {} }] } });
  assert.deepEqual(phone.streamBusy, {}); assert.deepEqual(phone.streamActivity, {});
});
test('SP4B shared scale has an eight-event floor and no synthetic peak or gap motion', () => {
  assert.equal(sp.liveRidgeHeight(1, 1), .190625, 'one event stays a small tick in a quiet window');
  assert.equal(sp.liveRidgeHeight(null, 20), null);
  assert.equal(sp.liveRidgeHeight(0, 20), .075);
  assert.ok(sp.liveRidgeHeight(1, 20) > sp.liveRidgeHeight(0, 20));
  assert.ok(sp.liveRidgeHeight(2, 20) > sp.liveRidgeHeight(1, 20));
  assert.equal(sp.buildLiveSpectrum(measured(), NOW).maxEvents, 8);
  const m = sp.buildLiveSpectrum(measured(), NOW); m.maxEvents = 20;
  for (const [i, row] of m.rows.entries()) row.slices = row.slices.map(v => ({ ...v, events: i === 0 ? 20 : i === 1 ? 1 : null, busy: i === 0 ? 20 : null }));
  const scene = sp.layoutSpectrum(m, 669, 700, NOW, false);
  const tall = scene.ridges[0].crest[90], low = scene.ridges[1].crest[90];
  assert.ok(tall.baseY-tall.y > low.baseY-low.y);
  assert.ok(low.baseY-low.y < 40); assert.equal(scene.ridges[0].points.length, 90*8);
  for (const t of [NOW, NOW+100, NOW+2000]) assert.ok(sp.layoutSpectrum(m, 669, 700, t, false).ridges[2].crest.every(p => p.events === null && p.y === p.baseY));
});
test('SP3 scroll offset is fractional, glides left without a boundary jump, and freezes for reduced motion', () => {
  const m = sp.buildLiveSpectrum(measured(), NOW);
  assert.equal(sp.streamOffset(3600000, false), 0);
  assert.equal(sp.streamOffset(3601250, false), .25);
  assert.equal(sp.streamOffset(3602500, false), .5);
  assert.equal(sp.streamOffset(3602999, false), .999);
  assert.equal(sp.streamOffset(3603000, false), 0); assert.equal(sp.streamOffset(NOW, true), 0);
  const a = sp.layoutSpectrum(m, 1440, 900, NOW, false), b = sp.layoutSpectrum(m, 1440, 900, NOW+1, false);
  const point = a.ridges[0].crest.findIndex(p => p.events > .075);
  assert.notDeepEqual(a.ridges[0].crest, b.ridges[0].crest);
  assert.deepEqual(sp.layoutSpectrum(m, 669, 700, NOW, true), sp.layoutSpectrum(m, 669, 700, NOW+500, true));
  // Compare the same measured hill across the slice rollover.
  const before = sp.layoutSpectrum(sp.buildLiveSpectrum(measured(), 3604999), 1440, 900, 3604999, false);
  const after = sp.layoutSpectrum(sp.buildLiveSpectrum(measured(), 3605000), 1440, 900, 3605000, false);
  assert.ok(Math.max(...before.ridges[0].crest.map((p,i) => Math.abs(p.y-after.ridges[0].crest[i].y))) < 1);
  assert.ok(point >= 0);
});
test('SP3 live action sparks only, capped at 24, expire at 1.2s, map to machine and rise in its colour', () => {
  let s = start();
  s = reduce(s, { type: 'history', now: NOW, body: { events: [{ ...event(1, 'tool.start').env, id: 1 }] } });
  assert.deepEqual(s.streamSparks, []);
  for (let id = 2; id < 32; id++) s = reduce(s, event(id, 'tool.start'));
  assert.equal(s.streamSparks.length, 24);
  s = reduce(s, event(32, 'heartbeat')); assert.equal(s.streamSparks.length, 24);
  const m = sp.buildLiveSpectrum(s, NOW);
  const a = sp.layoutSpectrum(m, 669, 700, NOW, false), b = sp.layoutSpectrum(m, 669, 700, NOW+600, false);
  assert.equal(a.sparks.length, 24); assert.ok(b.sparks[0].y < a.sparks[0].y);
  assert.equal(a.sparks[0].color, m.rows[0].color);
  assert.equal(sp.layoutSpectrum(m, 669, 700, NOW+1200, false).sparks.length, 0);
  assert.equal(sp.layoutSpectrum(m, 669, 700, NOW, true).sparks.length, 0);
  const rec = recording(); sp.drawSpectrum(rec.g, m, b, NOW+600, false, null);
  assert.ok(rec.calls.some(c => c.op === 'arc' && Math.abs(c.path.at(-1).args[0] - b.sparks[0].x) < .001));
  const later = reduce(s, { type: 'error', what: 'live', now: NOW+1200 });
  const expired = sp.buildLiveSpectrum(later,NOW+1200);
  assert.equal(sp.layoutSpectrum(expired,669,700,NOW+1200,false).sparks.length,0);
});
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
    assert.equal(x.el.querySelector('[data-spectrum-note]').textContent, 'Height: events/s · glow: busy agents · live 90 s');
    assert.match(x.handle.model().summary, /live 90 s/);
    assert.match(x.handle.model().summary, /events\/s/);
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
test('SP3 reduced motion schedules one still redraw each second, never RAF, scroll or sparks', () => {
  const x = mounted({ reduced: true });
  try {
    assert.equal(x.raf.size, 0); assert.equal(x.timers.size, 1);
    const first = x.handle.geometry(), timer = [...x.timers.values()][0]; assert.equal(timer.ms, 1000);
    x.setTime(NOW+100); x.handle.render(measured()); assert.equal(x.handle.geometry(), first);
    x.timers.clear(); x.setTime(NOW+1000); timer.fn(); assert.equal(x.timers.size, 1);
    assert.equal(x.handle.geometry().sparks.length, 0);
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
test('SP3 the same busy point glides left by a subpixel and keeps its twinkle phase through rollover', () => {
  const s = reduce(measured(), event(4,'host.sample',3596,{ procs:[{ act:'busy' }] }));
  const scene = t => sp.layoutSpectrum(sp.buildLiveSpectrum(s,t),1440,900,t,false);
  const a = scene(3602000).ridges[0].points[0], b = scene(3602001).ridges[0].points[0];
  assert.ok(b.x < a.x && a.x-b.x < 1);
  const before = scene(3604999).ridges[0].points[0], after = scene(3605000).ridges[0].points[0];
  assert.equal(after.phase,before.phase); assert.ok(Math.abs(before.x-after.x)<1);
});

test('SP4B busy carry uses the latest valid ingest sample for twenty seconds before each slice end, then expires', () => {
  let s = start();
  // Same-second arrivals deliberately disagree with ingestion order and source time.
  s = reduce(s, event(1, 'host.sample', 3598.2, { procs: [{ act: 'busy' }] }));
  s = reduce(s, event(2, 'host.sample', 3598.8, { procs: [{ act: 'busy' }, { act: 'busy' }] }));
  s = reduce(s, event(3, 'host.sample', 3598.4, { procs: [] }));
  s = reduce(s, event(4, 'host.sample', 3599.2, { procs: null }));
  assert.equal(sp.buildLiveSpectrum(s, NOW).rows[0].slices.at(-1).busy, 2, 'carry the latest valid sample into a later slice');
  const slices = sp.buildLiveSpectrum(s, 3620000).rows[0].slices;
  const busy = t => slices.find(v => v.bucket === t).busy;
  assert.equal(busy(3597), null, 'a future reading cannot fill an older slice');
  for (let t = 3598; t <= 3617; t++) assert.equal(busy(t), 2, 'valid reading carries by ingest time');
  assert.equal(busy(3618), null, 'sample older than twenty seconds at slice end expires');
  s = reduce(s, event(5, 'host.sample', 3600.5, { procs: [] }));
  assert.equal(sp.buildLiveSpectrum(s, NOW).rows[0].slices.at(-1).busy, 0, 'a valid empty sample replaces the busy count');
  const boundary = reduce(start(), { type: 'history', now: NOW, body: { events: [
    { ...event(1, 'host.sample', 3494, { procs: [{ act: 'busy' }] }).env, id: 1 },
  ] } });
  const first = sp.buildLiveSpectrum(boundary, NOW).rows[0].slices;
  assert.equal(first[0].bucket, 3513);
  assert.equal(first[0].busy, 1, 'retain a valid sample twenty seconds before the oldest slice end');
  assert.equal(first[1].busy, null, 'exact twenty-second boundary expires in the next slice');
  const expired = reduce(boundary, { type: 'error', what: 'history', now: NOW + 1000 });
  assert.deepEqual(expired.streamBusy, {}, 'quiet reductions release expired carry data');
});

test('SP3b one-second action history is bounded to the 90-second live window', () => {
  let s = start();
  for (let n = 0; n < 100; n++) s = reduce(s, event(n+1, 'tool.start', 3503+n));
  assert.equal(s.streamActivity.wire.length, 90);
  assert.deepEqual(s.streamActivity.wire[0], [3513, 1]);
  assert.deepEqual(s.streamActivity.wire.at(-1), [3602, 1]);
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
    assert.equal(x.handle.model().rows[0].slices.at(-1).bucket, 3603);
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

// Catches using page time for either the model/window or the fractional scroll/strip,
// and using corrected hub time to age receipt-time sparks.
for (const skew of [-3250, 3250]) test(`SP3c mounted live uses hub time with a ${skew}ms offset and keeps receipt-time sparks`, () => {
  const received = 3602500, ingest = (received+skew)/1000;
  const s = reduce(start(), event(1, 'tool.start', ingest, {}, 'wire', received));
  const x = mounted({ state: s });
  try {
    assert.equal(x.handle.model().current, Math.floor(ingest));
    assert.equal(x.handle.model().rows[0].slices.at(-1).events, 1);
    assert.equal(x.handle.model().events.length, 1, 'new event enters the strip at once');
    assert.equal(x.handle.geometry().sparks.length, 1, 'receipt-time spark stays visible despite offset');
    assert.deepEqual(x.handle.geometry().ridges,
      sp.layoutSpectrum(x.handle.model(), 669, 700, received+skew, false).ridges);
    x.setTime(received+250); x.frame();
    const spark = x.handle.geometry().sparks[0];
    assert.ok(Math.abs(spark.alpha-19/24) < 1e-10, 'spark age is 250ms, independent of clock estimate');
    assert.deepEqual(x.handle.geometry().ridges,
      sp.layoutSpectrum(x.handle.model(), 669, 700, received+250+skew, false).ridges);
    fire(x.el.querySelector('[data-spectrum-mode="60"]'), 'click');
    assert.equal(x.handle.model().current, 3600, '60-minute mode retains the SP2 page clock');
  } finally { x.handle.destroy(); }
});

// Catches review M37: replacing rather than summing two nonzero wire counts.
test('SP3c busy crest points sum two busy wires mapped to one machine', () => {
  let s = reduce(start(), event(1, 'host.sample', 3601, { procs: [{ act: 'busy' }, { act: 'busy' }] }));
  s = reduce(s, event(2, 'host.sample', 3602, { procs: [{ act: 'busy' }] }, 'other'));
  const m = sp.buildLiveSpectrum(s, NOW);
  assert.equal(m.rows[0].slices.at(-1).busy, 3);
  assert.equal(sp.layoutSpectrum(m, 669, 700, NOW, false).ridges[0].points.filter(p => p.minute === 89).length, 3);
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
