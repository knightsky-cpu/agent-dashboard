import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom, fire } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { networkHTML, mount } from '../../skill/assets/ops/js/network.js';
import { animateScene } from '../../skill/assets/ops/js/telemetry-draw.js';

const css = readFileSync(new URL('../../skill/assets/ops/network.css', import.meta.url), 'utf8');
const source = readFileSync(new URL('../../skill/assets/ops/js/network.js', import.meta.url), 'utf8');

test('PG4 Network has a plain page background in every mode and data state', () => {
  for (const mode of ['lan', 'tailnet', 'both']) for (const state of [fixture(), { ...fixture(), network: null }, { ...fixture(), machines: [] }]) {
    const { el } = dom(); el.innerHTML = networkHTML(state, mode, NOW);
    assert.ok(el.querySelector('.tn-scene'));
    assert.equal(!!el.querySelector('canvas'), false, 'Network no longer paints a background canvas');
  }
  assert.doesNotMatch(css, /tn-fabric|position:\s*fixed/);
  assert.doesNotMatch(source, /drawFabric|fabricGrid|sceneWells|canvasSize/);
});

test('PG4 scene keeps router glow and three expanding rings without the grid', () => {
  const { el } = dom(); el.innerHTML = networkHTML(fixture(), 'both', NOW);
  const rings = el.querySelectorAll('.tn-ring');
  assert.equal(rings.length, 3);
  assert.ok(el.querySelector('.tn-router-glow'));
  assert.equal(el.querySelectorAll('.tn-ground').length, 3);
  const scene = el.querySelector('.tn-scene');
  for (const width of [334, 639, 722, 946]) {
    const scale = width / 800;
    scene.getBoundingClientRect = () => ({ left: 10, top: 20, width, height: 420 * scale + 60 });
    for (const time of [0, 1, 10]) {
      animateScene(el, time, false);
      rings.forEach((ring, i) => {
        assert.equal(ring.getAttribute('cx'), '400'); assert.equal(ring.getAttribute('cy'), '210');
        const radius = ((time * 26 + i * 70) % 210) + 12;
        assert.ok(Math.abs(Number(ring.getAttribute('rx')) * scale - radius) < .01);
        assert.ok(Math.abs(Number(ring.getAttribute('ry')) * scale - radius * .55) < .01);
        assert.equal(ring.getAttribute('visibility'), 'visible');
      });
    }
    animateScene(el, 1, true);
    const frozen = rings.map(r => r.attributes);
    animateScene(el, 10, true);
    assert.deepEqual(rings.map(r => r.attributes), frozen, 'reduced scene is static');
    assert.ok(rings.every(r => r.getAttribute('visibility') === 'hidden'), 'same reduced-motion suppression as before');
  }
});

test('PG4 mounted Network keeps its 5 fps animation and no scroll/background drawing work', () => {
  const { el, doc } = dom(), timers = new Map(); let time = 0, id = 0, reduced = false, canvases = 0;
  const create = doc.createElement.bind(doc);
  doc.createElement = tag => { if (tag === 'canvas') canvases++; return create(tag); };
  Object.assign(doc.defaultView, {
    performance: { now: () => time },
    setTimeout(fn, ms) { timers.set(++id, { fn, ms }); return id; },
    clearTimeout(key) { timers.delete(key); },
  });
  const tick = at => { time = at; const [key, timer] = [...timers][0]; timers.delete(key); timer.fn(); };
  const handle = mount(el, { now: () => NOW, reducedMotion: () => reduced });
  try {
    handle.render(fixture());
    assert.equal(canvases, 0, 'mount and render allocate no background canvas');
    tick(200);
    const arc = el.querySelector('.tn-arc');
    assert.equal(arc.getAttribute('stroke-dashoffset'), '-1');
    time = 217; handle.resize();
    assert.equal(arc.getAttribute('stroke-dashoffset'), '-1');
    tick(400); assert.equal(arc.getAttribute('stroke-dashoffset'), '-3');
    assert.equal(canvases, 0);
    assert.equal(doc.handlers.scroll?.size || 0, 0);
    doc.hidden = true; fire(doc, 'visibilitychange'); assert.equal(timers.size, 0);
    time = 800; reduced = true; doc.hidden = false; fire(doc, 'visibilitychange');
    assert.equal(arc.getAttribute('stroke-dashoffset'), '0'); assert.equal(timers.size, 0);
    assert.ok(el.querySelectorAll('.tn-ring').every(r => r.getAttribute('visibility') === 'hidden'));
  } finally { handle.destroy(); }
  assert.equal(timers.size, 0); assert.equal(el.innerHTML, '');
});

// Check the declared responsive contract; actual browser geometry is inspected by the lead.
test('PG4 medium rules pair Throughput and Latency before full-width Peers and History', () => {
  const medium = css.split('@media(max-width:1000px){')[1].split('@media(max-width:600px){')[0];
  assert.match(medium, /\.tn-map\s*\{\s*order:\s*-2/);
  assert.match(medium, /\.tn-throughput-panel\s*,\s*\.tn-latency\s*\{[^}]*order:\s*-1[^}]*align-self:\s*stretch/);
  assert.match(medium, /\.tn-layout>\.tn-map,\.tn-layout>\.tn-history,\.tn-layout>\.tn-peers\{grid-column:1\/-1\}/);
  assert.match(medium, /\.tn-peers\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
});

test('PG4 phone source order and desktop explicit placement stay unchanged', () => {
  const { el } = dom(); el.innerHTML = networkHTML(fixture(), 'both', NOW);
  assert.deepEqual(el.querySelector('.tn-layout').childNodes.map(n => n.className), [
    'tn-map', 'pg-panel tn-throughput-panel', 'pg-panel tn-peers', 'pg-panel tn-latency',
    'pg-panel tn-history', 'pg-panel tn-traffic-panel', 'pg-panel tn-health',
  ]);
  const desktop = css.split('@media')[0], phone = css.split('@media(max-width:600px){')[1];
  assert.doesNotMatch(desktop, /\border\s*:/);
  assert.match(desktop, /\.tn-map\{grid-column:1\/3;grid-row:1\/3/);
  for (const [name, col, row] of [['throughput-panel', '3', '1'], ['latency', '3', '2'], ['peers', '3', '3/5'],
    ['history', '1/3', '3'], ['traffic-panel', '1', '4'], ['health', '2', '4']]) {
    assert.ok(desktop.includes(`.tn-${name}{grid-column:${col};grid-row:${row}}`));
  }
  assert.match(phone, /\.tn-layout\{grid-template-columns:minmax\(0,1fr\)/);
  assert.match(phone, /\.tn-layout>\*\{[^}]*grid-column:1!important[^}]*order:0/);
  assert.match(phone, /\.tn-peers\{display:block\}/);
});
