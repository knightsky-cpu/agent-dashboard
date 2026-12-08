import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom, fire } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { planFor } from '../../skill/assets/ops/js/views.js';
import { headerHTML } from '../../skill/assets/ops/js/header.js';
import { AREAS, viewLayout } from '../../skill/assets/ops/js/tiers.js';
const telemetry = await import('../../skill/assets/ops/js/telemetry.js').catch(() => ({}));
const machines = await import('../../skill/assets/ops/js/machines-view.js').catch(() => ({}));
const network = await import('../../skill/assets/ops/js/network.js').catch(() => ({}));
const ctx = () => ({ view: 'machines', now: () => NOW, reducedMotion: () => true, dpr: () => 1 });

test('PG1 navigation and view plans boot the focused telemetry wrapper and network page', () => {
  assert.ok(AREAS.includes('network'));
  assert.equal(planFor('network').regions[0].module, 'network');
  assert.equal(planFor('network').events, true);
  assert.equal(planFor('network').scroll, true);
  assert.equal(planFor('machines').regions[0].module, 'machines-view');
  assert.equal(planFor('ops').regions[0].module, 'machines', 'existing Ops overview unchanged');
  assert.match(headerHTML(fixture(), NOW, { search: '?k=fixture' }), /\/view\/network\?k=fixture/);
  for (const [w, h] of [[786, 669], [669, 951], [382, 562], [1440, 900]]) assert.ok(viewLayout('network', w, h).bodyW <= w);
});

test('PG1 btop uses the configured terminal origin and encodes machine, without dashboard key', () => {
  assert.equal(typeof telemetry.btopHref, 'function', 'btop link builder must exist');
  assert.equal(telemetry.btopHref('https://terminal.example.test', 'alpha'), 'https://terminal.example.test/#open=alpha&run=btop');
  assert.equal(telemetry.btopHref('https://terminal.example.test', 'a&run=other'), 'https://terminal.example.test/#open=a%26run%3Dother&run=btop');
  for (const origin of ['', 'http://terminal.example.test', 'javascript:alert(1)', 'https://terminal.example.test/path'])
    assert.equal(telemetry.btopHref(origin, 'alpha'), null);
});

test('PG1 telemetry displays all named panels, measured zero and honest gaps safely', () => {
  assert.equal(typeof telemetry.telemetryHTML, 'function', 'telemetry renderer must exist');
  const s = fixture(), html = telemetry.telemetryHTML(s, 'alpha', NOW);
  for (const text of ['CPU', 'GPU', 'Memory', 'Performance', 'Network flow', 'ms to router', 'Thermal', 'Storage', 'Power', 'Per-core load', 'System health', 'Uptime', 'Load averages', 'GPU board']) assert.ok(html.includes(text), text);
  assert.match(html, /0%/); assert.match(html, /52.0°C/);
  const missing = telemetry.telemetryHTML(s, 'beta', NOW);
  assert.match(missing, /no sensor access/); assert.match(missing, /no power reading/); assert.match(missing, /—/);
  assert.doesNotMatch(missing, />0%<|>0 W</);
  s.machines[0].name = '<img onerror=x>';
  assert.doesNotMatch(telemetry.telemetryHTML(s, 'alpha', NOW), /<img|style=/);
});

test('PG1 Machines switch defaults to existing Overview, keeps selection and tears down', () => {
  assert.equal(typeof machines.mount, 'function', 'Machines view wrapper must exist');
  const { el } = dom(), handle = machines.mount(el, ctx());
  const s = fixture(); handle.render(s, new Set(['machines']));
  const overview = el.querySelector('[data-machines-panel="overview"]');
  assert.ok(overview.querySelector('.mc'));
  fire(el.querySelector('[data-machines-view="telemetry"]'), 'click');
  assert.ok(el.querySelector('[data-machine-tab="alpha"]'));
  fire(el.querySelector('[data-machine-tab="beta"]'), 'click');
  assert.equal(el.querySelector('[data-machine-tab="beta"]').getAttribute('aria-pressed'), 'true');
  handle.render(s, new Set(['machines']));
  assert.equal(el.querySelector('[data-machine-tab="beta"]').getAttribute('aria-pressed'), 'true');
  fire(el.querySelector('[data-machines-view="overview"]'), 'click');
  assert.ok(overview.querySelector('.mc'));
  assert.equal(overview.hidden, false);
  handle.destroy(); assert.equal(el.innerHTML, '');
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

test('PG1 responsive styles stack panels and pin the fabric across the window', () => {
  const css = readFileSync(new URL('../../skill/assets/ops/telemetry.css', import.meta.url), 'utf8');
  const networkCSS = readFileSync(new URL('../../skill/assets/ops/network.css', import.meta.url), 'utf8');
  assert.match(css, /@media\s*\(max-width:\s*600px\)/);
  assert.match(css, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(networkCSS, /position:\s*fixed/); assert.match(networkCSS, /inset:\s*0/);
  assert.match(networkCSS, /@media\s*\(max-width:\s*1000px\)/);
});
