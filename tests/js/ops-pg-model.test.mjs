import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, NOW, envelope, vitals } from './ops-pg-fixture.mjs';
const pg = await import('../../skill/assets/ops/js/telemetry-model.js').catch(() => ({}));

test('PG1 telemetry uses only mapped vitals, keeps measured zero and honest missing fields', () => {
  assert.equal(typeof pg.telemetryModel, 'function', 'telemetry model must exist');
  const s = fixture(), m = pg.telemetryModel(s, 'alpha', NOW);
  assert.equal(m.cpu, 60); assert.equal(m.gpu, 36); assert.equal(m.mem, 25);
  assert.equal(m.data.cpu.cores[3], 0); assert.equal(m.stale, false);
  assert.equal(pg.telemetryModel(s, 'gamma', NOW).cpu, null);
  const missing = { ...s, vitals: { 'wire-a': [envelope(90, NOW / 1000, { cpu: { pct: 0 }, mem: { used: null, total: 0 } })] } };
  assert.equal(pg.telemetryModel(missing, 'alpha', NOW).cpu, 0);
  assert.equal(pg.telemetryModel(missing, 'alpha', NOW).mem, null);
  assert.equal(pg.telemetryModel({ ...s, hostMap: {}, hosts: {} }, 'alpha', NOW).cpu, null);
  assert.equal(pg.telemetryModel(s, 'alpha', NOW + 11000).stale, true);
});

test('PG1 three independent 60 s lanes preserve holes and disk bytes per second', () => {
  assert.equal(typeof pg.performanceLanes, 'function', 'performance lanes must exist');
  const s = fixture();
  s.vitals['wire-a'].push(envelope(99, NOW / 1000 - 1, { cpu: { pct: null }, gpu: { util_pct: null }, disk: { read_bps: 0 } }));
  s.vitals['wire-a'].unshift(envelope(0, NOW / 1000 - 62));
  const lanes = pg.performanceLanes(s, 'alpha', NOW);
  assert.deepEqual(lanes.map(l => l.id), ['cpu', 'gpu', 'disk']);
  assert.ok(lanes.every(l => l.points.every(p => p.ts >= NOW / 1000 - 60)));
  assert.equal(lanes[0].points.at(-1).value, 60);
  assert.equal(lanes[0].points.find(p => p.ts === NOW / 1000 - 1).value, null);
  assert.equal(lanes[2].points[0].value, 600000);
  assert.equal(lanes[2].points.find(p => p.ts === NOW / 1000 - 1).value, null, 'missing write is not zero');
});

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
