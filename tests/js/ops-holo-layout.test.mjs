import test from 'node:test';
import assert from 'node:assert/strict';
import * as holo from '../../skill/assets/ops/js/holo-layout.js';

const NOW = 2000000;
const agent = (name, kind = 'build', extra = {}) => ({ name, kind, status: 'idle', provenance: 'reported', procs: null, ...extra });
const machine = (id, agents = []) => ({ id, name: id, color: '#00e5ff', agents, unrecorded: [] });
const state = (agents = []) => ({ machines: [machine('alpha', agents)], hosts: {}, log: [], pulses: [] });
const freeze = o => { if (o && typeof o === 'object') { Object.freeze(o); Object.values(o).forEach(freeze); } return o; };
const scene = s => { assert.equal(typeof holo.layoutHolo, 'function'); return holo.layoutHolo(s, NOW); };

test('scene keeps machine order including empty clusters and never reads private source fields', () => {
  const s = state([agent('lane-1')]);
  s.machines.push(machine('bravo'), machine('charlie'));
  Object.defineProperty(s.machines[0], 'host', { get() { throw Error('private field read'); } });
  Object.defineProperty(s, 'collector', { get() { throw Error('private field read'); } });
  const result = scene(freeze(s));
  assert.deepEqual(result.clusters.map(m => m.id), ['alpha', 'bravo', 'charlie']);
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].machine, 'alpha');
  assert.equal(result.nodes[0].name, 'lane-1');
  assert.equal(result.nodes[0].status, 'idle');
  assert.equal(result.nodes[0].provenance, 'reported');
  assert.equal(result.nodes[0].lastObserved, null);
  assert.equal(result.clusters[0].color, '#00e5ff');
  assert.ok(result.clusters.every(m => m.radius > 0));
  assert.ok(result.clusters[0].centre[2] < 0);
  assert.ok(result.clusters[1].centre[0] > 0 && result.clusters[2].centre[0] < 0);
  assert.deepEqual(result.comets, []);
  assert.deepEqual(scene(s), result);
  assert.deepEqual(scene({}).clusters, []);
});

test('kind determines the stage band; unknown and hostile kind names remain in build', () => {
  const kinds = ['coord', 'plan', 'build', 'codex', 'agy', 'verify', 'review', 'merge', 'human', 'unknown', '__proto__', 'constructor'];
  const nodes = scene(state(kinds.map(k => agent(k, k)))).nodes;
  assert.deepEqual(nodes.map(n => n.stage), ['plan', 'plan', 'build', 'build', 'review', 'review', 'review', 'merge', 'human', 'build', 'build', 'build']);
  assert.ok(nodes[0].position[1] > nodes[2].position[1]);
  assert.ok(nodes[2].position[1] > nodes[4].position[1]);
  assert.ok(nodes[4].position[1] > nodes[7].position[1]);
  assert.ok(nodes[7].position[1] > nodes[8].position[1]);
});

test('CPU sizes grow from measured process groups and missing data stays null at the floor', () => {
  const nodes = scene(state([
    agent('missing'), agent('zero', 'build', { procs: [{ cpu: 0 }] }),
    agent('small', 'build', { procs: [{ cpu: 10 }, { cpu: 20 }] }),
    agent('large', 'build', { procs: [{ cpu: 100 }] }),
    agent('invalid', 'build', { procs: [{ cpu: NaN }, { cpu: -1 }, { cpu: '20' }] }),
  ])).nodes;
  assert.deepEqual(nodes.map(n => n.cpu), [null, 0, 30, 100, null]);
  assert.ok(nodes[0].size > 0);
  assert.equal(nodes[0].size, nodes[1].size);
  assert.equal(nodes[0].size, nodes[4].size);
  assert.ok(nodes[2].size > nodes[1].size && nodes[3].size > nodes[2].size);
});

test('agent slots survive additions, removals and reordering, including inferred processes', () => {
  const s = state([agent('lane-1'), agent('lane-2'), agent('lane-3')]);
  s.machines[0].unrecorded = [{ name: 'scratch', tool: 'codex', proc: { cpu: 8 }, provenance: 'inferred' }];
  const first = scene(s);
  s.machines[0].agents = [agent('new'), agent('lane-3'), agent('lane-1')];
  const second = scene(s);
  for (const name of ['lane-1', 'lane-3', 'scratch']) {
    const a = first.nodes.find(n => n.name === name), b = second.nodes.find(n => n.name === name);
    assert.equal(a.id, b.id);
    assert.deepEqual(a.position, b.position);
  }
  const inferred = second.nodes.find(n => n.name === 'scratch');
  assert.equal(inferred.provenance, 'inferred');
  assert.equal(inferred.status, null, 'unrecorded CPU does not invent a live status');
  assert.equal(inferred.cpu, 8);
  assert.equal(inferred.appearance.prefix, '≈ ');
  assert.ok(inferred.appearance.dash.length > 0);
  assert.equal(inferred.appearance.color, '#ff7a2f');
});

