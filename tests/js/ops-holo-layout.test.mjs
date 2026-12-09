import test from 'node:test';
import assert from 'node:assert/strict';
import * as holo from '../../skill/assets/ops/js/holo-layout.js';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';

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
  const names = [...new Set(s.machines[0].agents.map(a => a.name))];
  const pid = names.indexOf(name) + 1;
  s.hostMap = { 'source-1': 'alpha' };
  s.hosts.alpha = { ...s.hosts.alpha, sample: { procs: names.map((label, i) => ({ label, pids: [i + 1] })) } };
  s.log.push({ id, host: 'alpha', kind: 'session.update', ts, ts_ingest: ts, provenance,
    joinKey: pid ? { hostId: 'source-1', harness: 'claude', pid } : null });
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
  observe(s, 1, 'lane-1', NOW / 1000);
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
  assert.equal(result.nodes[0].lastObserved, NOW);
  assert.equal(result.nodes[1].lastObserved, null);
  assert.deepEqual(holo.layoutHolo(s, NOW + 5000).comets, []);
  assert.equal(holo.layoutHolo(s, NOW + 5000).nodes[0].lastObserved, NOW, 'expiry stops animation, not retained event knowledge');
});

test('event times use observation before ingestion, keep newest and never synthesize missing time', () => {
  const s = state([agent('lane-1'), agent('no-time')]);
  observe(s, 1, 'lane-1', 1800);
  observe(s, 2, 'lane-1', 1900);
  s.log[0].ts_ingest = 1990;
  s.log[1].ts_ingest = null;
  observe(s, 3, 'no-time', null);
  const result = scene(s);
  assert.equal(result.nodes[0].lastObserved, 1900000);
  assert.equal(result.nodes[1].lastObserved, null);
});

test('stale clusters never emit comets and freeze idle distance at stale-since', () => {
  const s = state([agent('lane-1')]);
  observe(s, 1, 'lane-1', 1900);
  s.hosts.alpha = { ...s.hosts.alpha, stale: true, staleSinceMs: 1950000 };
  const first = scene(s), later = holo.layoutHolo(s, NOW + 60000);
  assert.deepEqual(first.comets, []);
  assert.equal(first.clusters[0].stale, true);
  assert.equal(first.clusters[0].staleSince, 1950000);
  assert.deepEqual(first.nodes[0].position, later.nodes[0].position);
  assert.ok(first.nodes[0].distance < holo.layoutHolo({ ...s,
    hosts: { alpha: { ...s.hosts.alpha, stale: false } } }, NOW).nodes[0].distance);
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
  observe(s, 1, 'inferred'); observe(s, 2, 'scratch'); observe(s, 3, 'recorded', NOW / 1000);
  const result = scene(s);
  assert.deepEqual(result.comets.map(c => c.id), [3]);
  assert.ok(result.nodes.filter(n => n.provenance === 'inferred').every(n => n.lastObserved === null && n.appearance.prefix === '≈ '));
});

test('ambiguous same-machine names do not attach an event to either node', () => {
  const s = state([agent('lane-1', 'build', { id: 'one' }), agent('lane-1', 'build', { id: 'two' }), agent('unique')]);
  observe(s, 1, 'lane-1'); observe(s, 2, 'unique', NOW / 1000);
  const result = scene(s);
  assert.deepEqual(result.comets.map(c => c.id), [2]);
  assert.ok(result.nodes.filter(n => n.name === 'lane-1').every(n => n.lastObserved === null));
});

// Integration coverage: exercise the reducer's real attribution shape. The core
// scene behaviours above were written and observed RED before implementation.
test('store reducer output supplies Claude activity in live and history; Codex remains unattributed', () => {
  const proc = { tool: 'claude', label: 'lane-1', cpu: 10, pids: [42], count: 1 };
  const s = { ...initial(), ...state([agent('lane-1', 'build', { match: 'lane-1', procs: [proc] })]),
    hostMap: { 'source-1': 'alpha' }, hosts: { alpha: { stale: false, sample: { procs: [proc] } } } };
  const event = { id: 1, kind: 'session.update', env: { host_id: 'source-1', kind: 'session.update', ts: 1999,
    ts_ingest: 1999.5, provenance: 'observed', data: { harness: 'claude', pid: 42, status: 'busy' } }, now: NOW };
  const live = reduce(freeze(s), { ...event, type: 'event' });
  assert.equal(live.pulses[0].agent, 'lane-1');
  const model = scene(live);
  assert.deepEqual(model.comets.map(c => c.id), [1]);
  assert.equal(model.nodes[0].lastObserved, 1999000);
  const backfill = reduce(s, { type: 'history', body: { events: [{ ...event.env, id: 1 }] }, now: NOW });
  assert.deepEqual(scene(backfill).comets, []);
  assert.equal(scene(backfill).nodes[0].lastObserved, 1999000);
  const codex = reduce(s, { ...event, type: 'event', env: { ...event.env,
    kind: 'turn.end', data: { harness: 'codex' } } });
  assert.equal(codex.pulses[0].agent, null);
  assert.deepEqual(scene(codex).comets, []);
});

const reducerState = () => {
  const procs = ['lane-1', 'lane-2'].map((label, i) => ({ label, tool: 'claude', pids: [42 + i], cpu: 10 }));
  return { ...initial(), ...state(procs.map(p => agent(p.label, 'build', { procs: [p] }))),
    hostMap: { 'source-1': 'alpha' }, hosts: { alpha: { stale: false, sample: { procs } } } };
};
const envelope = (id, pid, at = NOW) => ({ id, kind: 'session.update', host_id: 'source-1',
  ts: at / 1000, ts_ingest: at / 1000, provenance: 'observed', data: { harness: 'claude', pid } });
const liveEvent = (s, e, now) => reduce(s, { type: 'event', id: e.id, kind: e.kind, env: e, now });

test('LH1b real reducer retains lane-1 age after lane-2 prunes its six-second-old pulse', () => {
  let s = liveEvent(reducerState(), envelope(1, 42), NOW);
  s = liveEvent(s, envelope(2, 43, NOW + 6000), NOW + 6000);
  assert.deepEqual(s.pulses.map(p => p.id), [2], 'exercise actual reducer pruning');
  const node = holo.layoutHolo(freeze(s), NOW + 7000).nodes[0];
  assert.equal(node.lastObserved, NOW);
  assert.ok(node.distance > 30 && node.distance < 34, 'seven seconds stays near the core');
});

