import test from 'node:test';
import assert from 'node:assert/strict';
import { graphModel, pulseFx } from '../../skill/assets/ops/js/dock.js';
import { layoutHolo } from '../../skill/assets/ops/js/holo-layout.js';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';

const NOW = 2000000;
const proc = (label, pid, act = 'busy') => ({ label, pids: [pid], tool: 'codex', act });
const state = () => ({ ...initial(), machines: ['alpha', 'beta'].map(id => ({ id, agents: [], unrecorded: [] })),
  hosts: { alpha: { sample: { procs: [proc('sender', 42)] } }, beta: { sample: { procs: [proc('lane-1', 70), proc('lane-10', 71)] } } },
  hostMap: { 'source-1': 'alpha', 'source-2': 'beta' } });
const send = (s, { id = 1, kind = 'handoff', data = { from_pid: 42, from_tool: 'codex', to: 'beta', label: 'lane-1' },
  ts = NOW / 1000, provenance = 'observed', now = NOW, history = false } = {}) => {
  const env = { host_id: 'source-1', kind, data, ts, ts_ingest: NOW / 1000, provenance };
  return reduce(s, history ? { type: 'history', body: { events: [{ ...env, id }] }, now }
    : { type: 'event', id, env, now });
};
const model = (s, now = NOW, previous = null) => graphModel(s, { live: true, now, previous });

test('LG3 store retains only the four handoff fields and deduplicates arrival', () => {
  const s = send(state());
  assert.deepEqual(s.log[0].handoff, { from_pid: 42, from_tool: 'codex', to: 'beta', label: 'lane-1' });
  assert.equal(s.pulses.length, 1);
  assert.equal(send(s), s);
  const dirty = send(state(), { data: { from_pid: 42, from_tool: 'codex', to: 'beta', label: 'lane-1', text: 'discard' } });
  assert.equal(dirty.log[0].handoff, undefined);
});

test('LG3 sender resolves by group pid and receiver by exact label, never prefix', () => {
  const s = send(state()), m = model(s), traces = pulseFx(s, m, NOW + 500, false).filter(f => f.kind === 'trace');
  assert.equal(traces.length, 1);
  const trace = traces[0];
  assert.equal(m.byId[trace.fromNode].name, 'sender');
  assert.equal(m.byId[trace.node].name, 'lane-1');
  assert.equal(trace.fromMachine, 'alpha'); assert.equal(trace.machine, 'beta');
  const scene = layoutHolo(s, NOW + 500, null, { selection: m.selection });
  assert.equal(scene.traces.length, 1);
  assert.deepEqual(scene.traces[0].from, scene.byId[trace.fromNode].position);
  assert.deepEqual(scene.traces[0].to, scene.byId[trace.node].position);
  assert.equal(scene.comets.length, 0, 'one arrival never draws a second core comet');
});

test('LG3 hook-only sender pid joins; missing nodes use the correct machine cores', () => {
  let s = state();
  s.hosts.alpha.sample.procs = [];
  s = send(s, { kind: 'approval.wait', data: { harness: 'claude', session_id: 'session-1', hook_pid: 42 } });
  s = send(s, { id: 2 });
  let m = model(s), tr = m.selection.traceEvents[2];
  assert.ok(m.byId[tr.fromNode].name.includes('hook'));
  s = state(); s.hosts.alpha.sample.procs = []; s.hosts.beta.sample.procs = [];
  s = send(s); m = model(s); tr = m.selection.traceEvents[1];
  assert.equal(tr.fromNode, null); assert.equal(tr.node, null);
  const scene = layoutHolo(s, NOW, null, { selection: m.selection });
  assert.deepEqual(scene.traces[0].from, scene.byMachine.alpha.centre);
  assert.deepEqual(scene.traces[0].to, scene.byMachine.beta.centre);
  // A late scan cannot move an already-fired core endpoint onto a new node.
  s.hosts.beta.sample.procs = [proc('lane-1', 70)];
  assert.equal(model(s, NOW + 300, m.selection).selection.traceEvents[1].node, null);
});

test('LG3b session-only Claude sender resolves using hookPids without a tool hook', () => {
  let s = state(); s.hosts.alpha.sample.procs = [];
  s = send(s, { kind: 'session.start', data: { harness: 'claude', pid: 42 } });
  s = send(s, { id: 2 });
  const m = model(s), tr = m.selection.traceEvents[2], sender = m.selection.byId[tr.fromNode];
  assert.ok(sender);
  assert.deepEqual(sender.hookPids, [42]);
  assert.equal(sender.hooks, undefined);
  assert.equal(sender.name.includes('claude hook'), true);
});

test('LG3 unknown machines, inferred events and timing alone produce no traces', () => {
  for (const s of [state(), send(state(), { provenance: 'inferred' }),
    send(state(), { data: { from_pid: 42, from_tool: 'codex', to: 'gamma', label: 'lane-1' } }),
    send({ ...state(), hostMap: {} })]) {
    const m = model(s);
    assert.deepEqual(pulseFx(s, m, NOW, false), []);
    const scene = layoutHolo(s, NOW, null, { selection: m.selection });
    assert.deepEqual(scene.traces, []); assert.deepEqual(scene.comets, []);
  }
});

