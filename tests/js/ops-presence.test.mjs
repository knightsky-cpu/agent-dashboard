import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { listHTML, models, mount, stackColumns } from '../../skill/assets/ops/js/machines.js';
import { graphModel } from '../../skill/assets/ops/js/dock.js';
import { layoutHolo } from '../../skill/assets/ops/js/holo-layout.js';
import { buildBoard } from '../../skill/assets/ops/js/board.js';
import { counters, dispatch } from '../../skill/assets/ops/js/derive.js';
import { headerHTML } from '../../skill/assets/ops/js/header.js';
import { logHTML } from '../../skill/assets/ops/js/panels.js';
import { esc } from '../../skill/assets/ops/js/fmt.js';
import { dom, fire } from './board-dom.mjs';

const NOW = 1800009600000;
const phone = presence => ({ id: 'phone', name: 'Pocket', presence: { state: 'online', last_seen: null, os: 'iOS', checked: NOW / 1000, ...presence } });
const lab = { id: 'alpha', name: 'Alpha', agents: [{ name: 'lane-1', status: 'busy' }] };
const deps = { liveStatus: a => a.status, liveBasis: () => '', badgeParts: () => ({}) };
const live = (p = {}, more = {}) => reduce(initial(), { type: 'live', now: NOW, body: {
  machines: [phone(p), lab], metrics: {}, ...more,
} }, deps);
const phoneHTML = s => listHTML(s, { expanded: ['phone'], pulsing: ['phone'] }).match(/<section[^>]*data-m="phone"[\s\S]*?<\/section>/)?.[0] || '';

