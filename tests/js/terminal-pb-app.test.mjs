// PB-web, the page (docs/briefs/pb-owner-pass.md items 8 and 10, lead rulings Q2 to Q4): the pass is
// deleted on lock, sign-out and key_reset; owner_unverified says the device is not approved; the
// Devices panel marks devices that are not approved and Approves them. Every value here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TerminalApp } from '../../terminal/web/app.mjs';
import { friendlyError } from '../../terminal/web/api.mjs';

const NOT_APPROVED = "This device isn't approved for your machines yet. Approve it from another device: Devices → Approve.";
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
function page({ me = { stepUpFresh: true }, devices, endorseErrors = [], inApp = false } = {}) {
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
  return { app, nodes, api, calls, connections, store };
}
const drops = p => p.calls.filter(c => c[0] === 'dropPass').length;

test('locking, signing out, a key_reset, not_paired and a switched-off terminal delete the pass', async () => {
  for (const code of ['stepup_required', 'unauthorized', 'key_reset', 'not_paired', 'killed']) {
    const p = page(); await p.app.start();
    assert.equal(drops(p), 0, code);
    p.app.handleError({ code });
    assert.equal(drops(p), 1, code);
  }
  // A page that finds its session locked deletes the pass before the unlock that mints a new one.
  const locked = page({ me: { stepUpFresh: false } }); await locked.app.start();
  assert.equal(locked.app.mode, 'unlock');
  assert.equal(drops(locked), 1);
  // Revoking this device signs it out.
  const self = page(); await self.app.start();
  await self.app.revoke({ id: 'device-a', label: 'This one', self: true });
  assert.equal(drops(self), 1);
});

test('other errors keep the pass, owner_unverified included', async () => {
  for (const code of ['owner_unverified', 'unavailable', 'not_found', 'forbidden']) {
    const p = page(); await p.app.start();
    p.app.handleError({ code });
    assert.equal(drops(p), 0, code);
    assert.equal(p.app.mode, 'ready', code);
  }
});

test('owner_unverified on a machine says the device is not approved and leaves the page unlocked', async () => {
  assert.equal(friendlyError({ code: 'owner_unverified' }), NOT_APPROVED);
  const p = page(); await p.app.start();
  await p.app.open('beta/lab-term-1', { id: 'fake-shell-id-0001' });
  p.app.$('message').textContent = '';
  p.connections[0].options.onError({ code: 'owner_unverified' });
  assert.equal(p.nodes.message.textContent, NOT_APPROVED);
  assert.equal(p.nodes.message.hidden, false);
  assert.equal(p.app.mode, 'ready');
  assert.equal(p.nodes['connection-state'].textContent, NOT_APPROVED, 'not "Shell ended"');
  // An End refused the same way says the same.
  p.api.endError = 'owner_unverified';
  await p.app.run(() => p.app.endShell('beta/lab-term-1'));
  assert.equal(p.nodes.message.textContent, NOT_APPROVED);
  assert.equal(p.app.mode, 'ready');
});

test('the Devices panel marks other devices that are not approved, with Approve', async () => {
  const p = page({ inApp: true }); await p.app.start(); await p.app.devices();
  const body = p.nodes['panel-body'];
  const rows = body.children.filter(c => c.className === 'list-row');
  const rowOf = label => rows.find(r => texts(r).some(t => t.startsWith(label)));
  assert.ok(texts(rowOf('Phone')).includes('Not approved for machines'));
  assert.equal(buttons(rowOf('Phone'), 'Approve').length, 1);
  for (const label of ['This one', 'Laptop', 'Older']) {
    assert.equal(texts(rowOf(label)).includes('Not approved for machines'), false, label);
    assert.equal(buttons(rowOf(label), 'Approve').length, 0, label);
  }
});

test('Approve endorses the first owner key of that device with its label (PBc), then shows the list again', async () => {
  const p = page({ inApp: true }); await p.app.start(); await p.app.devices();
  const before = p.calls.filter(c => c[0] === 'devices').length;
  await buttons(p.nodes['panel-body'], 'Approve')[0].click();
  assert.deepEqual(p.calls.filter(c => c[0] === 'endorse'), [['endorse', 'device-b', KEY_B, 'Phone']]);
  assert.equal(p.calls.filter(c => c[0] === 'devices').length, before + 1);
  assert.equal(p.calls.some(c => c[0] === 'unlock'), false, 'one Touch ID: no unlock when the session is fresh');
  assert.equal(p.nodes.message.hidden, true);
});

test('Approve unlocks in place when the hub asks for a fresh step-up, then endorses', async () => {
  const p = page({ endorseErrors: ['stepup_required'], inApp: true }); await p.app.start();
  await p.app.open('beta/lab-term-1', { id: 'fake-shell-id-0001' });
  await p.app.devices();
  await buttons(p.nodes['panel-body'], 'Approve')[0].click();
  assert.deepEqual(p.calls.filter(c => ['endorse', 'unlock'].includes(c[0])).map(c => c[0]), ['endorse', 'unlock', 'endorse']);
  assert.equal(p.app.mode, 'ready', 'the open terminals stay attached');
  assert.equal(p.connections[0].stopped, undefined);
  assert.equal(drops(p), 0);
});

test('a refused Approve shows its error; a device with no owner key offers no Approve', async () => {
  const p = page({ endorseErrors: ['forbidden'], inApp: true }); await p.app.start(); await p.app.devices();
  await buttons(p.nodes['panel-body'], 'Approve')[0].click();
  assert.equal(p.nodes.message.textContent, friendlyError({ code: 'forbidden' }));
  const q = page({ devices: [{ id: 'device-a', label: 'This one', self: true, endorsed: true, ownerKeys: [KEY_SELF] },
    { id: 'device-b', label: 'Phone', self: false, endorsed: false, ownerKeys: [] }], inApp: true });
  await q.app.start(); await q.app.devices();
  assert.ok(texts(q.nodes['panel-body']).includes('Not approved for machines'));
  assert.equal(buttons(q.nodes['panel-body'], 'Approve').length, 0);
});
