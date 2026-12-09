import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../../skill/assets/ops/js/store.js';
import { layoutHolo, foldHoloEvidence } from '../../skill/assets/ops/js/holo-layout.js';
import { buildModel, cardHTML } from '../../skill/assets/ops/js/pipeline.js';
import { graphModel, headerCounts } from '../../skill/assets/ops/js/dock.js';
import { inspectorHTML } from '../../skill/assets/ops/js/inspector.js';
import { logHTML, dispatchHTML } from '../../skill/assets/ops/js/panels.js';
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

test('P2c shared session pid keeps the child observed and separate through tool and wait events', () => {
  const events = [event(1, 'tool.start', { tool_name: 'Task', tool_use_id: 'use-1' }),
    event(2, 'subagent.start', { agent_id: 'child-1' }),
    event(3, 'tool.start', { agent_id: 'child-1', tool_name: 'Read', tool_use_id: 'use-2' }),
    event(4, 'approval.wait', { agent_id: 'child-1', tool_name: 'Write' })];
  const s = events.reduce(ev, seed());
  const ms = store.hookMachines(s), parent = ms[0].agents.find(a => a.name === 'lane-1');
  const child = ms[0].agents.find(a => a.name.includes('child-1'));
  assert.ok(child?.hookOnly);
  assert.equal(child.provenance, 'observed');
  assert.equal(child.hook.pid, null);
  assert.equal(child.hook.currentTool, 'Read');
  assert.equal(child.status, 'wait');
  assert.equal(parent.hooks.length, 1);
  assert.equal(parent.hook.currentTool, 'Task');
  assert.equal(graphModel(s).edges.length, 1);
  assert.equal(layoutHolo(s, NOW + 50).edges.length, 1);
  assert.deepEqual(history(seed(), events).hookAgents, s.hookAgents);
});

for (const kind of ['subagent.start', 'subagent.stop']) for (const harness of ['claude', 'agy'])
  test(`P2c ${harness} ${kind} closes its parent wait in the actual event order`, () => {
    const parent = harness === 'agy' ? { session_id: 'parent-1' } : {};
    const child = harness === 'agy' ? { session_id: 'child-1', parent: 'parent-1', agent_id: 'child-1', hook_pid: 202 } : { agent_id: 'child-1' };
    const events = [event(1, 'tool.start', { ...parent, tool_name: 'Task', tool_use_id: 'use-1' }, harness),
      event(2, 'approval.wait', { ...parent, tool_name: 'Task' }, harness),
      event(3, 'approval.wait', { session_id: 'other-1' }, harness), event(4, kind, child, harness)];
    const s = events.reduce(ev, seed());
    assert.equal(s.awaiting.length, 1);
    assert.equal(s.hookAgents[s.awaiting[0].key].sessionId, 'other-1');
    assert.deepEqual(history(seed(), events).awaiting, s.awaiting);
  });

for (const [end, start, data, check] of [
  ['tool.end', 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1', ok: false }, s => {
    assert.equal(root(s).currentTool, null); assert.deepEqual(root(s).openTools, {}); assert.equal(root(s).lastToolOk, false);
  }],
  ['subagent.stop', 'subagent.start', { agent_id: 'child-1' }, s => assert.equal(s.edges.length, 0)],
  ['task.done', 'task.create', { task_id: 'task-1' }, s => assert.equal(s.tasks[0].done, true)],
]) test(`P2c ${end} arriving before ${start} remains terminal by identifier`, () => {
  const events = [{ ...event(1, end, data), ts: 102 }, { ...event(2, start, data), ts: 101 }];
  const s = events.reduce(ev, seed()); check(s);
  for (const k of ['hookAgents', 'edges', 'tasks']) assert.deepEqual(history(seed(), events)[k], s[k]);
  const other = ev(s, event(3, start, { ...data, session_id: 'other-1' }));
  if (start === 'tool.start') assert.equal(hooks(other).find(a => a.sessionId === 'other-1').currentTool, 'Read');
  if (start === 'subagent.start') assert.equal(other.edges.length, 1);
  if (start === 'task.create') assert.equal(other.tasks.find(t => t.key !== s.tasks[0].key).done, false);
});

