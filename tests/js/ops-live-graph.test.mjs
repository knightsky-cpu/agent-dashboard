import test from 'node:test';
import assert from 'node:assert/strict';
import { graphModel } from '../../skill/assets/ops/js/dock.js';
import { layoutHolo } from '../../skill/assets/ops/js/holo-layout.js';
import { matchProcs } from '../../skill/assets/ops/js/match.js';
import { hookMachines, reduce } from '../../skill/assets/ops/js/store.js';
import { allocRing } from '../../skill/assets/ops/js/ring-layout.js';
import { ringInput } from '../../skill/assets/ops/js/ring-view.js';

const NOW = 2000000;
const record = (name, status = 'busy', extra = {}) => ({ name, status, kind: 'codex', provenance: 'reported', ...extra });
const proc = (label, pid, act = 'busy') => ({ label, pids: [pid], tool: 'codex', act, cpu: 4 });
const state = (agents = [], procs = []) => ({ machines: [{ id: 'alpha', name: 'Alpha', agents, unrecorded: [] }],
  hosts: { alpha: { sample: { procs } } }, hostMap: { 'source-1': 'alpha' }, log: [], pulses: [], hookAgents: {}, lastId: 0 });
const live = (s, now = NOW, previous = null) => graphModel(s, { live: true, now, previous });
const freeze = o => { if (o && typeof o === 'object') { Object.freeze(o); Object.values(o).forEach(freeze); } return o; };
const event = (s, { id = 1, pid = 42, key, ts = NOW / 1000, kind = 'session.update' } = {}) => {
  s.log.push({ id, host: 'alpha', kind, ts, ts_ingest: ts, provenance: 'observed',
    joinKey: { hostId: 'source-1', harness: 'claude', pid, ...(key ? { hookKey: key } : {}) } });
  s.pulses.push({ id, host: 'alpha', kind, agent: 'lab', at: NOW });
};

// Catches prefix swallowing while retaining the other pages' current matcher.
test('LG1 graph splits five prefix writers while legacy cards keep their matching', () => {
  const ps = Array.from({ length: 5 }, (_, i) => proc('lab-term-story-' + (i + 1), 40 + i));
  const s = freeze(state([record('lab')], ps));
  const model = live(s);
  assert.equal(model.agents.length, 6);
  assert.deepEqual(model.agents.filter(a => a.inferred).map(a => a.name), ps.map(p => p.label));
  assert.equal(matchProcs(s.machines[0], ps).byAgent.get(s.machines[0].agents[0]).length, 5);
  assert.equal(hookMachines(s)[0].agents.length, 1);
  assert.equal(graphModel(s).agents.length, 1);
});

test('LG1 exact normalised record keys still name their nodes', () => {
  const model = live(state([record('Lane One', 'busy', { match: ['lane-1'] })], [proc('LANE_1', 42)]));
  assert.equal(model.agents.length, 1);
  assert.equal(model.agents[0].name, 'Lane One');
});

test('LG1 load draws only active status or recent own-time event evidence and keeps cores', () => {
  const s = state(['idle', 'check', 'off', null, 'busy', 'wait', 'review'].map((status, i) => record('lane-' + i, status)));
  assert.deepEqual(live(s).agents.map(a => a.name), ['lane-4', 'lane-5', 'lane-6']);
  assert.equal(live(state([record('idle', 'idle')])).machines.length, 1);
  const recent = state([record('lab', 'idle')], [proc('lab', 42, 'idle')]);
  event(recent, { ts: (NOW - 59000) / 1000 });
  assert.equal(live(recent).agents.length, 1);
  recent.log[0].ts = recent.log[0].ts_ingest = (NOW - 60000) / 1000;
  assert.equal(live(recent).agents.length, 0, 'old backlog is not activity at page load');
});

test('LG1 idle grace is 60 seconds then one-second removal; returning activity is a new appearance', () => {
  const s = state([record('lab')]);
  let model = live(s);
  s.machines[0].agents[0].status = 'idle';
  model = live(s, NOW, model.selection);
  model = live(s, NOW + 59000, model.selection);
  assert.equal(model.agents.length, 1);
  model = live(s, NOW + 60000, model.selection);
  assert.equal(model.agents[0].phase, 'leaving');
  model = live(s, NOW + 60500, model.selection);
  assert.equal(model.agents[0].opacity, .5);
  model = live(s, NOW + 61000, model.selection);
  assert.equal(model.agents.length, 0);
  assert.equal(Object.keys(model.selection.byId).length, 0, 'removed nodes leave no cache');
  s.machines[0].agents[0].status = 'busy';
  model = live(s, NOW + 62000, model.selection);
  assert.equal(model.agents[0].phase, 'entering');
  assert.equal(model.agents[0].opacity, 0);
});

