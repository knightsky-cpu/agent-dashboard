import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dom, fire } from './ops-fix-dom.mjs';
import { fixture, NOW, envelope } from './ops-pg-fixture.mjs';
import { mount } from '../../skill/assets/ops/js/machines-view.js';
import { listHTML, mount as mountOverview } from '../../skill/assets/ops/js/machines.js';
import { networkModel } from '../../skill/assets/ops/js/telemetry-model.js';
import { networkHTML } from '../../skill/assets/ops/js/network.js';

function page(hash = '') {
  const p = dom(), win = p.doc.defaultView, calls = [];
  Object.assign(win, {
    location: { pathname: '/view/machines', search: '?k=fixture&extra=keep', hash },
    history: { state: { kept: true }, replaceState(state, title, url) {
      calls.push({ state, title, url }); win.location.hash = url.slice(url.indexOf('#'));
    } },
  });
  return { ...p, win, calls };
}
const ctx = { view: 'machines', now: () => NOW, reducedMotion: () => true };
function warningText(s, now = NOW) {
  const { el } = dom(); el.innerHTML = listHTML(s, { now });
  return el.querySelector('[data-m="alpha"]').querySelector('.vitals-warnings')?.textContent || '';
}
function sample(data = {}, age = 0) {
  const s = fixture(); s.vitals['wire-a'] = [envelope(200, NOW / 1000 - age, data)]; return s;
}

test('PG6 Machines keeps Overview default and all Network panels beside Accounts (MA1)', () => {
  const p = page(), h = mount(p.el, ctx);
  try {
    h.render(fixture());
    assert.deepEqual(p.el.querySelectorAll('[data-machines-view]').map(n => n.textContent), ['Overview', 'Network', 'Accounts', 'Deploy']);
    assert.deepEqual(p.el.querySelectorAll('[data-machines-panel]').map(n => n.dataset.machinesPanel), ['overview', 'network', 'accounts', 'deploy']);
    assert.equal(p.el.querySelector('[data-machines-panel="overview"]').hidden, false);
    fire(p.el.querySelector('[data-machines-view="network"]'), 'click');
    const network = p.el.querySelector('[data-machines-panel="network"]');
    assert.equal(network.hidden, false);
    assert.deepEqual(network.querySelectorAll('.pg-panel h3').map(n => n.textContent),
      ['Throughput', 'Peers', 'Latency / jitter / loss', 'Latency history', 'Traffic', 'Tailnet health']);
    assert.ok(network.querySelector('.tn-scene'));
    assert.equal(network.querySelectorAll('[data-network-mode]').length, 3);
  } finally { h.destroy(); }
});

for (const initial of [true, false]) test(`PG6 old #telemetry links normalize to #overview (initial=${initial})`, () => {
  const p = page(initial ? '#telemetry' : '#network'), h = mount(p.el, ctx);
  try {
    h.render(fixture());
    if (!initial) { p.win.location.hash = '#telemetry'; fire(p.doc, 'hashchange'); }
    assert.equal(p.el.querySelector('[data-machines-panel="overview"]').hidden, false);
    assert.equal(p.win.location.hash, '#overview');
    assert.deepEqual(p.calls, [{ state: { kept: true }, title: '', url: '/view/machines?k=fixture&extra=keep#overview' }]);
  } finally { h.destroy(); }
});

for (const [label, data, below] of [
  ['Disk 90% full', { disk: { used: 90, total: 100 } }, { disk: { used: 89.99, total: 100 } }],
  ['CPU 85 °C', { temp: { cpu_c: 85 } }, { temp: { cpu_c: 84.99 } }],
  ['Memory pressure', { mem: { pressure: 'warn' } }, { mem: { pressure: 'normal' } }],
]) test(`PG6 Overview warning threshold: ${label}`, () => {
  assert.equal(warningText(sample(data)), label);
  assert.equal(warningText(sample(below)), '');
});

test('PG6 vitals warning freshness is >30 seconds or a stale host, only after vitals', () => {
  assert.equal(warningText(sample({}, 30)), '');
  assert.equal(warningText(sample({}, 30.001)), 'Vitals stale');
  const s = sample(); s.hosts.alpha.stale = true;
  assert.equal(warningText(s), 'Vitals stale');
  for (const vitals of [{}, { 'wire-a': [] }]) assert.equal(warningText({ ...s, vitals }), '');
  assert.equal(warningText({ ...s, hosts: {} }), '', 'unmapped readings are not another machine’s vitals');
});