test('LH1b history resolves at layout time after snapshot arrives, without animation', () => {
  const s = reducerState(), event = envelope(1, 42);
  const before = reduce({ ...s, hostMap: {}, hosts: {} }, { type: 'history', body: { events: [event] }, now: NOW });
  assert.equal(scene(before).nodes[0].lastObserved, null, 'no mapping means no join');
  const body = { hosts: { 'source-1': { machine_id: 'alpha', latest_sample: s.hosts.alpha.sample } }, last_id: 1 };
  const after = reduce(before, { type: 'snapshot', body });
  const first = reduce({ ...s, hostMap: {}, hosts: {} }, { type: 'snapshot', body });
  const other = reduce(first, { type: 'history', body: { events: [event] }, now: NOW });
  assert.deepEqual(after.log, other.log);
  assert.equal(scene(after).nodes[0].lastObserved, NOW);
  assert.deepEqual(scene(after), scene(other));
  assert.deepEqual(scene(after).comets, []);
});

test('LH1b log attribution rejects ambiguous pid joins and non-observed evidence', () => {
  const s = reducerState();
  s.hosts.alpha.sample.procs[1].pids.push(42);
  const ambiguous = liveEvent(s, envelope(1, 42), NOW);
  assert.ok(scene(ambiguous).nodes.every(n => n.lastObserved === null));
  assert.deepEqual(scene(ambiguous).comets, []);
  for (const provenance of ['inferred', 'reported']) {
    const event = { ...envelope(1, 42), provenance };
    assert.ok(scene(liveEvent(reducerState(), event, NOW)).nodes.every(n => n.lastObserved === null));
  }
});

test('LH1b no observed activity has its own shell and explicit evidence flag', () => {
  const s = reducerState();
  s.machines[0].agents.push(agent('off', 'build', { status: 'off' }));
  s.machines[0].unrecorded.push({ name: 'scratch', tool: 'codex', proc: {} });
  const model = holo.layoutHolo(liveEvent(s, envelope(1, 42, NOW - 600000), NOW), NOW);
  const [seen, missing, off, inferred] = model.nodes;
  assert.equal(seen.observed, true);
  for (const node of [missing, off, inferred]) {
    assert.equal(node.observed, false);
    assert.equal(node.lastObserved, null);
    assert.ok(node.distance > seen.distance, 'missing evidence lies beyond measured idle cap');
  }
  assert.notEqual(missing.distance, seen.distance);
});

test('LH1b stale without a boundary preserves the preceding scene without mutating it', () => {
  const s = liveEvent(reducerState(), envelope(1, 42), NOW);
  const fresh = freeze(holo.layoutHolo(s, NOW + 7000));
  const stale = { ...s, hosts: { alpha: { ...s.hosts.alpha, stale: true, staleSinceMs: null } } };
  const first = freeze(holo.layoutHolo(freeze(stale), NOW + 8000, fresh));
  assert.deepEqual(first.nodes.map(n => n.position), fresh.nodes.map(n => n.position));
  assert.deepEqual(first.comets, []);
  const later = holo.layoutHolo(stale, NOW + 600000, first);
  assert.deepEqual(later.nodes.map(n => n.position), fresh.nodes.map(n => n.position));
  const recovered = holo.layoutHolo(s, NOW + 60000, later);
  assert.ok(recovered.nodes[0].distance > fresh.nodes[0].distance);
});

test('LH1b first stale scene uses last live time or unknown age, with new nodes still honest', () => {
  const s = liveEvent(reducerState(), envelope(1, 42), NOW);
  s.liveAt = NOW + 7000;
  s.hosts.alpha.stale = true;
  const model = holo.layoutHolo(s, NOW + 60000);
  assert.ok(model.nodes[0].distance > 30 && model.nodes[0].distance < 34);
  assert.deepEqual(model.nodes[0].position, holo.layoutHolo(s, NOW + 600000).nodes[0].position);
  const prior = freeze(model);
  const expanded = { ...s, machines: [machine('alpha', [...s.machines[0].agents, agent('new')])] };
  assert.equal(holo.layoutHolo(expanded, NOW + 600000, prior).nodes[2].observed, false);
  const unknown = holo.layoutHolo({ ...s, liveAt: null }, NOW + 600000);
  assert.equal(unknown.nodes[0].distance, unknown.nodes[1].distance, 'no known age uses the unknown shell');
});

test('LH1b null event log entries do not hide valid retained evidence', () => {
  const s = liveEvent(reducerState(), envelope(1, 42), NOW);
  s.log = [null, undefined, ...s.log];
  assert.equal(scene(freeze(s)).nodes[0].lastObserved, NOW);
});

test('LH1b null pulse entries do not hide a valid live comet', () => {
  const s = liveEvent(reducerState(), envelope(1, 42), NOW);
  s.pulses = [null, undefined, ...s.pulses];
  assert.deepEqual(scene(freeze(s)).comets.map(c => c.id), [1]);
});

test('LH1b overflowing CPU totals are missing samples at the size floor', () => {
  const nodes = scene(state([agent('missing'), agent('overflow', 'build',
    { procs: [{ cpu: Number.MAX_VALUE }, { cpu: Number.MAX_VALUE }] })])).nodes;
  assert.equal(nodes[1].cpu, null);
  assert.equal(nodes[1].size, nodes[0].size);
});

test('LH1b duplicate machine records merge agent rosters without changing unique spacing', () => {
  const s = state([agent('lane-1')]);
  const duplicate = machine('alpha', [agent('lane-2')]);
  duplicate.name = 'ignored';
  duplicate.unrecorded = [{ name: 'scratch', tool: 'codex', proc: { cpu: 5 } }];
  s.machines.push(duplicate, machine('bravo'));
  const model = scene(freeze(s)), unique = scene({ ...s, machines: [s.machines[0], s.machines[2]] });
  assert.deepEqual(model.clusters.map(c => c.centre), unique.clusters.map(c => c.centre));
  assert.equal(model.clusters[0].name, 'alpha');
  assert.deepEqual(model.nodes.map(n => n.name), ['lane-1', 'lane-2', 'scratch']);
});

test('LH1b missing host mapping cannot accidentally resolve a machine named undefined', () => {
  const s = reducerState();
  s.machines[0].id = 'undefined';
  s.hostMap = {};
  s.log = [{ id: 1, kind: 'session.update', provenance: 'observed', joinKey: { harness: 'claude', pid: 42 }, ts: 2000 }];
  assert.equal(scene(s).nodes[0].lastObserved, null);
});

test('LH1b overflowing event milliseconds remain missing evidence', () => {
  const s = liveEvent(reducerState(), { ...envelope(1, 42), ts: Number.MAX_VALUE, ts_ingest: Number.MAX_VALUE }, NOW);
  const node = scene(s).nodes[0];
  assert.equal(node.lastObserved, null);
  assert.equal(node.observed, false);
});

test('LH1b duplicate machine rosters participate in exact event attribution', () => {
  const s = reducerState(), event = envelope(1, 43);
  s.machines.push(machine('alpha', [s.machines[0].agents.pop()]));
  const model = scene(liveEvent(s, event, NOW));
  assert.equal(model.nodes[1].lastObserved, NOW);
  assert.deepEqual(model.comets, [], 'the unchanged reducer pulse cannot join the duplicate roster');
});

