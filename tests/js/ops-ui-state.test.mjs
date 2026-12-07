import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHash, load, save, defaults, keyAction, step, gripKey, KEY } from '../../skill/assets/ops/js/ui-state.js';

test('parseHash: graph, state, legend and the graph=<state> alias', () => {
  assert.deepEqual(parseHash(''), {});
  assert.deepEqual(parseHash(undefined), {});
  assert.deepEqual(parseHash('#graph=ring'), { mode: 'ring' });
  assert.deepEqual(parseHash('#graph=tree&state=collapsed'), { mode: 'holo', state: 'collapsed' });
  assert.deepEqual(parseHash('#graph=max'), { state: 'max' });
  assert.deepEqual(parseHash('#graph=ring&state=expanded&legend=hidden'), { mode: 'ring', state: 'expanded', legend: false });
  assert.deepEqual(parseHash('#legend=shown'), { legend: true });
  assert.deepEqual(parseHash('#graph=rings&state=maximum&legend=no'), {}, 'whole words only');
  assert.deepEqual(parseHash('#graph=collapsed&state=max'), { state: 'max' }, 'state= wins over the alias');
});

const mem = (init) => {
  const m = new Map(init === undefined ? [] : [[KEY, init]]);
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
};
const DESK = { w: 1440, h: 900 };

test('load: storage key and defaults', () => {
  assert.equal(KEY, 'lab-ops-ui');
  assert.deepEqual(defaults(), { mode: 'holo', chosen: false, state: 'expanded', prev: 'expanded', h: { holo: 0, ring: 0 }, legend: true, role: null, logCollapsed: false, activityCollapsed: false });
  assert.deepEqual(load(mem(), DESK), defaults());
  assert.deepEqual(load(null, DESK), defaults());
});

test('load: bad JSON, wrong shapes and throwing storage give defaults', () => {
  for (const raw of ['{', 'null', '42', '"x"', '[]'])
    assert.deepEqual(load(mem(raw), DESK), defaults(), raw);
  assert.deepEqual(load({ getItem() { throw new Error('denied'); } }, DESK), defaults());
  const odd = load(mem(JSON.stringify({ mode: 'cube', state: 'gone', prev: 'max', h: { holo: 'x', ring: -5 }, legend: 'no' })), DESK);
  assert.deepEqual(odd, defaults());
  for (const raw of [{ chosen: true }, { chosen: true, mode: 'cube' }]) {
    assert.deepEqual(load(mem(JSON.stringify(raw)), DESK), defaults(), `regression: ${JSON.stringify(raw)} is not a choice`);
    assert.equal(load(mem(JSON.stringify(raw)), { w: 669, h: 786 }).chosen, false);
  }
});

test('load: with no opts it reads storage only (no hash, desktop width)', () => {
  assert.deepEqual(load(mem()), defaults());
  assert.equal(load(mem(JSON.stringify({ mode: 'ring', chosen: true }))).mode, 'ring');
});

test('regression: an automatic mode saved on a narrow screen does not become the desktop default', () => {
  const st = mem();
  const a = load(st, { w: 669, h: 786 });
  assert.deepEqual([a.mode, a.chosen], ['ring', false]);
  save(st, a);
  assert.equal(load(st, DESK).mode, 'holo');
  save(st, step(a, 'ring'));
  assert.equal(load(st, DESK).mode, 'ring', 'a chosen mode does follow to the desktop');
});

test('load: restores saved values, never max', () => {
  const saved = { mode: 'ring', chosen: true, state: 'collapsed', prev: 'collapsed', h: { holo: 300, ring: 500 }, legend: false, role: null, logCollapsed: false, activityCollapsed: false };
  assert.deepEqual(load(mem(JSON.stringify(saved)), DESK), saved);
  const mx = load(mem(JSON.stringify({ ...saved, state: 'max', prev: 'expanded' })), DESK);
  assert.equal(mx.state, 'expanded');
  assert.equal(load(mem(JSON.stringify({ state: 'max' })), DESK).state, 'expanded');
});

