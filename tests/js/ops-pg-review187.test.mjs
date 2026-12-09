import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom, fire } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { bytes, rate, median, networkModel } from '../../skill/assets/ops/js/telemetry-model.js';
import { drawWave, sceneSVG, sceneNodes, positionSceneLabels } from '../../skill/assets/ops/js/telemetry-draw.js';
import { telemetryHTML, mount as mountTelemetry } from '../../skill/assets/ops/js/telemetry.js';
import { networkHTML, mount as mountNetwork } from '../../skill/assets/ops/js/network.js';
import { mount as mountMachines } from '../../skill/assets/ops/js/machines-view.js';

function recordingCanvas() {
  const arcs = [];
  const ctx = new Proxy({}, { set: () => true, get: (_, k) => (...args) => { if (k === 'arc') arcs.push(args); } });
  return { ctx, arcs };
}
function clockedDOM() {
  const page = dom(), timers = new Map(), mediaListeners = new Set();
  let time = 0, id = 0;
  Object.assign(page.doc.defaultView, {
    performance: { now: () => time },
    setTimeout(fn, ms) { timers.set(++id, { fn, ms }); return id; },
    clearTimeout(key) { timers.delete(key); },
    matchMedia: () => ({ addEventListener: (_, fn) => mediaListeners.add(fn), removeEventListener: (_, fn) => mediaListeners.delete(fn) }),
  });
  return { ...page, timers, mediaListeners, tick() {
    assert.equal(timers.size, 1);
    const [key, timer] = [...timers][0]; timers.delete(key); time += timer.ms; timer.fn();
  } };
}
const data = s => s.vitals['wire-a'].at(-1).data;
const renderTelemetry = s => telemetryHTML(s, 'alpha', NOW);
const panelText = (html, heading) => {
  const { el } = dom(); el.innerHTML = html;
  return el.querySelectorAll('.pg-panel').find(p => p.querySelector('h3').textContent === heading).textContent;
};

test('PG1c F1 receive and transmit particles stay on canvas through long and epoch-scale uptimes', () => {
  for (const key of ['rx_bps', 'tx_bps']) for (const time of [0, 2, 58, 90, 3600, 86400, NOW / 1000]) {
    const { ctx, arcs } = recordingCanvas(); drawWave(ctx, 480, 110, { [key]: 1000 }, time, false);
    assert.equal(arcs.length, 308);
    assert.ok(arcs.every(([x, y]) => x >= 0 && x < 480 && Number.isFinite(y)), key + ' at ' + time);
    assert.ok(Math.max(...arcs.map(a => a[0])) - Math.min(...arcs.map(a => a[0])) > 450, 'wave spans canvas');
  }
});

test('PG1c F2 invalid and out-of-Date-range last-seen values stay unknown without crashing', () => {
  for (const value of [8.64e12 + 1, 1e13, Number.MAX_VALUE, Infinity, NaN, -1, null, undefined, 'later']) {
    const s = fixture(); s.network.tailnet.peers[0].last_seen = value;
    assert.match(networkHTML(s, 'both', NOW), /Last seen<\/span><b>—<\/b>/, String(value));
  }
  for (const [value, label] of [[0, '00:00:00'], [NOW / 1000, new Date(NOW).toISOString().slice(11, 19)], [8.64e12, '00:00:00']]) {
    const s = fixture(); s.network.tailnet.peers[0].last_seen = value;
    assert.ok(networkHTML(s, 'both', NOW).includes('Last seen</span><b>' + label + ' UTC</b>'));
  }
});

test('PG1c F3 fractional bytes and rates retain base units', () => {
  for (const value of [.001, .5, .999, 0, 1, 1023]) {
    assert.equal(bytes(value), value.toFixed(0) + ' B');
    assert.equal(rate(value), value.toFixed(0) + ' B/s');
  }
  assert.equal(bytes(1024), '1.0 KiB'); assert.equal(rate(1024 ** 2), '1.0 MiB/s');
  for (const value of [-1, NaN, Infinity, null]) { assert.equal(bytes(value), '—'); assert.equal(rate(value), '—'); }
});

