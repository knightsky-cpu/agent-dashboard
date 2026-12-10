import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import * as board from '../../skill/assets/ops/js/board.js';
import { dom } from './board-dom.mjs';

const NOW = 1000000;
const machines = ['alpha', 'beta', 'gamma'].map((id, i) => ({ id, name: ['Alpha', 'Beta', 'Gamma'][i],
  color: ['#00e5ff', '#ff8800', '#88ff00'][i], agents: [], unrecorded: [] }));
const source = () => ({ ...initial(), machines,
  hostMap: { wire: 'alpha', wire2: 'beta', wire3: 'gamma' },
  hosts: Object.fromEntries(machines.map(m => [m.id, { sample: { procs: [] } }])) });
const env = (id, stage = 'build', extra = {}, time = NOW / 1000 + id) => ({ id, kind: 'handoff',
  host_id: 'wire', provenance: 'observed', ts: time, ts_ingest: time,
  data: { from_pid: 42, from_tool: 'claude', to: 'beta', label: stage + '-lane-1', ...extra } });
const send = (s, e) => reduce(s, { type: 'event', id: e.id, env: e, now: e.ts_ingest * 1000 });
const snap = (s, events, last = 10) => reduce(s, { type: 'snapshot', seen: last, body: { last_id: last,
  hosts: { wire: { machine_id: 'alpha' }, wire2: { machine_id: 'beta' }, wire3: { machine_id: 'gamma' } }, handoffs: events } });
const chainState = () => [env(1), env(2, 'review', { from: 'beta', declared: true, to: 'gamma' }),
  env(3, 'merge', { from: 'gamma', declared: true, to: 'alpha' })].reduce(send, source());

test('BC1 label grammar permits exactly the four stages and bounded lowercase lanes', () => {
  assert.equal(typeof board.parseChainLabel, 'function');
  for (const stage of ['plan', 'build', 'review', 'merge']) for (const lane of ['a', 'lane-1', 'a'.repeat(40)])
    assert.deepEqual(board.parseChainLabel(stage + '-' + lane), { stage, lane });
  for (const label of [null, '', 'Build-a', 'other-a', 'build-', 'build-A', 'build-a_b', 'build-a.b',
    'build-' + 'a'.repeat(41), 'build-a\n', 'x build-a', 'build-a ']) assert.equal(board.parseChainLabel(label), null);
});

test('BC1 snapshot/live retain exact metadata, dedupe by id and preserve arrivals during poll races', () => {
  const events = [env(1), env(2, 'review', { from: 'beta', declared: true, to: 'gamma' })];
  let s = snap(source(), [events[0], events[0]], 1);
  assert.deepEqual(s.handoffs, [events[0]]);
  assert.equal(s.pulses.length, 0, 'reload does not replay arrivals');
  s = send(s, events[1]);
  s = snap(s, [events[0]], 1);
  assert.deepEqual(s.handoffs.map(e => e.id), [2, 1]);
  assert.equal(send(s, events[1]), s);
  const restored = snap(source(), s.handoffs);
  assert.equal(board.buildBoard(restored, NOW + 100000).chains[0].links.length, 2);
  const dirty = send(source(), env(1, 'build', { extra: 'discard' }));
  assert.deepEqual(dirty.handoffs, []);
  for (const data of [{ declared: false, from: 'beta' }, { declared: true }, { declared: 1, from: 'beta' }, { from: 'BETA' }])
    assert.deepEqual(send(source(), env(1, 'build', data)).handoffs, []);
  assert.deepEqual(reduce(s, { type: 'reset' }).handoffs, []);
});

test('BC1 retained handoffs cap both snapshot and live at the newest 200 by time then id', () => {
  const events = Array.from({ length: 205 }, (_, i) => env(i + 1));
  for (const s of [snap(source(), events, 205), events.reduce(send, source())]) {
    assert.equal(s.handoffs.length, 200);
    assert.deepEqual(s.handoffs.map(e => e.id), events.slice(-200).reverse().map(e => e.id));
  }
  const equal = snap(source(), [env(1, 'build', {}, 1000), env(2, 'build', {}, 1000)]);
  assert.deepEqual(equal.handoffs.map(e => e.id), [2, 1]);
});

