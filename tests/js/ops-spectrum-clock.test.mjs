// Invented clocks and wires only; no network or real machine readings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';

const event = (id, ingest, now, kind = 'heartbeat') => ({ type: 'event', id, kind, now,
  env: { kind, host_id: 'wire', ts: 1, ts_ingest: ingest, data: {}, provenance: 'observed' } });

// Catches a page-clock-only estimate, source-ts estimate, mean, and incorrect even median.
test('SP3c hub offset is zero initially and the median of live ingest minus local receipt in milliseconds', () => {
  let s = initial();
  assert.equal(s.hubOffset, 0);
  for (const [id, ingest, now, expected] of [
    [1, 3603.25, 3600000, 3250],
    [2, 3613, 3601000, 7625],
    [3, 3605, 3602000, 3250],
    [4, 3606, 3603000, 3125],
  ]) {
    const before = s;
    s = reduce(s, event(id, ingest, now));
    assert.equal(s.hubOffset, expected);
    assert.equal(before.hubOffsets.length, id-1, 'reducer never mutates earlier estimates');
  }
});

// Catches an unbounded estimate, a sorted window replacing receipt order, and a stale reset.
test('SP3c offset retains exactly the last 32 arrivals and resets with the hub store', () => {
  let s = initial();
  for (let id = 1; id <= 16; id++) s = reduce(s, event(id, 3500, 3600000));
  for (let id = 17; id <= 48; id++) s = reduce(s, event(id, 3603, 3600000));
  assert.equal(s.hubOffsets.length, 32);
  assert.equal(s.hubOffset, 3000);
  for (let id = 49; id <= 80; id++) s = reduce(s, event(id, 3598, 3600000));
  assert.equal(s.hubOffsets.length, 32);
  assert.equal(s.hubOffset, -2000);
  const reset = reduce(s, { type: 'reset', now: 3600000 });
  assert.equal(reset.hubOffset, 0); assert.deepEqual(reset.hubOffsets, []);
});

// Catches history/replay contamination and accepting invalid clock readings.
test('SP3c backfill, replayed ids and non-finite clocks never contribute offset samples', () => {
  const first = reduce(initial(), event(1, 3603, 3600000));
  let s = reduce(first, { type: 'history', now: 3600000,
    body: { events: [{ ...event(2, 3000, 3600000).env, id: 2 }] } });
  s = reduce(s, event(2, 9999, 3600000));
  s = reduce(s, event(1, 9999, 3600000));
  for (const [i, ingest] of [null, undefined, NaN, Infinity, '3603'].entries()) s = reduce(s, event(i+3, ingest, 3600000));
  for (const [i, now] of [null, undefined, NaN, Infinity, '3600000'].entries()) s = reduce(s, event(i+8, 3603, now));
  assert.deepEqual(s.hubOffsets, [3000]); assert.equal(s.hubOffset, 3000);
});

// Catches pruning ingest-time stream rows against an ahead-of-hub page clock.
test('SP3c stream retention uses the corrected hub clock on arrivals and quiet reductions', () => {
  let s = reduce(initial(), event(1, 3600, 3700000, 'tool.start'));
  assert.deepEqual(s.streamActivity.wire, [[3600, 1]]);
  s = reduce(s, { type: 'error', what: 'history', now: 3789000 });
  assert.deepEqual(s.streamActivity.wire, [[3600, 1]], 'oldest visible slice retained');
  s = reduce(s, { type: 'error', what: 'history', now: 3790000 });
  assert.deepEqual(s.streamActivity, {}, 'expired slice released');
});

// Catches retaining future receipt-time sparks after a backward page-clock step.
test('SP3c a quiet reduction drops future sparks permanently after the clock steps backwards', () => {
  const s = reduce(initial(), event(1, 3600, 3600000, 'tool.start'));
  assert.equal(s.streamSparks.length, 1);
  const back = reduce(s, { type: 'error', what: 'history', now: 3540000 });
  assert.deepEqual(back.streamSparks, []);
  assert.equal(s.streamSparks.length, 1, 'earlier state remains immutable');
  const forward = reduce(back, { type: 'error', what: 'history', now: 3600000 });
  assert.deepEqual(forward.streamSparks, []);
});