test('P2c a late wait older than a scope closer never reopens approval', () => {
  const events = [{ ...event(1, 'tool.end', { tool_name: 'Read', tool_use_id: 'use-1', ok: true }), ts: 102 },
    { ...event(2, 'approval.wait', { tool_name: 'Read' }), ts: 101 }];
  const s = events.reduce(ev, seed());
  assert.equal(s.awaiting.length, 0);
  assert.equal(headerCounts(s).waiting, 0);
  assert.deepEqual(history(seed(), events).hookAgents, s.hookAgents);
  const later = ev(s, { ...event(3, 'approval.wait', { tool_name: 'Write' }), ts: 103 });
  assert.equal(later.awaiting[0].tool, 'Write');
});

for (const harness of ['claude', 'codex', 'agy']) test(`P2c ended ${harness} session clears all scopes and ignores late starts`, () => {
  const events = [event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }, harness),
    event(2, 'tool.start', { agent_id: 'child-1', tool_name: 'Write', tool_use_id: 'use-2' }, harness),
    event(3, 'session.end', {}, harness),
    { ...event(4, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-3' }, harness), ts: 100 }];
  const s = events.reduce(ev, seed());
  for (const a of hooks(s)) { assert.equal(a.currentTool, null); assert.deepEqual(a.openTools, {}); assert.equal(a.lastToolOk, null); }
  for (const c of buildModel(s).ports) assert.doesNotMatch(cardHTML(c), /Current tool:/);
  assert.doesNotMatch(inspectorHTML(s, { type: 'agent', machine: 'alpha', name: 'lane-1' }), /Current tool:/);
  assert.deepEqual(history(seed(), events).hookAgents, s.hookAgents);
});

test('P2c empty or fully rejected lab metadata attaches no object or blank declared row', () => {
  for (const lab of [{}, { prompt: 'PRIVATE-CONTENT' }]) {
    const s = ev(seed(), event(1, 'approval.wait', { lab }));
    assert.equal(root(s).lab, null);
    assert.doesNotMatch(cardHTML(buildModel(s).ports[0]), /Declared lab:/);
  }
});

test('P2c inspector lists each escaped task identifier once', () => {
  const s = ev(seed(), event(1, 'task.done', { task_id: 'task-<b>' }));
  const html = inspectorHTML(s, { type: 'agent', machine: 'alpha', name: 'lane-1' });
  assert.equal((html.match(/task-&lt;b&gt;/g) || []).length, 1);
  assert.doesNotMatch(html, /task-<b>/);
  assert.match(html, /task-&lt;b&gt; · done/);
});

test('P2c pure notes describe mapped drawn links and disclose the history boundary', () => {
  const unmapped = ev(seed(), { ...event(1, 'subagent.start', { agent_id: 'child-1' }), host_id: 'other-1' });
  assert.equal(unmapped.edges.length, 1);
  assert.equal(graphModel(unmapped).edges.length, 0);
  assert.match(legendHTML(unmapped), /hand-off, subagent and message traces/);
  assert.match(dispatchHTML(unmapped), /P1 records no hand-off/);
  const mapped = ev(seed(), event(1, 'subagent.start', { agent_id: 'child-1' }));
  assert.doesNotMatch(legendHTML(mapped), /until P2/);
  assert.doesNotMatch(dispatchHTML(mapped), /P1 records no hand-off/);
  assert.match(dispatchHTML(mapped), /Observed links/);
});

test('P2e cards omit history-window noise while inspector keeps the disclosure', () => {
  assert.doesNotMatch(cardHTML(buildModel(seed()).ports[0]), /history window/i);
  assert.match(inspectorHTML(seed(), { type: 'agent', machine: 'alpha', name: 'lane-1' }), /older.*outside.*history window/i);
});

test('P2c metadata allow-lists drop unsupported harnesses, private lab keys and free-text triggers', () => {
  const bad = ev(seed(), event(1, 'subagent.start', { agent_id: 'child-1' }, 'unsupported-1'));
  assert.deepEqual(bad.hookAgents, {}); assert.equal(bad.edges.length, 0);
  const s = ev(seed(), event(1, 'approval.wait', { lab: { role: 'build', agent_id: 'declared-1', task_id: 'task-1', parent: 'declared-2', prompt: 'PRIVATE-CONTENT', content: 'PRIVATE-CONTENT' } }));
  assert.deepEqual(root(s).lab, { role: 'build', agent_id: 'declared-1', task_id: 'task-1', parent: 'declared-2' });
  assert.doesNotMatch(JSON.stringify(s.hookAgents), /PRIVATE-CONTENT|prompt|content/);
  assert.match(cardHTML(buildModel(s).ports[0]), /Declared lab:/);
  const log = ev(seed(), event(1, 'compaction', { trigger: 'PRIVATE-CONTENT' }));
  assert.doesNotMatch(logHTML(log), /PRIVATE-CONTENT/);
});

test('P2c metadata boundaries cap strings, reject nonpositive pids and require a session/tool id', () => {
  const s = ev(seed(), event(1, 'tool.start', { tool_name: 'R'.repeat(201), tool_use_id: 'use-1' }));
  assert.equal(root(s).currentTool.length, 200);
  for (const hook_pid of [0, -1]) {
    const base = structuredClone(seed()); base.hosts.alpha.sample.procs[0].pids = [hook_pid];
    const state = ev(base, event(1, 'approval.wait', { hook_pid }));
    assert.equal(root(state).pid, null);
    assert.equal(store.hookMachines(state)[0].agents.find(a => a.name === 'lane-1').status, 'busy');
  }
  assert.deepEqual(ev(seed(), event(1, 'approval.wait', { session_id: '' })).hookAgents, {});
  assert.equal(root(ev(seed(), event(1, 'tool.start', { tool_name: 'Read', tool_use_id: '' }))).currentTool, null);
});

for (const first of ['use-1', 'use-2']) test(`P2c simultaneous tools survive ending ${first} first`, () => {
  let s = ev(seed(), event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }));
  s = ev(s, event(2, 'tool.start', { tool_name: 'Write', tool_use_id: 'use-2' }));
  s = ev(s, event(3, 'tool.end', { tool_use_id: first }));
  assert.equal(root(s).currentTool, first === 'use-1' ? 'Write' : 'Read');
  s = ev(s, event(4, 'tool.end', { tool_use_id: first === 'use-1' ? 'use-2' : 'use-1' }));
  assert.equal(root(s).currentTool, null);
});

