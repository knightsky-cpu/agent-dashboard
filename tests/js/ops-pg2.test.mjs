import test from 'node:test';
import assert from 'node:assert/strict';
import { dom, fire } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { patchHTML } from '../../skill/assets/ops/js/patch-html.js';
import { mount as mountNetwork } from '../../skill/assets/ops/js/network.js';
import { mount as mountTelemetry } from '../../skill/assets/ops/js/telemetry.js';
import { mount as mountMachines } from '../../skill/assets/ops/js/machines-view.js';

// Reflect canvas dimensions into attributes and model the destructive browser
// backing-store reset on EVERY dimension assignment/removal, even equal values.
// The synthetic DOM otherwise treats width/height as unrelated JS properties.
function canvasDOM() {
  const page = dom(), create = page.doc.createElement.bind(page.doc);
  const timers = new Map(); let time = 0, id = 0;
  const box = { width: 342.625, height: 90.25 };
  Object.assign(page.doc.defaultView, {
    innerWidth: 382, innerHeight: 562,
    performance: { now: () => time },
    setTimeout(fn, ms) { timers.set(++id, { fn, at: time + ms }); return id; },
    clearTimeout(key) { timers.delete(key); },
  });
  page.doc.createElement = tag => {
    const node = create(tag);
    if (tag.toLowerCase() !== 'canvas') return node;
    const set = node.setAttribute.bind(node), remove = node.removeAttribute.bind(node);
    const log = node.canvasLog = { resets: 0, clears: 0, paints: 0, pixels: new Uint8Array(16) };
    const reset = () => { log.resets++; log.pixels.fill(0); };
    node.setAttribute = (name, value) => { set(name, value); if (['width', 'height'].includes(name)) reset(); };
    node.removeAttribute = name => { remove(name); if (['width', 'height'].includes(name)) reset(); };
    for (const [name, fallback] of [['width', 300], ['height', 150]]) Object.defineProperty(node, name, {
      get: () => node.hasAttribute(name) ? Number(node.getAttribute(name)) : fallback,
      set: value => node.setAttribute(name, value),
    });
    const ctx = new Proxy({}, { get(target, name) {
      if (name in target) return target[name];
      if (name === 'clearRect') return () => { log.clears++; log.pixels.fill(0); };
      if (name === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (['stroke', 'fill', 'fillRect'].includes(name)) return () => { log.paints++; log.pixels.fill(log.paints % 255 + 1); };
      return () => {};
    } });
    node.getContext = () => ctx;
    node.getBoundingClientRect = () => box;
    return node;
  };
  return { ...page, box, timers, advance(ms) {
    const end = time + ms;
    while (true) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      const [key, timer] = next; timers.delete(key); time = timer.at; timer.fn();
    }
    time = end;
  } };
}
const snapshot = canvas => ({ width: canvas.width, height: canvas.height,
  ...canvas.canvasLog, pixels: [...canvas.canvasLog.pixels] });

test('PG2 patchHTML preserves runtime canvas dimensions, pixels and style when markup omits them', () => {
  const { el } = canvasDOM();
  el.innerHTML = '<canvas class="before" data-obsolete="yes"></canvas><div width="40" height="20"></div>';
  const canvas = el.querySelector('canvas');
  canvas.width = 574; canvas.height = 843; canvas.setAttribute('style', 'display:block');
  canvas.canvasLog.pixels.fill(71);
  const before = snapshot(canvas);
  patchHTML(el, '<canvas class="after"></canvas><div></div>');
  assert.equal(el.querySelector('canvas'), canvas);
  assert.deepEqual(snapshot(canvas), before);
  assert.equal(canvas.getAttribute('width'), '574'); assert.equal(canvas.getAttribute('height'), '843');
  assert.equal(canvas.getAttribute('style'), 'display:block');
  assert.equal(canvas.className, 'after'); assert.equal(canvas.hasAttribute('data-obsolete'), false);
  assert.equal(el.querySelector('div').hasAttribute('width'), false, 'ordinary element attributes still removed');
  assert.equal(el.querySelector('div').hasAttribute('height'), false);
});

test('PG2 explicit canvas dimensions still apply and equal attributes do not reset the backing store', () => {
  const { el } = canvasDOM();
  el.innerHTML = '<canvas width="574" height="843"></canvas>';
  const canvas = el.querySelector('canvas'), before = snapshot(canvas);
  patchHTML(el, '<canvas width="574" height="843"></canvas>');
  assert.deepEqual(snapshot(canvas), before);
  patchHTML(el, '<canvas width="600" height="900"></canvas>');
  assert.equal(canvas.width, 600); assert.equal(canvas.height, 900);
  assert.equal(canvas.canvasLog.resets, before.resets + 2);
});

