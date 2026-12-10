// Invented inputs only. Automated geometry/paint checks do not judge bloom or calmness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as sp from '../../skill/assets/ops/js/spectrum.js';
import { PIPELINE_VIEWS, pipelineViewOf, viewLinkHTML } from '../../skill/assets/ops/js/views.js';
import { mount as pipeline } from '../../skill/assets/ops/js/pipeline.js';
import { viewState, recording, SIZES, region } from './pipeline-views-fixture.mjs';
import { dom, fire } from './board-dom.mjs';
import { dom as patchDOM } from './ops-fix-dom.mjs';
const NOW = 3600500;
function fixture() {
  const s = viewState();
  s.machines.push(...s.machines.slice(0, 2).map((m, i) => ({ ...m, id: 'extra-' + i, name: 'Extra ' + i })));
  s.hosts.alpha.sample.procs = s.hosts.alpha.sample.procs.map((p, i) => ({ ...p, act: i < 2 ? 'busy' : 'idle' }));
  s.activity = { wire: [[3600, 9]] }; s.hosts.alpha.hostId = 'wire';
  return s;
}
const rollups = { res: 60, now: 3600, hosts: { wire: { machine: 'alpha', buckets: [[3480, 2, 4], [3540, 3, 20]] } } };
test('SP2 view switch includes Spectrum and Run Log; import map lists Spectrum and removes Circuit', () => {
  assert.deepEqual(PIPELINE_VIEWS, ['board', 'spectrum']);
  assert.equal(pipelineViewOf('#spectrum'), 'spectrum'); assert.equal(pipelineViewOf('#circuit'), 'board');
  const html = viewLinkHTML('pipeline', p => p + '?k=demo', 'spectrum');
  assert.deepEqual([...html.matchAll(/>(Board|Spectrum|Run Log)</g)].map(m => m[1]), ['Board', 'Spectrum', 'Run Log']);
  assert.match(html, /#spectrum"[^>]*aria-current="page"/);
  const index = readFileSync(new URL('../../skill/assets/ops/index.html', import.meta.url), 'utf8');
  const modules = /data-modules="([^"]*)"/.exec(index)[1].split(/\s+/);
  assert.ok(modules.includes('spectrum')); assert.ok(!modules.includes('circuit'));
});
for (const [w, h] of SIZES) test(`SP2 five mesh ridges, grid, TIME and real strip fit ${w}x${h}`, () => {
  const m = sp.buildSpectrum(fixture(), rollups, NOW), [W, H] = region(w, h);
  const scene = sp.layoutSpectrum(m, W, H, NOW, false);
  assert.deepEqual(scene.ridges.map(r => r.id), m.rows.map(r => r.id));
  assert.equal(scene.ridges.length, 5);
  assert.ok(scene.ridges[0].depth > scene.ridges[4].depth, 'page order back to front');
  for (const r of scene.ridges) {
    assert.equal(r.mesh.length, 7);
    for (const line of r.mesh) for (const p of line) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
  }
  assert.equal(scene.ridges[0].points.length, 7, 'two + three historic busy, two live');
  assert.equal(new Set(scene.ridges[0].points.map(p => p.phase)).size, 7);
  const rec = recording(); sp.drawSpectrum(rec.g, m, scene, NOW, false, null);
  assert.ok(rec.calls.some(c => c.text === 'TIME →'));
  assert.ok(rec.calls.filter(c => c.op === 'stroke').length > 30, 'ribbon mesh, cross threads and crest bloom');
  assert.ok(rec.calls.some(c => c.op === 'stroke' && c.width >= 9));
  const point = scene.ridges[0].crest.find(p => p.events !== null);
  assert.equal(sp.hitRidge(scene, point.x, (point.y + point.baseY) / 2), scene.ridges[0].id);
});
test('SP2 terrain flows in quiet measured minutes, gaps remain gaps, reduced motion is a still frame', () => {
  const m = sp.buildSpectrum(fixture(), rollups, NOW);
  assert.notDeepEqual(sp.layoutSpectrum(m, 669, 700, NOW, false), sp.layoutSpectrum(m, 669, 700, NOW + 500, false));
  const a = sp.layoutSpectrum(m, 669, 700, NOW, true), b = sp.layoutSpectrum(m, 669, 700, NOW + 500, true);
  assert.deepEqual(a, b);
  const rec = recording(), next = recording();
  sp.drawSpectrum(rec.g, m, a, NOW, true, null); sp.drawSpectrum(next.g, m, b, NOW + 500, true, null);
  assert.deepEqual(rec.calls, next.calls);
  assert.ok(a.ridges[0].crest.some(p => p.events === null && p.y === p.baseY));
  const quiet = fixture(); quiet.activity = {}; quiet.hosts.alpha.sample.procs = [];
  const q = sp.buildSpectrum(quiet, null, NOW);
  assert.notDeepEqual(sp.layoutSpectrum(q, 669, 700, NOW, false).ridges[0].crest,
    sp.layoutSpectrum(q, 669, 700, NOW + 500, false).ridges[0].crest);
  assert.equal(sp.layoutSpectrum(q, 669, 700, NOW, false).ridges[0].points.length, 0);
});
function mounted(reduced = false, fetchJSON) {
  const x = dom({ nodeLists: true }), timers = new Map(), calls = [], invalidations = [], inspected = [];
  let now = NOW, nextId = 0;
  x.doc.defaultView.scrollY = 0; x.doc.defaultView.performance = { now: () => now };
  x.doc.defaultView.setTimeout = (fn, ms) => { timers.set(++nextId, { fn, ms }); return nextId; };
  x.doc.defaultView.clearTimeout = id => timers.delete(id);
  // These mount regressions exercise the retained SP2 view explicitly.
  x.doc.defaultView.sessionStorage = { getItem: () => '60', setItem() {} };
  x.el.clientWidth = 669; x.el.clientHeight = 700;
  const ctx = { now: () => now, reducedMotion: () => reduced, invalidate: r => invalidations.push(r),
    fetchJSON: p => { calls.push(p); return fetchJSON ? fetchJSON(p) : Promise.resolve(rollups); }, openInspector: ref => inspected.push(ref) };
  const handle = sp.mount(x.el, ctx); handle.render(fixture());
  return { ...x, timers, calls, invalidations, inspected, handle, ctx, tick: ms => { now += ms; } };
}
test('SP2 legend and keyboard entries solo the ridge and open Board-style top-centre cards; focus survives refresh', () => {
  const x = mounted();
  try {
    const button = x.el.querySelector('[data-spectrum-key="alpha"]');
    fire(button, 'keydown', { key: 'Enter' });
    assert.equal(x.handle.solo(), 'alpha');
    const card = x.el.querySelector('.pv-card'); assert.equal(card.hidden, false);
    assert.match(card.textContent, /builder-1/); assert.match(card.textContent, /Read/); assert.match(card.textContent, /lane-1/);
    assert.equal(x.el.querySelector('[data-spectrum-key="alpha"]').getAttribute('aria-pressed'), 'true');
    const inspect = x.el.querySelector('[data-board-inspect]'); inspect.focus(); x.tick(1000); x.handle.render(fixture());
    assert.equal(x.doc.activeElement.dataset.boardInspect, inspect.dataset.boardInspect);
    fire(x.doc.activeElement, 'keydown', { key: 'Enter' }); assert.equal(x.inspected.length, 1);
    assert.equal(x.inspected[0].kbd, true); assert.equal(x.handle.solo(), null);
    fire(x.el.querySelector('[data-spectrum-key="alpha"]'), 'click');
    fire(x.el.querySelector('.pv-card'), 'keydown', { key: 'Escape' });
    assert.equal(x.handle.solo(), null); assert.equal(x.doc.activeElement.dataset.spectrumKey, 'alpha');
    const list = x.el.querySelector('ol'); assert.equal(list.querySelectorAll('button').length, 5);
    const cv = x.el.querySelector('canvas'), r = x.handle.geometry().ridges[0], p = r.crest.at(-2);
    fire(cv, 'click', { clientX: p.x, clientY: (p.y + p.baseY) / 2 });
    assert.equal(x.handle.solo(), 'alpha');
  } finally { x.handle.destroy(); }
  assert.equal(x.timers.size, 0); assert.equal(x.el.children.length, 0);
  assert.equal(x.doc.captureHandlers.pointerdown.size, 0);
});
test('SP2 painter ownership, canvas identity, stale legend and reduced-motion invalidation', () => {
  const x = mounted(true);
  try {
    const cv = x.el.querySelector('canvas'), card = x.el.querySelector('.pv-card');
    assert.match(cv.getAttribute('data-anim'), /width height style/);
    assert.match(card.getAttribute('data-anim'), /style hidden/);
    const legend = x.el.querySelector('[data-spectrum-key="bravo"]');
    assert.match(legend.textContent, /no data since/);
    x.invalidations.length = 0; x.tick(16); x.handle.render(fixture());
    assert.equal(x.el.querySelector('canvas'), cv); assert.equal(x.el.querySelector('.pv-card'), card);
    assert.deepEqual([cv.width, cv.height], [669, 700]);
    assert.ok(!x.invalidations.includes('pulses'));
    for (const n of x.el.querySelectorAll('[data-spectrum-key]')) assert.match(n.getAttribute('data-anim'), /aria-pressed style/);
  } finally { x.handle.destroy(); }
});
test('SP2 mount stops history when hidden or swapped; focused Pipeline can repeatedly switch drawn views', async () => {
  const x = mounted(); await Promise.resolve(); await Promise.resolve();
  assert.equal(x.calls.length, 1); assert.ok(x.timers.size > 0);
  x.doc.hidden = true; fire(x.doc, 'visibilitychange'); assert.equal(x.timers.size, 0);
  x.doc.hidden = false; fire(x.doc, 'visibilitychange'); assert.equal(x.calls.length, 2); x.handle.destroy();
  let current = 'board';
  const h = pipeline(x.el, { ...x.ctx, view: 'pipeline', pipelineView: () => current });
  try {
    for (const v of ['board', 'spectrum', 'board', 'spectrum']) {
      current = v; h.resize(382, 374); h.render(fixture());
      assert.equal(x.el.children.length, 1); assert.equal(x.el.dataset.pipelineView, v);
      assert.match(x.el.getAttribute('aria-label'), v === 'spectrum' ? /Spectrum/ : /Board/);
      assert.deepEqual([x.el.querySelector('canvas').width, x.el.querySelector('canvas').height], [382, 374]);
    }
  } finally { h.destroy(); }
  assert.equal(x.timers.size, 0);
});
test('SP2 modal inert attributes declare ownership, and a real markup patch never resets a solo legend', () => {
  const x = patchDOM(); x.el.clientWidth = 669; x.el.clientHeight = 700;
  x.doc.defaultView.setTimeout = () => 1; x.doc.defaultView.clearTimeout = () => {};
  const h = sp.mount(x.el, { now: () => NOW, reducedMotion: () => true });
  try {
    h.render(fixture());
    for (const selector of ['.sp-legend', 'ol']) assert.match(x.el.querySelector(selector).getAttribute('data-anim') || '', /inert/);
    const button = x.el.querySelector('[data-spectrum-key="alpha"]'), cv = x.el.querySelector('canvas');
    fire(button, 'keydown', { key: 'Enter' });
    const writes = [], set = button.setAttribute.bind(button);
    button.setAttribute = (key, value) => { if (key === 'aria-pressed') writes.push(String(value)); set(key, value); };
    const s = fixture(); s.machines[0].name = 'Renamed'; h.render(s);
    assert.equal(x.el.querySelector('[data-spectrum-key="alpha"]'), button);
    assert.equal(x.el.querySelector('canvas'), cv);
    assert.equal(button.getAttribute('aria-pressed'), 'true');
    assert.ok(writes.length > 0); assert.ok(writes.every(v => v === 'true'));
    assert.equal(x.el.querySelector('.sp-legend').inert, true);
  } finally { h.destroy(); }
});

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
test('SP2b the first snapshot identity keeps history and fetches once; a later restart reloads it', async () => {
  const x = mounted();
  try {
    const s = fixture(); s.storeId = null; x.handle.render(s); await flush(); x.handle.render(s);
    assert.equal(x.handle.model().rows[0].minutes.at(-2).events, 20);
    x.handle.render({ ...s, storeId: 'store-1' });
    assert.equal(x.calls.length, 1);
    assert.equal(x.handle.model().rows[0].minutes.at(-2).events, 20);
    x.handle.render({ ...s, storeId: 'store-2' });
    assert.equal(x.calls.length, 2);
    assert.equal(x.handle.model().rows[0].minutes.at(-2).events, null);
    await flush(); x.handle.render({ ...s, storeId: 'store-2' });
    assert.equal(x.handle.model().rows[0].minutes.at(-2).events, 20);
  } finally { x.handle.destroy(); }
});
test('SP2b short machine colours paint expanded RGB mesh and event bars', () => {
  const s = fixture(); s.machines[0].color = '#abc';
  s.log = [{ id: 1, host: 'alpha', kind: 'tool.start', ts_ingest: 3600 }];
  const m = sp.buildSpectrum(s, rollups, NOW), rec = recording();
  sp.drawSpectrum(rec.g, m, sp.layoutSpectrum(m, 390, 500, NOW, true), NOW, true, null);
  assert.ok(rec.calls.some(c => c.op === 'stroke' && c.color === 'rgba(170,187,204,0.3)'));
  assert.ok(rec.calls.some(c => c.op === 'fillRect' && c.color === 'rgba(170,187,204,0.28)'));
  assert.ok(!rec.calls.some(c => typeof c.color === 'string' && c.color.includes('NaN')));
});
test('SP2b stale and solo opacity reaches the painted ridge mesh', () => {
  const s = fixture(); s.machines = s.machines.slice(0, 3);
  const m = sp.buildSpectrum(s, rollups, NOW), scene = sp.layoutSpectrum(m, 669, 700, NOW, true);
  const paint = solo => { const rec = recording(); sp.drawSpectrum(rec.g, m, scene, NOW, true, solo); return rec.calls; };
  const mesh = (calls, color) => calls.filter(c => c.op === 'stroke' && c.color === color && c.width === .7);
  assert.equal(scene.ridges[1].opacity, .3);
  const stale = mesh(paint(null), 'rgba(255,43,214,0.3)');
  assert.equal(stale.length, 7); assert.ok(stale.every(c => c.alpha === .3));
  const other = mesh(paint('alpha'), 'rgba(166,255,0,0.3)');
  assert.equal(other.length, 7); assert.ok(other.every(c => c.alpha === .15));
  assert.ok(mesh(paint('alpha'), 'rgba(0,229,255,0.3)').every(c => c.alpha === 1));
});
test('SP2b a quiet row uses the shared peak scale and interior gaps never swell', () => {
  const m = sp.buildSpectrum(fixture(), rollups, NOW);
  for (const [i, r] of m.rows.entries()) r.minutes = r.minutes.map(v => ({ ...v, events: i === 0 ? 20 : 3, busy: null }));
  const scene = sp.layoutSpectrum(m, 669, 700, 0, false), p = scene.ridges[1].crest[90];
  // At this projection the shared 3/20 peak is about 32 px; a per-row peak is about 150 px.
  assert.ok(p.baseY - p.y > 25 && p.baseY - p.y < 40);
  m.rows[1].minutes = m.rows[1].minutes.map(v => ({ ...v, events: null }));
  for (const time of [1000, 2300, 6700]) {
    const gaps = sp.layoutSpectrum(m, 669, 700, time, false).ridges[1].crest.slice(30, 150);
    assert.ok(gaps.every(p => p.events === null && p.y === p.baseY));
  }
});
test('SP2b reduced motion holds a nonempty event strip still while normal motion slides it', () => {
  const s = fixture(); s.log = [{ id: 2, host: 'alpha', kind: 'tool.end', ts_ingest: 3600.5 }];
  const m = sp.buildSpectrum(s, rollups, NOW);
  const bars = (time, reduced) => {
    const rec = recording(); sp.drawSpectrum(rec.g, m, sp.layoutSpectrum(m, 669, 700, time, reduced), time, reduced, null);
    return rec.calls.filter(c => c.op === 'fillRect' && c.color === '#00e5ff');
  };
  assert.equal(bars(NOW, true).length, 1);
  assert.deepEqual(bars(NOW, true), bars(NOW + 100, true));
  assert.notDeepEqual(bars(NOW, false), bars(NOW + 100, false));
});
for (const reject of [false, true]) test(`SP2b destroyed mount ignores late ${reject ? 'rejection' : 'reply'} and cannot repoll`, async () => {
  let settle;
  const x = mounted(false, () => new Promise((resolve, fail) => { settle = reject ? fail : resolve; }));
  x.handle.destroy(); const invalidations = x.invalidations.length, model = x.handle.model();
  settle(reject ? new Error('offline') : rollups); await flush();
  assert.equal(x.timers.size, 0); assert.equal(x.calls.length, 1);
  assert.equal(x.invalidations.length, invalidations); assert.equal(x.handle.model(), model);
  assert.equal(x.el.children.length, 0);
});
