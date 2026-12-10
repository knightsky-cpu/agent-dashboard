// Invented state; exercise both real mounts without a browser or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as board from '../../skill/assets/ops/js/board.js';
import * as spectrum from '../../skill/assets/ops/js/spectrum.js';
import { dom, fire } from './board-dom.mjs';

function pointerClick(target, point = { clientX: 30, clientY: 40 }) {
  const e = { pointerId: 1, button: 0, isPrimary: true, ...point };
  fire(target, 'pointerdown', e); fire(target, 'pointerup', e);
  fire(target, 'click', { ...e, detail: 1 });
}

function mounted(view) {
  const x = dom({ nodeLists: true });
  x.el.clientWidth = 669; x.el.clientHeight = 700;
  x.doc.defaultView.setTimeout = () => 1;
  x.doc.defaultView.clearTimeout = () => {};
  x.doc.defaultView.performance = { now: () => 3600000 };
  const inspected = [], handle = view.mount(x.el, { now: () => 3600000, reducedMotion: () => true,
    openInspector: ref => inspected.push(ref) });
  handle.render({ machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff', agents: [
    { name: 'lane-1', kind: 'codex', status: 'busy', procs: [] },
  ], unrecorded: [] }], hosts: { alpha: {} }, log: [], pulses: [], breaks: [] });
  const list = x.el.querySelector('.pw-a11y'), card = x.el.querySelector('.pv-card');
  const entry = list.querySelector(view === board ? '[data-board-key="machine:alpha"]' : '[data-spectrum-key="alpha"]');
  function tap() {
    const g = handle.geometry();
    const item = view === board ? g.items.find(i => i.key === 'machine:alpha') : g.ridges[0].crest[90];
    const point = view === board ? { clientX: item.x + item.w / 2, clientY: item.y + item.h / 2 }
      : { clientX: item.x, clientY: (item.y + item.baseY) / 2 };
    pointerClick(x.el.querySelector('canvas'), point);
    assert.equal(card.hidden, false, 'tap hits the machine');
  }
  return { ...x, handle, inspected, list, card, entry, tap, close: x.el.querySelector('.pv-close') };
}

for (const [name, view] of [['Board', board], ['Spectrum', spectrum]]) {
  // Unconditional focus restoration or missing blur must fail this regression.
  test(`KF1 ${name} tap open and tap close leave neither the list nor hidden close button focused`, () => {
    const x = mounted(view);
    try {
      x.tap(); assert.ok(x.doc.activeElement === x.close, 'card starts with close focused');
      pointerClick(x.close);
      assert.equal(x.card.hidden, true); assert.equal(x.list.inert, false);
      assert.equal(x.list.contains(x.doc.activeElement), false);
      assert.ok(x.doc.activeElement !== x.close, 'hidden close button loses focus');
      assert.ok(x.doc.activeElement === x.doc.body, 'pointer close blurs without restoring another control');
    } finally { x.handle.destroy(); }
  });

  for (const opener of ['Enter', ' ', 'click']) for (const closer of ['Escape', 'Enter', ' ', 'click']) {
    test(`KF1 ${name} keyboard ${JSON.stringify(opener)} open and ${JSON.stringify(closer)} close return to its list entry`, () => {
      const x = mounted(view);
      try {
        x.entry.focus();
        fire(x.entry, opener === 'click' ? 'click' : 'keydown', { key: opener, detail: 0 });
        assert.equal(x.card.hidden, false); assert.ok(x.doc.activeElement === x.close, 'card starts with close focused');
        fire(x.close, closer === 'click' ? 'click' : 'keydown', { key: closer, detail: 0 });
        assert.equal(x.card.hidden, true); assert.ok(x.doc.activeElement === x.entry, 'matching list entry receives focus');
        assert.equal(x.entry.focusOptions.preventScroll, true);
      } finally { x.handle.destroy(); }
    });
  }

  for (const keyboard of [false, true]) test(`KF1 ${name} Inspect agent from a ${keyboard ? 'keyboard' : 'tapped'} card skips list restoration`, () => {
    const x = mounted(view);
    try {
      if (keyboard) fire(x.entry, 'keydown', { key: 'Enter' }); else x.tap();
      const inspect = x.card.querySelector('[data-board-inspect]'); inspect.focus();
      if (keyboard) fire(inspect, 'click', { detail: 0 }); else pointerClick(inspect);
      assert.equal(x.inspected.length, 1); assert.equal(x.inspected[0].name, 'lane-1');
      assert.equal(x.inspected[0].kbd, keyboard ? true : undefined);
      assert.equal(x.card.hidden, true);
      assert.equal(x.list.contains(x.doc.activeElement), false);
    } finally { x.handle.destroy(); }
  });

  test(`KF1 ${name} each new selection replaces the previous opening modality`, () => {
    const x = mounted(view);
    try {
      for (const keyboard of [true, false, true]) {
        if (keyboard) fire(x.entry, 'keydown', { key: 'Enter' }); else x.tap();
        fire(x.close, 'keydown', { key: 'Escape' });
        assert.equal(x.card.hidden, true);
        assert.equal(x.list.contains(x.doc.activeElement), keyboard);
        assert.ok(x.doc.activeElement !== x.close, 'hidden close button loses focus');
      }
    } finally { x.handle.destroy(); }
  });
}

for (const selector of ['.pw-a11y', '.pw-spectrum .pw-a11y']) {
  test(`KF1 ${selector} panel rule requires focus-visible`, () => {
    const css = readFileSync(new URL('../../skill/assets/ops/pipeline.css', import.meta.url), 'utf8');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));
    assert.ok(rules.some(r => r.selector === selector + ':has(:focus-visible)'), 'keyboard-visible panel rule exists');
    assert.ok(!rules.some(r => r.selector.includes(selector + ':focus-within')), 'pointer or plain programmatic focus cannot expose the panel');
  });
}