test('PG6 warnings combine from newest timestamp, resolve equal timestamps by id and clear with healthy data', () => {
  const s = sample({ disk: { used: 95, total: 100 }, temp: { cpu_c: 91 }, mem: { pressure: 'critical' } }, 31);
  const text = warningText(s);
  for (const label of ['Disk 95% full', 'CPU 91 °C', 'Memory pressure', 'Vitals stale']) assert.ok(text.includes(label), label);
  s.vitals['wire-a'].unshift(envelope(201, NOW / 1000, {}));
  assert.equal(warningText(s), '', 'timestamp wins over array order');
  s.vitals['wire-a'].push(envelope(202, NOW / 1000, { mem: { pressure: 'elevated' } }));
  assert.equal(warningText(s), 'Memory pressure');
});

test('PG6 missing or invalid sensors do not fabricate warnings or use older Overview metrics', () => {
  for (const data of [{}, { disk: { used: 90, total: 0 } }, { disk: { used: null, total: 100 } },
    { disk: { used: Infinity, total: 100 } }, { temp: { cpu_c: NaN } }, { temp: { cpu_c: '85' } },
    { mem: { pressure: null } }, { mem: {} }]) assert.equal(warningText(sample(data)), '');
});

for (const view of ['ops', 'machines']) test(`PG6 ${view} warning updates retain card, warning and detail nodes through patchHTML`, () => {
  const { el } = dom(); let wall = NOW;
  const h = mountOverview(el, { ...ctx, view, now: () => wall });
  try {
    const s = sample({ disk: { used: 90, total: 100 } }); h.render(s);
    const card = el.querySelector('[data-m="alpha"]'), warning = card.querySelector('.vitals-warnings');
    assert.ok(warning);
    const header = card.querySelector('header'), details = card.querySelector('.hd');
    const next = sample({ disk: { used: 91, total: 100 } }); h.render(next, new Set(['machines']));
    assert.equal(el.querySelector('[data-m="alpha"]'), card);
    assert.equal(card.querySelector('.vitals-warnings'), warning);
    assert.equal(card.querySelector('header'), header); assert.equal(card.querySelector('.hd'), details);
    assert.equal(warning.textContent, 'Disk 91% full');
    wall += 31000; h.render(next, new Set(['hosts']));
    assert.match(warning.textContent, /Vitals stale/);
    h.render(sample(), new Set(['machines']));
    assert.equal(card.querySelector('.vitals-warnings').textContent, 'Vitals stale');
    wall = NOW; h.render(sample(), new Set(['machines']));
    assert.equal(card.querySelector('.vitals-warnings'), null);
  } finally { h.destroy(); }
});

test('PG6 router readings remain fresh at 29/30 s and expire at 31 s, including host flags', () => {
  const s = fixture();
  for (const age of [29, 30]) {
    const n = networkModel(s, NOW + age * 1000);
    assert.equal(n.routerMs, 5); assert.equal(n.nodes[0].lan, true);
  }
  const n = networkModel(s, NOW + 31000);
  assert.equal(n.routerMs, null); assert.equal(n.nodes[0].lan, false);
  s.hosts.alpha.stale = true;
  assert.equal(networkModel(s, NOW + 29000).nodes[0].gateway, null);
});

test('PG6 a ten-second vitals feed leaves Network panels and timestamp-based latency history intact', () => {
  const s = fixture();
  s.vitals['wire-a'] = Array.from({ length: 7 }, (_, i) => envelope(200 + i, NOW / 1000 - 60 + i * 10, { gw_ms: i }));
  assert.equal(networkModel(s, NOW + 29000).nodes[0].gateway, 6);
  s.tailnetHistory = Array.from({ length: 7 }, (_, i) => ({ at: NOW / 1000 - 60 + i * 10, peers: [{ machine: 'alpha', ms: i }] }));
  assert.equal(networkModel(s, NOW).latency[0].points.length, 7);
  const { el } = dom(); el.innerHTML = networkHTML(s, 'both', NOW);
  assert.equal(el.querySelectorAll('[data-ribbon="alpha"]').length, 1);
  assert.equal(el.querySelectorAll('.pg-panel').length, 6);
});

test('PG6 removes the Telemetry view assets and boot references while retaining Network', () => {
  const root = new URL('../../skill/assets/ops/', import.meta.url);
  assert.equal(existsSync(new URL('js/telemetry.js', root)), false);
  assert.equal(existsSync(new URL('telemetry.css', root)), false);
  const index = readFileSync(new URL('index.html', root), 'utf8');
  assert.doesNotMatch(index, /\btelemetry\b(?!-model|-draw)/);
  const css = readFileSync(new URL('machines.css', root), 'utf8');
  assert.match(css, /\.vitals-warnings\s*\{[^}]*color:\s*var\(--wait\)/);
});

test('PG6 full or over-capacity disks still warn at their measured ratio', () => {
  assert.equal(warningText(sample({ disk: { used: 100, total: 100 } })), 'Disk 100% full');
  assert.equal(warningText(sample({ disk: { used: 105, total: 100 } })), 'Disk 105% full');
});
