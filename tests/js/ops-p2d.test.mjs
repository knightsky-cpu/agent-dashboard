import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../../skill/assets/ops/js/store.js';
import { layoutHolo } from '../../skill/assets/ops/js/holo-layout.js';
import { buildModel, cardHTML } from '../../skill/assets/ops/js/pipeline.js';
import { graphModel } from '../../skill/assets/ops/js/dock.js';
import { inspectorHTML } from '../../skill/assets/ops/js/inspector.js';
import { dispatchHTML } from '../../skill/assets/ops/js/panels.js';
import { legendHTML } from '../../skill/assets/ops/js/legend.js';

const NOW = 100000;
const deps = { liveStatus: () => 'busy', liveBasis: () => ({ basis: 'observed' }), badgeParts: () => ({ text: 'busy' }) };
const freeze = o => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(freeze); } return o; };
const run = (s, a) => store.reduce(freeze(s), freeze(a), deps);
const snap = { hosts: { alpha: { machine_id: 'alpha', stale: false, latest_sample: { procs: [{ label: 'lane-1', tool: 'claude', pids: [101] }] } } } };
const seed = () => run(run(store.initial(), { type: 'live', body: { machines: [{ id: 'alpha', agents: [{ name: 'lane-1', kind: 'build' }] }], metrics: { alpha: { procs: [{ label: 'lane-1', tool: 'claude', pids: [101] }] } } }, now: NOW }), { type: 'snapshot', body: snap });
const event = (id, kind, data = {}, harness = 'claude', provenance = 'observed') => ({ id, kind, host_id: 'alpha', ts: 100 + id / 100, ts_ingest: 100 + id / 100, provenance, data: { harness, session_id: 'session-1', hook_pid: 101, ...data } });
const ev = (s, e) => run(s, { type: 'event', id: e.id, kind: e.kind, env: e, now: NOW + e.id * 10 });
const history = (s, events) => run(s, { type: 'history', body: { events }, now: NOW });
const hooks = s => Object.values(s.hookAgents || {});
const root = s => hooks(s).find(a => !a.agentId);

// agy SessionStart names a child session; subsequent tool hooks omit agent_id.
for (const kind of ['subagent.start', 'subagent.stop']) for (const toolFirst of [false, true])
  test(`P2d agy ${kind} keeps its child session separate with shared pid, toolFirst=${toolFirst}`, () => {
    const parent = event(1, 'tool.start', { session_id: 'parent-1', tool_name: 'Task', tool_use_id: 'use-1' }, 'agy');
    const child = event(2, kind, { session_id: 'child-1', agent_id: 'child-1', parent: 'parent-1' }, 'agy');
    const tool = event(3, 'tool.start', { session_id: 'child-1', tool_name: 'Read', tool_use_id: 'use-2' }, 'agy');
    const ordered = toolFirst ? [parent, { ...tool, id: 2 }, { ...child, id: 3 }] : [parent, child, tool];
    const s = ordered.reduce(ev, seed()), m = store.hookMachines(s)[0];
    const childScope = hooks(s).find(a => a.sessionId === 'child-1');
    assert.equal(childScope.pid, null, 'a child session never takes its harness process card');
    const parentCard = m.agents.find(a => a.name === 'lane-1');
    assert.equal(parentCard.hooks.length, 1);
    assert.equal(parentCard.hook.currentTool, 'Task');
    const childCard = m.agents.find(a => a.hook?.key === childScope.key);
    assert.ok(childCard.hookOnly); assert.equal(childCard.provenance, 'observed');
    assert.equal(childCard.hook.currentTool, 'Read');
    const count = kind === 'subagent.start' ? 1 : 0;
    assert.equal(graphModel(s).edges.length, count);
    assert.equal(layoutHolo(s, NOW + 50).edges.length, count);
    assert.deepEqual(history(seed(), ordered).hookAgents, s.hookAgents);
  });

test('P2d inspector ignores links on unmapped hosts', () => {
  const unmapped = ev(seed(), { ...event(1, 'subagent.start', { agent_id: 'child-1' }), host_id: 'other-1' });
  const ref = { type: 'agent', machine: 'alpha', name: 'lane-1' };
  assert.equal(unmapped.edges.length, 1); assert.equal(store.drawnHookEdges(unmapped).length, 0);
  assert.match(inspectorHTML(unmapped, ref), /Links arrive with P2; no links in this history window/);
});

test('P2d inspector ignores links collapsed onto one card', () => {
  const ref = { type: 'agent', machine: 'alpha', name: 'lane-1' };
  // Exercise a same-card endpoint mapping independently of the pid-assignment guards.
  let s = ev(seed(), event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }));
  s = ev(s, event(2, 'tool.start', { agent_id: 'child-1', tool_name: 'Write', tool_use_id: 'use-2' }));
  s = ev(s, event(3, 'message.send', { recipient: 'child-1' }));
  const collapsed = structuredClone(s);
  hooks(collapsed).forEach(a => { a.pid = 101; });
  assert.equal(collapsed.edges.length, 1); assert.equal(store.drawnHookEdges(collapsed).length, 0);
  assert.doesNotMatch(inspectorHTML(collapsed, ref), /message · observed/);
  assert.match(inspectorHTML(collapsed, ref), /Links arrive with P2; no links in this history window/);
});

