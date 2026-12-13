import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { networkHTML } from '../../skill/assets/ops/js/network.js';

const UNKNOWN = 'Unknown (could not read Serve)';
const render = (patch) => {
  const s = fixture();
  Object.assign(s.network.tailnet, patch);
  return networkHTML(s, 'both', NOW);
};
const health = html => html.match(/<[^>]*tn-health[^>]*>/)[0];
const rowOf = (html, label) => html.match(new RegExp(label + '[\\s\\S]*?</div>'))[0];

test('FX-r null funnel_off and serve_tailnet_only render Unknown with pg-warn', () => {
  const html = render({ funnel_off: null, serve_tailnet_only: null });
  assert.ok(rowOf(html, 'Funnel off').includes(UNKNOWN));
  assert.ok(rowOf(html, 'Tailnet only').includes(UNKNOWN));
  assert.doesNotMatch(html, /Funnel is on|Not tailnet only/);
  assert.match(health(html), /pg-warn/);
});

test('FX-r either field null keeps the panel caution style', () => {
  assert.match(health(render({ funnel_off: null })), /pg-warn/);
  assert.match(health(render({ serve_tailnet_only: null })), /pg-warn/);
});

test('FX-r a real false keeps Funnel is on / Not tailnet only with pg-warn', () => {
  const html = render({ funnel_off: false, serve_tailnet_only: false });
  assert.match(html, /Funnel is on/); assert.match(html, /Not tailnet only/);
  assert.doesNotMatch(html, /Unknown \(could not read Serve\)/);
  assert.match(health(html), /pg-warn/);
});

test('FX-r true renders yes without pg-warn', () => {
  const html = render({ funnel_off: true, serve_tailnet_only: true });
  assert.doesNotMatch(html, /Unknown \(could not read Serve\)|Funnel is on|Not tailnet only/);
  assert.doesNotMatch(health(html), /pg-warn/);
});

const renderWith = (tailnet) => {
  const s = fixture();
  s.network.tailnet = tailnet;
  return networkHTML(s, 'both', NOW);
};

test('FX-r a missing tailnet snapshot shows dashes, no Unknown, no pg-warn', () => {
  const html = renderWith(null);
  assert.doesNotMatch(html, /Unknown/);
  assert.match(rowOf(html, 'Funnel off'), /—/);
  assert.match(rowOf(html, 'Tailnet only'), /—/);
  assert.doesNotMatch(health(html), /pg-warn/);
});

test('FX-r absent funnel_off and serve_tailnet_only show dashes, no Unknown, no pg-warn', () => {
  const html = renderWith({});
  assert.doesNotMatch(html, /Unknown/);
  assert.match(rowOf(html, 'Funnel off'), /—/);
  assert.match(rowOf(html, 'Tailnet only'), /—/);
  assert.doesNotMatch(health(html), /pg-warn/);
});