for (const [presence, expected] of [[{}, 'Online'], [{ state: 'offline', last_seen: NOW / 1000 - 720 }, 'Offline · last seen 12 min ago'],
  [{ state: 'offline' }, 'Offline'], [{ state: 'unknown' }, 'Status unknown'],
  [{ state: 'offline', last_seen: NOW / 1000 - 3600 }, 'Offline · last seen 1 h ago'],
  [{ state: 'offline', last_seen: NOW / 1000 + 60 }, 'Offline · last seen 0 min ago'],
  [{ state: 'offline', last_seen: NOW / 1000 - 86400 }, 'Offline · last seen 1 d ago'],
  [{ state: 'offline', last_seen: NOW / 1000 - 172800 }, 'Offline · last seen 2 d ago']]) {
  test('PH1 phone status: ' + expected, () => {
    const html = phoneHTML(live(presence));
    assert.ok(html, 'phone card present');
    assert.equal(html.match(/<p class="presence-status">([^<]*)<\/p>/)?.[1], expected);
    assert.match(html, /iOS/);
    assert.match(html, /📱/);
    assert.doesNotMatch(html, /class="kv"|agents|stale|pulse|class="hd"|aria-expanded|role="button"|tabindex|metrics/);
  });
}
test('PH1d relative age uses liveAt first and checked when liveAt is absent', () => {
  const checked = NOW / 1000 - 3600;
  const current = live({ state: 'offline', last_seen: NOW / 1000 - 720, checked });
  assert.equal(current.liveAt, NOW);
  assert.notEqual(current.liveAt / 1000, checked);
  assert.equal(phoneHTML(current).match(/<p class="presence-status">([^<]*)<\/p>/)?.[1],
    'Offline · last seen 12 min ago');
  const fallback = { ...live({ state: 'offline', last_seen: checked - 720, checked }), liveAt: undefined };
  assert.equal(phoneHTML(fallback).match(/<p class="presence-status">([^<]*)<\/p>/)?.[1],
    'Offline · last seen 12 min ago');
});
test('PH1 phone text escaped and cards sort after lab machines', () => {
  const s = live({}, { machines: [{ ...phone({ os: '<img>' }), name: '<script>"&' }, lab] });
  const html = listHTML(s);
  assert.ok(html.indexOf('data-m="alpha"') < html.indexOf('data-m="phone"'));
  assert.match(phoneHTML(s), /&lt;script&gt;&quot;&amp;/);
  assert.match(phoneHTML(s), /&lt;img&gt;/);
  assert.doesNotMatch(phoneHTML(s), /<script>|<img>/);
  assert.deepEqual(models(s).map(m => m.id), ['alpha', 'phone']);
});
test('PH1c phone id and accessible label escape HTML-special characters', () => {
  const id = 'phone"\'><&', name = 'Pocket"\'><&';
  const s = live({}, { machines: [{ ...phone(), id, name }] });
  const html = listHTML(s);
  assert.ok(html.includes('data-m="' + esc(id) + '"'));
  assert.ok(html.includes('aria-label="' + esc(name + ', Online') + '"'));
  assert.doesNotMatch(html, /data-m="phone"|aria-label="Pocket"/);
});
test('PH1c null phone OS displays OS unknown', () => {
  assert.match(phoneHTML(live({ os: null })), /<span class="os">OS unknown<\/span>/);
});
test('PH1 presence has no agents, host, metrics or stale counts; Graph, Board and Dispatch omit it', () => {
  let s = live({}, { machines: [{ ...phone(), agents: [{ name: 'fake', status: 'busy' }], host: 'private-host' }, lab],
    metrics: { phone: { ok: true, procs: [{ label: 'fake', tool: 'codex' }] } } });
  s = reduce(s, { type: 'snapshot', body: { hosts: { wire: { machine_id: 'phone', stale: true } }, last_id: 0 } });
  assert.deepEqual(s.machines.map(m => m.id), ['alpha']);
  assert.deepEqual(s.presenceMachines.map(m => m.id), ['phone']);
  assert.deepEqual(s.presenceMachines[0].agents, []);
  assert.equal(s.presenceMachines[0].host, undefined);
  assert.equal(s.presenceMachines[0].metrics, undefined);
  assert.equal(s.hosts.phone, undefined);
  assert.equal(counters(s).all, 1);
  assert.deepEqual(graphModel(s).machines.map(m => m.id), ['alpha'], 'Ring arcs');
  assert.deepEqual(layoutHolo(s, NOW).clusters.map(m => m.id), ['alpha'], 'Holo machine buttons');
  assert.equal(buildBoard(s, NOW).rows.length, 1);
  assert.deepEqual(dispatch(s).machines.map(m => m.machine), ['alpha']);
  assert.match(headerHTML(s, NOW, { esc }), /1 agents/);
  assert.doesNotMatch(headerHTML(s, NOW, { esc }), /host stale|Pocket|private-host/);
  assert.doesNotMatch(logHTML(s, {}), /Pocket|private-host/);
  const reset = reduce(s, { type: 'reset' });
  assert.deepEqual(reset.presenceMachines, s.presenceMachines);
});
test('PH1 live/history events for a presence id never create a Run Log row, pulse or agent', () => {
  for (const type of ['event', 'history']) {
    const event = { id: 1, host_id: 'phone', kind: 'tool.start', provenance: 'observed', ts: NOW / 1000,
      data: { harness: 'claude', session_id: 'invented', tool_name: 'Read', tool_use_id: 'tool-1' } };
    const s = reduce(live(), type === 'event' ? { type, id: 1, kind: event.kind, env: event, now: NOW }
      : { type, body: { events: [event] }, now: NOW });
    assert.deepEqual(s.log, []);
    assert.deepEqual(s.pulses, []);
    assert.deepEqual(s.hookAgents, {});
    assert.equal(s.lastId, 1);
  }
});
test('PH1 changing a lab record into presence clears its previous host flags and activity', () => {
  let s = reduce(initial(), { type: 'live', body: { machines: [{ id: 'phone', name: 'Pocket', agents: [] }, lab] }, now: NOW }, deps);
  s = reduce(s, { type: 'snapshot', body: { hosts: { 'old-wire': { machine_id: 'phone', stale: true } }, last_id: 0 } });
  s = reduce(s, { type: 'event', id: 1, env: { host_id: 'old-wire', kind: 'proc.start', provenance: 'observed', ts: NOW / 1000, data: { label: 'fake' } }, now: NOW });
  assert.equal(s.log.length, 1);
  s = reduce(s, { type: 'event', id: 2, env: { host_id: 'old-wire', kind: 'approval.wait', provenance: 'observed', ts: NOW / 1000,
    data: { harness: 'claude', session_id: 'invented', tool_name: 'Read' } }, now: NOW });
  assert.equal(s.awaiting.length, 1);
  s = reduce(s, { type: 'live', body: { machines: [phone(), lab] }, now: NOW }, deps);
  assert.deepEqual(s.hosts, {});
  assert.deepEqual(s.hostMap, {});
  assert.deepEqual(s.log, []);
  assert.deepEqual(s.pulses, []);
  assert.deepEqual(s.sessions, {});
  assert.deepEqual(s.hookAgents, {});
  assert.deepEqual(s.awaiting, []);
  assert.doesNotMatch(headerHTML(s, NOW, { esc }), /host stale/);
});
test('PH1d presence switch clears an actually queued pulse, gap and unknown entry', () => {
  let s = reduce(initial(), { type: 'live', body: { machines: [{ id: 'phone', name: 'Pocket', agents: [] }, lab] }, now: NOW }, deps);
  s = reduce(s, { type: 'snapshot', body: { hosts: {
    'old-wire': { machine_id: 'phone', stale: false },
    phone: { machine_id: null, stale: false },
  }, last_id: 0 } });
  s = reduce(s, { type: 'event', id: 1, env: { host_id: 'old-wire', kind: 'gap', provenance: 'observed',
    ts: NOW / 1000, data: { from_seq: 1, to_seq: 2 } }, now: NOW });
  assert.equal(s.hosts.phone.stale, false);
  assert.equal(s.pulses.length, 1);
  assert.equal(s.pulses[0].host, 'phone');
  assert.equal(s.pulses[0].at, NOW);
  assert.equal(s.breaks.length, 1);
  assert.equal(s.breaks[0].hostId, 'old-wire');
  assert.deepEqual(Object.keys(s.unknown), ['phone']);
  s = reduce(s, { type: 'live', body: { machines: [phone(), lab] }, now: NOW }, deps);
  assert.deepEqual(s.pulses, []);
  assert.deepEqual(s.breaks, []);
  assert.deepEqual(s.unknown, {});
});
test('PH1 phone taps and keyboard do nothing and refresh updates the same compact card', () => {
  const { el, doc } = dom();
  doc.defaultView.getComputedStyle = () => ({ gridTemplateColumns: '300px' });
  let changes = 0;
  const api = mount(el, { view: 'machines', setUi: () => changes++, now: () => NOW });
  api.render(live());
  const node = el.querySelector('[data-m="phone"]');
  assert.ok(node);
  fire(node, 'click'); fire(node, 'keydown', { key: 'Enter' }); fire(node, 'keydown', { key: ' ' });
  assert.equal(changes, 0);
  api.render(live({ state: 'offline', last_seen: NOW / 1000 - 720 }), new Set(['machines']));
  assert.match(el.querySelector('[data-m="phone"]').innerHTML, /Offline · last seen 12 min ago/);
  assert.equal(node.getAttribute('aria-expanded'), null);
  api.destroy();
});
test('PH1c same id repaints both ways between lab and presence, including accessibility and columns', () => {
  const { el, doc } = dom();
  doc.defaultView.getComputedStyle = () => ({ gridTemplateColumns: '300px' });
  let changes = 0;
  const api = mount(el, { view: 'machines', now: () => NOW, setUi: () => changes++ });
  const regular = live({}, { machines: [{ id: 'phone', name: 'Pocket', agents: [] }] });
  const presence = live({}, { machines: [phone()] });
  const node = () => el.querySelector('[data-m="phone"]');
  api.render(regular);
  assert.equal(node().getAttribute('role'), 'button');
  fire(node(), 'keydown', { key: 'Enter' });
  assert.equal(node().getAttribute('aria-expanded'), 'true');
  api.render(presence, new Set(['machines']));
  for (const attr of ['role', 'tabindex', 'aria-expanded']) assert.equal(node().getAttribute(attr), null, attr);
  assert.equal(node().parentElement.classList.contains('presence-column'), true);
  fire(node(), 'keydown', { key: 'Enter' });
  assert.equal(changes, 1);
  api.render(regular, new Set(['machines']));
  assert.equal(node().getAttribute('role'), 'button');
  assert.equal(node().getAttribute('tabindex'), '0');
  assert.equal(node().getAttribute('aria-expanded'), 'true');
  assert.equal(node().parentElement.classList.contains('presence-column'), false);
  fire(node(), 'keydown', { key: 'Enter' });
  assert.equal(changes, 2);
  assert.equal(node().getAttribute('aria-expanded'), 'false');
  api.destroy();
});
test('PH1 multi-column stacking places phones after lab machines including later arrivals', () => {
  const { el, doc } = dom(), positions = new Map();
  const node = (id, presence = false) => { const n = doc.createElement('section'); n.setAttribute('data-m', id); n.className = 'mc' + (presence ? ' presence' : ''); el.append(n); return n; };
  const p = node('phone', true), a = node('alpha'), b = node('bravo');
  stackColumns(el, [a, b, p], 2, positions, 'mc-column');
  const c = node('charlie');
  stackColumns(el, [a, b, c, p], 2, positions, 'mc-column');
  const order = el.querySelectorAll('[data-m]').map(n => n.dataset.m);
  assert.equal(order.at(-1), 'phone');
});