test('PG1c F4 power source uses only own enum labels', () => {
  for (const source of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'other', null, undefined]) {
    const s = fixture(); data(s).power.source = source;
    assert.match(panelText(renderTelemetry(s), 'Power'), /Source unknown/, String(source));
  }
  for (const [source, label] of [['gpu', 'GPU board'], ['package', 'Package'], ['battery', 'Battery discharge']]) {
    const s = fixture(); data(s).power.source = source;
    assert.ok(panelText(renderTelemetry(s), 'Power').includes(label));
  }
});

test('PG1c F5 invalid fan readings do not claim sensor access', () => {
  for (const fans_rpm of [[NaN], [null, -1, Infinity, 'fast'], 'bad', { length: 1 }, null, undefined, []]) {
    const s = fixture(); data(s).temp = { fans_rpm };
    assert.match(panelText(renderTelemetry(s), 'Thermal'), /no sensor access/, JSON.stringify(fans_rpm));
  }
});
test('PG1c F5 fans retain valid zero and mixed readings, independently of temperature sensors', () => {
  const s = fixture(); data(s).temp = { fans_rpm: [null, 0, NaN, 1200, -2] };
  assert.match(panelText(renderTelemetry(s), 'Thermal'), /Fans0 \/ 1200 RPM/);
  for (const key of ['cpu_c', 'gpu_c']) {
    data(s).temp = { [key]: 0, fans_rpm: 'bad' };
    const text = panelText(renderTelemetry(s), 'Thermal');
    assert.ok(text.includes('0.0°C')); assert.ok(text.includes('Fans—'));
  }
});

for (const [name, mount] of [['Telemetry', mountTelemetry], ['Network', mountNetwork]]) {
  test('PG1c F6 ' + name + ' patches only first render or machines/hosts/ui changes', () => {
    const { el, doc } = dom(); let patches = 0;
    const create = doc.createElement.bind(doc);
    doc.createElement = tag => { patches++; return create(tag); };
    const h = mount(el, { now: () => NOW, reducedMotion: () => true });
    try {
      let s = fixture();
      h.render(s, new Set(['pulses'])); assert.ok(patches > 0, 'first render still paints');
      for (const flags of [[], ['pulses'], ['log'], ['agents'], ['pulses', 'log', 'agents']]) {
        patches = 0; s = { ...s }; h.render(s, new Set(flags));
        assert.equal(patches, 0, 'ignored ' + flags);
      }
      for (const key of ['machines', 'hosts', 'ui']) {
        patches = 0; h.render(s, new Set([key])); assert.ok(patches > 0, key);
      }
      patches = 0; h.render(s); assert.ok(patches > 0, 'omitted flags paint');
      // Local controls must use the latest state, even after an ignored frame.
      const next = fixture(); next.machines[0].name = 'Updated';
      h.render(next, new Set(['pulses'])); patches = 0;
      fire(el.querySelector(name === 'Telemetry' ? '[data-machine-tab="alpha"]' : '[data-network-mode="lan"]'), 'click');
      assert.ok(patches > 0); assert.ok(el.textContent.includes('Updated'));
    } finally { h.destroy(); }
  });
}

