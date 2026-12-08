import test from 'node:test';
import assert from 'node:assert/strict';
import { dom } from './board-dom.mjs';
import { mount } from '../../skill/assets/ops/js/dock.js';
for (const reduced of [false, true]) test(`page-4: cancelled dock effects leave only pending timer IDs (reduced=${reduced})`, () => {
  const { el, doc } = dom(), pending = new Map(), cleared = [];
  let serial = 0;
  const win = doc.defaultView;
  win.setTimeout = fn => { pending.set(++serial, fn); return serial; };
  win.clearTimeout = id => { if (id) cleared.push(id); pending.delete(id); };
  const h = mount(el, { ui: { state: 'collapsed', mode: 'holo' }, now: () => 1000, reducedMotion: () => reduced });
  for (let id = 1; id <= 1000; id++) h.render({ lastId: id, machines: [{ id: 'alpha', name: 'Alpha', agents: [], unrecorded: [] }], hosts: {}, log: [],
    pulses: [{ id, host: 'alpha', at: 1000 }] }, new Set(['machines', 'pulses']));
  const active = [...pending.keys()]; cleared.length = 0;
  h.destroy();
  assert.equal(cleared.length, active.length, 'destroy clears only live timeouts, not every cancelled ID');
  assert.deepEqual(cleared.sort((a,b) => a-b), active.sort((a,b) => a-b));
  assert.equal(pending.size, 0);
});
