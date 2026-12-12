import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { dom, fire } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { mount } from '../../skill/assets/ops/js/machines-view.js';
import { headerHTML } from '../../skill/assets/ops/js/header.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const names = ['overview', 'network', 'accounts', 'deploy'];
function page(hash = '') {
  const p = dom(), calls = [], assigned = [], win = p.doc.defaultView;
  let fragment = hash;
  Object.assign(win, {
    location: { pathname: '/view/machines', search: '?k=fixture%2Bkey&extra=kept',
      get hash() { return fragment; },
      set hash(value) { fragment = value; fire(p.doc, 'hashchange'); },
      assign(url) { assigned.push(url); } },
    history: { state: { kept: true }, replaceState(state, title, url) {
      calls.push({ state, title, url }); fragment = url.slice(url.indexOf('#'));
    } },
  });
  return { ...p, win, calls, assigned };
}
function context(extra = {}) {
  return { view: 'machines', now: () => NOW, reducedMotion: () => true,
    fetchJSON: async () => ({}), getState: () => fixture(), subscribe: () => () => {}, ...extra };
}
const panel = (p, view) => p.el.querySelector(`[data-machines-panel="${view}"]`);
function active(p, view) {
  for (const name of names) {
    assert.ok(panel(p, name), name + ' panel exists');
    assert.equal(panel(p, name).hidden, name !== view, name + ' visibility');
    assert.equal(p.el.querySelector(`[data-machines-view="${name}"]`).getAttribute('aria-pressed'), String(name === view));
  }
}

test('MA1 Machines switch replaces only the hash and keeps its nodes through renders', async () => {
  const p = page(), h = mount(p.el, context({ importer: async () => ({ mountAccountsPanel: () => ({}) }) }));
  try {
    assert.deepEqual(p.el.querySelectorAll('[data-machines-view]').map(n => n.textContent), ['Overview', 'Network', 'Accounts', 'Deploy']);
    const buttons = p.el.querySelectorAll('[data-machines-view]');
    h.render(fixture()); active(p, 'overview');
    for (const view of ['accounts', 'network', 'deploy', 'overview']) {
      fire(p.el.querySelector(`[data-machines-view="${view}"]`), 'click');
      await flush(); active(p, view); h.render(fixture());
      assert.deepEqual(p.calls.at(-1), { state: { kept: true }, title: '', url: '/view/machines?k=fixture%2Bkey&extra=kept#' + view });
      assert.deepEqual(p.el.querySelectorAll('[data-machines-view]'), buttons);
    }
    assert.deepEqual(p.assigned, []);
  } finally { h.destroy(); }
});

test('MA1 #accounts mounts through the slot with region ctx; hashchange destroys and remounts', async () => {
  const p = page('#accounts'), sheets = [], handles = [], received = [], ctx = context({
    addSheet: name => sheets.push(name),
    importer: async () => ({ mountAccountsPanel(el, sub) {
      received.push({ el, sub }); el.innerHTML = '<section class="acc-panel">Accounts</section>';
      const handle = { updates: 0, destroyed: 0, update() { this.updates++; }, destroy() { this.destroyed++; el.innerHTML = ''; } };
      handles.push(handle); return handle;
    } }),
  });
  const h = mount(p.el, ctx);
  try {
    await flush(); active(p, 'accounts');
    assert.deepEqual(sheets, ['accounts']); assert.equal(received[0].el, panel(p, 'accounts'));
    for (const key of ['fetchJSON', 'getState', 'subscribe']) assert.equal(received[0].sub[key], ctx[key]);
    h.render(fixture()); assert.equal(handles[0].updates, 1);
    p.win.location.hash = '#accounts'; assert.equal(handles.length, 1);
    p.win.location.hash = '#network'; active(p, 'network'); assert.equal(handles[0].destroyed, 1);
    p.win.location.hash = '#accounts'; await flush(); active(p, 'accounts'); assert.equal(handles.length, 2);
    p.win.location.hash = '#unknown'; active(p, 'overview'); assert.equal(handles[1].destroyed, 1);
    p.win.location.hash = '#telemetry'; active(p, 'overview'); assert.equal(p.win.location.hash, '#overview');
  } finally { h.destroy(); }
  assert.equal(p.doc.handlers.hashchange.size, 0);
});

