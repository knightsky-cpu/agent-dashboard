import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { graphModel } from '../../skill/assets/ops/js/dock.js';
import { layoutHolo } from '../../skill/assets/ops/js/holo-layout.js';
import { matchProcs } from '../../skill/assets/ops/js/match.js';
import { hookMachines, reduce } from '../../skill/assets/ops/js/store.js';
import { allocRing } from '../../skill/assets/ops/js/ring-layout.js';
import { ringInput } from '../../skill/assets/ops/js/ring-view.js';

const NOW = 2000000;
const record = (name, status = 'busy', extra = {}) => ({ name, status, kind: 'codex', provenance: 'reported', ...extra });
const proc = (label, pid, act = 'busy') => ({ label, pids: [pid], tool: 'codex', act, cpu: 4 });
const state = (agents = [], procs) => ({ machines: [{ id: 'alpha', name: 'Alpha', agents, unrecorded: [] }],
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
  assert.equal(model.agents.length, 5, 'a measured but absent record is not running');
  assert.deepEqual(model.agents.filter(a => a.inferred).map(a => a.name), ps.map(p => p.label));
  assert.equal(matchProcs(s.machines[0], ps).byAgent.get(s.machines[0].agents[0]).length, 5);
  assert.equal(hookMachines(s)[0].agents.length, 1);
  assert.equal(graphModel(s).agents.length, 1);
  const exact = live(state([record('lab')], [...ps, proc('lab', 80)]));
  assert.equal(exact.agents.length, 6, 'an exact active group adds the record');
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
  assert.equal(scene.nodes.find(n => n.name === 'lab'), undefined, 'prefix record is not activated by the writer');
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
  s.hosts.alpha.sample.procs[0].act = 'idle';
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
    'the event deadline ends twinkling');
});

test('LG1c prefix-derived busy status cannot activate a recorded idle graph node', () => {
  const ps = Array.from({ length: 5 }, (_, i) => proc('lab-term-story-' + (i + 1), 40 + i));
  const s = freeze(state([record('lab', 'busy', { record: 'idle', procs: ps })], ps));
  const model = live(s);
  assert.equal(model.agents.length, 5);
  assert.ok(model.agents.every(a => a.inferred));
  assert.equal(graphModel(s).agents[0].status, 'busy', 'legacy cards keep the store status');
});

for (const [recorded, inherited, acts, want] of [
  ['idle', 'busy', ['idle'], 'idle'],
  ['idle', 'idle', ['busy'], 'busy'],
  ['review', 'idle', ['busy'], 'review'],
  ['review', 'busy', ['wait', 'idle'], 'wait'],
  ['wait', 'busy', ['idle'], 'wait'],
  ['review', 'busy', ['idle'], 'idle'],
  ['review', 'busy', [null], 'review'],
  ['idle', 'idle', [null], 'busy'],
]) test(`LG1c exact groups use liveStatus precedence: ${recorded}/${inherited}/${acts}`, () => {
  const s = state([record('lane-1', inherited, { record: recorded })], acts.map((act, i) => proc('lane-1', 40 + i, act)));
  const model = live(s);
  const node = Object.values(model.selection.byId)[0];
  if (['busy', 'wait', 'review'].includes(want)) assert.equal(node?.status, want);
  else assert.equal(node, undefined, 'inactive exact group does not appear on load');
});

test('LG1d unavailable or excluded process matching uses recorded status', () => {
  for (const extra of [{}, { match: false }]) {
    const s = state([record('lane-1', 'idle', { record: 'review', ...extra })]);
    assert.equal(live(s).agents[0]?.status, 'review');
  }
  const excluded = state([record('lane-1', 'idle', { record: 'review', match: false })], []);
  assert.equal(live(excluded).agents[0]?.status, 'review', 'liveStatus preserves explicitly disabled matching');
});

