import test from 'node:test';
import assert from 'node:assert/strict';
import { dom } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { patchHTML } from '../../skill/assets/ops/js/patch-html.js';
import { networkHTML, mount } from '../../skill/assets/ops/js/network.js';
import { animateScene } from '../../skill/assets/ops/js/telemetry-draw.js';

test('PG4c patchHTML preserves animator attributes against replacement and removal', () => {
  const { el } = dom();
  el.innerHTML = '<svg><ellipse data-anim=" rx  ry visibility stroke-dashoffset " rx="340" ry="204" visibility="visible" stroke-dashoffset="-8" class="before" data-obsolete="yes"/></svg>';
  const kept = el.querySelector('ellipse');
  patchHTML(el, '<svg><ellipse data-anim="rx" rx="150" ry="90" class="after" stroke="cyan"/></svg>');
  assert.equal(el.querySelector('ellipse'), kept);
  assert.deepEqual(['rx', 'ry', 'visibility', 'stroke-dashoffset'].map(a => kept.getAttribute(a)),
    ['340', '204', 'visible', '-8']);
  assert.equal(kept.getAttribute('data-anim'), 'rx', 'the declaration itself patches normally');
  assert.equal(kept.className, 'after');
  assert.equal(kept.getAttribute('stroke'), 'cyan');
  assert.equal(kept.hasAttribute('data-obsolete'), false);
});

test('PG4c newly inserted animator nodes take their markup values', () => {
  const { el } = dom();
  patchHTML(el, '<svg><ellipse data-anim="rx ry visibility" rx="12" ry="6.6" visibility="hidden"/></svg>');
  const inserted = el.querySelector('ellipse');
  assert.deepEqual(['rx', 'ry', 'visibility'].map(a => inserted.getAttribute(a)), ['12', '6.6', 'hidden']);
  patchHTML(el, '<svg><ellipse data-anim="rx ry visibility" rx="99"/><path data-anim="stroke-dashoffset" stroke-dashoffset="3"/></svg>');
  assert.equal(el.querySelector('ellipse'), inserted);
  assert.equal(el.querySelector('path').getAttribute('stroke-dashoffset'), '3');
});

test('PG4c old declarations govern the current patch and can relinquish ownership', () => {
  const { el } = dom();
  el.innerHTML = '<svg><ellipse data-anim="rx ry" rx="340"/></svg>';
  const kept = el.querySelector('ellipse');
  patchHTML(el, '<svg><ellipse rx="150" ry="90"/></svg>');
  assert.equal(kept.getAttribute('rx'), '340');
  assert.equal(kept.getAttribute('ry'), null, 'a painter-owned absent attribute stays absent');
  assert.equal(kept.hasAttribute('data-anim'), false);
  patchHTML(el, '<svg><ellipse rx="150" ry="90"/></svg>');
  assert.equal(kept.getAttribute('rx'), '150');
  assert.equal(kept.getAttribute('ry'), '90');
});

function motionDOM() {
  const page = dom(), timers = new Map(); let time = 0, id = 0;
  Object.assign(page.doc.defaultView, {
    performance: { now: () => time },
    setTimeout(fn, ms) { timers.set(++id, { fn, at: time + ms }); return id; },
    clearTimeout(key) { timers.delete(key); },
  });
  return { ...page, timers, advance(ms) {
    const end = time + ms;
    while (true) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      const [key, timer] = next; timers.delete(key); time = timer.at; timer.fn();
    }
    time = end;
  } };
}
const sceneAttributes = el => [
  ...el.querySelectorAll('.tn-ring').map(n => [n.getAttribute('visibility'), n.getAttribute('rx'), n.getAttribute('ry')]),
  ['rx', 'ry'].map(a => el.querySelector('.tn-router-glow').getAttribute(a)),
  el.querySelectorAll('.tn-arc').map(n => n.getAttribute('stroke-dashoffset')),
];

for (const dirty of ['machines', 'hosts', 'ui']) for (const reduced of [false, true]) {
  test(`PG4c ${dirty} render between frames preserves every scene attribute (reduced=${reduced})`, () => {
    const page = motionDOM(), handle = mount(page.el, { now: () => NOW, reducedMotion: () => reduced });
    try {
      handle.render(fixture());
      const scene = page.el.querySelector('.tn-scene');
      scene.getBoundingClientRect = () => ({ left: 0, top: 0, width: 352, height: 244.8 });
      page.advance(200);
      const before = sceneAttributes(page.el);
      if (!reduced) assert.deepEqual(before, [
        ['visible', '39.09', '21.50'], ['visible', '198.18', '109.00'], ['visible', '357.27', '196.50'],
        ['340.91', '204.55'], ['-1', '-1'],
      ], 'the reproduction starts from a painted narrow scene');
      const nodes = page.el.querySelectorAll('.tn-ring, .tn-router-glow, .tn-arc');
      page.advance(100);
      const changed = fixture(); changed.machines[0].name = 'Updated';
      handle.render(changed, new Set([dirty]));
      assert.match(page.el.textContent, /Updated/, 'the data render actually patched the page');
      assert.equal(page.el.querySelector('.tn-scene'), scene);
      page.el.querySelectorAll('.tn-ring, .tn-router-glow, .tn-arc').forEach((n, i) => assert.equal(n, nodes[i]));
      assert.deepEqual(sceneAttributes(page.el), before, 'no markup reset while the next paint is gated');
      page.advance(99);
      assert.deepEqual(sceneAttributes(page.el), before);
      page.advance(1);
      if (reduced) assert.deepEqual(sceneAttributes(page.el), before);
      else assert.notDeepEqual(sceneAttributes(page.el), before, 'motion resumes at the next scheduled frame');
    } finally { handle.destroy(); }
    assert.equal(page.timers.size, 0);
  });
}

test('PG4c every attribute written during an animateScene frame declares animator ownership', () => {
  for (const mode of ['both', 'lan', 'tailnet']) for (const reduced of [false, true]) {
    const { el, doc } = dom(), create = doc.createElement.bind(doc), calls = [];
    doc.createElement = tag => {
      const node = create(tag), set = node.setAttribute.bind(node);
      node.setAttribute = (name, value) => { calls.push([node, name]); set(name, value); };
      return node;
    };
    el.innerHTML = networkHTML(fixture(), mode, NOW);
    calls.length = 0;
    animateScene(el, 1, reduced);
    assert.ok(calls.length > 0, 'the frame writes attributes');
    for (const [node, name] of calls) assert.ok(
      (node.getAttribute('data-anim') || '').split(/\s+/).includes(name),
      `${node.className}: frame attribute ${name} must be declared in data-anim`,
    );
  }
});

test('PG4c router glow radii stay 150 by 90 CSS pixels in a narrow or letterboxed scene', () => {
  const { el } = dom(); el.innerHTML = networkHTML(fixture(), 'both', NOW);
  const scene = el.querySelector('.tn-scene'), glow = el.querySelector('.tn-router-glow');
  for (const [width, height, scale] of [[352, 244.8, .44], [640, 168, .4]]) {
    scene.getBoundingClientRect = () => ({ left: 0, top: 0, width, height });
    for (const reduced of [false, true]) {
      animateScene(el, 1, reduced);
      assert.ok(Math.abs(Number(glow.getAttribute('rx')) * scale - 150) < .01, 'glow rx is 150 CSS px');
      assert.ok(Math.abs(Number(glow.getAttribute('ry')) * scale - 90) < .01, 'glow ry is 90 CSS px');
    }
  }
});
