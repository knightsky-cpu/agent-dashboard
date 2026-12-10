// Invented samples only; catches towering small counts, expired glow and lost carry.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as sp from '../../skill/assets/ops/js/spectrum.js';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { dom, fire } from './ops-fix-dom.mjs';

const NOW = 3600000;
const state = () => ({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [], unrecorded: [] }],
  hosts: { alpha: {} }, hostMap: { wire: 'alpha' }, activitySince: { wire: 3400 } });
const sample = (id, at) => ({ type: 'event', id, kind: 'host.sample', now: NOW,
  env: { host_id: 'wire', kind: 'host.sample', ts_ingest: at, data: { procs: [{ act: 'busy' }] } } });

test('SP4B two live events stay small while a forty-event burst reaches full height', () => {
  const s = state(); s.streamActivity = { wire: [[3590, 2]] };
  const quiet = sp.buildLiveSpectrum(s, NOW);
  assert.equal(quiet.maxEvents, 8);
  assert.equal(sp.liveRidgeHeight(2, quiet.maxEvents), .30625);
  assert.equal(sp.liveRidgeHeight(1, 1), .190625, 'the height helper also enforces the floor');
  s.streamActivity.wire.push([3591, 40]);
  const burst = sp.buildLiveSpectrum(s, NOW);
  assert.equal(burst.maxEvents, 40);
  assert.equal(sp.liveRidgeHeight(40, burst.maxEvents), 1);
  assert.equal(sp.ridgeHeight(3, 3), 1, 'historical scaling is unchanged');
});

for (const [age, busy, want] of [[5, 1, .16], [18, 1, .16], [21, 1, .075], [18, 0, .075]]) {
  test(`SP4B ${age}-second sample with ${busy} busy agents gives mesh height ${want}`, () => {
    const s = state(); s.streamBusy = { wire: [[3600-age, busy, 3600-age]] };
    const m = sp.buildLiveSpectrum(s, NOW);
    assert.equal(m.rows[0].slices.at(-1).busy, age === 21 ? null : busy);
    // At the newest slice's exact sample position, inspect the height passed to the mesh.
    const scene = sp.layoutSpectrum(m, 669, 700, NOW, true);
    const crest = scene.ridges[0].crest.filter(p => p.events !== null).at(-1);
    assert.ok(Math.abs(crest.events-want) < 1e-12, 'mesh uses the busy floor, not only the dots');
    if (busy && age === 18) {
      assert.equal(scene.ridges[0].points.filter(p => p.minute === 89).length, 1);
      s.hosts.alpha = { stale: true, staleSince: 3590 };
      const stale = sp.buildLiveSpectrum(s, NOW);
      assert.deepEqual(stale.rows[0].slices.at(-1), { bucket: 3600, events: null, busy: null });
      assert.equal(stale.rows[0].opacity, .3);
      assert.equal(sp.layoutSpectrum(stale, 669, 700, NOW, true).ridges[0].crest.at(-1).events, null);
    }
  });
}

test('SP4B stream busy retains 108-second carry on arrival and quiet reductions, then expires', () => {
  let s = reduce(state(), { type: 'history', now: NOW, body: { events: [{ id: 1, ...sample(1, 3492).env }] } });
  assert.deepEqual(s.streamBusy.wire, [[3492, 1, 3492]], 'accept the oldest usable carry sample');
  assert.equal(sp.buildLiveSpectrum(s, NOW).rows[0].slices[0].busy, 1);
  s = reduce(s, { type: 'error', what: 'history', now: NOW });
  assert.deepEqual(s.streamBusy.wire, [[3492, 1, 3492]], 'quiet pruning uses the same window');
  s = reduce(s, { type: 'error', what: 'history', now: NOW+1000 });
  assert.deepEqual(s.streamBusy, {});
  s = state();
  for (let n = 0; n < 110; n++) s = reduce(s, { type: 'history', now: NOW,
    body: { events: [{ id: n+1, ...sample(n+1, 3491+n).env }] } });
  assert.equal(s.streamBusy.wire.length, 109, 'retain every second of the wider window');
  assert.deepEqual(s.streamBusy.wire[0], [3492, 1, 3492]);
});

test('SP4B live note explains glow and the sixty-minute note stays unchanged', () => {
  const x = dom(), timers = new Map(); let id = 0;
  x.doc.defaultView.setTimeout = fn => { timers.set(++id, fn); return id; };
  x.doc.defaultView.clearTimeout = key => timers.delete(key);
  const handle = sp.mount(x.el, { now: () => NOW, reducedMotion: () => true });
  try {
    handle.render(state());
    assert.equal(x.el.querySelector('[data-spectrum-note]').textContent, 'Height: events/s · glow: busy agents · live 90 s');
    fire(x.el.querySelector('[data-spectrum-mode="60"]'), 'click');
    assert.equal(x.el.querySelector('[data-spectrum-note]').textContent, 'Height: events/min · points: busy agents · 60 min');
  } finally { handle.destroy(); }
});
