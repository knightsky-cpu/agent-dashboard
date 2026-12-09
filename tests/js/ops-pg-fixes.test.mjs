import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { networkModel } from '../../skill/assets/ops/js/telemetry-model.js';
import * as draw from '../../skill/assets/ops/js/telemetry-draw.js';
import { mount as mountNetwork } from '../../skill/assets/ops/js/network.js';
const css = name => readFileSync(new URL('../../skill/assets/ops/' + name + '.css', import.meta.url), 'utf8');
test('PG1b machine nodes have workshop isometric faces, individual colours, ground glows and offline dimming', () => {
  const { el } = dom(), model = networkModel(fixture(), NOW);
  el.innerHTML = draw.sceneSVG(model);
  const machines = el.querySelectorAll('.tn-machine');
  assert.equal(machines.length, model.nodes.length);
  for (const [i, node] of machines.entries()) {
    assert.equal(node.querySelectorAll('polygon').length, 3);
    assert.equal(node.querySelector('.tn-block-top').getAttribute('points'), '0,-33 30,-18 0,-3 -30,-18');
    assert.equal(node.querySelector('.tn-block-top').getAttribute('fill'), model.nodes[i].color);
    assert.equal(node.querySelector('.tn-ground').getAttribute('fill'), model.nodes[i].color);
    assert.ok(node.querySelector('.tn-ground').getAttribute('rx') > 30);
  }
  assert.ok(machines[2].classList.contains('offline'));
  assert.match(css('network'), /\.tn-machine\.offline\s*\{opacity:\s*\.5/);
  el.innerHTML = draw.sceneSVG({ ...model, nodes: [{ ...model.nodes[0], color: '#f2d' }] });
  assert.equal(el.querySelector('.tn-machine .tn-block-top').getAttribute('fill'), '#f2d', 'preserve supported short machine colours');
  const hostile = { ...model, nodes: [{ ...model.nodes[0], color: '"><script>' }] };
  assert.doesNotMatch(draw.sceneSVG(hostile), /<script>/);
});

test('PG1b LAN and arc endpoints stop at node envelopes and label chips paint above all links', () => {
  const model = networkModel(fixture(), NOW), nodes = draw.sceneNodes(model.nodes);
  const { el } = dom(); el.innerHTML = draw.sceneSVG(model);
  for (const path of [...el.querySelectorAll('.tn-lan'), ...el.querySelectorAll('.tn-arc')]) {
    const nums = path.getAttribute('d').match(/-?\d+(?:\.\d+)?/g).map(Number);
    const index = path.classList.contains('tn-lan') ? 0 : [...el.querySelectorAll('.tn-arc')].indexOf(path);
    const n = nodes[index], [sx, sy] = nums, [ex, ey] = nums.slice(-2);
    assert.ok(Math.abs(((sx - 400) / 48) ** 2 + ((sy - 210) / 20) ** 2 - 1) < .002, 'router edge');
    assert.ok(Math.abs(((ex - n.x * 800) / 44) ** 2 + ((ey - (n.y * 420 - 5)) / 34) ** 2 - 1) < .002, 'machine edge');
  }
  assert.equal(el.querySelectorAll('.tn-label').length, model.nodes.length + 1);
  assert.equal(el.querySelector('.tn-scene').querySelectorAll('text').length, 0, 'labels live outside the scaling SVG');
  assert.doesNotMatch(draw.sceneSVG(model), /style=/, 'chip positions use CSSOM under CSP');
  assert.match(css('network'), /\.tn-label\s*\{[^}]*background:\s*#0[a-f0-9]{5}[;}]/);
  assert.match(css('network'), /\.tn-label\s*\{[^}]*z-index:\s*2/);
});

test('PG1b ribbons keep lane names, units, gaps and time labels in HTML at least 11px', () => {
  const { el } = dom(), lanes = networkModel(fixture(), NOW).latency;
  lanes[1].points = [];
  el.innerHTML = draw.ribbonSVG(lanes, NOW / 1000, 6);
  assert.equal(el.querySelectorAll('.pg-ribbon-label').length, 3);
  assert.equal(el.querySelectorAll('text').length, 0);
  for (const label of ['Alpha', 'Beta', 'Gamma', 'ms', '−60 s', 'now', 'no readings']) assert.ok(el.textContent.includes(label), label);
  assert.match(css('network'), /\.pg-ribbon-label[^}]*font:[^;}]*\b11px/);
  assert.match(css('network'), /\.pg-time-axis[^}]*font:[^;}]*\b11px/);
  assert.match(css('network'), /\.tn-label[^}]*font:[^;}]*\b11px/);
});

test('PG1b Network positions opaque HTML chips on scene coordinates', () => {
  const { el, doc } = dom();
  const h = mountNetwork(el, { now: () => NOW, reducedMotion: () => true });
  h.render(fixture());
  const labels = el.querySelectorAll('.tn-label');
  assert.equal(labels.length, 4);
  assert.equal(labels[0].style.left, '50%');
  assert.equal(labels[0].style.top, '50%');
  assert.equal(labels[1].style.top, '18%');
  assert.equal(labels[1].querySelector('b').textContent, 'Alpha');
  h.destroy(); assert.equal(doc.querySelectorAll('.tn-label').length, 0);
});