test('hostile ids are own keys in null-prototype lookups, duplicate node ids keep the first', () => {
  const s = state();
  s.machines = [machine('__proto__', [agent('lane-1', 'build', { id: '__proto__' })]),
    machine('constructor', [agent('lane-2', 'build', { id: 'constructor' }), agent('duplicate', 'build', { id: '__proto__' })])];
  s.hosts = JSON.parse('{"__proto__":{"stale":true,"staleSinceMs":1500000}}');
  const result = scene(s);
  assert.equal(Object.getPrototypeOf(result.byMachine), null);
  assert.equal(Object.getPrototypeOf(result.byId), null);
  assert.equal(result.byMachine.__proto__.stale, true);
  assert.equal(result.byMachine.constructor.stale, false);
  assert.equal(result.byId.__proto__.name, 'lane-1');
  assert.equal(result.byId.constructor.name, 'lane-2');
  assert.equal(result.byId.toString, undefined);
  assert.equal(result.nodes.length, 2);
  assert.equal({}.stale, undefined);
});

// Store log times are epoch seconds; pulse.at is receipt time in epoch ms.
const observe = (s, id, name, ts = 1900, provenance = 'observed', at = NOW) => {
  s.log.push({ id, host: 'alpha', kind: 'session.update', ts, ts_ingest: ts, provenance });
  s.pulses.push({ id, host: 'alpha', kind: 'session.update', agent: name, session: null, at });
};

test('last observed time drives capped idle distance, future clocks clamp age and off stays visible', () => {
  const s = state([agent('lane-1'), agent('off', 'build', { status: 'off' })]);
  observe(s, 1, 'lane-1', NOW / 1000);
  const start = scene(s).nodes[0];
  const later = holo.layoutHolo(s, NOW + 60000).nodes[0];
  const capped = holo.layoutHolo(s, NOW + 600000).nodes[0];
  const oldest = holo.layoutHolo(s, NOW + 6000000).nodes[0];
  assert.equal(start.lastObserved, NOW);
  assert.ok(later.distance > start.distance);
  assert.ok(capped.distance > later.distance);
  assert.equal(oldest.distance, capped.distance);
  const future = holo.layoutHolo(s, NOW - 1000).nodes[0];
  assert.equal(future.distance, start.distance);
  const off = scene(s).nodes[1];
  assert.equal(off.status, 'off');
  assert.ok(off.size > 0 && off.distance >= capped.distance);
});

test('comets require both an attributed live pulse and its observed log event; no guessed joins', () => {
  const s = state([agent('lane-1'), agent('lane-2')]);
  observe(s, 1, 'lane-1', 1900);
  observe(s, 2, 'lane-2', 1950, 'inferred');
  observe(s, 3, 'lane-2', 1950, 'reported');
  observe(s, 4, null);
  observe(s, 5, 'not-recorded');
  s.pulses.push({ id: 6, host: 'alpha', agent: 'lane-2', at: NOW });
  s.log.push({ id: 7, host: 'alpha', ts: 1999, provenance: 'observed', text: 'lane-2' });
  s.log.push({ id: 8, host: 'bravo', ts: 1999, provenance: 'observed' });
  s.pulses.push({ id: 8, host: 'alpha', agent: 'lane-2', at: NOW });
  s.pulses.push({ ...s.pulses[0] });
  const result = scene(freeze(s));
  assert.deepEqual(result.comets.map(c => c.id), [1]);
  assert.equal(result.comets[0].node, result.nodes[0].id);
  assert.equal(result.comets[0].machine, 'alpha');
  assert.deepEqual(result.comets[0].from, result.clusters[0].centre);
  assert.deepEqual(result.comets[0].to, result.nodes[0].position);
  assert.equal(result.comets[0].at, NOW);
  assert.equal(result.nodes[0].lastObserved, 1900000);
  assert.equal(result.nodes[1].lastObserved, null);
  assert.deepEqual(holo.layoutHolo(s, NOW + 5000).comets, []);
  assert.equal(holo.layoutHolo(s, NOW + 5000).nodes[0].lastObserved, 1900000, 'expiry stops animation, not retained event knowledge');
});