// Geometry contracts for a natural-height card: text wraps inside a shrinking track.
// The existing CSS geometry tests cover the page grid; the lead verifies rendered pixels.
const css = readFileSync(new URL('../../skill/assets/ops/machines.css', import.meta.url), 'utf8');
test('PH2 presence columns inherit ordinary lab column sizing', () => {
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const sizing = ['grid-column', 'grid-column-start', 'grid-column-end', 'width', 'max-width'];
  const declarations = body => new Map(body.split(';').filter(s => s.includes(':')).map(s => {
    const colon = s.indexOf(':');
    return [s.slice(0, colon).trim().toLowerCase(), s.slice(colon + 1).trim()];
  }));
  const ordinary = rules.find(([, selector]) => selector.trim() === '.mc-column');
  assert.ok(ordinary, 'ordinary lab column rule exists');
  const baseline = new Map([['grid-column', 'auto'], ['grid-column-start', 'auto'],
    ['grid-column-end', 'auto'], ['width', 'auto'], ['max-width', 'none'], ...declarations(ordinary[2])]);
  for (const [, selector, body] of rules.filter(([, selector]) => /\.presence-column\b/.test(selector))) {
    for (const [property, value] of declarations(body)) {
      if (sizing.includes(property)) assert.equal(value, baseline.get(property), `${selector.trim()} ${property} matches lab columns`);
    }
  }
});