test('LH1c observed off agents use the same measured age as running agents', () => {
  const base = reducerState();
  base.machines[0].agents[0].status = 'off';
  const s = liveEvent(liveEvent(base, envelope(1, 42), NOW), envelope(2, 43), NOW);
  for (const elapsed of [0, 7000, 600000, 6000000]) {
    const [off, idle] = holo.layoutHolo(freeze(s), NOW + elapsed).nodes;
    assert.equal(off.lastObserved, NOW);
    assert.equal(off.observed, true);
    assert.equal(off.status, 'off');
    assert.ok(off.size > 0);
    assert.equal(off.distance, idle.distance, `equal measured age at ${elapsed} ms`);
  }
  const history = reduce(base, { type: 'history', body: { events: [envelope(1, 42), envelope(2, 43)] }, now: NOW });
  const stale = { ...history, hosts: { ...history.hosts,
    alpha: { ...history.hosts.alpha, stale: true, staleSinceMs: NOW + 7000 } } };
  const [off, idle] = holo.layoutHolo(freeze(stale), NOW + 600000).nodes;
  assert.equal(off.distance, idle.distance);
  assert.ok(off.distance > 30 && off.distance < 34);
});

test('LH1c inferred name collisions cannot erase recorded live or history attribution', () => {
  const base = reducerState();
  base.machines[0].unrecorded.push({ name: 'lane-1', tool: 'codex', proc: { cpu: 5 } });
  for (const s of [liveEvent(base, envelope(1, 42), NOW),
    reduce(base, { type: 'history', body: { events: [envelope(1, 42)] }, now: NOW })]) {
    const model = scene(freeze(s));
    const recorded = model.nodes.find(n => n.name === 'lane-1' && n.provenance !== 'inferred');
    const inferred = model.nodes.find(n => n.provenance === 'inferred');
    assert.equal(recorded.lastObserved, NOW);
    assert.equal(inferred.lastObserved, null);
    assert.equal(inferred.observed, false);
    assert.deepEqual(model.comets.map(c => c.node), s.pulses.length ? [recorded.id] : []);
  }
});

test('LH1c previous evidence survives real reducer log eviction without replaying comets', () => {
  let s = liveEvent(reducerState(), envelope(1, 42), NOW);
  const first = freeze(scene(s));
  for (let id = 2; id <= 402; id++) s = liveEvent(s, envelope(id, 43, NOW + id * 1000), NOW + id * 1000);
  assert.equal(s.log.length, 400);
  assert.ok(s.log.every(e => e.id !== 1), 'the reducer really evicted the older evidence');
  const next = freeze(holo.layoutHolo(freeze(s), NOW + 403000, first));
  assert.equal(next.nodes[0].lastObserved, NOW);
  assert.equal(next.nodes[0].observed, true);
  assert.ok(next.nodes[0].distance > first.nodes[0].distance && next.nodes[0].distance < 100);
  assert.ok(next.comets.every(c => c.node !== next.nodes[0].id), 'carried evidence never invents a live pulse');
  const later = holo.layoutHolo({ ...s, log: [], pulses: [] }, NOW + 700000, next);
  assert.equal(later.nodes[0].lastObserved, NOW);
  assert.equal(later.nodes[0].distance, 100);
  assert.deepEqual(later.comets, []);
  const newer = liveEvent(s, envelope(403, 42, NOW + 404000), NOW + 404000);
  assert.equal(holo.layoutHolo(newer, NOW + 404000, next).nodes[0].lastObserved, NOW + 404000);
});

test('LH1c carried evidence wins over older backfill and survives a stale freeze', () => {
  const prior = freeze(scene(liveEvent(reducerState(), envelope(1, 42), NOW)));
  const older = liveEvent(reducerState(), envelope(1, 42, NOW - 1000), NOW);
  assert.equal(holo.layoutHolo(older, NOW + 7000, prior).nodes[0].lastObserved, NOW);
  const stale = { ...older, log: [], pulses: [], hosts: { alpha: { ...older.hosts.alpha, stale: true } } };
  const model = holo.layoutHolo(freeze(stale), NOW + 7000, prior);
  assert.equal(model.nodes[0].observed, true);
  assert.equal(model.nodes[0].lastObserved, NOW);
  assert.deepEqual(model.nodes[0].position, prior.nodes[0].position);
  assert.deepEqual(model.comets, []);
});

test('LH1c previous evidence never moves to an inferred, replaced or removed node', () => {
  const s = liveEvent(reducerState(), envelope(1, 42), NOW);
  s.machines[0].agents[0].id = '__proto__';
  const first = freeze(scene(s));
  for (const replacement of [agent('lane-1', 'build', { id: '__proto__', provenance: 'inferred' }),
    agent('different', 'build', { id: '__proto__' })]) {
    const model = holo.layoutHolo({ ...s, log: [], pulses: [], machines: [machine('alpha', [replacement])] }, NOW, first);
    assert.equal(model.nodes[0].lastObserved, null);
  }
  const absent = holo.layoutHolo({ ...s, log: [], pulses: [], machines: [machine('alpha')] }, NOW, first);
  assert.equal(absent.byId.__proto__, undefined);
  const returned = holo.layoutHolo({ ...s, log: [], pulses: [] }, NOW, absent);
  assert.equal(returned.nodes[0].lastObserved, null, 'removed evidence is not held in a hidden cache');
});

const separated = model => {
  const slots = model.nodes.map(n => n.slot).sort((a, b) => a - b);
  for (let i = 0; i < slots.length; i++) {
    const gap = (i + 1 < slots.length ? slots[i + 1] : slots[0] + 2 * Math.PI) - slots[i];
    assert.ok(gap >= 2 * Math.PI / 64 - 1e-12, `angular gap ${gap} is too small`);
  }
};

test('LH1c fifty same-stage nodes have separated slots and deterministic first layouts', () => {
  const s = state(Array.from({ length: 50 }, (_, i) => agent(`lane-${i}`, 'build', { id: `crowd-${i}` })));
  const first = freeze(scene(freeze(s)));
  separated(first);
  assert.deepEqual(scene(s), first);
  const reordered = scene({ ...s, machines: [machine('alpha', s.machines[0].agents.toReversed())] });
  for (const node of first.nodes) assert.deepEqual(reordered.byId[node.id].position, node.position);
  const next = holo.layoutHolo(s, NOW + 16, first);
  for (const node of first.nodes) assert.equal(next.byId[node.id].slot, node.slot);
});

