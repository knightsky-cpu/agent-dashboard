// FX-q (PB-F11, second half; LOA-N3 note): Approve reads the step-up freshness from /api/me first, so a
// stale step-up unlocks once and endorses once (not endorse, unlock, endorse); the stepup_required retry
// stays as the fallback for a step-up that expires between the check and the endorse. Values are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TerminalApp } from '../../terminal/web/app.mjs';
import { friendlyError } from '../../terminal/web/api.mjs';

class Element {
  children = []; hidden = false; textContent = ''; value = ''; disabled = false; attributes = {};
  classes = new Set();
  classList = { add: (...n) => n.forEach(x => this.classes.add(x)), remove: (...n) => n.forEach(x => this.classes.delete(x)),
    toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name) };
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  remove() { this.removed = true; }
  focus() {}
  addEventListener(name, fn) { this['on' + name] = fn; }
  click() { return this.onclick?.({ preventDefault() {}, stopPropagation() {} }); }
}
const ids = ['app', 'terminal-screen', 'signin-screen', 'signin-form', 'enroll-fields', 'code', 'label', 'code-label', 'kind-pair',
  'kind-setup', 'kind-setup-option', 'signin-pair', 'font-button', 'signin-title', 'signin-submit', 'tabs', 'current-tab', 'add-shell',
  'devices-button', 'terminal-stack', 'latest', 'keybar', 'key-cells', 'symbol-toggle', 'message', 'panel', 'panel-title', 'panel-body',
  'panel-close', 'empty', 'connection-state'];
const all = element => [element, ...element.children.flatMap(all)];
const texts = element => all(element).map(e => e.textContent);
const buttons = (element, text) => all(element).filter(e => e.tagName === 'button' && e.textContent === text);

const KEY_B = { kind: 'passkey', credentialId: 'Yi1rZXk', publicKey: 'BAFAKE' };
const KEY_SELF = { kind: 'passkey', credentialId: 'c2VsZg', publicKey: 'BASELF' };
// PBc: only the Lab Ops app approves, so the Approve tests run as the app (inApp).
function page({ me = { stepUpFresh: true }, devices, endorseErrors = [], inApp = true } = {}) {
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const calls = [], connections = [];
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }), styleSheets: [] };
  const window = { innerHeight: 600, location: { host: 'terminal.example', origin: 'https://terminal.example' }, history: { replaceState() {} },
    addEventListener() {}, setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} };
  const store = {};
  const storage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
  const list = devices ?? [{ id: 'device-a', label: 'This one', self: true, endorsed: false, ownerKeys: [KEY_SELF] },
    { id: 'device-b', label: 'Phone', self: false, endorsed: false, ownerKeys: [KEY_B, { kind: 'devicekey', publicKey: 'BAOTHER' }] },
    { id: 'device-c', label: 'Laptop', self: false, endorsed: true, ownerKeys: [KEY_B] },
    { id: 'device-d', label: 'Older', self: false, ownerKeys: [KEY_B] }];
  const api = { platform: 'Browser', inApp,
    async me() { calls.push(['me']); if (me.error) throw { code: me.error }; return { stepUpFresh: me.stepUpFresh, machine: 'alpha' }; },
    async shells(machine) { return { machine: machine ?? 'alpha', max: 8, shells: [] }; },
    async machines() { return { machines: [] }; },
    async endShell(name, machine) { calls.push(['end', name, machine]); if (this.endError) throw { code: this.endError }; },
    async unlock() { calls.push(['unlock']); },
    async signIn() { calls.push(['signIn']); },
    async devices() { calls.push(['devices']); return { devices: list }; },
    async revoke(target) { calls.push(['revoke', target]); },
    async endorse(target, key, own) {
      calls.push(['endorse', target, key, own]);
      const error = endorseErrors.shift(); if (error) throw { code: error };
    },
    async dropPass() { calls.push(['dropPass']); },
  };
  const app = new TerminalApp({ document, window, api, storage, confirm: () => true,
    createPane: () => ({ keys: {}, setActive() {}, dispose() {}, output() {} }),
    makeConnection(options) { const c = { options, start() {}, stop() { this.stopped = true; } }; connections.push(c); return c; } });
  return { app, nodes, api, calls, connections, store, me };
}