test('BC1 observed links group by lane and take previous receiver stage without guessing machines', () => {
  let s = chainState();
  s = send(s, env(4, 'review', { label: 'review-other', to: 'gamma', from: 'beta' }));
  const chains = board.buildBoard(s, NOW + 4000).chains;
  assert.equal(chains.length, 2);
  const c = chains.find(c => c.lane === 'lane-1');
  assert.equal(c.complete, true);
  assert.deepEqual(c.links.map(l => [l.fromMachine, l.fromStage, l.machine, l.stage, l.declared]), [
    ['alpha', 'plan', 'beta', 'build', false], ['beta', 'build', 'gamma', 'review', true], ['gamma', 'review', 'alpha', 'merge', true],
  ]);
  const other = chains.find(c => c.lane === 'other');
  assert.deepEqual(other.links.map(l => [l.fromMachine, l.fromStage, l.stage]), [['alpha', 'plan', 'review']], 'from without declared uses event host');
  const unordered = snap(source(), [env(2, 'merge', {}, 1003), env(1, 'review', {}, 1001)]);
  assert.deepEqual(board.buildBoard(unordered, NOW + 4000).chains[0].links.map(l => l.fromStage), ['plan', 'review']);
});

test('BC1 incomplete chains never fade; complete loop expires exactly two minutes after merge', () => {
  const incomplete = send(source(), env(1));
  assert.equal(board.buildBoard(incomplete, NOW + 1000000000).chains.length, 1);
  const s = chainState(), mergeAt = (NOW / 1000 + 3) * 1000;
  assert.equal(board.buildBoard(s, mergeAt + 119999).chains[0].links.length, 3);
  assert.equal(board.buildBoard(s, mergeAt + 120000).chains.length, 0);
});

test('BC1 unknown endpoints, unobserved data and non-chain labels never create chain links', () => {
  for (const e of [env(1, 'build', { to: 'unknown' }), env(1, 'build', { from: 'unknown', declared: true }),
    { ...env(1), host_id: 'unknown' }, { ...env(1), provenance: 'inferred' }, env(1, 'build', { label: 'old label' })])
    assert.deepEqual(board.buildBoard(send(source(), e), NOW + 1100).chains, []);
  assert.deepEqual(board.buildBoard(source(), NOW).chains, []);
});

test('BC1 stage geometry, stale dimming, sender colour and lead-recorded dashes are explicit', () => {
  const s = chainState(); s.hosts.gamma.stale = true;
  const m = board.buildBoard(s, NOW + 4000), G = board.layoutBoard(m, 900, 600);
  assert.equal(G.chainLinks.length, 3);
  for (const l of G.chainLinks) {
    assert.equal(l.from, G.rows.find(r => r.row.id === l.fromMachine).nodes[board.STAGES.indexOf(l.fromStage)]);
    assert.equal(l.to, G.rows.find(r => r.row.id === l.machine).nodes[board.STAGES.indexOf(l.stage)]);
  }
  assert.deepEqual(G.chainLinks.map(l => l.color), machines.map(m => m.color));
  assert.deepEqual(G.chainLinks.map(l => l.stale), [false, true, true]);
  const calls = [], g = new Proxy({ measureText: s => ({ width: s.length * 6 }) }, {
    get: (o, k) => k in o ? o[k] : (...args) => calls.push([k, args, o.strokeStyle, o.globalAlpha]),
    set: (o, k, v) => { o[k] = v; return true; },
  });
  board.drawBoard(g, m, G, NOW + 4000, true);
  const curves = calls.filter(c => c[0] === 'bezierCurveTo' && G.chainLinks.some(l => c[1][4] === l.to.x && c[1][5] === l.to.y));
  assert.equal(curves.length, 3, 'one persistent curve for each observed link');
  assert.equal(calls.filter(c => c[0] === 'setLineDash' && c[1][0].join(',') === '6,4').length, 2);
  assert.ok(calls.some(c => c[0] === 'stroke' && c[2] === machines[1].color && c[3] === .35));
  assert.ok(calls.some(c => c[0] === 'fillText' && c[1][0] === 'review lane-1'));
  assert.equal(calls.filter(c => c[0] === 'closePath').length, 3, 'receiver arrowheads');
});

