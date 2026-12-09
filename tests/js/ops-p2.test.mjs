import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../../skill/assets/ops/js/store.js';
import { layoutHolo } from '../../skill/assets/ops/js/holo-layout.js';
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

for (const harness of ['claude', 'codex', 'agy']) {
  test(`P2 ${harness}: tools match ids, preserve simultaneous starts and typed outcomes`, () => {
    let s = ev(seed(), event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }, harness));
    assert.equal(root(s)?.currentTool, 'Read');
    s = ev(s, event(2, 'tool.start', { tool_name: 'Write', tool_use_id: 'use-2' }, harness));
    s = ev(s, event(3, 'tool.end', { tool_name: 'Read', tool_use_id: 'use-1', ok: false }, harness));
    assert.equal(root(s).currentTool, 'Write');
    assert.equal(root(s).lastToolOk, false);
    s = ev(s, event(4, 'tool.end', { tool_name: 'Write', tool_use_id: 'unmatched', ok: true }, harness));
    assert.equal(root(s).currentTool, 'Write');
    s = ev(s, event(5, 'tool.end', { tool_name: 'Write', tool_use_id: 'use-2' }, harness));
    assert.equal(root(s).currentTool, null);
    assert.equal(root(s).lastToolOk, null);
  });
}
const closers = ['tool.start', 'tool.end', 'turn.stop', 'subagent.start', 'subagent.stop', 'message.send', 'task.create', 'task.done', 'session.end'];
for (const kind of closers) test(`P2 approval closes on ${kind} only for the matching scope`, () => {
  let s = ev(seed(), event(1, 'approval.wait', { agent_id: 'agent-1', tool_name: 'Read' }));
  assert.equal(s.awaiting.length, 1);
  s = ev(s, event(2, kind, { agent_id: 'agent-2', ...(kind === 'session.end' ? { session_id: 'session-2' } : {}), tool_name: 'Write', tool_use_id: 'use-1' }));
  assert.equal(s.awaiting.length, 1);
  s = ev(s, event(3, kind, { agent_id: 'agent-1', tool_name: 'Read', tool_use_id: 'use-2' }));
  assert.equal(s.awaiting.length, 0);
});
test('P2 approval stays open across time, unrelated session/harness, telemetry and repeat wait', () => {
  let s = ev(seed(), event(1, 'approval.wait'));
  assert.equal(s.awaiting.length, 1);
  const since = s.awaiting[0].since;
  s = ev(s, event(2, 'tool.start', { session_id: 'session-2', tool_name: 'Read', tool_use_id: 'use-1' }));
  s = ev(s, event(3, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }, 'agy'));
  s = ev(s, event(4, 'token.usage'));
  s = run(s, { type: 'snapshot', body: snap, now: NOW + 999999 });
  assert.equal(s.awaiting.length, 1);
  s = ev(s, event(5, 'approval.wait', { tool_name: 'Write' }));
  assert.equal(s.awaiting[0].tool, 'Write');
  assert.equal(s.awaiting[0].since, since);
  assert.equal(headerCounts(s).waiting, 1);
});