test('LH1c collision slots survive roster additions and removals with the previous scene', () => {
  const roster = Array.from({ length: 50 }, (_, i) => agent(`lane-${i}`, 'build', { id: `crowd-${i}` }));
  const first = freeze(scene(state(roster.slice(0, 30))));
  const nextState = freeze(state([...roster.slice(30), ...roster.slice(0, 30).filter((_, i) => i % 3)].toReversed()));
  const next = freeze(holo.layoutHolo(nextState, NOW + 16, first));
  separated(next);
  for (const node of next.nodes) {
    if (first.byId[node.id]) assert.equal(node.slot, first.byId[node.id].slot, `resident ${node.id} moved`);
  }
  assert.deepEqual(holo.layoutHolo(nextState, NOW + 32, next), next);
});

// LH2: a freeze cannot turn newly measured evidence into the missing-data shell.
test('LH2 stale without a boundary repositions a newly observed resident by measured age', () => {
  const base = reducerState(), prior = freeze(scene(base));
  const s = liveEvent(base, envelope(1, 42), NOW);
  s.liveAt = NOW + 7000; s.hosts.alpha.stale = true;
  const next = holo.layoutHolo(freeze(s), NOW + 9000, prior);
  assert.equal(next.nodes[0].observed, true);
  assert.ok(next.nodes[0].distance > 30 && next.nodes[0].distance < 34);
  assert.equal(next.nodes[1].distance, prior.nodes[1].distance);
});

test('LH2 stale boundary overrides carry-forward; historical evidence does not rejoin a changed roster', () => {
  const s = liveEvent(reducerState(), envelope(1, 42), NOW), prior = freeze(scene(s));
  const changed = { ...s, log: [], pulses: [] };
  changed.machines = [machine('alpha', [agent('lane-1', 'build', { procs: [] })])];
  assert.equal(holo.layoutHolo(changed, NOW + 10, prior).nodes[0].lastObserved, NOW);
  for (const boundary of [NOW - 1, NOW, NOW + 1]) {
    const stale = { ...changed, hosts: { alpha: { stale: true, staleSinceMs: boundary } } };
    const node = holo.layoutHolo(stale, NOW + 100, prior).nodes[0];
    assert.equal(node.lastObserved, boundary < NOW ? null : NOW);
    assert.equal(node.observed, boundary >= NOW);
  }
});

test('LH2 fifty near-core CPU footprints are separated in world units without changing measured age', () => {
  const roster = Array.from({ length: 50 }, (_, i) => agent(`lane-${String(i).padStart(3, '0')}`, 'build', {
    id: `crowd-${i}`, procs: [{ label: `lane-${String(i).padStart(3, '0')}`, tool: 'claude', cpu: i % 2 ? 400 : 0, pids: [i + 10] }],
  }));
  const s = { ...state(roster), hostMap: { 'source-1': 'alpha' }, hosts: { alpha: { sample: { procs: roster.flatMap(a => a.procs) } } } };
  for (let i = 0; i < 50; i++) s.log.push({ id: i, host: 'alpha', kind: 'session.update', ts: NOW / 1000, ts_ingest: NOW / 1000,
    provenance: 'observed', joinKey: { hostId: 'source-1', harness: 'claude', pid: i + 10 } });
  const model = freeze(scene(s));
  for (const a of model.nodes) {
    assert.equal(a.distance, 18);
    assert.ok(a.radius > 0 && a.radius <= a.size);
    for (const b of model.nodes) if (a.id !== b.id) {
      const gap = Math.hypot(...a.position.map((v, i) => v - b.position[i]));
      assert.ok(gap > a.radius + b.radius, `solid footprints overlap: ${a.id}, ${b.id}`);
    }
  }
  const scale = model.nodes[0].radius / model.nodes[0].size;
  for (const n of model.nodes) assert.ok(Math.abs(n.radius / n.size - scale) < 1e-12, 'CPU ratios retained within the band');
  const next = holo.layoutHolo(s, NOW + 16, model);
  for (const n of next.nodes) assert.equal(n.slot, model.byId[n.id].slot);
});

test('LH2 up to twelve machine outer shells including their largest nodes never intersect', () => {
  for (let count = 1; count <= 12; count++) {
    const s = { ...state(), machines: Array.from({ length: count }, (_, i) => machine(`machine-${i}`)) };
    const model = scene(s);
    for (let i = 0; i < count; i++) for (let j = i + 1; j < count; j++) {
      const a = model.clusters[i], b = model.clusters[j];
      assert.ok(Math.hypot(...a.centre.map((v, k) => v - b.centre[k])) > 262, `outer shells intersect at ${count} machines`);
    }
    assert.deepEqual(scene(s).clusters, model.clusters);
  }
});

for (const offset of [null, 30, -30]) test(`LH2b late event uses its own clock with host offset ${offset}`, () => {
  let s = reducerState();
  s.hosts.alpha.offset = offset;
  const eventAt = NOW - 3600000;
  const e = { ...envelope(1, 42, eventAt), ts_ingest: NOW / 1000 };
  s = liveEvent(s, e, NOW);
  const model = holo.layoutHolo(s, NOW), expected = eventAt + (offset ?? 0) * 1000;
  assert.equal(model.nodes[0].lastObserved, expected);
  assert.equal(model.nodes[0].distance, 100);
  assert.deepEqual(model.comets, []);
});

test('LH2c corrected observation time gates delivery age, receipt sets comet time', () => {
  for (const [eventAt, offset, eligible] of [[NOW - 31000, 30, true], [NOW + 29000, -30, true], [NOW - 15000, 0, true], [NOW - 15001, 0, false], [NOW + 1, 0, true]]) {
    let s = reducerState(); s.hosts.alpha.offset = offset;
    s = liveEvent(s, { ...envelope(1, 42, eventAt), ts_ingest: NOW / 1000 }, NOW);
    const model = holo.layoutHolo(s, NOW);
    assert.equal(model.comets.length, eligible ? 1 : 0);
    if (eligible) assert.equal(model.comets[0].at, NOW);
  }
});

test('LH2c absent numeric event time uses ingestion as observed evidence', () => {
  let s = reducerState(); s = liveEvent(s, { ...envelope(1, 42), ts: null, ts_ingest: NOW / 1000 }, NOW);
  const model = holo.layoutHolo(s, NOW);
  assert.equal(model.nodes[0].lastObserved, NOW); assert.equal(model.comets.length, 1);
});

test('LH2c future corrected times cap at receipt and cannot pin carried age', () => {
  let s = liveEvent(reducerState(), { ...envelope(1, 42, NOW + 3600000), ts_ingest: NOW / 1000 }, NOW);
  const first = holo.layoutHolo(s, NOW);
  assert.equal(first.nodes[0].lastObserved, NOW);
  s = liveEvent(s, envelope(2, 42, NOW + 60000), NOW + 60000);
  const next = holo.layoutHolo(s, NOW + 1800000, first);
  assert.equal(next.nodes[0].lastObserved, NOW + 60000); assert.equal(next.nodes[0].distance, 100);
  s.log = []; s.pulses = [];
  assert.equal(holo.layoutHolo(s, NOW + 1800000, next).nodes[0].lastObserved, NOW + 60000);
});

