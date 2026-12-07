import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import * as derive from '../../skill/assets/ops/js/derive.js';

const id = 'aaaaaaaaaaaa';
const inventory = { repos: [{ repo: 'lab', worktrees: [{ id, name: 'lane-1', kind: 'linked', branch: 'p4/demo', detached: null, missing: false, head_mtime: 900 }] }] };
const state = () => ({ ...initial(), machines: [{ id: 'alpha', agents: [{ name: 'lane-1', kind: 'codex', procs: [] }], unrecorded: [] }] });
const snapshot = (s, worktrees = inventory) => reduce(s, { type: 'snapshot', body: { last_id: 0, hosts: {
  wire: { machine_id: 'alpha', worktrees, latest_sample: { procs: [{ tool: 'codex', label: 'lane-1', wt: id, pids: [42] }] } },
} } });

test('PW3 snapshot retains worktrees by mapped machine, replaces and clears old inventories', () => {
  const a = snapshot(state());
  assert.deepEqual(a.hosts.alpha.worktrees, inventory);
  assert.equal(snapshot(a, null).hosts.alpha.worktrees, null);
  const old = reduce(a, { type: 'snapshot', body: { last_id: 0, hosts: { wire: { machine_id: 'alpha' } } } });
  assert.equal(old.hosts.alpha.worktrees, null);
  assert.equal(reduce(a, { type: 'reset' }).hosts.alpha, undefined);
});
test('PW3 worktree selectors use latest sample joins; ambiguous or absent links stay null', () => {
  assert.equal(typeof derive.agentWorktree, 'function');
  const s = snapshot(state()), m = s.machines[0], a = m.agents[0];
  assert.equal(derive.agentWorktree(s, m, a), id);
  s.hosts.alpha.sample.procs.push({ tool: 'codex', label: 'lane-1', wt: 'bbbbbbbbbbbb' });
  assert.equal(derive.agentWorktree(s, m, a), null);
  s.hosts.alpha.sample.procs[1].wt = null;
  assert.equal(derive.agentWorktree(s, m, a), null);
  s.hosts.alpha.sample.procs = [];
  assert.equal(derive.agentWorktree(s, m, a), null);
  a.hookOnly = true; a.procs = [{ wt: id }];
  assert.equal(derive.agentWorktree(s, m, a), null);
});
test('PW3 inventory links recorded and unrecorded agents only on their own machine', () => {
  assert.equal(typeof derive.worktreesOf, 'function');
  const s = snapshot(state());
  s.hosts.alpha.sample.procs.push({ tool: 'claude', label: 'scratch', wt: id });
  s.machines[0].unrecorded.push({ name: 'scratch', tool: 'claude', proc: {} });
  const [wt] = derive.worktreesOf(s, 'alpha');
  assert.ok(wt, 'inventory must supply a linked worktree');
  assert.equal(wt.repo, 'lab');
  assert.deepEqual(wt.agents.map(a => [a.type, a.name]), [['agent', 'lane-1'], ['unrecorded', 'scratch']]);
  assert.deepEqual(derive.worktreesOf(s, 'bravo'), []);
  assert.deepEqual(derive.worktreesOf(snapshot(state(), { repos: [] }), 'alpha'), []);
  assert.equal(derive.agentWorktree(s, s.machines[0], { name: 'scratch', tool: 'claude' }, true), id);
});
test('PW3 dev snapshot supplies invented inventories and process links', () => {
  const body = JSON.parse(readFileSync(new URL('../fixtures/p4/snapshot-basic.json', import.meta.url)));
  assert.ok(Object.values(body.hosts).some(h => h.worktrees?.repos?.length));
  assert.ok(Object.values(body.hosts).some(h => h.latest_sample?.procs?.some(p => /^[a-f0-9]{12}$/.test(p.wt))));
});
test('PW3 worktree joins preserve the existing first-claim process matching order', () => {
  const s = snapshot(state()), first = s.machines[0].agents[0];
  const second = { name: 'lane-1-extra', match: 'lane-1', kind: 'codex', procs: [] };
  s.machines[0].agents.push(second);
  assert.equal(derive.agentWorktree(s, s.machines[0], first), id);
  assert.equal(derive.agentWorktree(s, s.machines[0], second), null);
});