test('LG3b malformed and evicted handoffs draw no stray effects in either view; bursts stay bounded', () => {
  for (const data of [null, {}, { from_pid: 42, from_tool: 'codex', to: 'beta', label: 'lane-1', extra: 'bad' }]) {
    const s = send(state(), { data }), m = model(s);
    for (const reduced of [false, true]) {
      assert.deepEqual(pulseFx(s, m, NOW, reduced), []);
      const scene = layoutHolo(s, NOW, null, { selection: m.selection, reducedMotion: reduced });
      assert.deepEqual(scene.traces, []); assert.deepEqual(scene.comets, []);
    }
  }
  let s = state();
  for (let id = 1; id <= 1000; id++) s = send(s, { id });
  const m = model(s), scene = layoutHolo(s, NOW, null, { selection: m.selection });
  assert.equal(s.log.length, 400);
  assert.equal(scene.traces.length, 400); assert.deepEqual(scene.comets, []);
  const fx = pulseFx(s, m, NOW, false);
  assert.equal(fx.length, 400); assert.ok(fx.every(f => f.kind === 'trace'));
  s = { ...s, log: [] };
  const empty = model(s, NOW + 1, m.selection);
  assert.deepEqual(pulseFx(s, empty, NOW + 1, false), []);
  const gone = layoutHolo(s, NOW + 1, scene, { selection: empty.selection });
  assert.deepEqual(gone.traces, []); assert.deepEqual(gone.comets, []);
});

test('LG3 ambiguous pid or duplicate exact label falls back to a core', () => {
  const s = state();
  s.hosts.alpha.sample.procs.push(proc('other-sender', 42));
  s.hosts.beta.sample.procs = [];
  s.machines[1].agents = ['one', 'two'].map(id => ({ id, name: 'lane-1', kind: 'codex', status: 'busy', match: false }));
  const m = model(send(s));
  assert.equal(m.selection.traceEvents[1].fromNode, null);
  assert.equal(m.selection.traceEvents[1].node, null);
});

test('LG3 each observed handoff refreshes both drawn endpoints for precisely 60 seconds', () => {
  let s = state(), m = model(s);
  for (const h of Object.values(s.hosts)) h.sample.procs.forEach(p => { p.act = 'idle'; });
  m = model(s, NOW + 10, m.selection);
  s = send(s, { ts: (NOW + 59000) / 1000, now: NOW + 59000 });
  s.log[0].ts_ingest = (NOW + 59000) / 1000;
  m = model(s, NOW + 59000, m.selection);
  const endpoints = ['sender', 'lane-1'];
  assert.deepEqual(m.agents.filter(a => endpoints.includes(a.name)).map(a => m.selection.byId[a.id].lastObserved), [NOW + 59000, NOW + 59000]);
  m = model(s, NOW + 118999, m.selection);
  assert.deepEqual(m.agents.map(a => a.name).sort(), endpoints.sort());
  m = model(s, NOW + 119000, m.selection);
  assert.ok(m.agents.every(a => a.phase === 'leaving'));
  m = model(s, NOW + 120000, m.selection);
  assert.equal(m.agents.length, 0);
});

test('LG3 trace travels once for 1.25 seconds, expires and history never replays it', () => {
  const s = send(state()), m = model(s);
  const fx = t => pulseFx(s, m, NOW + t, false).filter(f => f.kind === 'trace');
  assert.equal(fx(0).length, 1);
  assert.ok(fx(600)[0].k > fx(0)[0].k);
  assert.equal(fx(1249).length, 1); assert.equal(fx(1250).length, 0);
  const duplicate = { ...s, pulses: [...s.pulses, ...s.pulses] };
  assert.equal(pulseFx(duplicate, m, NOW, false).filter(f => f.kind === 'trace').length, 1);
  const history = send(state(), { history: true });
  assert.equal(pulseFx(history, model(history), NOW, false).filter(f => f.kind === 'trace').length, 0);
  assert.equal(pulseFx(s, m, NOW, true).filter(f => f.kind === 'trace')[0].still, true);
});

