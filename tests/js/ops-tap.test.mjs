import test from 'node:test';
import assert from 'node:assert/strict';
const tap = await import('../../skill/assets/ops/js/tap.js').catch(e => {
  if (e.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw e;
});
function setup() {
  let at = 0;
  const node = parent => ({ parentNode: parent, handlers: {}, contains(other) {
    for (let n = other; n; n = n.parentNode) if (n === this) return true;
    return false;
  }, addEventListener(k, fn) { (this.handlers[k] ||= new Set()).add(fn); },
  removeEventListener(k, fn) { this.handlers[k]?.delete(fn); } });
  const doc = node(null), win = node(null); doc.defaultView = win; win.performance = { now: () => at };
  const outer = node(doc), root = node(outer), card = node(root), other = node(root), child = node(card), unrelated = node(doc);
  for (const n of [outer, root, card, other, child]) n.ownerDocument = doc;
  assert.equal(typeof tap.bindTapGuard, 'function', 'shared tap guard exists');
  const guard = tap.bindTapGuard(root, e => card.contains(e.target) ? card : e.target === other ? other : null);
  const fire = (type, extra = {}, target = card) => {
    const e = { type, target, pointerId: 1, button: 0, isPrimary: true, clientX: 30, clientY: 40, ...extra };
    for (const fn of doc.handlers[type] || []) fn(e);
    return e;
  };
  const click = (target = card, detail = 1) => guard.accept(fire('click', { detail }, target), target);
  return { doc, outer, root, card, other, child, unrelated, guard, fire, click, tick: ms => { at += ms; } };
}
for (const [name, mutate, expected] of [
  ['real tap', () => {}, true], ['9px', x => x.fire('pointermove', { clientX: 39 }), true],
  ['10px', x => x.fire('pointermove', { clientX: 40 }), false],
  ['excursion back', x => { x.fire('pointermove', { clientX: 41 }); x.fire('pointermove'); }, false],
  ['699ms', x => x.tick(699), true], ['700ms', x => x.tick(700), false],
  ['page scroll', x => x.fire('scroll', {}, x.doc), false],
  ['ancestor scroll', x => x.fire('scroll', {}, x.outer), false],
  ['unrelated scroll', x => x.fire('scroll', {}, x.unrelated), true],
  ['cancel', x => x.fire('pointercancel'), false],
  ['second pointer', x => { x.fire('pointerdown', { pointerId: 2 }, x.other); x.fire('pointerup', { pointerId: 2 }, x.other); }, false],
]) test(`PW1 guard: ${name}`, () => {
  const x = setup(); x.fire('pointerdown'); mutate(x); x.fire('pointerup');
  assert.equal(x.click(), expected); assert.equal(x.click(), false, 'one release authorises one click'); x.guard.destroy();
});
for (const extra of [{ button: 2 }, { isPrimary: false }]) test('PW1 guard: secondary pointer rejected ' + JSON.stringify(extra), () => {
  const x = setup(); x.fire('pointerdown', extra); x.fire('pointerup', extra); assert.equal(x.click(), false); x.guard.destroy();
});
for (const delay of [0, 299, 300]) test(`PW1 guard: scroll-end cooldown ${delay}ms`, () => {
  const x = setup(); x.fire('scroll', {}, x.outer); x.tick(500); x.fire('scrollend', {}, x.outer); x.tick(delay);
  x.fire('pointerdown'); x.fire('pointerup'); assert.equal(x.click(), delay >= 300); x.guard.destroy();
});
test('PW1 guard: cooldown at press start cannot expire during a held press', () => {
  const x = setup(); x.fire('scroll', {}, x.doc); x.tick(250); x.fire('pointerdown'); x.tick(100); x.fire('pointerup');
  assert.equal(x.click(), false); assert.equal(x.click(x.card, 0), true); x.guard.destroy();
});
test('PW1 guard: scrolling during a held press remains disqualifying after cooldown', () => {
  const x = setup(); x.fire('pointerdown'); x.fire('scroll', {}, x.outer); x.tick(400); x.fire('pointerup');
  assert.equal(x.click(), false); x.guard.destroy();
});
test('PW1 guard: same card allows child targets but another card or release excursion does not', () => {
  const x = setup(); x.fire('pointerdown', {}, x.child); x.fire('pointerup'); assert.equal(x.click(), true);
  x.fire('pointerdown'); x.fire('pointerup', {}, x.other); assert.equal(x.click(x.other), false);
  x.fire('pointerdown'); x.fire('pointerup', {}, x.other); assert.equal(x.click(), false, 'release on another card cannot authorise the pressed card');
  x.fire('pointerdown'); x.fire('pointerup', { clientX: 40 }); assert.equal(x.click(), false); x.guard.destroy();
});
test('PW1 guard: bare mouse click rejected; keyboard survives scrolling; destroy removes listeners', () => {
  const x = setup(); assert.equal(x.click(), false); x.fire('scroll', {}, x.doc); assert.equal(x.click(x.card, 0), true);
  x.guard.destroy(); assert.ok(Object.values(x.doc.handlers).every(set => set.size === 0));
});