test('LH2c history caps future timestamps at ingest, missing both clocks stays unknown', () => {
  const s = reducerState();
  const e = { ...envelope(1, 42, NOW + 60000), ts_ingest: (NOW - 1000) / 1000 };
  const history = reduce(s, { type: 'history', body: { events: [e] }, now: NOW });
  assert.equal(holo.layoutHolo(history, NOW).nodes[0].lastObserved, NOW - 1000);
  for (const ts of [null, undefined, NaN, Infinity, '2000']) {
    const live = liveEvent(s, { ...e, ts, ts_ingest: NOW / 1000 }, NOW);
    assert.equal(holo.layoutHolo(live, NOW).nodes[0].lastObserved, NOW);
  }
  const unknown = liveEvent(s, { ...e, ts: null, ts_ingest: null }, NOW);
  assert.equal(holo.layoutHolo(unknown, NOW).nodes[0].lastObserved, null);
});

test('LH2c receipt window remains five seconds, and latency is measured at receipt', () => {
  const s = liveEvent(reducerState(), { ...envelope(1, 42, NOW - 14000), ts_ingest: NOW / 1000 }, NOW);
  assert.equal(holo.layoutHolo(s, NOW + 4999).comets.length, 1);
  assert.equal(holo.layoutHolo(s, NOW + 5000).comets.length, 0);
});

test('LH2e future history without ingest or receipt caps at layout time and carried age grows', () => {
  const e = { ...envelope(1,42,NOW+3600000), ts_ingest:null };
  const s = reduce(reducerState(), {type:'history', body:{events:[e]}, now:NOW});
  const first = holo.layoutHolo(s,NOW);
  assert.equal(first.nodes[0].lastObserved,NOW);
  assert.equal(first.comets.length,0);
  const retained = holo.layoutHolo(s,NOW+600000,first);
  assert.equal(retained.nodes[0].lastObserved,NOW, 'the same retained future event cannot re-anchor its age');
  assert.equal(retained.nodes[0].distance,100);
  s.log=[];
  const later = holo.layoutHolo(s,NOW+600000,first);
  assert.equal(later.nodes[0].lastObserved,NOW);
  assert.equal(later.nodes[0].distance,100);
});

test('LH2e fallback clock caps reset with evidence and leave no entries after log eviction', () => {
  const e = { ...envelope(1,42,NOW+3600000), ts_ingest:null };
  const s = reduce(reducerState(), {type:'history', body:{events:[e]}, now:NOW});
  const first = holo.layoutHolo(s,NOW);
  const reset = holo.layoutHolo(s,NOW+60000,first,{resetEvidence:true});
  assert.equal(reset.nodes[0].lastObserved,NOW+60000, 'a new store epoch gets its own cap');
  s.log=[];
  const evicted = holo.layoutHolo(s,NOW+600000,reset);
  assert.equal(evicted.clockCaps.size,0, 'fallback memory is bounded by the retained log');
  assert.equal(evicted.nodes[0].lastObserved,NOW+60000, 'node historical evidence still survives eviction');
});

test('LH2b reset option retains slots but neither frozen distance nor historical evidence', () => {
  let s = reducerState(); s = liveEvent(s, envelope(1, 42), NOW);
  const prior = holo.layoutHolo(s, NOW);
  s.log = []; s.pulses = []; s.hosts.alpha.stale = true;
  const next = holo.layoutHolo(s, NOW + 1000, prior, { resetEvidence: true });
  assert.equal(next.nodes[0].slot, prior.nodes[0].slot);
  assert.equal(next.nodes[0].lastObserved, null); assert.equal(next.nodes[0].observed, false); assert.equal(next.nodes[0].distance, 118);
});

for (const transition of ['offset', 'sample gap', 'pruned receipt']) test(`LH2f malformed future event cap survives ${transition} while retained`, () => {
  const event = { ...envelope(1, 42, NOW + 3600000), ts_ingest: null };
  let s = transition === 'pruned receipt' ? liveEvent(reducerState(), event, NOW)
    : reduce(reducerState(), { type: 'history', body: { events: [event] }, now: NOW });
  const first = holo.layoutHolo(s, NOW);
  assert.equal(first.nodes[0].lastObserved, NOW);
  let previous = first;
  if (transition === 'offset') s.hosts.alpha.offset = .01;
  if (transition === 'sample gap') {
    const missing = { ...s, hosts: { alpha: { ...s.hosts.alpha, sample: { procs: [] } } } };
    previous = holo.layoutHolo(missing, NOW + 30000, first);
    assert.equal(missing.log.length, 1);
    assert.equal(previous.clockCaps.size, 1, 'unresolved pid does not discard retained event cap');
  }
  if (transition === 'pruned receipt') {
    s = liveEvent(s, envelope(2, 43, NOW + 30000), NOW + 30000);
    assert.ok(s.log.some(e => e.id === 1)); assert.ok(!s.pulses.some(p => p.id === 1));
  }
  const later = holo.layoutHolo(s, NOW + 600000, previous);
  assert.equal(later.nodes[0].lastObserved, NOW, 'same event never becomes newly observed again');
  assert.equal(later.nodes[0].distance, 100);
  assert.equal(later.comets.length, 0);
  assert.equal(later.clockCaps.size, 1);
});

// An id-only cap must not override a replacement event's clocks or timestamp.
for (const replacement of ['ingest', 'receipt', 'changed clockless time']) test(`LH2g reused event id gets its own age with ${replacement}`, () => {
  const old = { ...envelope(1, 42, NOW + 3600000), ts_ingest: null };
  let s = liveEvent(reducerState(), old, NOW);
  const first = holo.layoutHolo(s, NOW);
  const previous = holo.layoutHolo({ ...s, pulses: [] }, NOW + 6000, first);
  assert.equal(previous.nodes[0].lastObserved, NOW);
  const nextAt = NOW + 900000;
  // The view missed the epoch change; the reducer has already refilled ids.
  s = reduce(reducerState(), { type: 'history', body: { events: [
    { ...envelope(1, 42, replacement === 'changed clockless time' ? nextAt : NOW + 3600000), ts_ingest: replacement === 'ingest' ? nextAt / 1000 : null },
    envelope(2, 43, nextAt), envelope(3, 43, nextAt),
  ] }, now: nextAt });
  if (replacement === 'receipt') s.pulses = [{ id: 1, host: 'alpha', agent: 'lane-1', kind: 'session.update', at: nextAt }];
  assert.ok(s.lastId > 1);
  const next = holo.layoutHolo(s, nextAt, previous, { resetEvidence: false });
  assert.equal(next.nodes[0].lastObserved, nextAt, 'old cap cannot age a different event');
  const pruned = holo.layoutHolo({ ...s, pulses: [] }, nextAt + 600000, next);
  assert.equal(pruned.nodes[0].lastObserved, nextAt, 'replacement cap/evidence survives later pulse pruning');
  assert.equal(pruned.nodes[0].distance, 100);
});

