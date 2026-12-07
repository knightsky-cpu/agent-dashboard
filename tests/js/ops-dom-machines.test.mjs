// Machine blocks (docs/p4-design.md §5, §6): the pure HTML-building helpers of machines.js.
// State comes from the fixtures through store.reduce with the classic template's @pure:status block,
// exactly as the store tests build it. The DOM mount itself is covered by the headless checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { PAL } from '../../skill/assets/ops/js/fmt.js';
import {
  cpuGauge, gpuGauge, memGauge, detailRows, hhmm, machineModel, cardHTML, listHTML,
  machinePulses, toggleDetails, expandedSet, gridStyle, PULSE_MS, EMPTY, mount,
} from '../../skill/assets/ops/js/machines.js';

const read = name => readFileSync(new URL('../fixtures/p4/' + name, import.meta.url), 'utf8');
const json = name => JSON.parse(read(name));
const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
const deps = (() => {
  const begin = '// @pure:status begin', end = '// @pure:status end';
  const block = template.slice(template.indexOf(begin) + begin.length, template.indexOf(end));
  return vm.runInContext(block + '\n;({ liveStatus, liveBasis, badgeParts })', vm.createContext({ LIVE: true }));
})();

const NOW = 1796551400000;
const run = (s, a) => reduce(s, a, deps);
const live = (body = json('live-basic.json')) => run(initial(), { type: 'live', body, now: NOW });
const withSnap = () => run(live(), { type: 'snapshot', body: json('snapshot-basic.json'), now: NOW });
const events = () => read('events-basic.jsonl').split('\n').filter(Boolean).map(l => JSON.parse(l));
const withEvents = (s = withSnap(), now = NOW) => events().reduce((st, e) => run(st, { type: 'event', id: e.id, kind: e.kind, env: e, now }), s);
const card = (html, id) => {
  const i = html.indexOf('data-m="' + id + '"');
  assert.ok(i >= 0, 'card ' + id + ' present');
  const start = html.lastIndexOf('<section', i), stop = html.indexOf('</section>', i);
  return html.slice(start, stop);
};
const M = (s, id) => s.machines.find(m => m.id === id);