test('P2c hooks-only Codex resets an old result and renders unknown, failed tools and done tasks honestly', () => {
  let s = ev(seed(), event(1, 'turn.stop', { ok: true }, 'codex'));
  s = ev(s, event(2, 'tool.start', { tool_use_id: 'use-1', tool_name: 'Read' }, 'codex'));
  s = ev(s, event(3, 'tool.end', { tool_use_id: 'use-1', ok: false }, 'codex'));
  s = ev(s, event(4, 'task.done', { task_id: 'task-1' }, 'codex'));
  assert.equal(hooks(s)[0].lastTurnResult, 'unknown');
  const html = cardHTML(buildModel(s).ports[0]);
  assert.match(html, /Last turn: unknown/); assert.doesNotMatch(html, /Last turn: ok|Last turn: failed/);
  assert.match(html, /Last tool outcome: failed/); assert.match(html, /Task id: task-1 · done/);
  const reload = history(seed(), s.log.map(e => event(e.id, e.kind, e.hook, 'codex')));
  assert.equal(hooks(reload)[0].lastTurnResult, 'unknown');
  const lostStart = ev(seed(), event(1, 'tool.end', { tool_use_id: 'use-1', ok: true }, 'codex'));
  assert.equal(root(lostStart).lastTurnResult, 'unknown');
  assert.match(cardHTML(buildModel(lostStart).ports[0]), /Last turn: unknown/);
});

test('P2c repeated named waits update tool; missing ingest and future clocks remain honest', () => {
  const first = { ...event(1, 'approval.wait', { tool_name: 'Read' }), ts_ingest: null };
  let s = ev(seed(), first);
  assert.equal(s.awaiting[0].since, first.ts);
  s = ev(s, event(2, 'approval.wait', { tool_name: 'Write' }));
  assert.equal(s.awaiting[0].tool, 'Write');
  assert.equal(s.awaiting[0].since, first.ts);
  assert.match(cardHTML(buildModel(s).ports[0], undefined, NOW - 1000), /Waiting for approval: Write · 0 s/);
  const noClock = ev(seed(), { ...event(1, 'approval.wait'), ts: null, ts_ingest: null });
  assert.match(cardHTML(buildModel(noClock).ports[0], undefined, NOW), /Waiting for approval · time unknown/);
});

