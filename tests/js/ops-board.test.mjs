import test from 'node:test';
import assert from 'node:assert/strict';
import { esc } from '../../skill/assets/ops/js/fmt.js';
const board = await import('../../skill/assets/ops/js/board.js').catch(e => {
  if (e.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw e;
});
const NOW = 1000000, WT = 'aaaaaaaaaaaa';
export function sample() {
  const agents = [['planner', 'plan', 'idle'], ['lane-1', 'codex', 'busy'], ['reviewer', 'verify', 'wait'],
    ['merger', 'merge', 'review'], ['person', 'human', 'idle'], ['off-1', 'build', 'off']]
    .map(([name, kind, status]) => ({ name, kind, status, procs: [{ wt: WT }], hooks: name === 'lane-1' ? [{ key: 'hook-1', currentTool: 'Read' }] : [], hookKeys: name === 'lane-1' ? ['hook-1'] : [] }));
  agents[2].hooks = [{ key: 'hook-2', wait: { since: 940, id: 1 } }];
  return { machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff', agents, unrecorded: [] },
    { id: 'bravo', name: 'Bravo', agents: [], unrecorded: [] }], hosts: { alpha: {
      sample: { procs: agents.map(a => ({ label: a.name, wt: WT })) }, worktrees: { repos: [{ repo: 'lab', worktrees: [
      { id: WT, name: 'lane-1', kind: 'linked', branch: 'p4/demo', detached: null, missing: false, head_mtime: 900 },
      { id: 'bbbbbbbbbbbb', name: 'review-1', kind: 'clone', branch: null, detached: 'abc1234', missing: true, head_mtime: 600 },
      { id: 'cccccccccccc', name: 'lab', kind: 'main', branch: 'main', detached: null, missing: false, head_mtime: null },
    ] }] } }, bravo: { stale: true } }, pulses: [], breaks: [], log: [], hookAgents: {} };
}
const model = (s = sample(), now = NOW) => { assert.equal(typeof board.buildBoard, 'function', 'live Board model exists'); return board.buildBoard(s, now); };
test('PW3 rows group pods by machine and recorded role; YOU, statuses, off counts and stale stay honest', () => {
  const m = model();
  assert.equal(m.rows.length, 2);
  assert.deepEqual(m.rows[0].pods.map(p => p.stage), ['plan', 'build', 'review', 'merge', 'you']);
  assert.deepEqual(m.rows[0].pods.map(p => p.status), ['idle', 'busy', 'wait', 'review', 'idle']);
  assert.equal(m.rows[0].off, 1);
  assert.equal(m.rows[1].stale, true);
  assert.equal(m.rows[0].pods[4].tag, 'YOU');
  for (const p of m.rows[0].pods) assert.match(p.tag, /^.{3,6}$/);
  assert.equal(m.rows[0].pods[1].tool, 'Read');
});
test('PW3 unusual agent names keep literal short tags rather than inherited object members', () => {
  const s = sample(); s.machines[0].agents[0].name = 'constructor';
  assert.equal(model(s).rows[0].pods[0].tag, 'CON');
});
test('PW3 approval rail uses existing waits and hook waits, including unknown times', () => {
  const s = sample(); s.machines[0].agents[0].status = 'wait';
  let m = model(s);
  assert.equal(m.tiles.length, 2);
  assert.deepEqual(m.tiles.map(t => [t.kind, t.machine, t.waitS]), [['wait', 'alpha', 60], ['wait', 'alpha', null]]);
  assert.equal(m.tiles[0].name, 'reviewer');
  s.machines[0].agents[2].status = 'idle'; s.machines[0].agents[2].hooks = [];
  assert.equal(model(s).tiles.length, 1);
  assert.equal(model({ machines: [], hosts: {}, log: [] }).tiles.length, 0);
  s.machines[0].agents[0].status = 'waiting';
  assert.equal(model(s).tiles.length, 1, 'waiting alias is normalised to the approval state');
});
test('PW3 failures fade for exactly 20 seconds; tool flicker requires a fresh event for that pod', () => {
  const s = sample();
  s.log = [{ id: 2, kind: 'tool.end', host: 'alpha', ts: 1, ts_ingest: 999.8, provenance: 'observed',
    joinKey: { hookKey: 'hook-1' }, hook: { ok: false, tool_name: 'Edit' }, text: 'SECRET CONTENT' }];
  s.pulses = [{ id: 2, at: NOW - 200, host: 'alpha' }];
  let m = model(s);
  const fail = m.tiles.find(t => t.kind === 'failure');
  assert.ok(fail, 'failed tools produce an attention tile');
  assert.equal(fail.name, 'lane-1'); assert.equal(fail.tool, 'Edit'); assert.ok(fail.opacity > .9);
  assert.equal(m.rows[0].pods[1].flash, true); assert.equal(m.rows[0].pods[0].flash, false);
  assert.ok(model(s, NOW + 10000).tiles.find(t => t.kind === 'failure').opacity < fail.opacity);
  assert.equal(model(s, 1019800).tiles.some(t => t.kind === 'failure'), false);
  assert.equal(model(s, NOW + 1000).rows[0].pods[1].flash, false);
  s.log[0].hook.ok = true; assert.equal(model(s).tiles.some(t => t.kind === 'failure'), false);
  s.log[0].hook.ok = false; s.log[0].provenance = 'inferred';
  assert.equal(model(s).tiles.some(t => t.kind === 'failure'), false);
});
test('PW3 bays use wt identities; only unlinked non-main entries enter dry dock; missing and ages survive', () => {
  const m = model(), row = m.rows[0];
  assert.equal(row.pods[1].wt, WT);
  assert.deepEqual(row.bays.map(w => [w.label, w.orphan, w.missing, w.ageS]), [['p4/demo', false, false, 100], ['@abc1234', true, true, 400], ['main', false, false, null]]);
  assert.equal(row.bays[0].agents.length, 6);
  assert.equal(row.hasInventory, true); assert.equal(m.rows[1].hasInventory, false);
  const s = sample(); s.hosts.alpha.worktrees = { repos: [] };
  assert.equal(model(s).rows[0].hasInventory, true);
  assert.equal(model(s).rows[0].bays.length, 0);
});
test('PV1 keyboard mirror retains every agent, including off and escaped names, without the removed bays', () => {
  const s = sample(); s.machines[0].agents[0].name = '<img src=x>'; s.machines[0].agents[0].title = 'SECRET TASK';
  const m = model(s), html = board.accessibleHTML(m);
  assert.match(html, /&lt;img src=x&gt;/); assert.doesNotMatch(html, /<img|SECRET TASK|style=|dry dock|data-board-key="bay:/i);
  for (const p of m.rows.flatMap(r => r.all)) assert.ok(html.includes(esc(p.key)));
  assert.match(html, /off/); assert.match(html, /node:alpha:plan/);
});