test('event times use hub ingestion before host time, keep newest and never synthesize missing time', () => {
  const s = state([agent('lane-1'), agent('no-time')]);
  observe(s, 1, 'lane-1', 1800);
  observe(s, 2, 'lane-1', 1900);
  s.log[0].ts_ingest = 1990;
  s.log[1].ts_ingest = null;
  observe(s, 3, 'no-time', null);
  const result = scene(s);
  assert.equal(result.nodes[0].lastObserved, 1990000);
  assert.equal(result.nodes[1].lastObserved, null);
});

test('stale clusters never emit comets and freeze idle distance at stale-since', () => {
  const s = state([agent('lane-1')]);
  observe(s, 1, 'lane-1', 1900);
  s.hosts.alpha = { stale: true, staleSinceMs: 1950000 };
  const first = scene(s), later = holo.layoutHolo(s, NOW + 60000);
  assert.deepEqual(first.comets, []);
  assert.equal(first.clusters[0].stale, true);
  assert.equal(first.clusters[0].staleSince, 1950000);
  assert.deepEqual(first.nodes[0].position, later.nodes[0].position);
  assert.ok(first.nodes[0].distance < holo.layoutHolo({ ...s, hosts: {} }, NOW).nodes[0].distance);
  observe(s, 2, 'lane-1', 1999);
  assert.equal(scene(s).nodes[0].lastObserved, 1900000, 'ignore events newer than the stale boundary');
  s.hosts.alpha.staleSinceMs = null;
  const unknown = scene(s);
  assert.equal(unknown.clusters[0].staleSince, null);
  assert.deepEqual(unknown.nodes[0].position, holo.layoutHolo(s, NOW + 60000).nodes[0].position);
});

test('inferred nodes never acquire observed time or comets even when a pulse names them', () => {
  const s = state([agent('inferred', 'build', { provenance: 'inferred' }), agent('recorded')]);
  s.machines[0].unrecorded.push({ name: 'scratch', tool: 'codex', proc: { cpu: 5 } });
  observe(s, 1, 'inferred'); observe(s, 2, 'scratch'); observe(s, 3, 'recorded');
  const result = scene(s);
  assert.deepEqual(result.comets.map(c => c.id), [3]);
  assert.ok(result.nodes.filter(n => n.provenance === 'inferred').every(n => n.lastObserved === null && n.appearance.prefix === '≈ '));
});

test('ambiguous same-machine names do not attach an event to either node', () => {
  const s = state([agent('lane-1', 'build', { id: 'one' }), agent('lane-1', 'build', { id: 'two' }), agent('unique')]);
  observe(s, 1, 'lane-1'); observe(s, 2, 'unique');
  const result = scene(s);
  assert.deepEqual(result.comets.map(c => c.id), [2]);
  assert.ok(result.nodes.filter(n => n.name === 'lane-1').every(n => n.lastObserved === null));
});

// Integration coverage: exercise the reducer's real attribution shape. The core
// scene behaviours above were written and observed RED before implementation.
test('store reducer output supplies a Claude comet; history and Codex remain unattributed', async () => {
  const { initial, reduce } = await import('../../skill/assets/ops/js/store.js');
  const proc = { tool: 'claude', label: 'lane-1', cpu: 10, pids: [42], count: 1 };
  const s = { ...initial(), ...state([agent('lane-1', 'build', { match: 'lane-1', procs: [proc] })]),
    hostMap: { 'source-1': 'alpha' }, hosts: { alpha: { stale: false, sample: { procs: [proc] } } } };
  const event = { id: 1, kind: 'session.update', env: { host_id: 'source-1', kind: 'session.update', ts: 1999,
    ts_ingest: 1999.5, provenance: 'observed', data: { harness: 'claude', pid: 42, status: 'busy' } }, now: NOW };
  const live = reduce(freeze(s), { ...event, type: 'event' });
  assert.equal(live.pulses[0].agent, 'lane-1');
  const model = scene(live);
  assert.deepEqual(model.comets.map(c => c.id), [1]);
  assert.equal(model.nodes[0].lastObserved, 1999500);
  const backfill = reduce(s, { type: 'history', body: { events: [{ ...event.env, id: 1 }] }, now: NOW });
  assert.deepEqual(scene(backfill).comets, []);
  assert.equal(scene(backfill).nodes[0].lastObserved, null);
  const codex = reduce(s, { ...event, type: 'event', env: { ...event.env,
    kind: 'turn.end', data: { harness: 'codex' } } });
  assert.equal(codex.pulses[0].agent, null);
  assert.deepEqual(scene(codex).comets, []);
});
