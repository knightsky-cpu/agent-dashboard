import test from 'node:test';
import assert from 'node:assert/strict';
import * as spectrum from '../../skill/assets/ops/js/spectrum.js';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { viewState } from './pipeline-views-fixture.mjs';
const NOW = 3600500, MINUTE = 3600;
const history = () => ({ res: 60, now: 3600, hosts: {
  wire: { machine: 'alpha', buckets: [[0, 2, 99], [3480, null, 7], [3540, 2.6, 20], [3600, 8, 999]] },
  other: { machine: null, buckets: [[3540, 1, 1000]] },
} });
function state() {
  const s = viewState(); s.hostMap = { wire: 'alpha' }; s.hosts.alpha.hostId = 'wire';
  s.hosts.alpha.sample.procs = [{ act: 'busy' }, { act: 'idle' }, { act: 'busy' }];
  s.activity = { wire: [[3600, 4]] }; return s;
}
test('SP2 closed rollups merge with exactly one live edge, leaving missing minutes and unknown busy as null', () => {
  const m = spectrum.buildSpectrum(state(), history(), NOW), a = m.rows[0];
  assert.equal(a.minutes.length, 60);
  assert.equal(a.minutes[0].bucket, 60);
  assert.equal(a.minutes[0].events, null);
  assert.deepEqual(a.minutes.at(-3), { bucket: 3480, busy: null, events: 7 });
  assert.deepEqual(a.minutes.at(-2), { bucket: 3540, busy: 2.6, events: 20 });
  assert.deepEqual(a.minutes.at(-1), { bucket: MINUTE, busy: 2, events: 4 });
  assert.equal(m.maxEvents, 20, 'unknown hosts and unclosed rows never affect scale');
  assert.deepEqual(spectrum.buildSpectrum(state(), history(), NOW + 60000).rows[0].minutes.at(-1),
    { bucket: 3660, busy: 2, events: 0 });
  const s = state(); s.hosts.alpha.sample = { procs: null };
  assert.deepEqual(spectrum.buildSpectrum(s, null, NOW).rows[0].minutes.at(-1), { bucket: 3600, busy: null, events: 4 });
  s.activity = {};
  assert.equal(spectrum.buildSpectrum(s, null, NOW).rows[0].minutes.at(-1).events, null);
});
test('SP2 height floor prevents isolated events becoming peaks; scaling is shared, and busy points round and cap', () => {
  assert.equal(spectrum.ridgeHeight(null, 50), null);
  assert.equal(spectrum.ridgeHeight(0, 1), spectrum.ridgeHeight(1, 1));
  assert.equal(spectrum.ridgeHeight(2, 2), spectrum.ridgeHeight(0, 2));
  assert.ok(spectrum.ridgeHeight(3, 50) > spectrum.ridgeHeight(2, 50));
  assert.ok(spectrum.ridgeHeight(10, 50) < spectrum.ridgeHeight(50, 50));
  assert.ok(spectrum.ridgeHeight(50, 50) <= 1);
  for (const [busy, n] of [[null, 0], [0, 0], [2.4, 2], [2.6, 3], [9, 8], [100, 8]]) assert.equal(spectrum.busyPoints(busy), n);
});
test('SP2 stale hosts dim and carry an honest stamp; latest stale sample never becomes a live minute', () => {
  const s = state(); s.hosts.alpha.stale = true; s.hosts.alpha.staleSince = 3500;
  const a = spectrum.buildSpectrum(s, history(), NOW).rows[0];
  assert.equal(a.stale, true); assert.ok(a.opacity < 1); assert.match(a.staleText, /^no data since /);
  assert.equal(a.minutes.at(-1).busy, null);
  assert.equal(a.minutes.at(-1).events, null);
  assert.equal(a.minutes.at(-2).events, 20);
});
test('SP2 live event counter matches the SP1 kind list, ingestion minute, deduplication and log overflow', () => {
  const kinds = ['tool.start','tool.end','turn.start','turn.end','turn.stop','subagent.start','subagent.stop',
    'message.send','approval.wait','task.create','task.done','session.start','session.end','handoff','compaction'];
  assert.deepEqual([...spectrum.ACTIVITY_KINDS].sort(), kinds.sort());
  let s = initial(); s.hostMap = { wire: 'alpha' };
  const event = (id, kind, ts = 3601) => ({ type: 'event', id, kind, now: NOW + 1000,
    env: { host_id: 'wire', kind, ts: 1, ts_ingest: ts, provenance: 'observed', data: {} } });
  for (let i = 1; i <= 450; i++) s = reduce(s, event(i, kinds[i % kinds.length]));
  for (const [i, kind] of ['host.sample','gap','collector.reset','proc.start','token.usage','context.reading','accounts.reading','unknown'].entries()) s = reduce(s, event(451 + i, kind));
  assert.ok(s.log.length <= 400);
  assert.deepEqual(s.activity.wire, [[3600, 450]]);
  assert.equal(reduce(s, event(1, 'tool.start')), s);
  const next = reduce(s, event(500, 'tool.start', 3661));
  assert.deepEqual(next.activity.wire, [[3600, 450], [3660, 1]]);
  assert.deepEqual(reduce(next, { type: 'reset' }).activity, {});
});
test('SP2 strip contains only recent agent action events in ingestion order and machine palette', () => {
  const s = state(); s.log = [
    { id: 1, host: 'alpha', kind: 'turn.start', ts_ingest: 3598 },
    { id: 2, host: 'alpha', kind: 'host.vitals', ts_ingest: 3599 },
    { id: 3, host: 'bravo', kind: 'tool.end', ts_ingest: 3600 },
    { id: 4, host: null, kind: 'tool.start', ts_ingest: 3600 },
  ];
  const m = spectrum.buildSpectrum(s, history(), NOW);
  assert.deepEqual(m.events.map(e => e.id), [1, 3]);
  assert.equal(m.events[0].color, s.machines[0].color);
});
test('SP2 an explicitly unmapped snapshot host cannot regain its old rollup machine mapping', () => {
  const s = state(); s.hostMap.wire = null;
  const a = spectrum.buildSpectrum(s, history(), NOW).rows[0];
  assert.equal(a.minutes.at(-2).events, null);
});
test('SP2 activity counters stay within sixty minutes and expire across quiet time for every host', () => {
  let s = initial();
  const send = (id, wire, t) => ({ type: 'event', id, now: t*1000,
    env: { kind: 'tool.start', host_id: wire, ts_ingest: t, data: {} } });
  for (let i = 1; i <= 65; i++) s = reduce(s, send(i, 'wire', i*60));
  assert.equal(s.activity.wire.length, 60); assert.equal(s.activity.wire[0][0], 360);
  s = reduce(s, send(66, 'other', 10000));
  assert.ok(!s.activity.wire || s.activity.wire.length === 0, 'a quiet host does not retain obsolete buckets');
});