test('load: below a desktop the mode follows the screen until chosen; folded starts collapsed', () => {
  assert.equal(load(mem(JSON.stringify({ mode: 'holo' })), { w: 669, h: 786 }).mode, 'ring');
  assert.equal(load(mem(JSON.stringify({ mode: 'holo', chosen: true })), { w: 669, h: 786 }).mode, 'holo');
  assert.equal(load(mem(), { w: 382, h: 562 }).state, 'collapsed');
  assert.equal(load(mem(JSON.stringify({ state: 'expanded' })), { w: 382, h: 562 }).state, 'expanded');
});

test('load: the hash overrides storage', () => {
  const st = mem(JSON.stringify({ mode: 'holo', chosen: true, state: 'collapsed', legend: true }));
  const s = load(st, { ...DESK, hash: '#graph=ring&state=expanded&legend=hidden' });
  assert.deepEqual([s.mode, s.chosen, s.state, s.legend], ['ring', true, 'expanded', false]);
  const sub = load(mem(), { w: 951, h: 669, hash: '#graph=ring' });
  assert.deepEqual([sub.mode, sub.chosen], ['ring', true], 'a hash mode counts as the user choosing');
  const mx = load(st, { ...DESK, hash: '#graph=max' });
  assert.deepEqual([mx.state, mx.prev], ['max', 'collapsed'], 'an explicit hash may open max; Esc returns to the stored state');
  assert.equal(load(st, { ...DESK, hash: '#graph=bogus' }).mode, 'holo');
});

test('save: writes the key, stores max as the state behind it, round-trips', () => {
  const st = mem();
  const s = { ...defaults(), mode: 'ring', chosen: true, state: 'max', prev: 'collapsed', h: { holo: 280, ring: 0 }, legend: false, extra: 1 };
  assert.equal(save(st, s), true);
  const raw = JSON.parse(st.m.get(KEY));
  assert.deepEqual(raw, { mode: 'ring', chosen: true, state: 'collapsed', prev: 'collapsed', h: { holo: 280, ring: 0 }, legend: false, role: null, logCollapsed: false, activityCollapsed: false });
  assert.deepEqual(load(st, DESK), raw);
});

test('save: a throwing or missing storage is not fatal', () => {
  assert.equal(save({ setItem() { throw new Error('quota'); } }, defaults()), false);
  assert.equal(save(null, defaults()), false);
});

const ev = (key, o) => ({ key, ctrlKey: false, metaKey: false, altKey: false, repeat: false, targetTag: 'BODY', ...o });

test('keyAction: L T R G F and Escape, either case', () => {
  const map = { h: 'holo', H: 'holo', l: 'legend', L: 'legend', t: 'holo', T: 'holo', r: 'ring', R: 'ring', g: 'dock', G: 'dock', f: 'max', F: 'max', Escape: 'escape' };
  for (const [k, a] of Object.entries(map)) assert.equal(keyAction(ev(k)), a, k);
  for (const k of ['x', 'Enter', ' ', 'ArrowUp', '', undefined]) assert.equal(keyAction(ev(k)), null, String(k));
});

test('keyAction: modifiers and key repeat are ignored', () => {
  for (const m of ['ctrlKey', 'metaKey', 'altKey', 'repeat']) {
    assert.equal(keyAction(ev('t', { [m]: true })), null, m);
    assert.equal(keyAction(ev('Escape', { [m]: true })), null, m);
  }
  assert.equal(keyAction(ev('T', { shiftKey: true })), 'holo', 'Shift is how a capital is typed');
});

test('keyAction: keys are ignored inside inputs', () => {
  for (const tag of ['INPUT', 'TEXTAREA', 'SELECT', 'input', 'textarea'])
    assert.equal(keyAction(ev('t', { targetTag: tag })), null, tag);
  assert.equal(keyAction(ev('t', { editable: true })), null, 'contenteditable');
  assert.equal(keyAction(ev('Escape', { targetTag: 'INPUT' })), null);
  assert.equal(keyAction(ev('t', { targetTag: 'BUTTON' })), 'holo');
  assert.equal(keyAction(null), null);
});