for (const kind of ['codex', 'build', 'agy', 'agent']) for (const recorded of ['busy', 'review', 'wait']) {
  test(`LG1d ${kind}/${recorded} distinguishes absent groups from unavailable process data`, () => {
    for (const source of ['empty', 'unrelated', 'metrics', 'store', 'unavailable']) {
      const s = state([record('lane-1', 'check', { record: recorded, kind })]);
      const m = s.machines[0];
      if (source === 'empty') s.hosts.alpha.sample.procs = [];
      if (source === 'unrelated') s.hosts.alpha.sample.procs = [proc('lane-1-writer', 70)];
      if (source === 'metrics') m.metrics = { procs: [] };
      if (source === 'store') m.hasProcs = true;
      if (source === 'unavailable') m.hasProcs = false;
      const model = live(freeze(s));
      const node = model.agents.find(a => a.name === 'lane-1');
      if (source === 'unavailable') {
        assert.equal(node?.status, recorded, source);
        assert.equal(model.selection.byId[node.id].active, true);
      } else {
        assert.equal(node, undefined, `${source}: measured absence overrides active record`);
        assert.equal(model.agents.length, source === 'unrelated' ? 1 : 0);
      }
      assert.equal(model.machines.length, 1, 'machine core is always retained');
    }
  });

  test(`LG1d an event can activate an absent ${kind}/${recorded} record without restoring its status`, () => {
    const s = state([record('lane-1', 'check', { record: recorded, kind, hookKeys: ['hook-1'] })], []);
    s.hookAgents['hook-1'] = { key: 'hook-1', hostId: 'source-1', harness: kind === 'codex' ? 'codex' : 'claude', firstId: 1 };
    event(s, { key: 'hook-1', kind: 'tool.start' });
    let model = live(s);
    assert.equal(model.agents.length, 1);
    assert.equal(model.agents[0].name, 'lane-1');
    assert.equal(model.agents[0].status, kind === 'codex' ? 'idle' : 'off');
    assert.equal(model.selection.byId[model.agents[0].id].active, true);
    model = live(s, NOW + 60000, model.selection);
    assert.equal(model.agents[0].phase, 'leaving');
    assert.equal(model.selection.byId[model.agents[0].id].active, false);
    assert.equal(live(s, NOW + 61000, model.selection).agents.length, 0);
  });
}

for (const age of [59001, 59500, 59999]) for (const arrival of ['load', 'late batch']) {
  test(`LG1d ${arrival} event aged ${age} ms enters and leaves without an opacity flash`, () => {
    const s = state([record('lab', 'idle')], [proc('lab', 42, 'idle')]);
    const previous = arrival === 'late batch' ? live(s).selection : null;
    event(s, { ts: (NOW - age) / 1000 });
    let model = live(s, NOW, previous);
    assert.equal(model.agents[0].opacity, 0);
    const remaining = 60000 - age, peak = remaining / 1000;
    const at = dt => {
      model = live(s, NOW + dt, model.selection);
      return model.agents[0];
    };
    assert.ok(Math.abs(at(remaining / 2).opacity - peak / 2) < 1e-9);
    const leaving = at(remaining);
    assert.equal(leaving.phase, 'leaving');
    assert.ok(Math.abs(leaving.opacity - peak) < 1e-9, 'exit starts at the attained entry opacity');
    assert.equal(model.selection.nextAt, NOW + remaining + 1000);
    const refreshed = at(remaining);
    assert.ok(Math.abs(refreshed.opacity - peak) < 1e-9, 'refresh cannot reset the partial fade');
    assert.ok(Math.abs(at(remaining + 500).opacity - peak / 2) < 1e-9);
    assert.ok(Math.abs(at(remaining + 999).opacity - peak / 1000) < 1e-9);
    assert.equal(at(remaining + 1000), undefined);
    assert.equal(Object.keys(model.selection.byId).length, 0);
  });
}

