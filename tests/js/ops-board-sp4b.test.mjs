// Invented agents; exercises the real shared cards and patchHTML through both mounts.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as board from '../../skill/assets/ops/js/board.js';
import * as spectrum from '../../skill/assets/ops/js/spectrum.js';
import { initial } from '../../skill/assets/ops/js/store.js';
import { dom, fire } from './ops-fix-dom.mjs';

function state(statuses = ['off', 'busy', 'off', 'idle']) {
  return { ...initial(), machines: ['alpha', 'bravo'].map(id => ({ id, name: id, agents:
    statuses.map((status, i) => ({ name: 'lane-'+i, kind: 'codex', status, procs: [] })), unrecorded: [] })),
  hosts: { alpha: {}, bravo: {} } };
}
const names = card => card.agents.map(p => p.name);
const visible = node => { for (let n = node; n; n = n.parentNode) if (n.hidden) return false; return true; };
const shown = content => [...content.querySelectorAll('.pv-agent b')].filter(visible).map(n => n.textContent);

test('IO1 shared card stably partitions active before idle/off without changing Board pods', () => {
  const m = board.buildBoard(state(), 3600000);
  assert.deepEqual(names(board.boardCard(m, 'machine:alpha')), ['lane-1', 'lane-0', 'lane-2', 'lane-3']);
  assert.equal(board.boardCard(m, 'machine:alpha').sub, '1 active · 3 idle/off');
  assert.deepEqual(m.rows[0].all.map(p => p.name), ['lane-0', 'lane-1', 'lane-2', 'lane-3']);
  assert.deepEqual(names(board.boardCard(m, 'flow')), ['lane-1', 'lane-1', 'lane-0', 'lane-2', 'lane-3', 'lane-0', 'lane-2', 'lane-3']);
});

function mounted(view, s) {
  const x = dom(), timers = new Map(); let id = 0;
  x.el.clientWidth = 669; x.el.clientHeight = 700;
  x.doc.defaultView.setTimeout = fn => { timers.set(++id, fn); return id; };
  x.doc.defaultView.clearTimeout = key => timers.delete(key);
  const inspected = [], handle = view.mount(x.el, { now: () => 3600000, reducedMotion: () => true,
    openInspector: ref => inspected.push(ref) });
  handle.render(s);
  const spectrumView = view === spectrum;
  const open = machine => fire(x.el.querySelector(spectrumView ? `[data-spectrum-key="${machine}"]`
    : `[data-board-key="machine:${machine}"]`), 'click');
  open('alpha');
  return { ...x, handle, inspected, open, content: x.el.querySelector(spectrumView ? '[data-spectrum-card]' : '[data-board-card]'),
    close() { fire(x.el.querySelector('.pv-card'), 'keydown', { key: 'Escape' }); } };
}

