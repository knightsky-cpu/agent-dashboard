import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, NOW } from './ops-pg-fixture.mjs';
const pg = await import('../../skill/assets/ops/js/telemetry-model.js').catch(() => ({}));

test('PG1 LAN needs gateway reading AND direct path; router latency is measured median', () => {
  assert.equal(typeof pg.networkModel, 'function', 'network model must exist');
  const s = fixture(), n = pg.networkModel(s, NOW);
  assert.deepEqual(n.nodes.map(m => [m.id, m.lan]), [['alpha', true], ['beta', false], ['gamma', false]]);
  assert.equal(n.routerMs, 5);
  assert.equal(n.loss, null);
  assert.equal(n.jitter, null, 'one poll cannot measure jitter');
  assert.equal(n.rx, 5000); assert.equal(n.tx, 5000);
  s.vitals['wire-a'].at(-1).data.gw_ms = 0;
  assert.equal(pg.networkModel(s, NOW).nodes[0].lan, true, 'zero latency is measured');
  assert.equal(pg.networkModel(s, NOW + 61000).routerMs, null, 'old vitals cannot claim current router latency');
  assert.equal(pg.networkModel({ ...s, network: null }, NOW).available, false);
});

test('PG1 latency history uses real polls; jitter is mean absolute change, unknown peers dropped', () => {
  assert.equal(typeof pg.networkModel, 'function', 'network model must exist');
  const s = fixture();
  s.tailnetHistory.unshift({ at: NOW / 1000 - 15, peers: [{ machine: 'alpha', ms: 2 }, { machine: 'beta', ms: 20 }] });
  s.network.tailnet.peers.push({ machine: 'stranger', ms: 9, rx_bps: 999999, path: 'direct' });
  const n = pg.networkModel(s, NOW);
  assert.equal(n.nodes.length, 3);
  assert.equal(n.jitter, 5);
  assert.equal(n.latency.length, 3);
  assert.deepEqual(n.latency[0].points.map(p => p.value), [2, 4]);
  assert.equal(n.rx, 5000, 'unconfigured peers never contribute');
});

test('PG1 network latency ribbons share a measured scale, including unknown and zero lanes', () => {
  const s = fixture(), n = pg.networkModel(s, NOW);
  assert.deepEqual(n.latency.map(l => l.max), [28, 28, 28]);
  for (const sample of s.tailnetHistory) for (const peer of sample.peers) peer.ms = 0;
  assert.ok(pg.networkModel(s, NOW).latency.every(l => l.max === 1), 'zero has a finite drawing denominator');
  s.tailnetHistory = [];
  assert.ok(pg.networkModel(s, NOW).latency.every(l => l.max === 1));
});
