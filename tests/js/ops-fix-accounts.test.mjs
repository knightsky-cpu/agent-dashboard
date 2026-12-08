import test from 'node:test';
import assert from 'node:assert/strict';
import { dom, fire } from './ops-fix-dom.mjs';
import { mountAccountsChip, mountAccountsPanel } from '../../skill/assets/ops/js/accounts-panel.js';
const flush = () => new Promise(r => setImmediate(r));
function context() {
  const intervals = new Map(), timeouts = new Map(), subs = new Set(), requests = [];
  let id = 0, reading = 12, opened = 0;
  const ctx = {
    model: { cards: b => b ? [{ name: 'Claude', meters: [{ label: 'Weekly', percent: b.reading }] }] : [],
      chip: cards => cards.length ? `Usage ${cards[0].meters[0].percent}%` : 'Accounts', contexts: () => [] },
    fetchJSON: async path => { requests.push(path); return { reading }; },
    getState: () => ({}), subscribe: f => { subs.add(f); return () => subs.delete(f); },
    openPanel: () => opened++, now: () => 1000,
    setInterval: f => { intervals.set(++id, f); return id; }, clearInterval: id => intervals.delete(id),
    setTimeout: f => { timeouts.set(++id, f); return id; }, clearTimeout: id => timeouts.delete(id),
  };
  return { ctx, intervals, timeouts, requests, subs, get opened() { return opened; },
    reading: n => { reading = n; }, dispatch: () => subs.forEach(f => f()) };
}
for (const kind of ['chip', 'panel']) test(`page-1: ${kind} keeps focused pressed action through feed and reading changes`, async () => {
  const { el, doc } = dom(), h = context();
  const handle = (kind === 'chip' ? mountAccountsChip : mountAccountsPanel)(el, h.ctx);
  try {
    await flush();
    const action = kind === 'chip' ? 'open' : 'refresh';
    const button = el.querySelector(`[data-act="${action}"]`); button.focus();
    fire(button, 'pointerdown', { pointerId: 1, button: 0 });
    h.dispatch(); for (let n = 0; n < 60; n++) handle.update();
    h.reading(34); [...h.intervals.values()][0](); await flush();
    assert.ok(el.querySelector(`[data-act="${action}"]`) === button, 'pressed action survives content updates');
    assert.ok(doc.activeElement === button, 'focus stays on action');
    fire(button, 'pointerup', { pointerId: 1, button: 0 }); fire(button, 'click', { detail: 1 });
    await flush();
    if (kind === 'chip') assert.equal(h.opened, 1);
    else assert.equal(h.requests.at(-1), '/accounts.json?refresh=1');
  } finally { handle.destroy(); }
});
for (const panelFirst of [false, true]) test(`page-6: chip and panel share load, polling, refresh and cleanup (panelFirst=${panelFirst})`, async () => {
  const { el, doc } = dom(), h = context();
  const other = doc.createElement('div'); doc.body.append(other);
  let chip, panel;
  if (panelFirst) { panel = mountAccountsPanel(el, h.ctx); chip = mountAccountsChip(other, { ...h.ctx }); }
  else { chip = mountAccountsChip(other, h.ctx); panel = mountAccountsPanel(el, { ...h.ctx }); }
  try {
    await flush();
    assert.deepEqual(h.requests, ['/accounts.json'], 'one initial fetch');
    assert.equal(h.intervals.size, 1, 'one shared poll');
    h.reading(34); fire(el.querySelector('[data-act="refresh"]'), 'click'); await flush();
    assert.deepEqual(h.requests, ['/accounts.json', '/accounts.json?refresh=1']);
    assert.match(other.textContent, /34%/); assert.match(el.textContent, /34%/);
    chip.destroy(); assert.equal(h.intervals.size, 1, 'panel retains polling');
    h.reading(56); [...h.intervals.values()][0](); await flush(); assert.match(el.textContent, /56%/);
  } finally { chip.destroy(); panel.destroy(); }
  assert.equal(h.intervals.size, 0); assert.equal(h.timeouts.size, 0); assert.equal(h.subs.size, 0);
});
test('page-6: shared requests ignore late stale results and last-subscriber destruction', async () => {
  const { el, doc } = dom(), h = context(), pending = [];
  h.ctx.fetchJSON = path => new Promise((resolve, reject) => pending.push({ path, resolve, reject }));
  const other = doc.createElement('div'); doc.body.append(other);
  const chip = mountAccountsChip(other, h.ctx), panel = mountAccountsPanel(el, { ...h.ctx });
  try {
    await flush(); fire(el.querySelector('[data-act="refresh"]'), 'click'); await flush();
    assert.deepEqual(pending.map(p => p.path), ['/accounts.json', '/accounts.json?refresh=1']);
    pending[1].resolve({ reading: 78 }); await flush(); pending[0].resolve({ reading: 12 }); await flush();
    assert.match(el.textContent, /78%/); assert.match(other.textContent, /78%/);
    [...h.intervals.values()][0](); await flush(); chip.destroy(); panel.destroy();
    const before = el.textContent; pending[2].resolve({ reading: 90 }); await flush(); assert.equal(el.textContent, before);
  } finally { chip.destroy(); panel.destroy(); }
});

for (const [label, value] of [['missing', undefined], ['null', null], ['number', 0], ['boolean', false],
  ['string', 'unavailable'], ['object', {}], ['array', []]]) {
  for (const kind of ['chip', 'panel']) test(`FP1-3: ${kind} degrades and cleans up with ${label} fetchJSON`, async () => {
    const { el } = dom(), h = context();
    if (label === 'missing') delete h.ctx.fetchJSON;
    else h.ctx.fetchJSON = value;
    let handle;
    try {
      assert.doesNotThrow(() => { handle = (kind === 'chip' ? mountAccountsChip : mountAccountsPanel)(el, h.ctx); });
      await flush();
      const expected = kind === 'panel' ? /Account readings unavailable right now/ : /Accounts/;
      assert.match(el.textContent, expected);
      [...h.intervals.values()][0](); await flush();
      if (kind === 'panel') { fire(el.querySelector('[data-act="refresh"]'), 'click'); await flush(); }
      assert.match(el.textContent, expected);
    } finally { handle?.destroy(); }
    assert.equal(h.intervals.size, 0); assert.equal(h.timeouts.size, 0); assert.equal(h.subs.size, 0);
  });
}

for (const kind of ['chip', 'panel']) test(`FP1-4: ${kind} skips DOM patch work for identical frame, feed and poll output`, async () => {
  const { el, doc } = dom(), h = context();
  const handle = (kind === 'chip' ? mountAccountsChip : mountAccountsPanel)(el, h.ctx);
  try {
    await flush();
    let created = 0;
    const create = doc.createElement;
    doc.createElement = tag => { created++; return create(tag); };
    h.dispatch();
    for (let frame = 0; frame < 60; frame++) handle.update();
    [...h.intervals.values()][0](); await flush();
    assert.equal(created, 0, 'identical output must not parse a detached patch tree');
    h.reading(34); [...h.intervals.values()][0](); await flush();
    assert.ok(created > 0, 'changed output is still patched');
    assert.match(el.textContent, /34%/);
  } finally { handle.destroy(); }
});