test('P2c history heartbeats evict hooks at exactly the 400/401 boundary as live does', () => {
  const events = [event(1, 'approval.wait'), event(2, 'subagent.start', { agent_id: 'child-1', session_id: 'other-1' })];
  for (const id of [400, 401, 402]) {
    const all = [...events, event(id, 'heartbeat')];
    const live = all.reduce(ev, seed()), reloaded = history(seed(), all);
    assert.equal(live.awaiting.length, id === 400 ? 1 : 0);
    assert.equal(live.edges.length, id < 402 ? 1 : 0);
    for (const k of ['hookAgents', 'awaiting', 'edges']) assert.deepEqual(reloaded[k], live[k]);
  }
});

test('P2c self messages and same-card/ambiguous endpoint mappings never draw self or arbitrary edges', () => {
  const self = ev(seed(), event(1, 'message.send', { agent_id: 'child-1', recipient: 'child-1' }));
  assert.equal(self.edges.length, 0);
  const nodes = [{ id: 'one', hookKeys: ['root-1', 'child-1'] }];
  const edge = { from: 'root-1', to: 'child-1', type: 'delegate' };
  assert.deepEqual(store.hookEdges({ edges: [edge] }, nodes), []);
  const ambiguous = [...nodes, { id: 'two', hookKeys: ['root-1'] }, { id: 'three', hookKeys: ['child-1'] }];
  assert.deepEqual(store.hookEdges({ edges: [edge] }, ambiguous), []);
});

test('P2c ambiguous root pid never steals a reported or inferred process card', () => {
  const base = structuredClone(seed());
  base.machines[0].unrecorded = [{ name: 'scratch', tool: 'claude', provenance: 'inferred', proc: { pids: [101] } }];
  const s = ev(base, event(1, 'approval.wait'));
  const m = store.hookMachines(s)[0];
  assert.equal(m.agents.find(a => a.name === 'lane-1').status, 'busy');
  assert.equal(m.unrecorded[0].hooks, undefined);
  assert.equal(m.agents.find(a => a.hookOnly).status, 'wait');
});

test('P2c agy child pid cannot overwrite its parent pid; enclosing-session recipient resolves the root', () => {
  let s = ev(seed(), event(1, 'tool.start', { session_id: 'parent-1', tool_name: 'Task', tool_use_id: 'use-1' }, 'agy'));
  s = ev(s, event(2, 'subagent.start', { session_id: 'child-1', parent: 'parent-1', agent_id: 'child-1', hook_pid: 202 }, 'agy'));
  const parent = hooks(s).find(a => a.sessionId === 'parent-1');
  assert.equal(parent.pid, 101);
  assert.ok(store.hookMachines(s)[0].agents.find(a => a.name === 'lane-1').hookKeys.includes(parent.key));
  const rootOnly = ev(seed(), event(1, 'subagent.start', { agent_id: 'child-1' }));
  assert.equal(root(rootOnly).pid, 101);
  const back = ev(rootOnly, event(2, 'message.send', { agent_id: 'child-1', recipient: 'session-1' }));
  assert.equal(hooks(back).length, 2);
  const scene = layoutHolo(back, NOW + 30), comet = scene.comets.find(c => c.type === 'message');
  assert.ok(comet); assert.equal(scene.byId[comet.node].name, 'lane-1');
});

const inferredBase = () => {
  const s = structuredClone(seed()); s.machines[0].agents = [];
  s.machines[0].unrecorded = [{ name: 'scratch', tool: 'claude', provenance: 'inferred', proc: { pids: [101], act: 'busy' } }];
  return s;
};