test('LH2g history with neither timestamp nor cap keeps its observed age unknown', () => {
  const s = reduce(reducerState(), { type: 'history', body: { events: [
    { ...envelope(1, 42), ts: undefined, ts_ingest: null },
  ] }, now: NOW });
  const next = holo.layoutHolo(s, NOW);
  assert.equal(next.nodes[0].lastObserved, null);
  assert.equal(next.nodes[0].distance, 118);
  assert.equal(next.clockCaps.size, 0);
});

for (const receipt of [true, false]) test(`LH3 offset round trip retains the original cap, receipt=${receipt}`, () => {
  const event = { ...envelope(1, 42, NOW + 60000), ts_ingest: null };
  let s = receipt ? liveEvent(reducerState(), event, NOW)
    : reduce(reducerState(), { type: 'history', body: { events: [event] }, now: NOW });
  const first = holo.layoutHolo(s, NOW);
  s.hosts.alpha.offset = -61;
  const shifted = holo.layoutHolo(s, NOW + 1000, first);
  assert.equal(shifted.clockCaps.get(1)?.at, NOW, 'corrected clock below receipt must retain its ceiling');
  if (receipt) s = liveEvent(s, envelope(2, 43, NOW + 6000), NOW + 6000);
  s.hosts.alpha.offset = 0;
  const back = holo.layoutHolo(s, NOW + 300000, shifted);
  assert.equal(back.nodes[0].lastObserved, NOW);
});

for (const replacement of ['ingest', 'changed time']) test(`LH3 clock cap cleans up a replacement event with ${replacement}`, () => {
  let s = reduce(reducerState(), { type: 'history', body: { events: [{ ...envelope(1,42,NOW+60000), ts_ingest:null }] }, now:NOW });
  const first = holo.layoutHolo(s, NOW);
  const at = NOW + 120000;
  s = reduce(reducerState(), {type:'history', body:{events:[{ ...envelope(1,42,at), ts_ingest: replacement === 'ingest' ? at/1000 : null }]}, now:at});
  const next = holo.layoutHolo(s, at, first);
  assert.equal(next.clockCaps.has(1), false, 'unused old cap removed');
});


// Evidence folding must preserve timestamps without touching scene geometry.
for (const boundary of [null, NOW - 10000, NOW]) test(`LH3d evidence-only carry respects stale boundary ${boundary}`, () => {
  const s = reducerState();
  s.log = [{ ...envelope(1, 42, NOW - 8000), host: 'alpha', provenance: 'observed',
    joinKey: { hostId: 'source-1', harness: 'claude', pid: 42 } }];
  assert.equal(typeof holo.foldHoloEvidence, 'function');
  const first = holo.foldHoloEvidence(freeze(s), NOW);
  const id = JSON.stringify(['alpha', 'agent', 'lane-1']);
  assert.equal(first.byId[id].lastObserved, NOW - 8000);
  assert.equal(Object.getPrototypeOf(first.byId), null);
  assert.equal('position' in first.byId[id], false);
  assert.equal('clusters' in first, false);
  const next = { ...s, log: [], hosts: { alpha: { stale: true, staleSinceMs: boundary } } };
  const retained = holo.foldHoloEvidence(freeze(next), NOW + 6000, freeze(first));
  assert.equal(retained.byId[id].lastObserved, boundary === NOW - 10000 ? null : NOW - 8000);
  const reset = holo.foldHoloEvidence(next, NOW + 6000, first, { resetEvidence: true });
  assert.equal(reset.byId[id].lastObserved, null);
  const removed = holo.foldHoloEvidence({ ...next, machines: [] }, NOW, retained);
  assert.deepEqual(Object.keys(removed.byId), []);
  assert.equal(removed.clockCaps.size, 0);
});

test('LH3d evidence folding avoids CPU, stage and colour geometry and retains clock caps', () => {
  const s = reducerState();
  s.log = [{ ...envelope(1, 42, NOW + 3600000), ts_ingest: null, host: 'alpha', provenance: 'observed',
    joinKey: { hostId: 'source-1', harness: 'claude', pid: 42 } }];
  for (const [object, key] of [[s.machines[0], 'color'], [s.machines[0].agents[0], 'kind'],
    [s.hosts.alpha.sample.procs[0], 'cpu']])
    Object.defineProperty(object, key, { get() { throw Error('evidence read scene geometry'); } });
  assert.equal(typeof holo.foldHoloEvidence, 'function');
  const first = holo.foldHoloEvidence(s, NOW);
  const id = JSON.stringify(['alpha', 'agent', 'lane-1']);
  assert.equal(first.byId[id].lastObserved, NOW);
  assert.equal(first.clockCaps.get(1).at, NOW);
  const next = holo.foldHoloEvidence(s, NOW + 6000, first);
  assert.equal(next.byId[id].lastObserved, NOW, 'a future clock does not become younger while hidden');
  s.log = [];
  assert.equal(holo.foldHoloEvidence(s, NOW + 7000, next).byId[id].lastObserved, NOW);
});

for (const duplicate of ['explicit identity', 'machine record'])
  test(`LH3e hidden evidence keeps the first ${duplicate} occurrence`, () => {
    const s = liveEvent(reducerState(), envelope(1, 42), NOW);
    const first = s.machines[0].agents[0]; first.id = 'resident';
    if (duplicate === 'explicit identity') s.machines[0].agents.push({ ...first });
    else s.machines.push(machine('alpha', [{ ...first }]));
    const folded = holo.foldHoloEvidence(freeze(s), NOW);
    assert.equal(folded.byId.resident.lastObserved, NOW, 'a duplicate cannot make its first occurrence ambiguous');
    assert.equal(holo.foldHoloEvidence({ ...s, log: [], pulses: [] }, NOW + 6000, folded).byId.resident.lastObserved, NOW);
  });

test('LH3e hidden evidence merges recorded and inferred rosters from duplicate machines', () => {
  const s = liveEvent(reducerState(), envelope(1, 43), NOW);
  const second = s.machines[0].agents.pop();
  s.machines.push(machine('alpha', [second]));
  s.machines[1].unrecorded.push({ name: 'scratch', tool: 'codex' });
  const folded = holo.foldHoloEvidence(freeze(s), NOW);
  assert.equal(folded.byId[JSON.stringify(['alpha', 'agent', 'lane-2'])]?.lastObserved, NOW);
  assert.equal(folded.byId[JSON.stringify(['alpha', 'inferred', 'codex', 'scratch'])]?.provenance, 'inferred');
});

