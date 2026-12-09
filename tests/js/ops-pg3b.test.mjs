import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { networkModel } from '../../skill/assets/ops/js/telemetry-model.js';
import { sceneSVG, animateScene } from '../../skill/assets/ops/js/telemetry-draw.js';

const model = () => networkModel(fixture(), NOW);
const points = node => node.getAttribute('points').split(' ').map(p => p.split(',').map(Number));
const span = (vertices, axis) => Math.max(...vertices.map(p => p[axis])) - Math.min(...vertices.map(p => p[axis]));
const tree = node => ({ tag: node.nodeName, attrs: node.attributes, children: node.childNodes.map(tree) });

test('PG3b router is a wide low box with the machines’ isometric projection and face shading', () => {
  const { el } = dom(); el.innerHTML = sceneSVG(model());
  const router = el.querySelector('.tn-router'), machine = el.querySelector('.tn-machine');
  assert.equal(router.querySelectorAll('polygon').length, 3, 'top and two shaded side faces replace the ellipse');
  assert.equal(router.querySelector('ellipse'), null, 'old ellipse face is gone');
  assert.equal(router.querySelector('path'), null, 'old face-like base and vertical strokes are gone');
  for (const face of ['left', 'right', 'top']) assert.ok(router.querySelector('.tn-block-' + face), face);
  const top = points(router.querySelector('.tn-block-top'));
  const machineTop = points(machine.querySelector('.tn-block-top'));
  assert.equal(span(top, 0), span(machineTop, 0) * 2, 'twice the machine width');
  for (let i = 0; i < 4; i++) {
    const a = top[i], b = top[(i + 1) % 4];
    assert.equal(Math.abs((b[1] - a[1]) / (b[0] - a[0])), .5, 'same 2:1 projection as the machines');
  }
  for (const face of ['left', 'right']) {
    const side = points(router.querySelector('.tn-block-' + face));
    const machineSide = points(machine.querySelector('.tn-block-' + face));
    assert.deepEqual(side.slice(0, 2).map(p => top.some(t => t[0] === p[0] && t[1] === p[1])), [true, true]);
    assert.equal(side[2][0], side[1][0]); assert.equal(side[3][0], side[0][0]);
    assert.equal(side[2][1] - side[1][1], (machineSide[2][1] - machineSide[1][1]) / 2, 'half-height extrusion');
    assert.equal(side[3][1] - side[0][1], side[2][1] - side[1][1]);
  }
  const css = readFileSync(new URL('../../skill/assets/ops/network.css', import.meta.url), 'utf8');
  assert.match(css, /\.tn-block-left\s*\{[^}]*fill:#151a3a;stroke-width:1/);
  assert.match(css, /\.tn-block-right\s*\{[^}]*fill:#0f1330;stroke-width:1/);
  assert.match(css, /\.tn-block-top\s*\{[^}]*opacity:\.85/);
  assert.match(css, /\.tn-router\s*\{[^}]*stroke:var\(--n1\)/);
  assert.match(css, /\.tn-router \.tn-block-top\s*\{[^}]*fill:var\(--n1\)/);
});

test('PG3b router has two thin outward antennas on the back edge, round tips and five cyan front lights', () => {
  const { el } = dom(); el.innerHTML = sceneSVG(model());
  const router = el.querySelector('.tn-router');
  const antennas = router.querySelectorAll('.tn-router-antenna');
  assert.equal(antennas.length, 2, 'two antenna shafts');
  const tips = router.querySelectorAll('.tn-router-tip');
  assert.equal(tips.length, 2);
  const top = points(router.querySelector('.tn-block-top'));
  for (const [i, antenna] of antennas.entries()) {
    assert.equal(antenna.nodeName.toLowerCase(), 'line');
    const [x1, y1, x2, y2] = ['x1', 'y1', 'x2', 'y2'].map(k => Number(antenna.getAttribute(k)));
    assert.ok(y2 < y1 - 20, 'rises above the body');
    assert.ok(i === 0 ? x2 < x1 : x2 > x1, 'angles outward');
    assert.ok(Math.abs(x2 - x1) < (y1 - y2) / 2, 'slight angle');
    assert.ok(top.some((a, j) => {
      const b = top[(j + 1) % top.length];
      return a[1] <= 0 && b[1] <= 0 && Math.abs((x1 - a[0]) * (b[1] - a[1]) - (y1 - a[1]) * (b[0] - a[0])) < .001
        && x1 >= Math.min(a[0], b[0]) && x1 <= Math.max(a[0], b[0]);
    }), 'base sits on a back edge');
    assert.equal(tips[i].nodeName.toLowerCase(), 'circle');
    assert.equal(Number(tips[i].getAttribute('cx')), x2); assert.equal(Number(tips[i].getAttribute('cy')), y2);
    assert.ok(Number(tips[i].getAttribute('r')) > 0 && Number(tips[i].getAttribute('r')) <= 3);
  }
  const lights = router.querySelectorAll('.tn-router-light');
  assert.equal(lights.length, 5, 'a row of five status lights');
  const front = points(router.querySelector('.tn-block-left'));
  let previous;
  for (const light of lights) {
    assert.equal(light.nodeName.toLowerCase(), 'circle');
    const x = Number(light.getAttribute('cx')), y = Number(light.getAttribute('cy')), r = Number(light.getAttribute('r'));
    const topY = front[0][1] + (x - front[0][0]) * (front[1][1] - front[0][1]) / (front[1][0] - front[0][0]);
    assert.ok(x > front[0][0] && x < front[1][0] && y - r > topY && y + r < topY + 13, 'light is inside front face');
    assert.ok(r > 0 && r <= 3, 'small round lights');
    if (previous) { assert.ok(x > previous.x); assert.equal((y - previous.y) / (x - previous.x), .5, 'row follows the front face'); }
    previous = { x, y };
  }
  const css = readFileSync(new URL('../../skill/assets/ops/network.css', import.meta.url), 'utf8');
  assert.match(css, /\.tn-router-antenna\s*\{[^}]*stroke-width:2;[^}]*stroke-linecap:round/);
  assert.match(css, /\.tn-router-light\s*\{[^}]*fill:var\(--n1\)/);
});

test('PG3b router stays centred with its latency chip for every layer and missing telemetry', () => {
  for (const n of [model(), { ...model(), routerMs: null }, { nodes: [], routerMs: null }]) for (const mode of ['lan', 'tailnet', 'both']) {
    const { el } = dom(); el.innerHTML = sceneSVG(n, mode);
    const router = el.querySelector('.tn-router');
    assert.equal(router.getAttribute('transform'), 'translate(400 210)');
    assert.equal(router.querySelectorAll('polygon').length, 3);
    const label = el.querySelector('.tn-label');
    assert.equal(label.querySelector('b').textContent, 'ROUTER');
    assert.equal(label.querySelector('span').textContent, n.routerMs === null ? '—' : '5.0 ms');
    assert.equal(label.getAttribute('data-label-x'), '50'); assert.equal(label.getAttribute('data-label-y'), '50');
    assert.equal(label.getAttribute('data-label-edge'), '20');
    assert.ok(Math.max(...router.querySelectorAll('polygon').flatMap(p => points(p).map(v => v[1]))) <= 20, 'body clears the unchanged chip edge');
  }
});

test('PG3b router and its steady status lights are static in normal and reduced motion', () => {
  const { el } = dom(); el.innerHTML = sceneSVG(model());
  const router = el.querySelector('.tn-router');
  assert.equal(router.querySelectorAll('.tn-router-light').length, 5);
  const before = tree(router);
  for (const reduced of [false, true]) for (const time of [0, .2, 1, 100]) {
    animateScene(el, time, reduced); assert.deepEqual(tree(router), before);
  }
  assert.equal(router.querySelectorAll('animate').length, 0);
});