test('P2c inferred hook tools retain metadata and waits in Ring pipeline inspector and counters', () => {
  let s = ev(inferredBase(), event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }));
  assert.match(cardHTML(buildModel(s).ports[0]), /Current tool: Read/);
  assert.match(inspectorHTML(s, { type: 'unrecorded', machine: 'alpha', name: 'scratch' }), /Current tool: Read/);
  s = ev(s, event(2, 'approval.wait', { tool_name: 'Write' }));
  const node = graphModel(s).agents[0];
  assert.equal(node.status, 'wait'); assert.equal(node.statusLabel, '≈ Waiting for approval');
  assert.equal(node.fill, '#ff7a2f'); assert.equal(node.provenance, 'inferred');
  assert.match(inspectorHTML(s, { type: 'unrecorded', machine: 'alpha', name: 'scratch' }), /Waiting for approval: Write/);
  const observed = ev(seed(), event(1, 'approval.wait'));
  assert.deepEqual(headerCounts(observed), { busy: 0, waiting: 1 });
  const child = graphModel(ev(seed(), event(1, 'subagent.start', { agent_id: 'child-1' }))).agents.find(a => a.name.includes('child-1'));
  assert.equal(child.status, 'unknown'); assert.equal(child.provenance, 'observed');
});

test('P2c inspector escapes hook metadata, attributes links only to this identifier and labels unrecorded roles', () => {
  let s = ev(seed(), event(1, 'tool.start', { tool_name: '<Read>', tool_use_id: 'use-1' }));
  const html = inspectorHTML(s, { type: 'agent', machine: 'alpha', name: 'lane-1' });
  assert.match(html, /Current tool: &lt;Read&gt;/); assert.doesNotMatch(html, /<Read>/);
  s = ev(s, event(2, 'subagent.start', { session_id: 'other-1', agent_id: 'child-1', hook_pid: 202 }));
  assert.doesNotMatch(inspectorHTML(s, { type: 'agent', machine: 'alpha', name: 'lane-1' }), /delegate · observed/);
  const child = buildModel(s).ports.find(a => a.name.includes('child-1'));
  const own = inspectorHTML(s, { type: 'agent', machine: 'alpha', name: child.name });
  assert.match(own, /delegate · observed/);
  assert.match(own, /no recorded role/); assert.doesNotMatch(own, /role from the record/);
  assert.doesNotMatch(own, /Record: reported/);
});

test('P2c inferred and ambiguous hook nodes supply no observed age or tool comets', () => {
  const s = ev(inferredBase(), event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }));
  const inferred = layoutHolo(s, NOW + 20);
  assert.equal(inferred.nodes[0].observed, false); assert.equal(inferred.comets.length, 0);
  const plain = structuredClone(seed()), key = 'scope-1';
  plain.machines[0].agents = ['lane-1', 'lane-2'].map(name => ({ name, hookKeys: [key], provenance: 'observed' }));
  plain.log = [{ id: 1, kind: 'tool.start', hostId: 'alpha', host: 'alpha', ts: 100, ts_ingest: 100, provenance: 'observed', joinKey: { hostId: 'alpha', hookKey: key } }];
  plain.pulses = [{ id: 1, kind: 'tool.start', host: 'alpha', at: NOW }];
  const ambiguous = layoutHolo(plain, NOW + 20);
  assert.ok(ambiguous.nodes.every(n => !n.observed)); assert.equal(ambiguous.comets.length, 0);
});

test('P2c inferred recipient and a message without a handoff never receive a core fallback comet', () => {
  let s = ev(inferredBase(), event(1, 'subagent.start', { agent_id: 'child-1' }));
  s = ev(s, event(2, 'message.send', { agent_id: 'child-1', recipient: 'session-1' }));
  assert.equal(layoutHolo(s, NOW + 30).comets.filter(c => c.type === 'message').length, 0);
  const missing = ev(seed(), event(1, 'message.send'));
  assert.equal(layoutHolo(missing, NOW + 20).comets.length, 0);
});

test('P2c hidden fold keeps hook-derived observed age after its event leaves the log', () => {
  const s = ev(seed(), event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }));
  const evidence = foldHoloEvidence(s, NOW + 20);
  const gone = { ...s, log: [], pulses: [] };
  const folded = foldHoloEvidence(gone, NOW + 1000, evidence);
  const scene = layoutHolo(gone, NOW + 2000, null, { evidence: folded });
  assert.equal(scene.nodes.find(n => n.name === 'lane-1').lastObserved, 100010);
});