test('MA1 leaving Accounts before its import resolves never mounts a late panel', async () => {
  const p = page('#accounts'); let resolve, mounted = 0;
  const h = mount(p.el, context({ importer: () => new Promise(done => { resolve = done; }) }));
  try {
    assert.equal(typeof resolve, 'function', 'Accounts begins the slot import');
    p.win.location.hash = '#overview';
    resolve({ mountAccountsPanel() { mounted++; } }); await flush();
    assert.equal(mounted, 0); active(p, 'overview');
  } finally { h.destroy(); }
});

test('MA1 header Accounts link enters Machines Accounts and retains only the key', () => {
  const p = page();
  for (const [search, expected] of [['?k=fixture%2Bkey&extra=discard', '/view/machines?k=fixture%2Bkey#accounts'], ['', '/view/machines#accounts']]) {
    p.el.innerHTML = headerHTML(fixture(), NOW, { search });
    assert.equal(p.el.querySelectorAll('.lk a').find(a => a.textContent === 'accounts').getAttribute('href'), expected);
  }
});

// Execute the shipped shared-ctx block, as the scroll-anchor harness does. No generated status.js or network.
const source = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
function openContext(p, view) {
  const sandbox = { doc: p.doc, location: p.win.location, history: p.win.history, plan: { view }, search: p.win.location.search,
    Event: class { constructor(type) { this.type = type; } }, dispatchEvent: e => fire(p.doc, e.type),
    esc: v => v, hex: v => v, setUi() {}, select() {}, selected() {}, openInspector() {},
    fetchJSON() {}, addSheet() {}, keepPlace() {}, subscribe() {}, state: fixture(),
    withKey(path, search) { const u = new URL(path, 'https://fixture.invalid'); const key = new URLSearchParams(search).get('k');
      if (key) u.searchParams.set('k', key); return u.pathname + u.search + u.hash; }, ui: {} };
  return vm.runInNewContext(source.slice(source.indexOf('const shared = {'), source.indexOf('// ---------- the page frame')) + '\nshared', sandbox);
}
test('MA1 chip fallback targets Machines Accounts with key; standalone Accounts stays put', () => {
  for (const view of ['ops', 'network', 'graph']) {
    const p = page(); openContext(p, view).openPanel();
    assert.deepEqual(p.assigned, ['/view/machines?k=fixture%2Bkey#accounts']);
  }
  const p = page(); openContext(p, 'accounts').openPanel(); assert.deepEqual(p.assigned, []);
});
test('MA1 chip scrolls an existing panel; on Machines it changes views without assigning a URL', async () => {
  const p = page(), ctx = openContext(p, 'machines'); let scroll = 0;
  const existing = p.doc.createElement('section'); existing.setAttribute('data-acct-panel', '');
  existing.scrollIntoView = opts => { assert.equal(opts.block, 'nearest'); scroll++; }; p.doc.body.append(existing);
  ctx.openPanel(); assert.equal(scroll, 1); assert.deepEqual(p.assigned, []); existing.remove();
  const h = mount(p.el, context({ importer: async () => ({ mountAccountsPanel: () => ({}) }) }));
  try {
    ctx.openPanel(); await flush(); active(p, 'accounts');
    assert.equal(p.win.location.hash, '#accounts'); assert.deepEqual(p.assigned, []);
  } finally { h.destroy(); }
});

test('MA1 the active Accounts wrapper is the chip scroll target and leaving clears the inactive panel', async () => {
  const p = page('#accounts'); let scrolled = 0, destroyed = 0;
  const h = mount(p.el, context({ importer: async () => ({ mountAccountsPanel(el) {
    el.innerHTML = '<section class="acc-panel">Accounts</section>';
    return { destroy() { destroyed++; } };
  } }) }));
  try {
    await flush();
    const target = panel(p, 'accounts'); target.scrollIntoView = () => scrolled++;
    assert.ok(p.doc.querySelector('[data-acct-panel]') === target, 'the active wrapper exposes the chip scroll marker');
    openContext(p, 'machines').openPanel(); assert.equal(scrolled, 1); assert.equal(p.calls.length, 0);
    p.win.location.hash = '#overview'; assert.equal(destroyed, 1);
    assert.equal(p.doc.querySelector('[data-acct-panel]'), null);
    assert.equal(target.innerHTML, '', 'no stale panel while a later import loads');
    openContext(p, 'machines').openPanel(); await flush(); active(p, 'accounts');
    assert.deepEqual(p.assigned, []);
  } finally { h.destroy(); }
});