for (const hostile of ['__proto__', 'constructor'])
  test(`LH3e hidden evidence attributes hostile machine and agent identity ${hostile}`, () => {
    const s = reducerState(), original = s.machines[0];
    original.id = hostile; original.agents[0].id = hostile;
    s.hostMap = { 'source-1': hostile };
    s.hosts = { [hostile]: s.hosts.alpha };
    s.log = [{ ...envelope(1, 42), host: hostile, provenance: 'observed',
      joinKey: { hostId: 'source-1', harness: 'claude', pid: 42 } }];
    const folded = holo.foldHoloEvidence(freeze(s), NOW);
    assert.equal(folded.byId[hostile].lastObserved, NOW, 'hostile ids retain actual observation evidence');
    assert.equal(Object.getPrototypeOf(folded.byId), null);
    const resumed = holo.layoutHolo({ ...s, log: [], pulses: [] }, NOW + 6000, null, { evidence: folded });
    assert.equal(resumed.byId[hostile].observed, true);
  });

test('LH3e explicit reset invalidates stale freeze even with the same observation time', () => {
  const s = liveEvent(reducerState(), envelope(1, 42), NOW);
  const prior = holo.layoutHolo(s, NOW + 60000);
  s.hosts.alpha.stale = true; s.hosts.alpha.staleSinceMs = null; s.liveAt = NOW + 300000;
  const fresh = holo.layoutHolo(s, NOW + 400000, prior, { resetEvidence: true });
  assert.equal(fresh.nodes[0].lastObserved, NOW, 'new epoch independently re-observed at the same time');
  assert.equal(fresh.nodes[0].slot, prior.nodes[0].slot, 'placement slot survives reset');
  assert.ok(fresh.nodes[0].distance > prior.nodes[0].distance + 10, 'new epoch uses its own stale clock');
});

test('LH3e a newer observation invalidates an existing unknown-boundary stale freeze', () => {
  let s = liveEvent(reducerState(), envelope(1, 42, NOW - 600000), NOW);
  s.hosts.alpha.stale = true; s.hosts.alpha.staleSinceMs = null; s.liveAt = NOW;
  const old = holo.layoutHolo(s, NOW);
  assert.equal(old.nodes[0].distance, 100);
  s = liveEvent(s, envelope(2, 42, NOW), NOW);
  const fresh = holo.layoutHolo(s, NOW, old);
  assert.equal(fresh.nodes[0].lastObserved, NOW);
  assert.equal(fresh.nodes[0].ageDistance, 18, 'new evidence cannot retain a ten-minute-old measured age');
  assert.equal(fresh.nodes[0].distance, Math.max(18, fresh.clusters[0].planetRadius + fresh.nodes[0].radius + 4));
});

// These argument combinations are direct-API coverage: the view clears evidence
// on reset and always chains its scene and evidence together.
test('LH3f direct fold reset discards an old age clock even with the same new observation', () => {
  const s = liveEvent(reducerState(), envelope(1, 42, NOW - 600000), NOW);
  Object.assign(s.hosts.alpha, { stale: true, staleSinceMs: null }); s.liveAt = NOW;
  const prior = holo.foldHoloEvidence(s, NOW), id = JSON.stringify(['alpha', 'agent', 'lane-1']);
  assert.equal(prior.byId[id].ageClock, NOW);
  s.liveAt = NOW + 300000;
  const fresh = holo.foldHoloEvidence(s, NOW + 300000, freeze(prior), { resetEvidence: true });
  assert.equal(fresh.byId[id].lastObserved, NOW - 600000);
  assert.equal(fresh.byId[id].ageClock, NOW + 300000, 'reset cannot reuse a previous epoch clock');
});

test('LH3f direct layout reset cannot treat the previous scene as a separate folded clock', () => {
  const s = liveEvent(reducerState(), envelope(1, 42), NOW);
  Object.assign(s.hosts.alpha, { stale: true, staleSinceMs: null }); s.liveAt = NOW;
  const prior = holo.layoutHolo(s, NOW); s.liveAt = NOW + 300000;
  const fresh = holo.layoutHolo(s, NOW + 300000, freeze(prior), { resetEvidence: true, evidence: prior });
  assert.equal(fresh.nodes[0].ageClock, NOW + 300000);
  assert.ok(fresh.nodes[0].distance > prior.nodes[0].distance + 10);
});

test('LH3f direct layout stale freeze carries its clock as well as its distance', () => {
  const s = liveEvent(reducerState(), envelope(1, 42), NOW);
  Object.assign(s.hosts.alpha, { stale: true, staleSinceMs: null }); s.liveAt = NOW + 60000;
  const prior = holo.layoutHolo(s, NOW + 60000); s.liveAt = NOW + 300000;
  const resumed = holo.layoutHolo(s, NOW + 300000, freeze(prior));
  assert.equal(resumed.nodes[0].distance, prior.nodes[0].distance);
  assert.equal(resumed.nodes[0].ageClock, NOW + 60000, 'clock must describe the frozen distance');
});

test('LG4 lab core is a separate gold anchor with no pickable or counted identity', () => {
  const s = state([agent('lane-1')]);
  s.machines[0].color = '#ffd27a';
  const result = scene(s);
  assert.deepEqual(result.core, { position: [0, 0, 0], color: '#ffd27a', name: 'Lab core' });
  assert.ok(result.clusters.every(m => m.color.toLowerCase() !== result.core.color));
  assert.equal(result.nodes.length, 1);
  assert.equal(result.clusters.length, 1);
  assert.ok(!Object.values(result.byId).includes(result.core));
  assert.ok(!Object.values(result.byMachine).includes(result.core));
});

