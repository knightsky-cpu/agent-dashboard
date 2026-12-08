import test from 'node:test';
import assert from 'node:assert/strict';
import { dom, fire } from './ops-fix-dom.mjs';
import { mount } from '../../skill/assets/ops/js/panels.js';
import { paint } from '../../skill/assets/ops/js/views.js';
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

// Reflect CSSOM writes in the style content attribute, as a browser does. Removing
// that attribute must also make getPropertyValue empty; the basic DOM omits this.
function reflectStyle(node) {
  const properties = () => new Map((node.getAttribute('style') || '').split(';')
    .filter(Boolean).map(s => s.split(':').map(s => s.trim())));
  node.style.setProperty = (name, value) => {
    const values = properties(); values.set(name, value);
    node.setAttribute('style', [...values].map(([k, v]) => `${k}: ${v}`).join(';'));
  };
  node.style.getPropertyValue = name => properties().get(name) || '';
}
for (const view of ['runlog', 'ops']) test(`FP1-1: ${view} reused rows keep painted machine colours across arriving events`, () => {
  const { el } = dom();
  const h = mount(el, { view, opts: { only: ['log'], fill: view === 'runlog' } });
  const coloured = ids => ({ ...state(ids), machines: [{ id: 'alpha', name: 'Machine A', color: '#00e5ff' }] });
  try {
    h.render(coloured([1, 2]));
    const kept = [...el.querySelectorAll('[data-ev]')];
    for (const node of kept) reflectStyle(node);
    paint(el);
    for (const node of kept) assert.equal(node.style.getPropertyValue('--c'), '#00e5ff');
    for (let next = 3; next <= 6; next++) {
      h.render(coloured(Array.from({ length: next }, (_, i) => i + 1)), new Set(['log']));
      for (const node of kept) {
        assert.ok(el.querySelector(`[data-ev="${node.dataset.ev}"]`) === node, 'the painted row is reused');
        assert.equal(node.style.getPropertyValue('--c'), '#00e5ff', 'reused row retains its machine dot colour');
      }
      const added = el.querySelector(`[data-ev="${next}"]`);
      reflectStyle(added); paint(added); kept.push(added);
    }
  } finally { h.destroy(); }
});

for (const view of ['runlog', 'ops']) test(`FP1-4: ${view} skips DOM patch work for identical log and machine output`, () => {
  const { el, doc } = dom();
  const h = mount(el, { view, opts: { only: ['log'], fill: view === 'runlog' } });
  try {
    h.render(state([1, 2]));
    let created = 0;
    const create = doc.createElement;
    doc.createElement = tag => { created++; return create(tag); };
    for (let update = 0; update < 10; update++) {
      h.render(state([1, 2]), new Set(['log']));
      h.render({ ...state([1, 2]), liveAt: update }, new Set(['machines', 'hosts']));
    }
    assert.equal(created, 0, 'identical rows must not parse a detached patch tree');
    h.render(state([1, 2, 3]), new Set(['log']));
    assert.ok(created > 0, 'an arriving event is still patched');
    assert.ok(el.querySelector('[data-ev="3"]'));
  } finally { h.destroy(); }
});