test('list: one block per machine, name and os · role, never the host field', () => {
  const s = withSnap(), html = listHTML(s, {});
  assert.equal(html.match(/<section class="mc/g).length, 5);
  for (const id of ['alpha', 'bravo', 'charlie', 'delta', 'echo']) card(html, id);
  assert.match(card(html, 'alpha'), /<h3>Alpha<\/h3>/);
  assert.match(card(html, 'alpha'), /macOS · hub and coordination/);
  assert.doesNotMatch(html, /example-host/);
  // Even a record that still carries host (as /live.json does) is not rendered.
  const m = { ...M(s, 'alpha'), host: 'example-host' };
  assert.doesNotMatch(cardHTML(machineModel(m, 0, s), {}), /example-host/);
});

test('colour: hex(machine.color, index), unsafe colours fall back to the palette', () => {
  const s = live();
  assert.match(card(listHTML(s, {}), 'bravo'), /data-c="#ff2bd6"/);
  const bad = { ...M(s, 'bravo'), color: 'red;background:url(x)' };
  const html = cardHTML(machineModel(bad, 3, s), {});
  assert.match(html, new RegExp('data-c="' + PAL[3] + '"'));
  assert.doesNotMatch(html, /url\(x\)/);
});

test('escaping: data text goes through esc', () => {
  const s = live();
  const m = { ...M(s, 'alpha'), name: '<img src=x>', os: '"os"', role: "a'b" };
  const html = cardHTML(machineModel(m, 0, s), { expanded: true });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.match(html, /&quot;os&quot; · a&#39;b/);
});

test('cpu: bar from cpu_pct, extra text from the real load[0], not cpu*cores', () => {
  const x = M(live(), 'alpha').metrics; // cpu_pct 21.5, load [2.1,...], 10 cores
  const g = cpuGauge(x);
  assert.equal(g.pct, 21.5);
  assert.equal(g.val, '22%');
  assert.equal(g.x, 'ld 2.1 · 10c');
  // Older probes without sys: the classic fallback, load / cores.
  const old = cpuGauge({ ok: true, cores: 4, load: [2, 1, 1] });
  assert.equal(old.pct, 50);
  assert.equal(old.x, 'ld 2.0 · 4c');
});

test('mem: percent and GB of total', () => {
  const g = memGauge(M(live(), 'alpha').metrics);
  assert.equal(g.pct, 48);
  assert.equal(g.val, '48%');
  assert.equal(g.x, '15.4 of 32 GB');
});

test('gpu: busy percent, the clock-only case, and no reading', () => {
  const busy = gpuGauge({ gpus: [{ name: 'Example GPU (rev 2) Laptop', pct: 9, mem: 2 ** 29 }] });
  assert.equal(busy.pct, 9);
  assert.equal(busy.val, '9%');
  assert.equal(busy.clock, false);
  assert.equal(busy.x, 'Example GPU');
  const clk = gpuGauge({ gpus: [{ name: 'Example iGPU', mhz: 650, max_mhz: 1300 }] });
  assert.equal(clk.clock, true);
  assert.equal(clk.pct, 50);
  assert.equal(clk.val, '650');
  assert.match(clk.x, /MHz of 1300/);
  assert.match(clk.title, /clock, of 1300 MHz/);
  assert.equal(gpuGauge({ gpus: [] }), null);
  assert.equal(gpuGauge({}), null);
  const s = live();
  const m = { ...M(s, 'alpha'), metrics: { ...M(s, 'alpha').metrics, sys: { ...M(s, 'alpha').metrics.sys, gpus: [] } } };
  assert.match(cardHTML(machineModel(m, 0, s), {}), /no reading/);
});

test('details: swap, disk and uptime; temperature only when present', () => {
  const s = live();
  const rows = x => Object.fromEntries(detailRows(x));
  const a = rows(M(s, 'alpha').metrics), b = rows(M(s, 'bravo').metrics);
  assert.equal(a.Swap, '0.0 of 2.0 GB');
  assert.equal(a.Disk, '200 of 1000 GB (20%)');
  assert.equal(a.Up, '3 d 1 h');
  assert.match(a.CPU, /5 performance \+ 5 efficiency cores/);
  assert.doesNotMatch(a.CPU, /°C/);
  assert.match(b.CPU, /52 °C/);
  assert.match(b.CPU, /2\.4 of 4\.8 GHz/);
  // The one-line readout carries temp only where the probe gives one.
  const html = listHTML(s, {});
  assert.doesNotMatch(card(html, 'alpha'), /temp/);
  assert.match(card(html, 'bravo'), /temp <b>52°C<\/b>/);
});

test('no tailnet/rtt row and no sparkline (no history route yet)', () => {
  const html = listHTML(withEvents(), { expanded: ['alpha', 'bravo', 'charlie', 'delta', 'echo'] });
  assert.doesNotMatch(html, /\btail\b|tailnet|\brtt\b|DERP|Tailscale|relayed/i); // ('details' contains 'tail')
  assert.doesNotMatch(html, /canvas|spk|2 min/);
});

test('per-core bars when expanded, hidden details otherwise', () => {
  const s = live();
  const open = card(listHTML(s, { expanded: ['alpha'] }), 'alpha');
  assert.match(open, /aria-expanded="true"/);
  assert.match(open, /10 cores now/);
  assert.equal(open.match(/<span><i/g).length, 10);
  const shut = card(listHTML(s, { expanded: ['alpha'] }), 'bravo');
  assert.match(shut, /aria-expanded="false"/);
  assert.match(shut, /class="hd" hidden/);
  assert.doesNotMatch(shut, /cores now/);
});

test('offline machine (ok:false): no bars, says it did not answer', () => {
  const c = card(listHTML(live(), {}), 'echo');
  assert.match(c, /class="mc off/);
  assert.match(c, /did not answer/);
  assert.doesNotMatch(c, /class="bar"/);
});

test('stale host: dimmed, "stale since HH:MM"', () => {
  const s = withSnap();
  const c = card(listHTML(s, {}), 'echo');
  assert.match(c, /class="mc[^"]* stale/);
  assert.ok(c.includes('stale since ' + hhmm(1796551260)), c);
  assert.doesNotMatch(card(listHTML(s, {}), 'alpha'), /stale/);
});

test('hhmm: local HH:MM, empty for junk', () => {
  const d = new Date(1796551260 * 1000);
  const want = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  assert.equal(hhmm(1796551260), want);
  assert.equal(hhmm(null), '');
  assert.equal(hhmm('x'), '');
});

test('agents count; unmatched procs add a dashed ≈ count', () => {
  const html = listHTML(live(), {});
  assert.match(card(html, 'alpha'), /4 agents/);
  assert.match(card(html, 'bravo'), /3 agents/);
  assert.match(card(html, 'bravo'), /class="inf"[^>]*>\+1</);
  assert.doesNotMatch(card(html, 'alpha'), /class="inf"/);
  assert.match(card(html, 'delta'), /2 agents/);
});

test('pulses: only observed machine-level ones, fresh, newer than the last seen, never stale', () => {
  const s = withEvents();
  const ps = machinePulses(s, NOW, 0);
  const ids = ps.map(p => p.id);
  // proc.start 12 (alpha) is machine level; session.start 13 joins Coordinator (card level).
  assert.ok(ids.includes(12));
  assert.ok(!ids.includes(13));
  assert.ok(!ids.includes(32), 'inferred never pulses');
  assert.ok(ps.every(p => p.host !== 'echo'));
  assert.ok(ps.every(p => !p.agent));
  // charlie's codex turn and compaction attach to the machine.
  assert.ok(ids.includes(20) && ids.includes(23));
  assert.deepEqual(machinePulses(s, NOW, 45), []);
  // bravo's events carry host_id bravo-1; the store maps them to machine bravo through /snapshot machine_id.
  assert.ok(ps.some(p => p.host === 'bravo' && p.hostId === 'bravo-1'), 'bravo-1 pulses land on machine bravo');
  // foxtrot has no machine (machine_id null): nothing to light.
  assert.ok(ps.every(p => p.hostId !== 'foxtrot'));
  assert.deepEqual(machinePulses(s, NOW + PULSE_MS + 1, 0), []);
  // A stale host never animates even if a pulse is in the list.
  const forged = { ...s, pulses: [{ id: 99, kind: 'proc.start', host: 'echo', agent: null, at: NOW }] };
  assert.deepEqual(machinePulses(forged, NOW, 0), []);
  // Unknown machines are ignored.
  const ghost = { ...s, pulses: [{ id: 99, kind: 'proc.start', host: 'zulu', agent: null, at: NOW }] };
  assert.deepEqual(machinePulses(ghost, NOW, 0), []);
});

test('pulse class and last observed event button for the inspector', () => {
  const s = withEvents();
  const html = listHTML(s, { expanded: ['alpha'], pulsing: new Set(['alpha']) });
  assert.match(card(html, 'alpha'), /class="mc[^"]* pulse/);
  assert.doesNotMatch(card(html, 'bravo'), /pulse/);
  assert.match(card(html, 'alpha'), /data-ev="31"/); // last observed machine-level event on alpha: proc.exit 31
});

test('details toggle persists as a list of ids', () => {
  assert.deepEqual(toggleDetails([], 'alpha'), ['alpha']);
  assert.deepEqual(toggleDetails(['alpha', 'bravo'], 'alpha'), ['bravo']);
  assert.deepEqual(toggleDetails('junk', 'alpha'), ['alpha']);
  assert.deepEqual([...expandedSet({ machineDetails: ['a', 3, 'b'] })], ['a', 'b']);
  assert.deepEqual([...expandedSet(null)], []);
});

test('empty records: the empty state, not a blank column', () => {
  const s = live(json('live-empty.json'));
  assert.match(listHTML(s, {}), new RegExp(EMPTY));
});

test('grid for /view/machines from tiers.viewLayout: one column at 382x562', () => {
  assert.match(gridStyle(382, 562, 5), /repeat\(1,/);
  assert.match(gridStyle(1440, 900, 5), /repeat\([2-5],/);
  assert.match(gridStyle(NaN, NaN, 5), /repeat\(1,/);
});

// Exercise the real mount lifecycle; this fake has no layout engine and proves no rendered fit.
function mountedMachines(view) {
  const win = { innerWidth: 382, innerHeight: 562 }, writes = [];
  const el = { ownerDocument: { defaultView: win, querySelector: () => true, addEventListener() {}, removeEventListener() {} }, dataset: {}, innerHTML: '',
    style: new Proxy({}, { set(o, k, v) { writes.push([k, v]); o[k] = v; return true; } }),
    classList: { add() {}, toggle() {}, remove() {} },
    addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [] };
  return { el, win, writes, handle: mount(el, { view, now: () => NOW }) };
}

test('LP5b F1: focused machine detail stays normal across height changes, rotations and record counts', () => {
  const { el, win, handle } = mountedMachines('machines');
  for (const count of [5, 1, 0, 12]) {
    const machines = Array.from({ length: count }, (_, i) => ({ id: 'machine-' + i, agents: [] }));
    handle.render({ machines }, new Set(['machines']));
    for (const [w, h] of [[382, 562], [562, 382], [669, 786], [786, 669], [951, 669], [320, 200], [1440, 900]]) {
      win.innerWidth = w; win.innerHeight = h;
      handle.resize(w, h);
      assert.ok(el.dataset.detail == null || el.dataset.detail === 'full', `${w}x${h}, ${count} cards: ${el.dataset.detail}`);
    }
  }
  handle.destroy();
});

test('LP5b F2: focused machine render and resize leave CSS in charge of grid columns', () => {
  const { handle, win, writes } = mountedMachines('machines');
  for (const w of [382, 669, 1440, 320]) {
    win.innerWidth = w;
    handle.render({ machines: [{ id: 'alpha', agents: [] }] }, new Set(['machines']));
    handle.resize(w, 562);
  }
  assert.deepEqual(writes.filter(([k]) => k === 'gridTemplateColumns'), []);
  handle.destroy();
  const ops = mountedMachines('ops');
  ops.handle.render({ machines: [] }, new Set(['machines']));
  ops.handle.resize(669, 382);
  assert.deepEqual(ops.writes, []);
  assert.equal(ops.el.dataset.detail, undefined);
  ops.handle.destroy();
});