for (const [name, mount, selector, control, label = name] of [
  ['Network', mountNetwork, '.tn-scene', '[data-network-mode="lan"]'],
  ['Network', (el, ctx) => {
    const handle = mountMachines(el, ctx);
    const button = el.querySelector('[data-machines-view="network"]');
    assert.ok(button, 'Machines includes Network');
    fire(button, 'click');
    return handle;
  }, '.tn-scene', '[data-network-mode="lan"]', 'Machines Network'],
  ['Telemetry', mountTelemetry, '.pg-wave', '[data-machine-tab="beta"]'],
]) for (const reduced of [false, true]) {
  if (name === 'Network') {
    test(`PG2 mounted ${label} preserves its scene across renders and controls (reduced=${reduced})`, () => {
      const p = canvasDOM(), handle = mount(p.el, { now: () => NOW, reducedMotion: () => reduced });
      try {
        handle.render(fixture()); p.advance(200);
        const scene = p.el.querySelector(selector);
        assert.ok(scene);
        const rendered = () => {
          const current = p.el.querySelector(selector);
          assert.ok(current);
          assert.equal(!!p.el.querySelector('canvas'), false);
          assert.equal(current.querySelectorAll('.tn-router-light').length, 5);
        };
        for (const flag of ['machines', 'hosts', 'ui']) {
          const changed = fixture(); changed.machines[0].name = 'Updated';
          handle.render(changed, new Set([flag])); rendered();
          assert.equal(p.el.querySelector(selector) === scene, true);
          assert.match(p.el.textContent, /Updated/);
        }
        fire(p.el.querySelector(control), 'click'); rendered();
        assert.equal(scene.querySelectorAll('.tn-arc').length, 0);
        const absent = fixture(); absent.network = null;
        handle.render(absent); rendered();
        const empty = fixture(); empty.machines = [];
        handle.render(empty); rendered();
        handle.render(fixture()); rendered();
        p.doc.defaultView.innerWidth = 786; p.doc.defaultView.innerHeight = 669;
        handle.resize(); p.advance(200); rendered();
      } finally { handle.destroy(); }
      assert.equal(p.timers.size, 0);
    });
    continue;
  }
  test(`PG2 mounted ${label} preserves its drawn canvas across renders and controls (reduced=${reduced})`, () => {
    const p = canvasDOM(); let dpr = 1.5;
    const handle = mount(p.el, { now: () => NOW, reducedMotion: () => reduced, dpr: () => dpr });
    try {
      handle.render(fixture()); p.advance(200);
      const canvas = p.el.querySelector(selector);
      assert.ok(canvas.canvasLog.clears > 0, 'first canvas draw occurred');
      if (!reduced) assert.ok(canvas.canvasLog.pixels.some(Boolean), 'drawing painted pixels');
      const preserved = () => {
        assert.equal(p.el.querySelector(selector), canvas, 'render must not replace or rekey canvas');
        assert.deepEqual(snapshot(canvas), before, 'no dimension writes or clears while redraw is gated');
      };
      p.advance(17);
      let before = snapshot(canvas);
      for (const flag of ['machines', 'hosts', 'ui']) {
        const s = fixture(); s.machines[0].name = 'Updated';
        s.vitals['wire-a'].at(-1).data.net.rx_bps = 3456;
        handle.render(s, new Set([flag])); preserved();
      }
      fire(p.el.querySelector(control), 'click'); preserved();
      if (name === 'Telemetry') {
        fire(p.el.querySelector('[data-machine-tab="alpha"]'), 'click'); preserved();
        const reordered = fixture(); reordered.machines.reverse();
        handle.render(reordered); preserved();
        const removed = fixture(); removed.machines = removed.machines.filter(m => m.id !== 'alpha');
        handle.render(removed); preserved();
        handle.render(fixture()); preserved();
        fire(p.el.querySelector('[data-machine-tab="alpha"]'), 'click'); preserved();
      }
      const absent = fixture(); absent.network = null;
      handle.render(absent); preserved();
      handle.render(fixture()); preserved();
      handle.resize(); preserved();
      p.advance(183);
      assert.equal(canvas.canvasLog.resets, before.resets, 'same-size draw never assigns dimensions');
      assert.equal(canvas.canvasLog.clears, before.clears + 1, 'next draw clears and repaints in one callback');

      // A real CSS/viewport change waits for the draw, then resizes and paints.
      before = snapshot(canvas);
      p.doc.defaultView.innerWidth = 786; p.doc.defaultView.innerHeight = 669;
      p.box.width = 629.625; p.box.height = 110.375; dpr = 1;
      p.advance(21); handle.resize(); preserved(); p.advance(179);
      assert.equal(p.el.querySelector(selector), canvas);
      assert.equal(canvas.width, Math.round(p.box.width));
      assert.equal(canvas.height, Math.round(p.box.height));
      assert.equal(canvas.canvasLog.resets, before.resets + 2);
      assert.equal(canvas.canvasLog.clears, before.clears + 1);
      if (!reduced) assert.ok(canvas.canvasLog.pixels.some(Boolean));
      before = snapshot(canvas); handle.render(fixture()); preserved();
      p.advance(200);
      assert.equal(canvas.canvasLog.resets, before.resets, 'resized canvas survives later patch and draw');
    } finally { handle.destroy(); }
    assert.equal(p.timers.size, 0);
  });
}
