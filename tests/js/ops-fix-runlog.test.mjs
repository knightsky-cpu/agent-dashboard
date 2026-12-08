import test from 'node:test';
import assert from 'node:assert/strict';
import { dom, fire } from './ops-fix-dom.mjs';
import { mount } from '../../skill/assets/ops/js/panels.js';
const row = id => ({ id, ts: 1000 + id, hostId: 'alpha', host: 'alpha', kind: 'proc.start', provenance: 'observed', text: 'synthetic event' });
const state = ids => ({ log: ids.map(row), breaks: [], pulses: [], hosts: {}, machines: [], collector: true });
for (const view of ['runlog', 'ops']) test(`page-2: ${view} row accepts a tap across an arriving event and retains keyboard focus`, () => {
  const { el, doc } = dom(), opened = [];
  const h = mount(el, { view, opts: { only: ['log'], fill: view === 'runlog' }, openInspector: ref => opened.push(ref) });
  try {
    h.render(state([1, 2]));
    const button = el.querySelector('[data-ev="2"]'); button.focus();
    const pointer = { pointerId: 1, clientX: 25, clientY: 25, button: 0, isPrimary: true };
    fire(button, 'pointerdown', pointer);
    h.render(state([1, 2, 3]), new Set(['log']));
    h.render(state([1, 2, 3]), new Set(['machines', 'hosts']));
    assert.ok(el.querySelector('[data-ev="2"]') === button, 'the pressed row remains attached');
    assert.ok(doc.activeElement === button, 'keyboard focus stays on the same event');
    fire(button, 'pointerup', pointer); fire(button, 'click', { ...pointer, detail: 1 });
    assert.deepEqual(opened, [{ type: 'event', id: 2 }]);
    assert.equal(el.querySelector('[data-ev="3"]').textContent.includes('synthetic event'), true);
  } finally { h.destroy(); }
});