const checkReplay = events => {
  const s = events.reduce(ev, seed());
  assert.deepEqual(history(seed(), events).hookAgents, s.hookAgents);
  return s;
};
test('P2d an older closer cannot close a newer wait', () => {
  const s = checkReplay([{ ...event(1, 'approval.wait', { tool_name: 'Write' }), ts: 102 },
    { ...event(2, 'tool.end', { tool_use_id: 'use-1', ok: true }), ts: 101 }]);
  assert.equal(s.awaiting.length, 1); assert.equal(s.awaiting[0].tool, 'Write');
});
test('P2d an older closer cannot replace the newest closer and reopen an older wait', () => {
  const s = checkReplay([{ ...event(1, 'tool.end', { tool_use_id: 'use-1' }), ts: 105 },
    { ...event(2, 'tool.end', { tool_use_id: 'use-2' }), ts: 101 },
    { ...event(3, 'approval.wait', { tool_name: 'Read' }), ts: 103 }]);
  assert.equal(s.awaiting.length, 0);
});
test('P2d ended sessions cannot acquire a late approval wait', () => {
  const s = checkReplay([event(1, 'session.end'), event(2, 'approval.wait')]);
  assert.equal(s.awaiting.length, 0);
});
test('P2d an older wait cannot replace the tool or age of a newer wait', () => {
  const s = checkReplay([{ ...event(1, 'approval.wait', { tool_name: 'Write' }), ts: 102, ts_ingest: 102 },
    { ...event(2, 'approval.wait', { tool_name: 'Read' }), ts: 101, ts_ingest: 101 }]);
  assert.equal(s.awaiting.length, 1); assert.equal(s.awaiting[0].tool, 'Write'); assert.equal(s.awaiting[0].since, 102);
});

for (const dimension of ['host', 'harness']) test(`P2d session end isolates identical session ids by ${dimension}`, () => {
  const other = dimension === 'host' ? { host_id: 'other-1' } : {};
  const harness = dimension === 'harness' ? 'agy' : 'claude';
  const events = [event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }), event(2, 'approval.wait'),
    { ...event(3, 'tool.start', { tool_name: 'Write', tool_use_id: 'use-2' }, harness), ...other },
    { ...event(4, 'approval.wait', {}, harness), ...other }, event(5, 'session.end')];
  const s = checkReplay(events);
  const remaining = hooks(s).find(a => dimension === 'host' ? a.hostId === 'other-1' : a.harness === 'agy');
  assert.equal(remaining.currentTool, 'Write'); assert.ok(remaining.wait); assert.equal(s.awaiting.length, 1);
  assert.equal(hooks(s).find(a => a.hostId === 'alpha' && a.harness === 'claude').currentTool, null);
});

test('P2d inferred process endpoints count as drawn links in notes and inspector', () => {
  const base = structuredClone(seed());
  base.machines[0].agents = []; base.machines[0].unrecorded = [{ name: 'scratch', tool: 'claude', proc: { pids: [101] }, provenance: 'inferred' }];
  const s = ev(base, event(1, 'subagent.start', { agent_id: 'child-1' }));
  assert.equal(graphModel(s).edges.length, 1); assert.equal(store.drawnHookEdges(s).length, 1);
  assert.doesNotMatch(legendHTML(s), /until P2/); assert.match(dispatchHTML(s), /Observed links cover/);
  assert.match(inspectorHTML(s, { type: 'unrecorded', machine: 'alpha', name: 'scratch' }), /delegate · observed/);
});

test('P2d one process card renders metadata from both joined root sessions', () => {
  const s = checkReplay([event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }),
    event(2, 'tool.start', { session_id: 'other-1', tool_name: 'Write', tool_use_id: 'use-2' })]);
  const card = buildModel(s).ports.find(c => c.name === 'lane-1');
  assert.match(cardHTML(card), /Current tool: Read/); assert.match(cardHTML(card), /Current tool: Write/);
  const html = inspectorHTML(s, { type: 'agent', machine: 'alpha', name: 'lane-1' });
  assert.match(html, /Current tool: Read/); assert.match(html, /Current tool: Write/);
});

test('P2d newest of two still-open tools is current before either ends', () => {
  const s = checkReplay([event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }),
    event(2, 'tool.start', { tool_name: 'Write', tool_use_id: 'use-2' })]);
  assert.deepEqual(root(s).openTools, { 'use-1': 'Read', 'use-2': 'Write' });
  assert.equal(root(s).currentTool, 'Write'); assert.match(cardHTML(buildModel(s).ports[0]), /Current tool: Write/);
});

test('P2d an explicit agent scope stays separate when its subagent start is outside retained history', () => {
  const s = ev(seed(), event(1, 'tool.start', { agent_id: 'child-1', tool_name: 'Read', tool_use_id: 'use-1' }));
  const child = hooks(s).find(a => a.agentId === 'child-1');
  assert.equal(child.pid, null);
  const machine = store.hookMachines(s)[0];
  assert.equal(machine.agents.find(a => a.name === 'lane-1').hooks, undefined);
  assert.equal(machine.agents.find(a => a.hookOnly).hook.currentTool, 'Read');
  assert.equal(s.edges.length, 0, 'missing delegation evidence creates no edge');
});