for (const [name, view] of [['Board', board], ['Spectrum', spectrum]]) {
  test(`SP4B ${name} off toggle collapses by default, works by mouse and keyboard, remembers each card`, () => {
    const x = mounted(view, state());
    try {
      const toggle = () => x.content.querySelector('[data-board-off-toggle]');
      assert.ok(toggle(), 'off agents have one toggle');
      assert.equal(x.content.querySelectorAll('[data-board-off-toggle]').length, 1);
      assert.equal(toggle().textContent, 'Show 3 idle/off'); assert.equal(toggle().getAttribute('aria-expanded'), 'false');
      assert.equal(x.content.querySelector('[data-board-off]').getAttribute('aria-label'), 'Idle/Off');
      assert.deepEqual(shown(x.content), ['lane-1']);
      toggle().focus(); fire(toggle(), 'keydown', { key: 'Tab' });
      assert.equal(x.doc.activeElement, x.el.querySelector('.pv-close'), 'collapsed Inspect buttons are outside the focus loop');
      fire(toggle(), 'click');
      assert.equal(toggle().textContent, 'Hide idle/off'); assert.equal(toggle().getAttribute('aria-expanded'), 'true');
      assert.deepEqual(shown(x.content), ['lane-1', 'lane-0', 'lane-2', 'lane-3']);
      x.close(); x.open('bravo');
      assert.equal(toggle().textContent, 'Show 3 idle/off', 'another card starts collapsed');
      assert.deepEqual(shown(x.content), ['lane-1']);
      x.close(); x.open('alpha'); assert.equal(toggle().textContent, 'Hide idle/off', 'first card keeps its state');
      fire(toggle(), 'keydown', { key: ' ' });
      assert.equal(toggle().textContent, 'Show 3 idle/off'); assert.deepEqual(shown(x.content), ['lane-1']);
      fire(toggle(), 'keydown', { key: 'Enter' });
      assert.equal(toggle().textContent, 'Hide idle/off');
      const inspect = x.content.querySelector('[data-board-inspect]');
      fire(inspect, 'click'); assert.equal(x.inspected[0].name, 'lane-1', 'existing Inspect agent action stays wired');
    } finally { x.handle.destroy(); }
  });

  test(`SP4B ${name} patch keeps expanded off agents visible, toggle focus and painter attributes without flicker`, () => {
    const x = mounted(view, state());
    try {
      const toggle = x.content.querySelector('[data-board-off-toggle]'); assert.ok(toggle);
      fire(toggle, 'click'); toggle.focus();
      const off = x.content.querySelector('[data-board-off]'); assert.ok(off);
      assert.match(toggle.getAttribute('data-anim'), /aria-expanded/);
      assert.match(off.getAttribute('data-anim'), /hidden/);
      const writes = [], set = toggle.setAttribute.bind(toggle);
      toggle.setAttribute = (k, v) => { if (k === 'aria-expanded') writes.push(String(v)); set(k, v); };
      let hidden = off.hidden;
      Object.defineProperty(off, 'hidden', { get: () => hidden, set: v => { writes.push(v); hidden = v; } });
      const changed = state(); changed.machines[0].agents[0].name = 'renamed-off';
      changed.machines[0].agents[2].status = 'idle';
      x.handle.render(changed);
      assert.equal(x.content.querySelector('[data-board-off-toggle]'), toggle);
      assert.equal(x.content.querySelector('[data-board-off]'), off);
      assert.equal(x.doc.activeElement, toggle);
      assert.ok(writes.every(v => v === 'true' || v === false), 'patch never collapses an expanded card');
      assert.equal(off.hidden, false); assert.equal(toggle.textContent, 'Hide idle/off');
      assert.deepEqual(shown(x.content), ['lane-1', 'renamed-off', 'lane-2', 'lane-3']);
      fire(toggle, 'click'); assert.equal(toggle.textContent, 'Show 3 idle/off');
      assert.deepEqual(shown(x.content), ['lane-1']);
    } finally { x.handle.destroy(); }
  });

  test(`SP4B ${name} a toggle tap survives a feed re-render between press and release`, () => {
    const x = mounted(view, state());
    try {
      const toggle = x.content.querySelector('[data-board-off-toggle]'); assert.ok(toggle);
      const pointer = { pointerId: 1, button: 0, isPrimary: true, clientX: 30, clientY: 40 };
      fire(toggle, 'pointerdown', pointer);
      const changed = state(); changed.machines[0].name = 'Renamed'; x.handle.render(changed);
      fire(toggle, 'pointerup', pointer); fire(toggle, 'click', { ...pointer, detail: 1 });
      assert.equal(toggle.textContent, 'Hide idle/off');
    } finally { x.handle.destroy(); }
  });

  for (const statuses of [[], ['busy'], ['idle'], ['off'], ['unknown']]) test(`SP4B ${name} handles ${JSON.stringify(statuses)} without spurious agents or toggles`, () => {
    const x = mounted(view, state(statuses));
    try {
      const toggle = x.content.querySelector('[data-board-off-toggle]');
      assert.ok(toggle === null, 'single or empty cards have no toggle'); assert.deepEqual(shown(x.content), statuses.length ? ['lane-0'] : []);
      if (statuses[0] === 'off') {
        const inspect = x.content.querySelector('[data-board-inspect]');
        assert.ok(inspect && visible(inspect)); fire(inspect, 'click');
        assert.equal(x.inspected[0].name, 'lane-0');
      }
    } finally { x.handle.destroy(); }
  });
}

test('SP4c B1 an off agent own card shows its agent and Inspect without a toggle', () => {
  const s = state(['off']), model = board.buildBoard(s, 3600000), key = model.rows[0].all[0].key;
  const x = dom(); x.el.innerHTML = board.boardCardHTML(board.boardCard(model,key));
  assert.deepEqual(shown(x.el),['lane-0']);
  assert.ok(x.el.querySelector('[data-board-off-toggle]') === null, 'single-agent card has no toggle');
  assert.equal(x.el.querySelector('[data-board-inspect]').dataset.boardInspect,key);
});
