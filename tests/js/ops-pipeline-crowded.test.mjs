// PW4b: the real-shaped lab fixture (live-crowded.json) and the dev server that serves it. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CROWDED, CROWDED_NOW, crowdedState } from './pipeline-views-fixture.mjs';
import { viewModel } from '../../skill/assets/ops/js/circuit.js';

const here = p => fileURLToPath(new URL(p, import.meta.url));

test('PW4b crowded fixture: five machines, a 40-worktree machine, unlinked agents, links not reported, stale, a wait and a failure', () => {
  const m = viewModel(crowdedState(), CROWDED_NOW), by = id => m.machines.find(x => x.id === id);
  assert.deepEqual(m.machines.map(x => x.id), ['alpha', 'bravo', 'charlie', 'delta', 'echo']);
  const alpha = by('alpha');
  assert.equal(alpha.worktrees.length, 40);
  const linked = alpha.worktrees.filter(w => w.linked.length);
  assert.deepEqual(linked.map(w => w.worktreeKind), ['main', 'linked', 'linked'], 'main and two lanes carry agents');
  assert.ok(alpha.worktrees.find(w => w.rank === 0).linked.some(a => a.mood === 'busy'), 'one busy agent on main');
  assert.equal(alpha.worktrees.filter(w => !w.linked.length).length, 37);
  assert.ok(new Set(alpha.worktrees.map(w => w.ageS)).size > 30, 'mixed ages');
  assert.ok(alpha.worktrees.some(w => w.missing));
  for (const id of ['bravo', 'charlie']) {
    const x = by(id), live = x.agents.filter(a => a.mood !== 'off');
    assert.ok(x.linksReported && live.length >= 6 && live.length <= 10, id);
    assert.ok(x.loose.length > live.length / 2, id + ': most agents carry no link');
  }
  assert.equal(by('delta').linksReported, false);
  assert.ok(by('delta').worktrees.every(w => !w.orphan));
  assert.equal(by('echo').stale, true);
  assert.ok(m.machines.some(x => x.agents.some(a => a.mood === 'wait')), 'a waiting agent');
  assert.ok(alpha.agents.find(a => a.name === 'builder-1').failing, 'a failed tool event');
});

// The dev server is test tooling: run its loader in a child Python (stdlib only, isolated, time-limited).
function devServer(fixture, now) {
  const code = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("pw4b_dev", sys.argv[1]); dev = importlib.util.module_from_spec(spec); spec.loader.exec_module(dev)',
    'dev.CFG["live"] = sys.argv[2]; dev.select_fixture(sys.argv[2], float(sys.argv[3]))',
    'top = len(dev.EVENTS)',
    'print(json.dumps({"live": json.loads(dev.jittered_live()), "snapshot": dev.snapshot_body(top), "history": dev.history_body(0, 1000, top, 1), "next": dev.replayed(top + 1)}))',
  ].join('\n');
  const r = spawnSync('python3', ['-I', '-c', code, here('../tools/ops_dev_server.py'), here('../fixtures/p4/' + fixture), String(now)],
    { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('PW4b dev server: --live with the crowded bundle serves its live body, snapshot and events, moved to start now', () => {
  const now = 1900000000, shift = now - CROWDED.events.at(-1).ts_ingest, got = devServer('live-crowded.json', now);
  assert.deepEqual(got.live.machines, CROWDED.live.machines);
  assert.deepEqual(Object.keys(got.live.metrics).sort(), Object.keys(CROWDED.live.metrics).sort());
  assert.equal(got.snapshot.store_id, CROWDED.snapshot.store_id);
  assert.equal(got.snapshot.last_id, CROWDED.events.length);
  const ev = got.history.events;
  assert.deepEqual(ev.map(e => [e.id, e.kind, e.host_id]), CROWDED.events.map(e => [e.id, e.kind, e.host_id]));
  assert.equal(ev.at(-1).ts_ingest, now, 'the newest event lands at server start');
  for (const [i, e] of ev.entries()) {
    assert.ok(Math.abs(e.ts_ingest - (CROWDED.events[i].ts_ingest + shift)) < 0.01);
    assert.ok(Math.abs(e.ts - (CROWDED.events[i].ts + shift)) < 0.01);
  }
  for (const [h, host] of Object.entries(got.snapshot.hosts)) {
    const was = CROWDED.snapshot.hosts[h];
    assert.equal(host.stale, was.stale);
    if (was.stale_since !== null) assert.ok(Math.abs(host.stale_since - (was.stale_since + shift)) < 0.01);
    const ages = x => x.worktrees.repos.flatMap(r => r.worktrees.map(w => w.head_mtime));
    ages(host).forEach((t, i) => assert.ok(Math.abs(t - (ages(was)[i] + shift)) < 0.01, 'worktree ages keep their spread'));
    assert.deepEqual(host.latest_sample, was.latest_sample);
  }
  assert.equal(got.next.kind, CROWDED.events[0].kind, 'the replay loops over the bundle events');
});

test('PW4b dev server: a plain /live.json file still uses the basic snapshot and events', () => {
  const got = devServer('live-basic.json', 1900000000);
  assert.equal(got.snapshot.store_id, '5eed0000c0ffee42');
  assert.equal(got.history.events.length, 45);
  assert.ok(got.live.machines.some(m => m.id === 'alpha'));
});