test('BC1 chain keyboard entry spells the full observed loop and completion state', () => {
  const m = board.buildBoard(chainState(), NOW + 4000), html = board.accessibleHTML(m);
  assert.match(html, /Chain lane-1: Alpha plan → Beta build → Gamma review → Alpha merge \(complete\)/);
  assert.equal((html.match(/data-board-chain=/g) || []).length, 1);
  assert.match(html, /tabindex="0"/);
  const incomplete = board.accessibleHTML(board.buildBoard(send(source(), env(1)), NOW + 2000));
  assert.match(incomplete, /Chain lane-1: Alpha plan → Beta build \(incomplete\)/);
});

test('BC1 arrivals still travel from the declared sender, including idle machine rows', () => {
  const s = send(source(), env(1, 'review', { from: 'beta', declared: true, to: 'gamma' }));
  const m = board.buildBoard(s, NOW + 1500), G = board.layoutBoard(m, 900, 600);
  assert.equal(m.handoffs.length, 1);
  assert.equal(m.handoffs[0].fromMachine, 'beta');
  assert.equal(G.handoffs[0].from.stage, 'plan');
  assert.equal(G.handoffs[0].to.stage, 'review');
  assert.equal(board.buildBoard(s, NOW + 2250).handoffs.length, 0);
});

test('BC1 mounted updates preserve canvas and existing painter ownership without corner controls', () => {
  const { el } = dom(), s = chainState();
  const h = board.mount(el, { now: () => NOW + 4000, reducedMotion: () => true });
  try {
    h.resize(900, 600); h.render(s);
    const canvas = el.querySelector('canvas');
    assert.equal(canvas.getAttribute('data-anim'), 'width height style');
    h.render(send(s, env(4, 'build', { label: 'build-other' })));
    assert.equal(el.querySelector('canvas'), canvas);
    assert.equal(el.querySelectorAll('[data-board-chain]').length, 2);
    assert.equal(el.querySelectorAll('canvas').length, 1);
  } finally { h.destroy(); }
});

const inferred = (id, stage = 'build', host = 'wire', to = 'wire2', time = NOW / 1000 + id) => ({
  id, kind: 'handoff', host_id: host, provenance: 'inferred', ts: time, ts_ingest: time,
  data: { to_host: to, label: stage + '-lane-1', inferred: true },
});

test('BC2 snapshot and live retain hub inference while Holo travelling traces ignore it', () => {
  const events = [inferred(1), inferred(2, 'review', 'wire2', 'wire3'), inferred(3, 'merge', 'wire3', 'wire')];
  for (const s of [snap(source(), events), events.reduce(send, source())]) {
    assert.deepEqual(s.handoffs, events.toReversed());
    const m = board.buildBoard(s, NOW + 4000);
    assert.deepEqual(m.chains[0].links.map(l => [l.fromMachine, l.machine, l.stage, l.inferred]), [
      ['alpha', 'beta', 'build', true], ['beta', 'gamma', 'review', true], ['gamma', 'alpha', 'merge', true],
    ]);
    assert.deepEqual(m.handoffs, [], 'existing observed-only travelling traces stay unchanged');
    assert.match(board.accessibleHTML(m), /Alpha plan → Beta build → Gamma review → Alpha merge \(complete\)/);
  }
});

