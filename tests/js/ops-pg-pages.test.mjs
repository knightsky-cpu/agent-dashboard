import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom, fire } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { planFor } from '../../skill/assets/ops/js/views.js';
import { headerHTML } from '../../skill/assets/ops/js/header.js';
import { AREAS, viewLayout } from '../../skill/assets/ops/js/tiers.js';
const network = await import('../../skill/assets/ops/js/network.js').catch(() => ({}));
const ctx = () => ({ view: 'machines', now: () => NOW, reducedMotion: () => true, dpr: () => 1 });

test('PG1 navigation and view plans boot the focused Machines wrapper and network page', () => {
  assert.ok(AREAS.includes('network'));
  assert.equal(planFor('network').regions[0].module, 'network');
  assert.equal(planFor('network').events, true);
  assert.equal(planFor('network').scroll, true);
  assert.equal(planFor('machines').regions[0].module, 'machines-view');
  assert.equal(planFor('ops').regions[0].module, 'machines', 'existing Ops overview unchanged');
  assert.match(headerHTML(fixture(), NOW, { search: '?k=fixture' }), /\/view\/machines\?k=fixture#network/);
  for (const [w, h] of [[786, 669], [669, 951], [382, 562], [1440, 900]]) assert.ok(viewLayout('network', w, h).bodyW <= w);
});

test('PG1 Network has all panels, honest absent/loss/health states and keyboard-native mode buttons', () => {
  assert.equal(typeof network.networkHTML, 'function', 'Network renderer must exist');
  const s = fixture(), html = network.networkHTML(s, 'both', NOW);
  for (const text of ['Throughput', 'Peers', 'Latency', 'Jitter', 'Loss', 'Latency history', 'Traffic', 'Tailnet health', 'Funnel off', 'Tailnet only', 'Relay 1', 'Key expiry', 'Version']) assert.ok(html.includes(text), text);
  assert.match(html, /Loss[\s\S]*?—/);
  assert.match(network.networkHTML({ ...s, network: null }, 'both', NOW), /Tailnet data unavailable/);
  s.network.tailnet.funnel_off = false; s.network.tailnet.health = ['<img onerror=x>'];
  const unsafe = network.networkHTML(s, 'both', NOW);
  assert.match(unsafe, /Funnel is on/); assert.doesNotMatch(unsafe, /<img/);
  const { el } = dom(), h = network.mount(el, { ...ctx(), view: 'network' });
  h.render(fixture(), new Set(['machines']));
  fire(el.querySelector('[data-network-mode="lan"]'), 'click');
  assert.equal(el.querySelector('[data-network-mode="lan"]').getAttribute('aria-pressed'), 'true');
  assert.equal(el.querySelectorAll('.tn-arc').length, 0);
  h.render(fixture(), new Set(['machines']));
  assert.equal(el.querySelector('[data-network-mode="lan"]').getAttribute('aria-pressed'), 'true');
  h.destroy(); assert.equal(el.innerHTML, '');
});

test('PG1 responsive styles stack panels over the plain page background', () => {
  const networkCSS = readFileSync(new URL('../../skill/assets/ops/network.css', import.meta.url), 'utf8');
  assert.match(networkCSS, /@media\s*\(max-width:\s*600px\)/);
  assert.match(networkCSS, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.doesNotMatch(networkCSS, /tn-fabric|position:\s*fixed/);
  assert.match(networkCSS, /@media\s*\(max-width:\s*1000px\)/);
});