for (const [width, height] of [[382,562],[669,951],[786,669],[1440,900]]) test(`PH2 phone column follows every lab column ${width}x${height}`, () => {
  const { el, doc } = dom();
  doc.defaultView.getComputedStyle = () => ({ gridTemplateColumns: width < 521 ? `${width - 32}px` : '260px 260px' });
  const api = mount(el, { view: 'machines', now: () => NOW });
  try {
    api.render(live({}, { machines: [phone(), lab, { ...lab, id: 'bravo' }, { ...lab, id: 'charlie' }] }));
    const column = el.querySelector('[data-m="phone"]').parentElement;
    assert.equal(column.classList.contains('mc-column'), true);
    assert.equal(column.classList.contains('presence-column'), true);
    assert.equal(column.parentElement, el, 'phone column is a direct grid child');
    const columns = [...el.children];
    assert.equal(columns.at(-1), column, 'phone column is last');
    for (const id of ['alpha', 'bravo', 'charlie']) {
      const labColumn = el.querySelector(`[data-m="${id}"]`).parentElement;
      assert.equal(labColumn.parentElement, el, `${id} column is a direct grid child`);
      assert.ok(columns.indexOf(labColumn) < columns.indexOf(column), `${id} precedes the phone column`);
    }
  } finally {
    api.destroy();
  }
});

for (const [width, height] of [[382,562],[669,951],[786,669],[1440,900]]) test(`PH1 compact card geometry ${width}x${height}`, () => {
  const { el, doc } = dom();
  doc.defaultView.getComputedStyle = () => ({ gridTemplateColumns: width < 521 ? `${width - 32}px` : '260px 260px' });
  const api = mount(el, { view: 'machines', now: () => NOW });
  api.render(live());
  assert.equal(el.querySelectorAll('[data-m="phone"]').length, 1);
  assert.match(css, /\.mc\.presence\s*\{[^}]*cursor:default/);
  assert.match(css, /\.mc\.presence[^}]*overflow-wrap:anywhere/);
  assert.match(css, /\.mc\.presence \.os\s*\{[^}]*display:block/);
  assert.doesNotMatch(phoneHTML(live()), /style=|height=|width=/);
  api.destroy();
});
