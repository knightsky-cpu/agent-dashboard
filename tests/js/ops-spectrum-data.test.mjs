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

const stored = (id, wire, kind, ts, data = {}) => ({ id, host_id: wire, kind, ts_ingest: ts, ts, data });
function measured(events) {
  const s = { ...initial(), ...viewState(), hostMap: { wire: 'alpha', second: 'alpha' } };
  return reduce(s, { type: 'history', body: { events }, now: NOW });
}
test('SP2b measured closed minutes bridge delayed rollups, leaving partial and unwatched minutes as gaps', () => {
  let id = 0;
  const events = [stored(++id, 'wire', 'heartbeat', 3241)]; // first observation part way through -6
  for (const [t, n] of [[3242, 9], [3300, 12], [3360, 15], [3420, 11], [3480, 14], [3540, 13]]) {
    for (let i = 0; i < n; i++) events.push(stored(++id, 'wire', 'tool.start', t));
  }
  const s = measured(events), h = { res: 60, hosts: { wire: { machine: 'alpha', buckets: [[3000, 2, 12]] } } };
  const row = spectrum.buildSpectrum(s, h, NOW).rows[0];
  assert.deepEqual(row.minutes.slice(-11).map(m => m.events), [12, null, null, null, null, 12, 15, 11, 14, 13, 0]);
  assert.equal(row.minutes.at(-2).busy, null, 'actions do not invent samples');
  h.hosts.wire.buckets.push([3540, 2.5, 30]);
  assert.deepEqual(spectrum.buildSpectrum(s, h, NOW).rows[0].minutes.at(-2), { bucket: 3540, busy: 2.5, events: 30 });
  assert.equal(spectrum.buildSpectrum(s, null, NOW).rows[0].minutes.at(-12).events, null);
});
test('SP2b busy means use valid per-wire samples only, including empty lists and excluding duplicate events', () => {
  const events = [stored(1, 'wire', 'heartbeat', 3301),
    stored(2, 'wire', 'host.sample', 3361, { procs: [{ act: 'busy' }, { act: 'busy' }, { act: 'idle' }] }),
    stored(3, 'wire', 'host.sample', 3362, {}),
    stored(4, 'wire', 'host.sample', 3363, { procs: null }),
    stored(5, 'wire', 'host.sample', 3364, { procs: 'invalid' }),
    stored(6, 'wire', 'host.sample', 3365, { procs: [] }),
    stored(7, 'wire', 'host.sample', 3421, { procs: null })];
  const s = measured(events), before = structuredClone(s);
  const duplicate = reduce(s, { type: 'history', body: { events }, now: NOW });
  assert.deepEqual(spectrum.buildSpectrum(duplicate, null, NOW).rows[0].minutes.slice(-5, -1), [
    { bucket: 3360, events: 0, busy: 1 }, { bucket: 3420, events: null, busy: null },
    { bucket: 3480, events: null, busy: null }, { bucket: 3540, events: null, busy: null }]);
  assert.deepEqual(s, before, 'reducing history does not mutate the input');
  const reset = reduce(s, { type: 'reset' });
  reset.hostMap = { wire: 'alpha' };
  assert.equal(spectrum.buildSpectrum(reset, null, NOW).rows[0].minutes.at(-2).events, null);
});
test('SP2b two wires sum history and measured minutes; each wire rollup overrides its measured value', () => {
  const s = measured([stored(1, 'wire', 'heartbeat', 3301), stored(2, 'second', 'heartbeat', 3302),
    stored(3, 'wire', 'tool.start', 3361), stored(4, 'second', 'tool.end', 3362),
    stored(5, 'wire', 'host.sample', 3363, { procs: [{ act: 'busy' }] }),
    stored(6, 'second', 'host.sample', 3364, { procs: [{ act: 'busy' }, { act: 'busy' }] })]);
  const h = { res: 60, hosts: { wire: { machine: 'alpha', buckets: [[3480, null, 7], [3540, 2, 8]] },
    second: { machine: 'alpha', buckets: [[3480, 3, 9], [3540, 4, 10]] } } };
  assert.deepEqual(spectrum.buildSpectrum(s, h, NOW).rows[0].minutes.slice(-5, -1), [
    { bucket: 3360, events: 2, busy: 3 }, { bucket: 3420, events: null, busy: null },
    { bucket: 3480, events: 16, busy: 3 }, { bucket: 3540, events: 18, busy: 6 }]);
  h.hosts.wire.buckets.push([3360, 4, 20]);
  assert.deepEqual(spectrum.buildSpectrum(s, h, NOW).rows[0].minutes.at(-5), { bucket: 3360, events: 21, busy: 6 });
});
test('SP2b malformed busy never supplies a historical bucket', () => {
  for (const busy of [-1, NaN, Infinity, -Infinity, '2']) {
    const h = { res: 60, hosts: { wire: { machine: 'alpha', buckets: [[3540, busy, 99]] } } };
    assert.equal(spectrum.buildSpectrum(state(), h, NOW).rows[0].minutes.at(-2).events, null);
  }
});
test('SP2b live samples retain bounded means across minute rollover and expire on quiet reductions', () => {
  let s = { ...initial(), ...viewState(), hostMap: { wire: 'alpha' } };
  for (let i = 1; i <= 65; i++) s = reduce(s, { type: 'event', id: i, now: i * 60000,
    env: stored(i, 'wire', 'host.sample', i * 60, { procs: [{ act: 'busy' }] }) });
  assert.equal(s.busySamples.wire.length, 60);
  assert.equal(s.busySamples.wire[0][0], 360);
  const row = spectrum.buildSpectrum(s, null, 65 * 60000).rows[0];
  assert.deepEqual(row.minutes.at(-2), { bucket: 3840, busy: 1, events: 0 });
  s = reduce(s, { type: 'error', what: 'history', now: 10000000 });
  assert.deepEqual(s.busySamples, {});
  assert.deepEqual(reduce(s, { type: 'reset' }).activitySince, {});
});
test('SP2b a presence-only transition removes observation coverage and sample history as well as activity', () => {
  const s = measured([stored(1, 'wire', 'heartbeat', 3301), stored(2, 'wire', 'tool.start', 3361),
    stored(3, 'wire', 'host.sample', 3362, { procs: [{ act: 'busy' }] })]);
  const next = reduce(s, { type: 'live', body: { machines: [{ id: 'alpha', name: 'Alpha', presence: {} }] }, now: NOW });
  assert.deepEqual(next.activity, {}); assert.deepEqual(next.busySamples, {}); assert.deepEqual(next.activitySince, {});
});
