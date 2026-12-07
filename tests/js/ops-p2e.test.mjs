import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../../skill/assets/ops/js/store.js';
import * as fmt from '../../skill/assets/ops/js/fmt.js';
import { buildModel, cardHTML } from '../../skill/assets/ops/js/pipeline.js';
import { inspectorHTML } from '../../skill/assets/ops/js/inspector.js';

const deps = { liveStatus: () => 'busy', liveBasis: () => ({ basis: 'observed' }), badgeParts: () => ({ text: 'busy' }) };
const freeze = o => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(freeze); } return o; };
const run = (s, action) => store.reduce(freeze(s), freeze(action), deps);
const seed = () => run(run(store.initial(), { type: 'live', body: {
  machines: [{ id: 'alpha', agents: [{ name: 'lane-1', kind: 'build' }] }],
  metrics: { alpha: { procs: [{ label: 'lane-1', tool: 'claude', pids: [101] }] } },
} }), { type: 'snapshot', body: { hosts: { alpha: { machine_id: 'alpha', latest_sample: {
  procs: [{ label: 'lane-1', tool: 'claude', pids: [101] }],
} } } } });
const event = (id, kind, data = {}, harness = 'claude') => ({ id, kind, host_id: 'alpha', ts: 100 + id,
  ts_ingest: 100 + id, provenance: 'observed', data: { harness, session_id: 'session-1', hook_pid: 101, ...data } });
const ev = (s, e) => run(s, { type: 'event', id: e.id, kind: e.kind, env: e, now: e.ts_ingest * 1000 });
const hooks = s => Object.values(s.hookAgents);
const root = s => hooks(s).find(a => !a.agentId);
const ref = { type: 'agent', machine: 'alpha', name: 'lane-1' };

for (const kind of ['none', 'reported', 'hook-only', 'inferred'])
  test(`P2e L1 ${kind} cards omit window noise; inspector hook and link blocks disclose it`, () => {
    let s = seed();
    if (kind === 'inferred') {
      s = structuredClone(s);
      s.machines[0].agents = [];
      s.machines[0].unrecorded = [{ name: 'scratch', tool: 'claude', proc: { pids: [101] }, provenance: 'inferred' }];
    }
    if (kind !== 'none') s = ev(s, event(1, 'tool.start', { tool_use_id: 'use-1', tool_name: 'Read',
      ...(kind === 'hook-only' ? { agent_id: 'child-1' } : {}) }));
    const cards = buildModel(s).ports;
    for (const c of cards) assert.doesNotMatch(cardHTML(c), /history window/i);
    const c = cards.find(c => kind === 'hook-only' ? c.hookOnly : kind === 'inferred' ? c.inferred : c.name === 'lane-1');
    assert.ok(c);
    const html = inspectorHTML(s, { ...ref, type: kind === 'inferred' ? 'unrecorded' : 'agent', name: c.name });
    assert.match(html, /<span>Hook state<\/span><b>Older state is outside the history window\.<\/b>/);
    assert.match(html, /Observed links[\s\S]*Older state is outside the history window/);
    if (kind !== 'none') assert.match(html, /Current tool: Read/);
  });

const durations = [[0, '0 s'], [0.9, '0 s'], [45, '45 s'], [59, '59 s'], [60, '1 m 00 s'],
  [65, '1 m 05 s'], [125, '2 m 05 s'], [3599, '59 m 59 s'], [3600, '1 h 0 m'],
  [86399, '23 h 59 m'], [86400, '24 h 0 m'], [114391, '31 h 46 m'], [172799, '47 h 59 m'],
  [172800, '2 d 0 h'], [187200, '2 d 4 h']];
test('P2e L2 wait duration preserves seconds and uses minutes hours then days', () => {
  for (const [seconds, text] of durations) assert.equal(fmt.waitDur(seconds), text, String(seconds));
});

for (const [seconds, text] of durations) test(`P2e L2 cards and inspector share readable wait age at ${seconds} seconds`, () => {
  const s = ev(seed(), event(1, 'approval.wait', { tool_name: 'Write' }));
  const now = (101 + seconds) * 1000;
  const expected = 'Waiting for approval: Write · ' + text;
  assert.ok(store.hookLines(buildModel(s).ports[0], now).includes(expected));
  assert.ok(cardHTML(buildModel(s).ports[0], undefined, now).includes(expected));
  assert.ok(inspectorHTML(s, ref, { now: () => now }).includes(expected));
});

test('P2e L2 future and absent wait clocks stay honest', () => {
  const s = ev(seed(), event(1, 'approval.wait'));
  const card = buildModel(s).ports[0];
  assert.ok(cardHTML(card, undefined, 100000).includes('Waiting for approval · 0 s'));
  for (const now of [undefined, NaN, Infinity]) {
    assert.ok(cardHTML(card, undefined, now).includes('Waiting for approval · time unknown'));
    assert.ok(inspectorHTML(s, ref, { now }).includes('Waiting for approval · time unknown'));
  }
  const unknown = ev(seed(), { ...event(1, 'approval.wait'), ts: null, ts_ingest: null });
  assert.ok(cardHTML(buildModel(unknown).ports[0], undefined, 200000).includes('Waiting for approval · time unknown'));
});