for (const kind of ['subagent.start', 'message.send']) test('LG3 ' + kind + ' fires the same trace in addition to its static edge', () => {
  let s = state();
  s = send(s, { id: 1, kind: 'tool.start', data: { harness: 'claude', session_id: 'session-1', hook_pid: 42, tool_name: 'Read', tool_use_id: 'use-1' } });
  s = send(s, { id: 2, kind: 'subagent.start', data: { harness: 'claude', session_id: 'session-1', hook_pid: 42, agent_id: 'child-1', agent_type: 'builder' } });
  if (kind === 'message.send') s = send(s, { id: 3, kind, data: { harness: 'claude', session_id: 'session-1', hook_pid: 42, recipient: 'child-1', tool_use_id: 'use-2' } });
  const m = model(s), traces = pulseFx(s, m, NOW, false).filter(f => f.kind === 'trace');
  const tr = traces.find(f => f.eventId === (kind === 'message.send' ? 3 : 2));
  assert.ok(tr);
  assert.ok(m.byId[tr.fromNode]); assert.ok(m.byId[tr.node]);
  assert.ok(m.edges.some(e => e.from === tr.fromNode && e.to === tr.node));
  assert.equal(m.selection.byId[tr.fromNode].lastObserved, NOW);
  assert.equal(m.selection.byId[tr.node].lastObserved, NOW);
  const scene = layoutHolo(s, NOW, null, { selection: m.selection });
  const ids = new Set(Object.keys(m.selection.traceEvents).map(Number));
  assert.ok(scene.comets.every(c => !ids.has(c.id)), 'linked events draw no second comet');
  const all = pulseFx(s, m, NOW, false);
  for (const id of ids) assert.deepEqual(all.filter(f => f.eventId === id).map(f => f.kind), ['trace']);
});

for (const harness of ['claude', 'codex', 'agy']) test(`LG3 explicit ${harness} parent is the parent session root`, () => {
  let s = state();
  s = send(s, { id: 1, kind: 'tool.start', data: { harness, session_id: 'parent-1', hook_pid: 42, tool_name: 'Read', tool_use_id: 'use-1' } });
  s = send(s, { id: 2, kind: 'subagent.start', data: { harness, session_id: 'child-1', hook_pid: 70,
    parent: 'parent-1', agent_id: 'child-1', agent_type: 'builder' } });
  const m = model(s), tr = m.selection.traceEvents[2];
  assert.ok(tr, 'explicit parent session resolves the same way as the static delegate edge');
  assert.ok(m.edges.some(e => e.type === 'delegate' && e.from === tr.fromNode && e.to === tr.node));
});

test('LG3 a first subagent event activates both hook identities before a process scan', () => {
  let s = state(); s.hosts.alpha.sample.procs = [];
  s = send(s, { kind: 'subagent.start', data: { harness: 'claude', session_id: 'session-1', hook_pid: 42,
    agent_id: 'child-1', agent_type: 'builder' } });
  const m = model(s);
  assert.equal(m.agents.filter(a => a.machine === 'alpha').length, 2);
  const tr = m.selection.traceEvents[1];
  assert.ok(tr.fromNode); assert.ok(tr.node);
  assert.equal(m.selection.byId[tr.fromNode].lastObserved, NOW);
});

test('LG3 stale hosts suppress traces and cannot acquire fresh endpoint activity', () => {
  const s = send(state());
  s.hosts.beta.stale = true; s.hosts.beta.staleSinceMs = NOW - 1000;
  const m = model(s);
  assert.equal(pulseFx(s, m, NOW, false).filter(f => f.kind === 'trace').length, 0);
  const receiver = m.agents.find(a => a.name === 'lane-1');
  assert.equal(m.selection.byId[receiver.id].lastObserved, null);
});

for (const stale of ['alpha', 'beta']) for (const delta of [-1, 0, 1]) {
  test(`LG3b ${stale} stale boundary ${delta}: handoff clocks are accepted together or neither`, () => {
    const boundary = NOW - 1000;
    const s = send(state(), { ts: (boundary + delta) / 1000 });
    s.hosts[stale].stale = true; s.hosts[stale].staleSinceMs = boundary;
    const m = model(s);
    for (const name of ['sender', 'lane-1']) {
      const node = Object.values(m.selection.byId).find(a => a.name === name);
      assert.equal(node.lastObserved, delta < 0 ? boundary - 1 : null, name);
    }
    assert.deepEqual(pulseFx(s, m, NOW, false), []);
    const scene = layoutHolo(s, NOW, null, { selection: m.selection });
    assert.deepEqual(scene.traces, []); assert.deepEqual(scene.comets, []);
  });
}

for (const stale of ['alpha', 'beta']) test(`LG3b ${stale} stale without a boundary refreshes neither endpoint`, () => {
  const s = send(state()); s.hosts[stale].stale = true;
  const m = model(s);
  assert.ok(Object.values(m.selection.byId).every(a => a.lastObserved === null));
  assert.deepEqual(pulseFx(s, m, NOW, false), []);
  const scene = layoutHolo(s, NOW, null, { selection: m.selection });
  assert.deepEqual(scene.traces, []); assert.deepEqual(scene.comets, []);
});

test('LG3 malformed log and pulse entries cannot hide a valid observed trace', () => {
  const s = send(state());
  s.log.unshift(null); s.pulses.unshift(null);
  const m = model(s);
  assert.equal(pulseFx(s, m, NOW, false).filter(f => f.kind === 'trace').length, 1);
  assert.equal(layoutHolo(s, NOW, null, { selection: m.selection }).traces.length, 1);
  assert.equal(layoutHolo(s, NOW).traces.length, 0, 'legacy layouts tolerate malformed pulses too');
});
