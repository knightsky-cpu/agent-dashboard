import test from 'node:test';
import assert from 'node:assert/strict';
import * as feed from '../../skill/assets/ops/js/feed.js';
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
test('SP2 rollup polling opens with bounded since, repeats every 60 s, pauses, resumes and rejects late replies', async () => {
  const timers = new Map(), calls = [], data = [], errors = []; let serial = 0, pending = null;
  const f = feed.createRollupFeed({ now: () => 7200500,
    getJSON: path => { calls.push(path); return new Promise((resolve, reject) => { pending = { resolve, reject }; }); },
    setTimeout: (fn, ms) => { timers.set(++serial, { fn, ms }); return serial; }, clearTimeout: id => timers.delete(id),
    onData: b => data.push(b), onError: () => errors.push(true) });
  f.start(); f.start(); assert.deepEqual(calls, ['/rollups?since=3600&res=60']);
  pending.resolve({ res: 60, hosts: {} }); await flush(); assert.equal(data.length, 1);
  let timer = [...timers.values()][0]; assert.equal(timer.ms, 60000); timers.clear(); timer.fn();
  assert.equal(calls.length, 2); f.pause(); pending.resolve({ late: true }); await flush();
  assert.equal(data.length, 1); assert.equal(timers.size, 0);
  f.resume(); assert.equal(calls.length, 3); pending.reject(new Error('offline')); await flush();
  assert.equal(errors.length, 1); timer = [...timers.values()][0]; assert.equal(timer.ms, 60000);
  timers.clear(); timer.fn(); f.stop(); pending.resolve({ late: true }); await flush();
  assert.equal(data.length, 1); assert.equal(timers.size, 0);
});
for (const action of ['pause', 'stop']) test(`SP2b late rejection after ${action} dispatches nothing and schedules nothing`, async () => {
  let reject; const errors = [], timers = new Map();
  const f = feed.createRollupFeed({ now: () => 7200500, getJSON: () => new Promise((_, no) => { reject = no; }),
    setTimeout: fn => { timers.set(1, fn); return 1; }, clearTimeout: id => timers.delete(id),
    onData: () => assert.fail('late data'), onError: e => errors.push(e) });
  f.start(); f[action](); reject(new Error('offline')); await flush();
  assert.deepEqual(errors, []); assert.equal(timers.size, 0); f.stop();
});