for (const source of ['status', 'event']) test(`LG1d ${source} reverses a partial-entry fade from its current opacity after a render gap`, () => {
  const s = state([record('lab', 'idle')], [proc('lab', 42, 'idle')]);
  event(s, { ts: (NOW - 59500) / 1000 });
  let model = live(s);
  // First tick is already past the leaving boundary: derive the cap from born,
  // not from whichever opacity happened to be painted last.
  model = live(s, NOW + 750, model.selection);
  assert.ok(Math.abs(model.agents[0].opacity - .375) < 1e-9);
  if (source === 'status') s.hosts.alpha.sample.procs[0].act = 'busy';
  else { event(s, { id: 2, ts: (NOW + 1000) / 1000 }); s.pulses.at(-1).at = NOW + 1000; }
  model = live(s, NOW + 1000, model.selection);
  assert.equal(model.agents[0].phase, 'entering');
  assert.ok(Math.abs(model.agents[0].opacity - .25) < 1e-9, 'reversal uses the scaled exit opacity at the current time');
  model = live(s, NOW + 1250, model.selection);
  assert.ok(Math.abs(model.agents[0].opacity - .5) < 1e-9);
});

test('LG1c graph-exact status agrees with the store liveStatus rule across kinds and activity', () => {
  // The existing status tests use this same server-generated module source.
  const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
  const begin = '// @pure:status begin', end = '// @pure:status end';
  const { liveStatus } = vm.runInNewContext(template.slice(template.indexOf(begin) + begin.length, template.indexOf(end))
    + '\n;({ liveStatus })', { LIVE: true });
  for (const kind of ['codex', 'build', 'agy']) for (const recorded of ['busy', 'review', 'wait', 'idle', 'off', 'check']) {
    for (const acts of [[null], ['busy'], ['idle'], ['wait'], ['wait', 'busy'], ['idle', 'wait']]) {
      const ps = acts.map((act, i) => proc('lane-1', 42 + i, act));
      const s = state([record('lane-1', 'check', { record: recorded, kind, badge: { text: 'check' } })], ps);
      event(s);
      const model = live(s), want = liveStatus({ kind, status: recorded }, ps, true);
      assert.equal(model.agents[0]?.status, want, JSON.stringify({ kind, recorded, acts }));
      assert.equal(model.agents[0]?.statusLabel, want === 'review' ? 'in review' : want === 'wait' ? 'waiting' : want === 'off' ? 'not running' : want);
    }
  }
});

test('LG1c event-only activity fades at event plus 60 seconds without a second grace', () => {
  const s = state([record('lab', 'idle')], [proc('lab', 42, 'idle')]); event(s);
  let model = live(s);
  model = live(s, NOW + 59999, model.selection);
  assert.equal(Object.values(model.selection.byId)[0].active, true);
  assert.equal(model.agents[0].phase, 'steady');
  model = live(s, NOW + 60000, model.selection);
  assert.equal(model.agents[0].phase, 'leaving');
  assert.equal(model.agents[0].opacity, 1);
  model = live(s, NOW + 60500, model.selection);
  assert.equal(model.agents[0].opacity, .5);
  model = live(s, NOW + 61000, model.selection);
  assert.equal(model.agents.length, 0);
  assert.equal(Object.keys(model.selection.byId).length, 0);
});

test('LG1c overlapping status and event grace ends 60 seconds after the later activity', () => {
  const s = state([record('lab')], [proc('lab', 42)]);
  let model = live(s);
  s.machines[0].agents[0].status = 'idle'; s.hosts.alpha.sample.procs[0].act = 'idle';
  model = live(s, NOW + 2000, model.selection);
  event(s, { ts: (NOW + 30000) / 1000 });
  s.pulses[0].at = NOW + 30000;
  model = live(s, NOW + 30000, model.selection);
  model = live(s, NOW + 90000, model.selection);
  assert.equal(model.agents[0].phase, 'leaving');
});

test('LG1c an event deadline still stops twinkling before a later status-grace deadline', () => {
  const s = state([record('lab')], [proc('lab', 42)]); event(s);
  let model = live(s);
  model = live(s, NOW + 2000, model.selection);
  s.machines[0].agents[0].status = 'idle'; s.hosts.alpha.sample.procs[0].act = 'idle';
  model = live(s, NOW + 30000, model.selection);
  assert.equal(model.selection.nextAt, NOW + 60000, 'event expiry needs a clock tick even during status grace');
  model = live(s, NOW + 60000, model.selection);
  assert.equal(Object.values(model.selection.byId)[0].active, false);
  assert.equal(model.agents[0].phase, 'steady');
  assert.equal(model.selection.nextAt, NOW + 90000);
});

