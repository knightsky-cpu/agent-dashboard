import test from 'node:test';
import assert from 'node:assert/strict';
import { dom, fire } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { networkModel, performanceLanes } from '../../skill/assets/ops/js/telemetry-model.js';
const draw = await import('../../skill/assets/ops/js/telemetry-draw.js').catch(() => ({}));

test('PG1 ribbons split missing readings and long gaps, with a separate labelled lane per metric', () => {
  assert.equal(typeof draw.ribbonSVG, 'function', 'ribbon renderer must exist');
  const lanes = performanceLanes(fixture(), 'alpha', NOW);
  lanes[0].points = [{ ts: NOW / 1000 - 60, value: 0 }, { ts: NOW / 1000 - 58, value: 10 },
    { ts: NOW / 1000 - 56, value: null }, { ts: NOW / 1000 - 54, value: 30 },
    { ts: NOW / 1000 - 40, value: 20 }];
  const html = draw.ribbonSVG(lanes, NOW / 1000, 6);
  for (const name of ['CPU', 'GPU', 'Disk I/O']) assert.ok(html.includes(name));
  assert.equal((html.match(/data-ribbon="cpu"/g) || []).length, 3);
  assert.match(html, /60 s/); assert.doesNotMatch(html, /NaN|Infinity|style=/);
  assert.match(draw.ribbonSVG([{ id: 'empty', label: 'Unknown', points: [] }], NOW / 1000), /no readings/);
});

test('PG1 scene switches LAN and direct/relay arcs without fabricating a LAN link', () => {
  assert.equal(typeof draw.sceneSVG, 'function', 'scene renderer must exist');
  const n = networkModel(fixture(), NOW);
  const both = draw.sceneSVG(n, 'both');
  assert.match(both, /data-lan="alpha"/);
  assert.doesNotMatch(both, /data-lan="beta"/);
  assert.match(both, /class="tn-arc direct"/); assert.match(both, /class="tn-arc relay"/);
  assert.doesNotMatch(draw.sceneSVG(n, 'lan'), /tn-arc/);
  assert.doesNotMatch(draw.sceneSVG(n, 'tailnet'), /data-lan=/);
  const hostile = { ...n, nodes: [{ ...n.nodes[0], id: '"><script>', name: '<img onerror=x>' }] };
  assert.doesNotMatch(draw.sceneSVG(hostile, 'both'), /<script>|<img/);
});

test('PG1 motion caps drawing at 5 fps, stops hidden/reduced, resumes and tears down', () => {
  assert.equal(typeof draw.createMotion, 'function', 'motion controller must exist');
  const { doc } = dom(); let now = 0, rm = false, count = 0, id = 0;
  const timers = new Map(), media = { addEventListener() {}, removeEventListener() {} };
  const win = { performance: { now: () => now }, matchMedia: () => media,
    setTimeout(fn, ms) { timers.set(++id, { fn, ms }); return id; }, clearTimeout(n) { timers.delete(n); } };
  const motion = draw.createMotion({ doc, win, draw() { count++; }, reducedMotion: () => rm });
  assert.equal(count, 1); assert.equal([...timers.values()][0].ms, 200);
  for (now = 10; now < 200; now += 10) motion.redraw();
  assert.equal(count, 1);
  const tick = () => { const [key, t] = [...timers][0]; timers.delete(key); now += t.ms; t.fn(); };
  tick(); assert.equal(count, 2);
  doc.hidden = true; fire(doc, 'visibilitychange'); assert.equal(timers.size, 0);
  now += 250; motion.redraw(); assert.equal(count, 2); assert.equal(timers.size, 0);
  doc.hidden = false; now += 1000; fire(doc, 'visibilitychange'); assert.equal(count, 3);
  rm = true; tick(); assert.equal(timers.size, 0);
  motion.destroy(); assert.equal(timers.size, 0);
  fire(doc, 'visibilitychange'); assert.equal(timers.size, 0);
});

test('PG1 flat wave uses measured rates, emits no particles at zero/unknown or reduced motion (coverage)', () => {
  const calls = [], context = new Proxy({}, { get: (_, key) => (...args) => calls.push([key, ...args]), set: () => true });
  for (const [data, rm] of [[null, false], [{ rx_bps: 0, tx_bps: 0 }, false], [{ rx_bps: 4 }, true]]) {
    calls.length = 0; draw.drawWave(context, 382, 110, data, 2, rm);
    assert.equal(calls.filter(c => c[0] === 'arc').length, 0);
  }
  calls.length = 0; draw.drawWave(context, 382, 110, { rx_bps: 4 }, 2, false);
  assert.equal(calls.filter(c => c[0] === 'arc').length, 308);
  assert.ok(calls.flat().every(v => typeof v !== 'number' || Number.isFinite(v)));
});

test('PG1 tailnet arcs advance at the shared motion tick and stay static in reduced motion', () => {
  assert.equal(typeof draw.animateScene, 'function', 'scene motion must exist');
  const { el } = dom(); el.innerHTML = draw.sceneSVG(networkModel(fixture(), NOW), 'both');
  draw.animateScene(el, 2, false);
  assert.equal(el.querySelector('.tn-arc').getAttribute('stroke-dashoffset'), '-16');
  draw.animateScene(el, 3, true);
  assert.equal(el.querySelector('.tn-arc').getAttribute('stroke-dashoffset'), '0');
});
