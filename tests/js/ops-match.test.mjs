import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { matchProcs } from '../../skill/assets/ops/js/match.js';

const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
const live = JSON.parse(readFileSync(new URL('../fixtures/p4/live-basic.json', import.meta.url), 'utf8'));

function slice(startText, endText) {
  const start = template.indexOf(startText);
  assert.ok(start >= 0, 'missing ' + startText);
  assert.equal(template.indexOf(startText, start + 1), -1, 'expected one ' + startText);
  const end = template.indexOf(endText, start);
  assert.ok(end > start, 'missing end of ' + startText);
  return template.slice(start, end + endText.length);
}

const classic = vm.runInContext(
  slice('const norm =', '\n') + slice('const matchProcs =', '\n};') + '\n;matchProcs',
  vm.createContext({}),
);

// Compare by position, so the two results can be checked without sharing identity.
function shape(m, procs, r) {
  const at = p => procs.indexOf(p);
  return {
    agents: m.agents.map(a => (r.byAgent.has(a) ? (r.byAgent.get(a) === null ? null : r.byAgent.get(a).map(at)) : 'absent')),
    rest: r.rest.map(at),
  };
}

const P = (...labels) => labels.map(label => ({ tool: 'claude', label }));
const cases = [
  ...live.machines.map(m => ({
    name: 'fixture ' + m.id,
    m,
    procs: Array.isArray((live.metrics[m.id] || {}).procs) ? live.metrics[m.id].procs : [],
  })),
  { name: 'match:false gives null and leaves the proc', m: { agents: [{ name: 'lane-1', match: false }] }, procs: P('lane-1') },
  { name: 'match array, any key', m: { agents: [{ name: 'x', match: ['lane-1', 'lane-2'] }] }, procs: P('lane-2', 'lane-1', 'lane-3') },
  { name: 'match string replaces name', m: { agents: [{ name: 'lane-1', match: 'scratch' }] }, procs: P('lane-1', 'scratch-lane') },
  { name: 'keys shorter than 3 are dropped', m: { agents: [{ name: 'ab' }, { name: 'x', match: ['a', 'lane-1'] }] }, procs: P('ab', 'abc', 'lane-1') },
  { name: 'prefix match after norm', m: { agents: [{ name: 'Builder 1' }] }, procs: P('builder-1-extra', 'BUILDER_1', 'rebuilder-1') },
  { name: 'each proc used once, first agent wins', m: { agents: [{ name: 'lane' }, { name: 'lane-1' }] }, procs: P('lane-1', 'lane-12') },
  { name: 'missing name and labels', m: { agents: [{}, { name: null }] }, procs: [{ tool: 'codex' }, { label: null }] },
  { name: 'empty procs', m: { agents: [{ name: 'lane-1' }] }, procs: [] },
  { name: 'no agents', m: { agents: [] }, procs: P('lane-1') },
];

for (const c of cases) {
  test('matchProcs parity: ' + c.name, () => {
    const want = shape(c.m, c.procs, classic(c.m, c.procs));
    const got = shape(c.m, c.procs, matchProcs(c.m, c.procs));
    assert.deepEqual(got, want);
  });
}

test('matchProcs: fixture rest is bravo scratch-lane only', () => {
  const rest = live.machines.flatMap(m => matchProcs(m, live.metrics[m.id].procs || []).rest.map(p => m.id + ':' + p.label));
  assert.deepEqual(rest, ['bravo:scratch-lane']);
});

test('matchProcs: does not mutate its inputs', () => {
  const m = Object.freeze({ agents: Object.freeze([Object.freeze({ name: 'lane-1' })]) });
  const procs = Object.freeze(P('lane-1').map(Object.freeze));
  assert.deepEqual(shape(m, procs, matchProcs(m, procs)), { agents: [[0]], rest: [] });
});