test('LG4 orbital time moves evenly spaced machines and id-stable moons, preserving plotting channels', () => {
  const s = state([agent('inner', 'plan'), agent('outer', 'review')]);
  s.machines.push(machine('beta'));
  observe(s, 1, 'inner', NOW / 1000);
  observe(s, 2, 'outer', (NOW - 300000) / 1000);
  const a = holo.layoutHolo(s, NOW, null, { orbitTime: 0 });
  const b = holo.layoutHolo(s, NOW, a, { orbitTime: 22500 });
  const c = holo.layoutHolo(s, NOW, b, { orbitTime: 22500 });
  assert.ok(Math.abs(b.clusters[0].centre[0] - 330) < 1e-8);
  assert.ok(Math.abs(b.clusters[0].centre[2]) < 1e-8);
  assert.ok(Math.abs(b.clusters[0].centre[0] + b.clusters[1].centre[0]) < 1e-8);
  for (const n of a.nodes) {
    const next = b.byId[n.id];
    assert.equal(next.position[1], n.position[1]);
    assert.equal(next.distance, n.distance);
    assert.equal(next.size, n.size);
    assert.equal(next.slot, n.slot);
    assert.deepEqual(c.byId[n.id].position, next.position, 'refresh preserves phase');
    assert.ok(Math.abs(Math.hypot(next.position[0] - b.clusters[0].centre[0], next.position[2] - b.clusters[0].centre[2]) - n.distance) < 1e-8);
  }
  const short = holo.layoutHolo(s, NOW, a, { orbitTime: 100 });
  const delta = n => {
    const p = short.byId[n.id].position, m = short.clusters[0].centre;
    return ((Math.atan2(p[2] - m[2], p[0] - m[0]) - n.slot + Math.PI * 4) % (Math.PI * 2));
  };
  assert.ok(delta(a.nodes[0]) > delta(a.nodes[1]), 'inner moons move faster');
  const reordered = structuredClone(s); reordered.machines[0].agents.reverse();
  const d = holo.layoutHolo(reordered, NOW, b, { orbitTime: 22500 });
  for (const n of b.nodes) assert.deepEqual(d.byId[n.id].position, n.position);
  const revolution = holo.layoutHolo(s, NOW, null, { orbitTime: 90000 });
  a.clusters.forEach((m, i) => m.centre.forEach((v, k) => assert.ok(Math.abs(revolution.clusters[i].centre[k] - v) < 1e-8)));
});

test('LG4 radial ageing and refresh preserve the accumulated moon angle', () => {
  const s = state([agent('lane-1')]); observe(s, 1, 'lane-1', NOW / 1000);
  const a = holo.layoutHolo(s, NOW, null, { orbitTime: 1200 });
  const b = holo.layoutHolo(s, NOW + 10000, a, { orbitTime: 1200 });
  assert.equal(b.nodes[0].orbitAngle, a.nodes[0].orbitAngle, 'radial channel changes do not reset phase');
  assert.ok(b.nodes[0].distance > a.nodes[0].distance);
  const c = holo.layoutHolo(s, NOW + 10000, b, { resetEvidence: true, orbitTime: 1200 });
  assert.equal(c.nodes[0].orbitAngle, b.nodes[0].orbitAngle, 'evidence epochs do not reset motion');
});

test('LG4 painter geometry updates comet and trace endpoints including core fallbacks each frame', () => {
  const s = state([agent('lane-1')]); observe(s, 1, 'lane-1', NOW / 1000);
  const a = holo.layoutHolo(s, NOW);
  const id = a.nodes[0].id;
  a.traces = [
    { fromMachine: 'alpha', machine: 'alpha', fromNode: null, node: id },
    { fromMachine: 'alpha', machine: 'alpha', fromNode: id, node: null },
  ];
  const original = a.comets[0].from.slice();
  holo.positionHolo(a, 400);
  assert.notDeepEqual(a.comets[0].from, original);
  assert.deepEqual(a.comets[0].from, a.clusters[0].centre);
  assert.deepEqual(a.comets[0].to, a.nodes[0].position);
  assert.deepEqual(a.traces[0].from, a.clusters[0].centre);
  assert.deepEqual(a.traces[0].to, a.nodes[0].position);
  assert.deepEqual(a.traces[1].from, a.nodes[0].position);
  assert.deepEqual(a.traces[1].to, a.clusters[0].centre);
});

test('LG5 every machine has a planet sized above its fitted moons, including empty machines', () => {
  const s = state([agent('lane-1', 'review', { procs: [{ cpu: 400 }] }), agent('lane-2')]);
  s.machines.push({ ...machine('beta'), color: '#ff75b5' });
  const result = scene(freeze(s));
  assert.equal(result.clusters.length, 2);
  for (const m of result.clusters) {
    const moons = result.nodes.filter(n => n.machine === m.id);
    assert.equal(m.planetRadius, 1.6 * Math.max(4, ...moons.map(n => n.radius)), 'planet radius uses fitted CPU footprints with a default floor');
    assert.ok(!Object.values(result.byId).includes(m), 'planets are separate from agent identities');
  }
  assert.equal(result.byMachine.alpha.planetRadius, 20.8);
  assert.equal(result.byMachine.beta.planetRadius, 6.4);
  assert.equal(result.byMachine.beta.color, '#ff75b5');
});

test('LG5 moon discs clear the planet while preserving stage, ageing and refresh phase', () => {
  const s = state(['review', 'plan', 'build', 'merge', 'human'].map(kind => agent('lane-' + kind, kind, { procs: [{ cpu: 400 }] })));
  s.machines[0].agents.forEach((a, i) => observe(s, i + 1, a.name, NOW / 1000));
  const fresh = scene(s);
  assert.ok(fresh.nodes.every(n => n.distance > 18), 'large planets impose a floor on the near activity shell');
  for (let time = 0; time <= 90000; time += 1500) {
    holo.positionHolo(fresh, time);
    for (const n of fresh.nodes) {
      const m = fresh.byMachine[n.machine], radial = Math.hypot(n.position[0] - m.centre[0], n.position[2] - m.centre[2]);
      assert.ok(radial >= m.planetRadius + n.radius + 4 - 1e-8, 'even the review moon clears the solid planet');
      assert.equal(n.position[1], { plan: 88, build: 44, review: 0, merge: -44, human: -88 }[n.stage]);
    }
  }
  const aged = holo.layoutHolo(s, NOW + 300000, fresh, { orbitTime: 90000 });
  for (const n of aged.nodes) {
    assert.ok(n.distance > fresh.byId[n.id].distance, 'idle growth still expands the orbit');
    assert.equal(n.orbitAngle, fresh.byId[n.id].orbitAngle, 'refresh does not reset moon phase');
  }
  assert.deepEqual(aged.byMachine.alpha.centre, fresh.byMachine.alpha.centre);
});

test('LG5 stale refresh cannot feed planet clearance back into CPU fitting', () => {
  const s = state([agent('anchor', 'plan', { procs: [{ cpu: 400 }] }),
    ...Array.from({ length: 8 }, (_, i) => agent('lane-' + i, 'review', { procs: [{ cpu: 400 }] }))]);
  s.machines[0].agents.forEach((a, i) => observe(s, i + 1, a.name, NOW / 1000));
  s.hosts.alpha.stale = true; s.hosts.alpha.staleSinceMs = null; s.liveAt = NOW;
  let prior = scene(s);
  const snapshot = m => ({ planet: m.clusters[0].planetRadius,
    moons: m.nodes.map(n => [n.radius, n.distance, n.position, n.orbitAngle]) });
  const expected = snapshot(prior);
  for (let i = 1; i <= 5; i++) {
    prior = holo.layoutHolo(s, NOW + i * 1000, prior);
    assert.deepEqual(snapshot(prior), expected, 'unchanged stale data keeps solid sizes, places and phases');
  }
});
