// Live drawing tests were superseded by SP4c; retain both mounted note contracts.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as sp from '../../skill/assets/ops/js/spectrum.js';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { dom, fire } from './ops-fix-dom.mjs';

const NOW = 3600000;
const state = () => ({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [], unrecorded: [] }],
  hosts: { alpha: {} }, hostMap: { wire: 'alpha' }, activitySince: { wire: 3400 } });
test('SP4c live note explains activity and starts and the sixty-minute note stays unchanged', () => {
  const x = dom(), timers = new Map(); let id = 0;
  x.doc.defaultView.setTimeout = fn => { timers.set(++id, fn); return id; };
  x.doc.defaultView.clearTimeout = key => timers.delete(key);
  const handle = sp.mount(x.el, { now: () => NOW, reducedMotion: () => true });
  try {
    handle.render(state());
    assert.equal(x.el.querySelector('[data-spectrum-note]').textContent, 'Height: Run Log activity, live · points: agents starting · live 90 s');
    assert.match(handle.model().summary, /Run Log activity, live · points: agents starting/);
    fire(x.el.querySelector('[data-spectrum-mode="60"]'), 'click');
    assert.equal(x.el.querySelector('[data-spectrum-note]').textContent, 'Height: events/min · points: busy agents · 60 min');
  } finally { handle.destroy(); }
});