test('P2e N1 identical agent and session ids without parent remain an explicit child scope', () => {
  const s = ev(seed(), event(1, 'tool.start', { agent_id: 'session-1', tool_name: 'Read', tool_use_id: 'use-1' }));
  const h = hooks(s)[0];
  assert.equal(h.agentId, 'session-1'); assert.equal(h.pid, null);
  const cards = store.hookMachines(s)[0].agents;
  assert.equal(cards.find(a => a.name === 'lane-1').hook, undefined);
  assert.ok(cards.find(a => a.hookOnly && a.hook.key === h.key));
});

for (const kind of ['subagent.start', 'subagent.stop'])
  test(`P2e N2 ${kind} missing agent id cannot attach a root by pid`, () => {
    const s = ev(seed(), event(1, kind));
    assert.equal(root(s).pid, null); assert.equal(s.edges.length, 0);
    assert.equal(store.hookMachines(s)[0].agents.find(a => a.name === 'lane-1').hook, undefined);
  });

const replay = events => {
  const live = events.reduce(ev, seed());
  const history = run(seed(), { type: 'history', body: { events: [...events] } });
  const reload = run(run(live, { type: 'reset' }), { type: 'history', body: { events: [...events] } });
  assert.deepEqual(history.hookAgents, live.hookAgents);
  assert.deepEqual(reload.hookAgents, live.hookAgents);
  return live;
};
for (const harness of ['claude', 'codex', 'agy']) for (const end of ['1', 'use-1'])
  test(`P2e N3 ${harness} numeric ids follow explicit start order, ending ${end} first`, () => {
    const events = [event(1, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }, harness),
      event(2, 'tool.start', { tool_name: 'Write', tool_use_id: '1' }, harness)];
    let s = replay(events);
    assert.deepEqual(root(s).openTools, { 'use-1': 'Read', '1': 'Write' });
    assert.equal(root(s).currentTool, 'Write');
    assert.match(cardHTML(buildModel(s).ports[0]), /Current tool: Write/);
    events.push(event(3, 'tool.end', { tool_use_id: end }, harness)); s = replay(events);
    assert.equal(root(s).currentTool, end === '1' ? 'Read' : 'Write');
    events.push(event(4, 'tool.end', { tool_use_id: end === '1' ? 'use-1' : '1' }, harness)); s = replay(events);
    assert.equal(root(s).currentTool, null); assert.deepEqual(root(s).openTools, {});
  });

test('P2e N3 tool order tolerates duplicate starts unmatched ends and session end', () => {
  const events = [event(1, 'tool.start', { tool_name: 'Read', tool_use_id: '9' }),
    event(2, 'tool.start', { tool_name: 'Write', tool_use_id: '1' }),
    event(3, 'tool.start', { tool_name: 'Write', tool_use_id: '1' }),
    event(4, 'tool.end', { tool_use_id: 'missing-1' })];
  assert.equal(root(replay(events)).currentTool, 'Write');
  events.push(event(5, 'tool.end', { tool_use_id: '1' }));
  assert.equal(root(replay(events)).currentTool, 'Read');
  events.push(event(6, 'session.end'), event(7, 'tool.start', { tool_name: 'Task', tool_use_id: '2' }));
  const s = replay(events);
  assert.equal(root(s).currentTool, null); assert.deepEqual(root(s).openTools, {});
});

test('P2e N3 ended numeric tool never enters the open start order', () => {
  const s = replay([event(1, 'tool.end', { tool_use_id: '1' }),
    event(2, 'tool.start', { tool_name: 'Read', tool_use_id: 'use-1' }),
    event(3, 'tool.start', { tool_name: 'Write', tool_use_id: '1' })]);
  assert.equal(root(s).currentTool, 'Read'); assert.deepEqual(root(s).openTools, { 'use-1': 'Read' });
});


test('P2e N3 a duplicate start does not reorder an older still-open call', () => {
  const s = replay([event(1, 'tool.start', { tool_name: 'Read', tool_use_id: '9' }),
    event(2, 'tool.start', { tool_name: 'Write', tool_use_id: '1' }),
    event(3, 'tool.start', { tool_name: 'Read', tool_use_id: '9' })]);
  assert.equal(root(s).currentTool, 'Write');
});

test('P2e inspector distinguishes an unlinked identifier from no drawn links anywhere', () => {
  const s = ev(ev(seed(), event(1, 'subagent.start', { agent_id: 'child-1' })),
    event(2, 'tool.start', { session_id: 'other-1', hook_pid: 202, tool_name: 'Read', tool_use_id: 'use-1' }));
  const isolated = store.hookMachines(s)[0].agents.find(a => a.hook?.sessionId === 'other-1');
  assert.equal(store.drawnHookEdges(s).length, 1);
  const html = inspectorHTML(s, { ...ref, name: isolated.name });
  assert.match(html, /No observed links for this identifier in the retained history window/);
  assert.doesNotMatch(html, /Links arrive with P2; no links in this history window/);
});