test('BC2 refuses malformed inference and ignores unknown machine endpoints', () => {
  for (const e of [{ ...inferred(1), provenance: 'observed' },
    { ...inferred(1), data: { ...inferred(1).data, inferred: false } },
    { ...inferred(1), data: { ...inferred(1).data, from: 'beta' } },
    { ...inferred(1), data: { ...inferred(1).data, to_host: 'Bad' } },
    { ...inferred(1), data: { ...inferred(1).data, to_host: 'wire2\n' } }])
    assert.deepEqual(send(source(), e).handoffs, []);
  for (const e of [inferred(1, 'build', 'unknown'), inferred(1, 'build', 'wire', 'unknown')])
    assert.deepEqual(board.buildBoard(send(source(), e), NOW + 2000).chains, []);
});

test('BC2 maps hosts before collapsing recorded and inferred copies of a chain step in either order', () => {
  for (const events of [[env(1, 'build', { from: 'alpha', declared: true }), inferred(2)],
    [inferred(1), env(2, 'build', { from: 'alpha', declared: true })]]) {
    const m = board.buildBoard(events.reduce(send, source()), NOW + 4000);
    assert.equal(m.chains[0].links.length, 1);
    assert.equal(m.chains[0].links[0].inferred, true);
    const G = board.layoutBoard(m, 900, 600);
    const calls = [], g = new Proxy({ measureText: s => ({ width: s.length * 6 }) }, {
      get: (o, k) => k in o ? o[k] : (...args) => calls.push([k, args]),
      set: (o, k, v) => { o[k] = v; return true; },
    });
    board.drawBoard(g, m, G, NOW + 100000, true);
    assert.equal(calls.filter(c => c[0] === 'setLineDash' && c[1][0].join(',') === '6,4').length, 0, 'inferred copy is solid');
    assert.equal(calls.filter(c => c[0] === 'closePath').length, 1);
  }
});

test('BC2 different lanes, stages or endpoint machines never collapse', () => {
  const events = [env(1, 'build', { from: 'alpha', declared: true }),
    inferred(2, 'build', 'wire2', 'wire3'), inferred(3, 'review'),
    { ...inferred(4), data: { ...inferred(4).data, label: 'build-other' } },
    inferred(5, 'build', 'wire', 'wire3')];
  const chains = board.buildBoard(events.reduce(send, source()), NOW + 5000).chains;
  assert.equal(chains.find(c => c.lane === 'lane-1').links.length, 4);
  assert.equal(chains.find(c => c.lane === 'other').links.length, 1);
});

test('BC2 new build after a merge resets the lane chain and its expiry without deduping the previous chain', () => {
  for (const next of [inferred(4), env(4, 'build', { from: 'alpha', declared: true })]) {
    const s = [inferred(1), inferred(2, 'review', 'wire2', 'wire3'),
      inferred(3, 'merge', 'wire3', 'wire'), next].reduce(send, source());
    const c = board.buildBoard(s, NOW + 1000000).chains[0];
    assert.equal(c.complete, false);
    assert.equal(c.mergeAt, null);
    assert.deepEqual(c.links.map(l => [l.stage, l.fromStage]), [['build', 'plan']]);
  }
});

test('BC2 mounted inference updates preserve canvas identity and painter-owned attributes', () => {
  const { el } = dom();
  const h = board.mount(el, { now: () => NOW + 10000, reducedMotion: () => true });
  try {
    h.resize(900, 600);
    const s = send(source(), env(1, 'build', { from: 'alpha', declared: true }));
    h.render(s);
    const canvas = el.querySelector('canvas');
    canvas.style.setProperty('--fixture', 'retained');
    h.render(send(s, inferred(2)));
    assert.equal(el.querySelector('canvas'), canvas);
    assert.equal(canvas.style.getPropertyValue('--fixture'), 'retained');
    assert.equal(canvas.getAttribute('data-anim'), 'width height style');
    assert.equal(el.querySelectorAll('[data-board-chain]').length, 1);
  } finally { h.destroy(); }
});
