import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { buildBoard, accessibleHTML } from '../../skill/assets/ops/js/board.js';

const WT = 'aaaaaaaaaaaa', ORPHAN = 'bbbbbbbbbbbb', NOW = 1000000;
function source(procs = [{ label: 'lane-1' }]) {
  return { ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [
    { name: 'lane-1', kind: 'codex', status: 'wait', procs: [{ wt: WT }] },
  ], unrecorded: [] }], hosts: { alpha: { sample: { procs }, worktrees: { repos: [{ repo: 'lab', worktrees: [
    { id: WT, name: 'lane-1', kind: 'linked', branch: 'p4/demo', head_mtime: 900 },
    { id: ORPHAN, name: 'scratch', kind: 'clone', detached: 'abc1234', missing: true, head_mtime: 800 },
    { id: 'cccccccccccc', name: 'lab', kind: 'main', branch: 'main', head_mtime: 700 },
  ] }] } } } };
}
test('PW3b latest samples without wt keep all bays neutral, including absent and empty samples', () => {
  for (const sample of [undefined, null, {}, { procs: [] }, { procs: [{ label: 'lane-1' }] }]) {
    const s = source(); s.hosts.alpha.sample = sample;
    const m = buildBoard(s, NOW);
    assert.equal(m.rows[0].bays.length, 3);
    assert.equal(m.rows[0].pods.length, 1);
    assert.ok(m.rows[0].bays.every(b => b.orphan === false), 'unknown is not unlinked');
    assert.doesNotMatch(accessibleHTML(m), /dry dock/i);
    assert.match(accessibleHTML(m), /lane-1/); // PV1 lists agents, without the removed bay annotations.
    assert.equal(m.rows[0].bays[1].missing, true);
  }
});
test('PW3b wt null or a value reports links; only unlinked non-main bays are orphaned', () => {
  for (const wt of [null, WT]) {
    const m = buildBoard(source([{ label: 'lane-1', wt }]), NOW);
    assert.deepEqual(m.rows[0].bays.map(b => b.orphan), [wt === null, true, false]);
    assert.doesNotMatch(accessibleHTML(m), /links not reported/);
  }
  const mixed = buildBoard(source([{ label: 'lane-1' }, { label: 'other', wt: null }]), NOW);
  assert.equal(mixed.rows[0].bays[1].orphan, true, 'one reported group establishes sample support');
});
test('PW3b link knowledge follows each latest sample through snapshot and event updates', () => {
  let s = source([{ label: 'lane-1', wt: WT }]);
  const body = { last_id: 0, hosts: {
    wire: { machine_id: 'alpha', latest_sample: { procs: [{ label: 'lane-1' }] }, worktrees: s.hosts.alpha.worktrees },
  } };
  s = reduce(s, { type: 'snapshot', body });
  assert.ok(buildBoard(s, NOW).rows[0].bays.every(b => !b.orphan));
  for (const [id, procs, expected] of [[1, [{ label: 'lane-1', wt: null }], true],
    [2, [{ label: 'lane-1' }], false], [3, [{ label: 'lane-1', wt: WT }], true]]) {
    s = reduce(s, { type: 'event', id, now: NOW, env: { host_id: 'wire', kind: 'host.sample', data: { procs } } });
    assert.equal(buildBoard(s, NOW).rows[0].bays[1].orphan, expected);
  }
  const other = source();
  s.machines.push({ ...other.machines[0], id: 'bravo', name: 'Bravo' }); s.hosts.bravo = other.hosts.alpha;
  const m = buildBoard(s, NOW);
  assert.equal(m.rows[0].bays[1].orphan, true);
  assert.ok(m.rows[1].bays.every(b => !b.orphan), 'support on another machine proves nothing here');
});

test('PW3b event fixture links match inventory and replay leaves one machine unknown and real dry docks', () => {
  const snapshot = JSON.parse(readFileSync(new URL('../fixtures/p4/snapshot-basic.json', import.meta.url)));
  const events = readFileSync(new URL('../fixtures/p4/events-basic.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
  const history = JSON.parse(readFileSync(new URL('../fixtures/p4/history-basic.json', import.meta.url)));
  assert.deepEqual(history.events, events, 'history and SSE fixtures contain the same events');
  const samples = events.filter(e => e.kind === 'host.sample');
  const unknown = new Set();
  for (const e of samples) {
    const ids = new Set(snapshot.hosts[e.host_id].worktrees.repos.flatMap(r => r.worktrees.map(w => w.id)));
    if (!e.data.procs.some(p => Object.hasOwn(p, 'wt'))) unknown.add(e.host_id);
    else for (const p of e.data.procs) {
      assert.ok(Object.hasOwn(p, 'wt'));
      assert.ok(p.wt === null || ids.has(p.wt), 'fixture links use that host inventory');
    }
  }
  assert.equal(unknown.size, 1, 'one older collector stays in the event fixture');
  let s = { ...initial(), machines: Object.values(snapshot.hosts).filter(h => h.machine_id).map(h => ({
    id: h.machine_id, agents: h.latest_sample.procs.map(p => ({ name: p.label, kind: p.tool, status: 'idle' })), unrecorded: [],
  })) };
  s = reduce(s, { type: 'snapshot', body: snapshot });
  s = reduce(s, { type: 'history', body: { events }, now: NOW });
  const m = buildBoard(s, NOW);
  for (const hostId of unknown) {
    assert.ok(snapshot.hosts[hostId].latest_sample.procs.every(p => !Object.hasOwn(p, 'wt')), 'snapshot also shows the older collector');
    const row = m.rows.find(r => r.id === snapshot.hosts[hostId].machine_id);
    assert.ok(row.bays.length > 0 && row.bays.every(b => !b.orphan));
  }
  assert.ok(m.rows.some(r => r.bays.some(b => b.orphan)), 'fixture keeps real orphans');
  assert.ok(m.rows.some(r => r.pods.some(p => p.wt)), 'fixture keeps actual pod-to-bay links after history');
});