test('PG1c F7 null current peers leave valid readings and unknown configured peers intact', () => {
  const s = fixture(); s.network.tailnet.peers.unshift(null);
  s.network.tailnet.peers[2] = null;
  const n = networkModel(s, NOW);
  assert.equal(n.nodes[0].peer.ms, 4); assert.equal(n.nodes[1].peer, null);
  assert.equal(n.nodes[1].lan, false); assert.equal(n.rx, 2000);
  assert.ok(networkHTML(s, 'both', NOW).includes('unknown'));
});
test('PG1c F7 null history peers and invalid peer lists produce gaps and retain valid RTT', () => {
  const s = fixture(); s.tailnetHistory = [
    { at: NOW / 1000 - 10, peers: [null, { machine: 'alpha', ms: 8 }] },
    { at: NOW / 1000 - 5, peers: null }, { at: NOW / 1000, peers: 'bad' },
  ];
  assert.deepEqual(networkModel(s, NOW).latency[0].points.map(p => p.value), [8, null, null]);
});
test('PG1c F7 null relays and malformed relay lists cannot break health rendering', () => {
  for (const relays of [[null, { label: 'Relay 2', ms: 7 }], null, 'bad', { length: 1 }]) {
    const s = fixture(); s.network.tailnet.netcheck.relays = relays;
    const html = networkHTML(s, 'both', NOW);
    assert.ok(html.includes('Tailnet health'));
    if (Array.isArray(relays)) assert.ok(html.includes('Relay 2</span><b>7.0 ms'));
  }
});
test('PG1c F7 battery percentages follow the existing 0–100 validity policy', () => {
  for (const pct of [1e308, 101, -1, NaN, Infinity, null, undefined]) {
    const s = fixture(); data(s).battery = { pct, charging: true };
    assert.match(panelText(renderTelemetry(s), 'System health'), /Battery— · charging/, String(pct));
  }
  for (const pct of [0, 50, 100]) for (const charging of [false, true]) {
    const s = fixture(); data(s).battery = { pct, charging };
    assert.ok(panelText(renderTelemetry(s), 'System health').includes('Battery' + pct + '% · ' + (charging ? 'charging' : 'discharging')));
  }
});
test('PG1c F7 median avoids overflow and keeps ordinary and tiny measured readings', () => {
  assert.equal(median([1e308, 1e308]), 1e308);
  assert.equal(median([1e308, 1.6e308]), 1.3e308);
  assert.equal(median([Number.MIN_VALUE, Number.MIN_VALUE]), Number.MIN_VALUE);
  assert.equal(median([8, 2]), 5); assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([null, NaN, Infinity, -1]), null);
  assert.equal(median([null, 0, NaN]), 0);
});

test('PG1c F8 live-poll tailnet history survives hub reset and store replacement', () => {
  const s = fixture();
  for (const action of [{ type: 'reset' }, { type: 'snapshot', body: { store_id: 'replacement', last_id: 0, hosts: {} } }]) {
    const next = reduce(s, action, {});
    assert.equal(next.network, s.network); assert.equal(next.tailnetHistory, s.tailnetHistory);
    assert.deepEqual(next.vitals, {});
  }
  const absent = reduce(s, { type: 'live', body: { machines: [], network: null } }, {});
  assert.deepEqual(absent.tailnetHistory, []); assert.deepEqual(initial().tailnetHistory, []);
});

test('PG1c F10 returning to Overview tears down telemetry timers and listeners before remount', () => {
  const p = clockedDOM(), h = mountMachines(p.el, { now: () => NOW, reducedMotion: () => false });
  try {
    h.render(fixture());
    const listeners = () => p.doc.handlers.visibilitychange?.size || 0;
    const baseline = listeners();
    for (let i = 0; i < 2; i++) {
      fire(p.el.querySelector('[data-machines-view="telemetry"]'), 'click');
      const panel = p.el.querySelector('[data-machines-panel="telemetry"]');
      assert.equal(p.timers.size, 1); assert.equal(listeners(), baseline + 1); assert.equal(p.mediaListeners.size, 1);
      assert.equal(panel.handlers.click.size, 1);
      fire(p.el.querySelector('[data-machines-view="overview"]'), 'click');
      assert.equal(p.timers.size, 0); assert.equal(listeners(), baseline); assert.equal(p.mediaListeners.size, 0);
      assert.equal(panel.handlers.click.size, 0); assert.equal(panel.innerHTML, '');
      fire(p.doc, 'visibilitychange'); assert.equal(p.timers.size, 0);
    }
  } finally { h.destroy(); }
});