for (const source of ['status', 'event']) test(`LG1c ${source} returning mid-fade reverses from current opacity`, () => {
  const s = state([record('lab')], [proc('lab', 42)]);
  let model = live(s);
  s.machines[0].agents[0].status = 'idle'; s.hosts.alpha.sample.procs[0].act = 'idle';
  model = live(s, NOW + 2000, model.selection);
  model = live(s, NOW + 62500, model.selection);
  assert.equal(model.agents[0].opacity, .5);
  if (source === 'status') {
    s.machines[0].agents[0].status = 'busy'; s.hosts.alpha.sample.procs[0].act = 'busy';
  } else {
    event(s, { ts: (NOW + 62600) / 1000 }); s.pulses[0].at = NOW + 62600;
  }
  // No render at the intervening 100 ms: reversal uses current fade opacity.
  model = live(s, NOW + 62600, model.selection);
  assert.equal(model.agents[0].phase, 'entering');
  assert.ok(Math.abs(model.agents[0].opacity - .4) < 1e-9, 'no dip or jump at reversal');
  model = live(s, NOW + 62900, model.selection);
  assert.ok(Math.abs(model.agents[0].opacity - .7) < 1e-9);
  model = live(s, NOW + 63200, model.selection);
  assert.equal(model.agents[0].phase, 'steady');
  assert.equal(model.agents[0].opacity, 1);
});

test('LG1c leaving nextAt points to the fade end, never an expired deadline', () => {
  const s = state([record('lab')]);
  let model = live(s);
  s.machines[0].agents[0].status = 'idle';
  model = live(s, NOW + 2000, model.selection);
  model = live(s, NOW + 62000, model.selection);
  assert.equal(model.selection.nextAt, NOW + 63000);
  model = live(s, NOW + 62500, model.selection);
  assert.equal(model.selection.nextAt, NOW + 63000);
});

test('LG1c hook-to-process Holo slot carry preserves a displaced slot among multiple nodes', () => {
  const s = state([record('other', 'busy', { id: 'other' })]);
  s.hookAgents['hook-1'] = { key: 'hook-1', hostId: 'source-1', harness: 'codex', pid: 42, firstId: 1, wait: true };
  event(s, { key: 'hook-1', kind: 'tool.start' });
  let model = live(s), scene = layoutHolo(s, NOW, null, { selection: model.selection });
  const preferred = scene.byId['hook-1'].slot;
  let collider;
  for (let i = 0; i < 10000 && !collider; i++) {
    const a = record('collision', 'busy', { id: '!collision-' + i });
    const probe = layoutHolo(state([a]), NOW);
    if (probe.nodes[0].slot === preferred) collider = a;
  }
  assert.ok(collider, 'invented collision found');
  s.machines[0].agents.push(collider);
  model = live(s);
  scene = layoutHolo(s, NOW, null, { selection: model.selection });
  const displaced = scene.byId['hook-1'].slot;
  assert.notEqual(displaced, preferred, 'hook actually occupies a displaced slot');
  // Let the collider depart before the hook is renamed by the process scan.
  s.machines[0].agents.pop();
  for (const dt of [2000, 63000]) {
    model = live(s, NOW + dt, model.selection);
    scene = layoutHolo(s, NOW + dt, scene, { selection: model.selection });
  }
  assert.equal(scene.nodes.length, 2);
  s.hosts.alpha.sample.procs = [proc('writer', 42)];
  model = live(s, NOW + 64000, model.selection);
  scene = layoutHolo(s, NOW + 64000, scene, { selection: model.selection });
  assert.equal(scene.nodes.length, 2);
  assert.equal(scene.byId['hook-1'].name, 'writer');
  assert.equal(scene.byId['hook-1'].slot, displaced, 'identity join preserves its actual slot');
});
