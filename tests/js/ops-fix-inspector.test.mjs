import test from 'node:test';
import assert from 'node:assert/strict';
import { dom } from './ops-fix-dom.mjs';
import { mount } from '../../skill/assets/ops/js/inspector.js';
const state = text => ({ log: [{ id: 1, ts: 1000, kind: 'proc.start', host: null, text, provenance: 'observed' },
  { id: 2, ts: 1001, kind: 'proc.exit', host: null, text: 'synthetic event', provenance: 'observed' }], machines: [] });
test('page-5: switching an open inspector updates the accessible item label', () => {
  const { el, doc } = dom(); doc.defaultView.innerWidth = 1000;
  let ref = { type: 'event', id: 1, kbd: true };
  const h = mount(el, { selected: () => ref, openInspector() {} });
  try {
    h.render(state('first')); assert.equal(el.getAttribute('aria-label'), 'Inspector: 1');
    ref = { type: 'event', id: 2 }; h.render(state('first'));
    assert.equal(el.getAttribute('aria-label'), 'Inspector: 2');
  } finally { h.destroy(); }
});
test('page-5: refreshed inspector content keeps Close focused, without stealing outside focus', () => {
  const { el, doc } = dom(); doc.defaultView.innerWidth = 1000;
  const h = mount(el, { selected: () => ({ type: 'event', id: 1, kbd: true }), openInspector() {} });
  try {
    h.render(state('first'));
    assert.ok(doc.activeElement === el.querySelector('[data-close]'));
    h.render(state('changed'));
    assert.ok(doc.activeElement === el.querySelector('[data-close]'), 'Close keeps keyboard focus after replacement');
    doc.body.focus(); h.render(state('changed again')); assert.ok(doc.activeElement === doc.body);
  } finally { h.destroy(); }
});