test('PG1c F11 mounted wave stops traffic particles for stale age and stale host flags, then resumes', () => {
  const p = clockedDOM(); let wall = NOW;
  const h = mountTelemetry(p.el, { now: () => wall, reducedMotion: () => false });
  try {
    const s = fixture(); h.render(s);
    const { ctx, arcs } = recordingCanvas(); p.el.querySelector('.pg-wave').getContext = () => ctx;
    p.tick(); assert.equal(arcs.length, 616);
    arcs.length = 0; wall = NOW + 11000; p.tick(); assert.equal(arcs.length, 0, 'stale age');
    wall = NOW; h.render({ ...s, hosts: { ...s.hosts, alpha: { ...s.hosts.alpha, stale: true } } });
    p.tick(); assert.equal(arcs.length, 0, 'stale host');
    h.render(s); p.tick(); assert.equal(arcs.length, 616, 'fresh data resumes');
  } finally { h.destroy(); }
});

test('PG1c scene chips size to one-line text instead of shrinking with the scene', () => {
  const css = readFileSync(new URL('../../skill/assets/ops/network.css', import.meta.url), 'utf8');
  const rule = css.match(/\.tn-label\s*\{([^}]+)\}/)[1];
  assert.match(rule, /width:\s*max-content/); assert.match(rule, /white-space:\s*nowrap/);
  assert.doesNotMatch(rule, /max-width:\s*30%|overflow-wrap:\s*anywhere/);
});
test('PG1c scene chips attach to their own scaled block edges at all sizes and through resize', () => {
  for (const [width, height] of [[382, 562], [786, 669], [669, 951], [1440, 900]]) for (const count of [3, 5]) {
    const model = networkModel(fixture(), NOW);
    model.nodes = Array.from({ length: count }, (_, i) => ({ ...model.nodes[i % 3], id: 'node-' + i }));
    const { el } = dom(); el.innerHTML = sceneSVG(model);
    const wrap = el.querySelector('.tn-scene-wrap'), svg = el.querySelector('.tn-scene');
    const nodes = [{ x: .5, y: .5 }, ...sceneNodes(model.nodes)];
    for (const letterbox of [0, 60]) {
      const w = width - 48, h = w * 420 / 800 + letterbox;
      wrap.getBoundingClientRect = () => ({ left: 18, top: height / 4, width: w, height: h });
      svg.getBoundingClientRect = wrap.getBoundingClientRect;
      positionSceneLabels(el);
      const scale = Math.min(w / 800, h / 420);
      el.querySelectorAll('.tn-label').forEach((label, i) => {
        const node = nodes[i], above = i > 0 && node.y < .5;
        const edge = i === 0 ? 20 : above ? -33 : 23;
        const expectedX = (w - 800 * scale) / 2 + node.x * 800 * scale;
        const expectedY = (h - 420 * scale) / 2 + (node.y * 420 + edge) * scale + (above ? -6 : 6);
        assert.equal(label.style.left.endsWith('px'), true);
        assert.ok(Math.abs(parseFloat(label.style.left) - expectedX) < .02);
        assert.ok(Math.abs(parseFloat(label.style.top) - expectedY) < .02, 'chip edge remains 6px from block');
      });
    }
  }
});

test('PG1c mounted Network repositions chips on resize without a feed patch (coverage)', () => {
  const { el } = dom(), h = mountNetwork(el, { now: () => NOW, reducedMotion: () => true });
  try {
    h.render(fixture());
    const wrap = el.querySelector('.tn-scene-wrap'), svg = el.querySelector('.tn-scene');
    let width = 700;
    wrap.getBoundingClientRect = () => ({ left: 12, top: 30, width, height: width * 420 / 800 });
    svg.getBoundingClientRect = wrap.getBoundingClientRect;
    for (width of [700, 334, 621, 1000]) {
      h.resize();
      const labels = el.querySelectorAll('.tn-label');
      assert.equal(parseFloat(labels[0].style.left), width / 2);
      assert.ok(Math.abs(parseFloat(labels[1].style.top) - ((.18 * 420 - 33) * width / 800 - 6)) < .01);
    }
  } finally { h.destroy(); }
});