test('step: T and R pick a mode and mark it chosen', () => {
  const s = defaults();
  assert.deepEqual([step(s, 'ring').mode, step(s, 'ring').chosen], ['ring', true]);
  assert.equal(step(s, 'holo').chosen, true);
  assert.equal(s.mode, 'holo', 'input is not mutated');
  assert.equal(s.chosen, false);
});

test('step: G toggles collapsed/expanded, F toggles max and remembers the state behind it', () => {
  const s = defaults();
  const c = step(s, 'dock');
  assert.equal(c.state, 'collapsed');
  assert.equal(step(c, 'dock').state, 'expanded');
  const m = step(c, 'max');
  assert.deepEqual([m.state, m.prev], ['max', 'collapsed']);
  assert.equal(step(m, 'max').state, 'collapsed');
  assert.equal(step(step(s, 'max'), 'max').state, 'expanded');
  assert.equal(step(step(s, 'max'), 'dock').state, 'collapsed', 'G from max hides the dock');
});

test('step: Escape leaves max first, otherwise leaves the state alone', () => {
  const m = step(defaults(), 'max');
  assert.equal(step(m, 'escape').state, 'expanded');
  const e = defaults();
  assert.equal(step(e, 'escape'), e, 'nothing to undo: same object, the caller closes the inspector');
});

test('step: L toggles the legend; unknown actions are no-ops', () => {
  assert.equal(step(defaults(), 'legend').legend, false);
  const s = defaults();
  assert.equal(step(s, 'nope'), s);
  assert.equal(step(s, null), s);
});

test('gripKey: separator step sizes, clamped to [low, cap]; Enter resets', () => {
  const g = (key, o) => gripKey({ key, shiftKey: false, ...o }, 400, 900, 180, 804);
  assert.equal(g('ArrowUp'), 424);
  assert.equal(g('ArrowDown'), 376);
  assert.equal(g('ArrowUp', { shiftKey: true }), 472);
  assert.equal(g('ArrowDown', { shiftKey: true }), 328);
  assert.equal(g('PageUp'), 490);
  assert.equal(g('PageDown'), 310);
  assert.equal(g('Home'), 180);
  assert.equal(g('End'), 804);
  assert.equal(g('Enter'), 'reset');
  assert.equal(g('x'), null);
  assert.equal(gripKey({ key: 'ArrowUp' }, 800, 900, 180, 804), 804);
  assert.equal(gripKey({ key: 'PageDown' }, 200, 900, 180, 804), 180);
});

test('regression: prototype key names are not actions', () => {
  for (const k of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(keyAction(ev(k)), null, k);
    assert.equal(gripKey({ key: k }, 400, 900, 180, 804), null, k);
  }
});

test('LP6: role focus and log/activity collapse round-trip in the existing UI key only', () => {
  const st = mem();
  const s = { ...defaults(), role: 'review', logCollapsed: true, activityCollapsed: true, secret: 'discard' };
  save(st, s);
  const restored = load(st, DESK);
  assert.equal(restored.role, 'review');
  assert.equal(restored.logCollapsed, true);
  assert.equal(restored.activityCollapsed, true);
  assert.deepEqual([...st.m.keys()], [KEY]);
  assert.equal(JSON.parse(st.m.get(KEY)).secret, undefined);
  for (const role of ['plan', 'build', 'review', 'merge', 'approval']) {
    save(st, { ...s, role });
    assert.equal(load(st, DESK).role, role);
  }
  assert.equal(defaults().role, null);
  assert.equal(defaults().logCollapsed, false);
  assert.equal(defaults().activityCollapsed, false);
});

test('LP6: malformed role/collapse values default safely without resetting existing choices', () => {
  for (const role of ['__proto__', 'bogus', {}, true]) {
    const s = load(mem(JSON.stringify({ role, logCollapsed: 'yes', activityCollapsed: 1, legend: false })), DESK);
    assert.equal(s.role, null);
    assert.equal(s.logCollapsed, false);
    assert.equal(s.activityCollapsed, false);
    assert.equal(s.legend, false);
  }
});