test('P2 edges: observed delegate and message ids/times; stop removes delegate; declared lab never creates a link', () => {
  let s = ev(seed(), event(1, 'subagent.start', { agent_id: 'child-1', lab: { agent_id: 'declared-1', parent: 'declared-2', role: 'build', task_id: 'task-2' } }));
  assert.equal(s.edges.length, 1);
  assert.equal(s.edges[0].type, 'delegate');
  assert.equal(s.edges[0].provenance, 'observed');
  assert.equal(s.edges[0].first, 100.01);
  s = ev(s, event(2, 'subagent.start', { agent_id: 'child-1' }));
  assert.equal(s.edges[0].first, 100.01);
  assert.equal(s.edges[0].last, 100.02);
  s = ev(s, event(3, 'message.send', { recipient: 'child-1', tool_use_id: 'use-1' }));
  assert.deepEqual(s.edges.map(e => e.type), ['delegate', 'message']);
  assert.equal(s.edges[1].to, s.edges[0].to);
  s = ev(s, event(4, 'subagent.stop', { agent_id: 'child-1' }));
  assert.deepEqual(s.edges.map(e => e.type), ['message']);
  assert.equal(s.edges[0].first, 100.03);
  s = ev(s, event(5, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1', lab: { parent: 'declared-2' } }));
  assert.equal(s.edges.length, 1);
});

test('P2 absent parent/recipient/agent fields never fabricate links; explicit parent session is used', () => {
  let s = ev(seed(), event(1, 'subagent.start', {}));
  s = ev(s, event(2, 'message.send', {}));
  assert.equal(s.edges.length, 0);
  s = ev(s, event(3, 'subagent.start', { parent: 'parent-1', agent_id: 'child-1' }, 'agy'));
  assert.equal(s.edges.length, 1);
  assert.notEqual(s.edges[0].from, s.edges[0].to);
  assert.ok(hooks(s).some(a => a.sessionId === 'parent-1'));
});

test('P2 tasks contain identifiers and lifecycle only; turn outcome is typed or unknown', () => {
  let s = ev(seed(), event(1, 'task.create', { task_id: 'task-1', subject: 'PRIVATE-CONTENT' }));
  assert.equal(s.tasks.length, 1);
  assert.equal(s.tasks[0].id, 'task-1');
  assert.equal(s.tasks[0].done, false);
  s = ev(s, event(2, 'task.done', { task_id: 'task-1' }));
  assert.equal(s.tasks[0].done, true);
  s = ev(s, event(3, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }, 'codex'));
  assert.equal(hooks(s).find(a => a.harness === 'codex').lastTurnResult, 'unknown');
  s = ev(s, event(4, 'turn.stop', { ok: true }, 'codex'));
  assert.equal(hooks(s).find(a => a.harness === 'codex').lastTurnResult, true);
  s = ev(s, event(5, 'turn.start', {}, 'codex'));
  assert.equal(hooks(s).find(a => a.harness === 'codex').lastTurnResult, 'unknown');
  s = ev(s, event(6, 'turn.end', {}, 'codex'));
  assert.equal(hooks(s).find(a => a.harness === 'codex').lastTurnResult, 'unknown');
  s = ev(s, event(7, 'turn.stop', {}, 'agy'));
  assert.equal(hooks(s).find(a => a.harness === 'agy').lastTurnResult, 'unknown');
  assert.ok(!JSON.stringify(s).includes('PRIVATE-CONTENT'));
});

test('P2 inferred envelopes do not create observed hook state or trails', () => {
  const s = ev(seed(), event(1, 'subagent.start', { agent_id: 'child-1' }, 'claude', 'inferred'));
  assert.equal(s.edges.length, 0);
  assert.equal(hooks(s).length, 0);
});

test('P2 reload/history/reset, remapping and 400-row eviction rebuild identical bounded state', () => {
  const events = [event(1, 'approval.wait'), event(2, 'subagent.start', { agent_id: 'child-1' }), event(3, 'message.send', { recipient: 'child-1' }), event(4, 'task.create', { task_id: 'task-1' })];
  const live = events.reduce(ev, seed());
  const reload = history(seed(), events.slice().reverse());
  for (const key of ['hookAgents', 'edges', 'awaiting', 'tasks']) assert.deepEqual(live[key], reload[key]);
  const restored = history(run(run(live, { type: 'reset' }), { type: 'snapshot', body: snap }), events);
  assert.deepEqual(restored.edges, live.edges);
  assert.equal(store.hookMachines(live)[0].agents.some(a => a.hook), true);
  const unmapped = run(live, { type: 'snapshot', body: { hosts: {} } });
  assert.equal(store.hookEdges(unmapped, graphModel(unmapped).agents).length, 0);
  const remapped = run(unmapped, { type: 'snapshot', body: snap });
  assert.equal(graphModel(remapped).edges.length, 2);
  let long = live;
  for (let i = 5; i <= 410; i++) long = ev(long, event(i, 'proc.start', { pid: i }));
  assert.equal(long.log.length, 400);
  assert.equal(long.edges.length, 0);
  assert.equal(hooks(long).length, 0);
  assert.equal(long.tasks.length, 0);
});

test('P2 cards, inspector, counters and run log show metadata and declared lab, escaped', () => {
  let s = ev(seed(), event(1, 'tool.start', { tool_name: '<Read>', tool_use_id: 'use-1', lab: { agent_id: 'declared-1', role: 'build' }, input: 'PRIVATE-CONTENT', output: 'PRIVATE-CONTENT' }));
  s = ev(s, event(2, 'tool.end', { tool_use_id: 'unmatched', tool_name: 'Write', ok: false }));
  s = ev(s, event(3, 'turn.stop', { ok: false }));
  s = ev(s, event(4, 'approval.wait', { tool_name: '<Read>' }));
  const model = buildModel(s), card = model.ports.find(a => a.name === 'lane-1');
  assert.match(cardHTML(card), /Current tool: &lt;Read&gt;/);
  assert.match(cardHTML(card), /Waiting for approval/);
  assert.match(cardHTML(card), /Last turn: failed/);
  assert.match(cardHTML(card), /declared-1/);
  assert.match(cardHTML(card), /Declared/);
  const html = inspectorHTML(s, { type: 'agent', machine: 'alpha', name: 'lane-1' }, { now: () => NOW + 60040 });
  assert.match(html, /Waiting for approval/);
  assert.match(html, /1 m 00 s/);
  assert.match(html, /Last tool outcome/);
  assert.ok(!html.includes('PRIVATE-CONTENT'));
  const log = logHTML(s);
  assert.match(log, /claude tool.start/);
  assert.match(log, /claude approval.wait/);
  assert.equal((log.match(/data-ev=/g) || []).length, 4);
  assert.ok(!log.includes('PRIVATE-CONTENT'));
  assert.match(dispatchHTML(s), /history window/i);
});

test('P2 Holo and Ring share only real edges; handoffs use sender and recipient, history never animates', () => {
  const events = [event(1, 'subagent.start', { agent_id: 'child-1' }), event(2, 'message.send', { recipient: 'child-1' })];
  const s = events.reduce(ev, seed());
  const scene = layoutHolo(s, NOW + 30), ring = graphModel(s);
  assert.equal(scene.edges?.length, 2);
  assert.equal(ring.edges?.length, 2);
  assert.deepEqual(scene.edges.map(e => e.type), ring.edges.map(e => e.type));
  const comet = scene.comets.find(c => c.type === 'message');
  assert.ok(comet?.fromNode);
  assert.deepEqual(comet.from, scene.byId[comet.fromNode].position);
  assert.deepEqual(comet.to, scene.byId[comet.node].position);
  assert.equal(layoutHolo(history(seed(), events), NOW + 30).comets.length, 0);
  assert.match(legendHTML(s), /delegate/);
  assert.doesNotMatch(legendHTML(s), /until P2|no chords|No links/i);
  assert.match(legendHTML(seed()), /hand-off, subagent and message traces/);
});

test('P2 session end closes every open wait in that session, including agents without a root hook', () => {
  let s = ev(seed(), event(1, 'approval.wait', { agent_id: 'child-1' }));
  s = ev(s, event(2, 'approval.wait', { agent_id: 'child-2' }));
  s = ev(s, event(3, 'session.end'));
  assert.equal(s.awaiting.length, 0);
});

test('P2 inferred process keeps its provenance; hook-only cards do not invent idle status or a turn outcome', () => {
  const base = seed();
  const m = base.machines[0];
  let s = { ...base, machines: [{ ...m, agents: [], unrecorded: [{ name: 'lane-1', tool: 'claude', provenance: 'inferred', proc: { pids: [101] } }] }] };
  s = ev(s, event(1, 'approval.wait'));
  const c = buildModel(s).ports[0];
  assert.equal(c.inferred, true);
  assert.equal(c.status, 'wait');
  assert.match(cardHTML(c), /Waiting for approval/);
  assert.match(cardHTML(c), /≈ inferred/);
  s = ev(seed(), event(1, 'subagent.start', { agent_id: 'child-1' }));
  const child = buildModel(s).ports.find(c => c.name.includes('child-1'));
  assert.equal(child.status, 'unknown');
  assert.doesNotMatch(cardHTML(child), /Last turn:/);
  const scene = layoutHolo(s, NOW + 20);
  assert.ok(scene.nodes.some(n => n.name.includes('child-1') && n.provenance === 'observed'));
});

test('P2 stale/inferred endpoints, old backlog, repeat ids and missing clocks never animate a hand-off', () => {
  const events = [event(1, 'subagent.start', { agent_id: 'child-1' }), event(2, 'message.send', { recipient: 'child-1' })];
  const s = events.reduce(ev, seed());
  assert.equal(ev(s, events[1]), s);
  const stale = { ...s, hosts: { alpha: { ...s.hosts.alpha, stale: true, staleSinceMs: NOW } } };
  assert.equal(layoutHolo(stale, NOW + 30).comets.length, 0);
  const inferred = { ...s, machines: [{ ...s.machines[0], agents: [], unrecorded: [{ name: 'lane-1', tool: 'claude', provenance: 'inferred', proc: { pids: [101] } }] }] };
  assert.equal(layoutHolo(inferred, NOW + 30).comets.filter(c => c.type === 'message').length, 0);
  const backlog = { ...s, log: s.log.map(e => ({ ...e, ts: e.ts - 20 })), pulses: s.pulses.map(p => ({ ...p, at: NOW + 20000 })) };
  assert.equal(layoutHolo(backlog, NOW + 20010).comets.length, 0);
  const missing = { ...s, log: s.log.map(e => ({ ...e, ts: null, ts_ingest: null })) };
  assert.equal(layoutHolo(missing, NOW + 30).comets.length, 0);
});

test('P2 scopes resist prototype and delimiter collisions and do not join by declared names', () => {
  let s = ev(seed(), event(1, 'tool.start', { tool_name: 'Read', tool_use_id: '__proto__', lab: { agent_id: 'lane-1', parent: 'lane-1' } }));
  s = ev(s, event(2, 'tool.end', { tool_name: 'Read', tool_use_id: '__proto__', ok: true }));
  assert.equal(root(s).currentTool, null);
  s = ev(s, event(3, 'approval.wait', { hook_pid: null, agent_id: 'constructor' }));
  assert.equal(buildModel(s).ports.filter(c => c.name === 'lane-1')[0].status, 'busy');
  assert.equal(headerCounts(s).waiting, 1);
});

test('P2 hook identifier cards distinguish observed identity from records and show task ids only', () => {
  let s = ev(seed(), event(1, 'subagent.start', { agent_id: 'child-1' }));
  s = ev(s, event(2, 'task.create', { agent_id: 'child-1', hook_pid: null, task_id: 'task-1', description: 'PRIVATE-CONTENT' }));
  const child = buildModel(s).ports.find(c => c.name.includes('child-1'));
  assert.match(cardHTML(child), /prov-observed/);
  assert.match(cardHTML(child), /task-1/);
  const html = inspectorHTML(s, { type: 'agent', machine: 'alpha', name: child.name });
  assert.match(html, /observed hook identifier/);
  assert.doesNotMatch(html, /Record: reported/);
  assert.doesNotMatch(html, /PRIVATE-CONTENT/);
});

test('P2 pipeline card reports elapsed approval wait with its injected render clock', () => {
  const s = ev(seed(), event(1, 'approval.wait'));
  const c = buildModel(s).ports.find(c => c.name === 'lane-1');
  assert.match(cardHTML(c, undefined, NOW + 60010), /1 m 00 s/);
});

test('P2 compaction log names its actual hook harness and never reads content', () => {
  const s = ev(seed(), event(1, 'compaction', { trigger: 'auto', summary: 'PRIVATE-CONTENT' }, 'claude'));
  assert.match(logHTML(s), /claude compaction/);
  assert.doesNotMatch(logHTML(s), /PRIVATE-CONTENT/);
});

test('P2 hook state follows the same newest 400 ids as fresh history, including quiet events', () => {
  let s = ev(seed(), event(1, 'approval.wait'));
  assert.equal(s.awaiting.length, 1);
  s = ev(s, event(402, 'heartbeat', {}));
  assert.equal(s.awaiting.length, 0);
  assert.deepEqual(s.hookAgents, history(seed(), [event(402, 'heartbeat')]).hookAgents);
});

test('P2 waiting counter includes approval waits from an unmapped host without inventing a graph node', () => {
  const s = ev(store.initial(), event(1, 'approval.wait'));
  assert.equal(headerCounts(s).waiting, 1);
  assert.equal(layoutHolo(s, NOW).nodes.length, 0);
  assert.match(logHTML(s), /unknown machine/);
});

test('P2 explicit child session identity joins its later tools without creating a second child', () => {
  let s = ev(seed(), event(1, 'tool.start', { session_id: 'parent-1', tool_name: 'Read', tool_use_id: 'use-1' }, 'agy'));
  s = ev(s, event(2, 'subagent.start', { session_id: 'child-1', agent_id: 'child-1', parent: 'parent-1', hook_pid: 202 }, 'agy'));
  s = ev(s, event(3, 'tool.start', { session_id: 'child-1', hook_pid: 202, tool_name: 'Write', tool_use_id: 'use-2' }, 'agy'));
  assert.equal(hooks(s).length, 2);
  assert.equal(s.hookAgents[s.edges[0].to].currentTool, 'Write');
  s = ev(s, event(4, 'subagent.stop', { session_id: 'child-1', agent_id: 'child-1', parent: 'parent-1' }, 'agy'));
  assert.equal(s.edges.length, 0);
});

test('P2 repeated hand-offs on one edge each produce a comet when delivered in one frame', () => {
  const events = [event(1, 'subagent.start', { agent_id: 'child-1' }), event(2, 'message.send', { recipient: 'child-1' }), event(3, 'message.send', { recipient: 'child-1' })];
  const s = events.reduce(ev, seed());
  const comets = layoutHolo(s, NOW + 40).comets.filter(c => c.type === 'message');
  assert.deepEqual(comets.map(c => c.id), [2, 3]);
});

test('P2 session completion clears an unmatched start without inventing a tool outcome', () => {
  let s = ev(seed(), event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }));
  s = ev(s, event(2, 'turn.stop', { ok: true }));
  s = ev(s, event(3, 'session.end'));
  assert.equal(root(s).currentTool, null);
  assert.equal(root(s).lastToolOk, null);
});