const KIND = { kind: 'passkey', credentialId: 'Yi1rZXk', publicKey: 'BAFAKE' };
const PHONE = { id: 'device-b', label: 'Phone', self: false, endorsed: false, ownerKeys: [KIND] };
const steps = p => p.calls.filter(c => ['me', 'unlock', 'endorse'].includes(c[0])).map(c => c[0]);
// A stale step-up at start would open the unlock screen, so the page starts fresh and goes stale after.
async function stalePage(opts) {
  const p = page({ ...opts, me: { stepUpFresh: true } }); await p.app.start(); p.calls.length = 0;
  p.me.stepUpFresh = false;
  return p;
}
async function approving(opts) {
  const p = page(opts); await p.app.start(); p.calls.length = 0;
  await p.app.approve(PHONE);
  return p;
}

test('a stale step-up unlocks first, then endorses exactly once', async () => {
  const p = await stalePage({ inApp: true });
  await p.app.approve(PHONE);
  assert.deepEqual(steps(p), ['me', 'unlock', 'endorse']);
});

test('a fresh step-up endorses directly, with no unlock', async () => {
  const p = await approving({ me: { stepUpFresh: true }, inApp: true });
  assert.deepEqual(steps(p), ['me', 'endorse']);
});

test('the step-up expiring between the check and the endorse still unlocks and retries once', async () => {
  const p = await approving({ me: { stepUpFresh: true }, endorseErrors: ['stepup_required'], inApp: true });
  assert.deepEqual(steps(p), ['me', 'endorse', 'unlock', 'endorse']);
});

test('a failing /api/me falls back to endorse, then the retry', async () => {
  const p = page({ me: { stepUpFresh: true }, endorseErrors: ['stepup_required'], inApp: true }); await p.app.start(); p.calls.length = 0;
  p.api.me = async function () { p.calls.push(['me']); throw { code: 'unavailable' }; };
  await p.app.approve(PHONE);
  assert.deepEqual(steps(p), ['me', 'endorse', 'unlock', 'endorse']);
});

test('a panel closed during the freshness check asks for no Touch ID', async () => {
  const p = await stalePage({ inApp: true });
  const me = p.api.me; p.api.me = async function () { p.app.panelGen++; return me.call(this); };
  await p.app.approve(PHONE);
  assert.deepEqual(steps(p), ['me']);
});

test('a sign-out or re-sign-in (epoch) during the freshness check asks for no Touch ID', async () => {
  const p = await stalePage({ inApp: true });
  const me = p.api.me; p.api.me = async function () { p.app.epoch++; return me.call(this); };
  await p.app.approve(PHONE);
  assert.deepEqual(steps(p), ['me']);
});

test('leaving the ready mode during the freshness check asks for no Touch ID', async () => {
  const p = await stalePage({ inApp: true });
  const me = p.api.me; p.api.me = async function () { p.app.mode = 'unlock'; return me.call(this); };
  await p.app.approve(PHONE);
  assert.deepEqual(steps(p), ['me']);
});

test('a sign-out (epoch) during the first unlock asks for no endorse', async () => {
  const p = await stalePage({ inApp: true });
  p.api.unlock = async function () { p.calls.push(['unlock']); p.app.epoch++; };
  await p.app.approve(PHONE);
  assert.deepEqual(steps(p), ['me', 'unlock']);
});

test('leaving the ready mode during the first unlock asks for no endorse', async () => {
  const p = await stalePage({ inApp: true });
  p.api.unlock = async function () { p.calls.push(['unlock']); p.app.mode = 'unlock'; };
  await p.app.approve(PHONE);
  assert.deepEqual(steps(p), ['me', 'unlock']);
});

test('a panel closed during the first unlock asks for no endorse', async () => {
  const p = await stalePage({ inApp: true });
  p.api.unlock = async function () { p.calls.push(['unlock']); p.app.panelGen++; };
  await p.app.approve(PHONE);
  assert.deepEqual(steps(p), ['me', 'unlock']);
});

test('key_reset says to revoke the old row in Devices', () => {
  assert.equal(friendlyError({ code: 'key_reset' }),
    "This phone's Touch ID key was reset. Pair it again with a code from another device, then revoke its old row in Devices.");
});