test('LG1 hook-only first event appears and keeps its id and Holo slot on a process scan', () => {
  const s = state();
  s.hookAgents['hook-1'] = { key: 'hook-1', hostId: 'source-1', harness: 'codex', pid: 42, firstId: 1 };
  event(s, { key: 'hook-1', kind: 'tool.start' });
  const first = live(s);
  assert.equal(first.agents.length, 1);
  const scene = layoutHolo(s, NOW, null, { selection: first.selection });
  s.hosts.alpha.sample.procs = [proc('lab-term-story-1', 42)];
  const next = live(s, NOW + 1500, first.selection);
  assert.equal(next.agents.length, 1);
  assert.equal(next.agents[0].id, first.agents[0].id);
  assert.equal(next.agents[0].phase, 'steady');
  const nextScene = layoutHolo(s, NOW + 1500, scene, { selection: next.selection });
  assert.equal(nextScene.nodes[0].slot, scene.nodes[0].slot);
  assert.deepEqual(nextScene.nodes.map(n => n.id), next.agents.map(a => a.id));
});

test('LG1 a writer event refreshes and pulses the writer instead of its prefix record', () => {
  const s = state([record('lab')], [proc('lab-term-story-1', 42, 'idle')]);
  event(s);
  const model = live(s);
  const scene = layoutHolo(s, NOW, null, { selection: model.selection });
  const writer = scene.nodes.find(n => n.name === 'lab-term-story-1');
  assert.ok(writer, 'separate writer drawn from its event');
  assert.equal(writer.lastObserved, NOW);
  assert.equal(scene.nodes.find(n => n.name === 'lab').lastObserved, null);
  assert.equal(scene.comets[0].node, writer.id);
});

for (const harness of ['claude', 'codex']) test('LG1 first ' + harness + ' session creates a node before a scan', () => {
  const s = reduce(state(), { type: 'event', id: 1, now: NOW, env: { host_id: 'source-1', kind: 'session.start',
    ts: NOW / 1000, ts_ingest: NOW / 1000, provenance: 'observed', data: { harness, session_id: 'session-1', pid: 42 } } });
  const model = live(s);
  assert.equal(model.agents.length, 1, 'first session event is sufficient');
  assert.equal(model.selection.byId[model.agents[0].id].lastObserved, NOW);
  const scene = layoutHolo(s, NOW, null, { selection: model.selection });
  assert.equal(scene.comets.length, 1);
  assert.equal(scene.comets[0].node, model.agents[0].id);
});

test('LG1 hook-to-process arrival keeps a Ring slot among other live nodes', () => {
  const s = state([record('lab')], [proc('other', 70)]);
  s.hookAgents['hook-1'] = { key: 'hook-1', hostId: 'source-1', harness: 'codex', pid: 42, firstId: 1 };
  event(s, { key: 'hook-1', kind: 'tool.start' });
  const first = live(s), id = first.agents.find(a => a.hookKeys?.includes('hook-1')).id;
  const ring = allocRing(ringInput(first));
  s.hosts.alpha.sample.procs.push(proc('writer', 42));
  const next = live(s, NOW + 1500, first.selection);
  assert.equal(allocRing(ringInput(next)).ang[id], ring.ang[id]);
});

test('LG1 a busy status outlasting an event starts its idle grace at the status change', () => {
  const s = state([record('lab')], [proc('lab', 42)]);
  event(s);
  const first = live(s);
  s.machines[0].agents[0].status = 'idle';
  let next = live(s, NOW + 100000, first.selection);
  next = live(s, NOW + 159000, next.selection);
  assert.equal(next.agents.length, 1);
  assert.equal(next.agents[0].phase, 'steady');
  next = live(s, NOW + 160000, next.selection);
  assert.equal(next.agents[0].phase, 'leaving');
});

test('LG1 an unrelated replacement cannot inherit idle grace through a reused explicit id', () => {
  const s = state([record('lane-1', 'busy', { id: 'same-id' })]);
  const first = live(s);
  s.machines[0].agents = [record('lane-2', 'idle', { id: 'same-id' })];
  assert.equal(live(s, NOW + 2000, first.selection).agents.length, 0);
});

test('LG1b Holo carries selector activity separately from status and fade phase', () => {
  const s = state([record('lab', 'idle')], [proc('lab', 42, 'idle')]); event(s);
  const first = live(s);
  const scene = layoutHolo(s, NOW, null, { selection: first.selection });
  assert.equal(scene.nodes[0].active, true, 'recent event makes an idle-status node twinkle');
  const next = live(s, NOW + 60000, first.selection);
  assert.equal(layoutHolo(s, NOW + 60000, scene, { selection: next.selection }).nodes[0].active, false,
    'retained idle grace is drawn without twinkling');
});
