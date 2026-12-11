// TH1-7, the page: ending a shell names its id as well as its name, so a stale picker cannot end a newer
// shell that reuses the name. Every value here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TerminalApp } from '../../terminal/web/app.mjs';
import { Api as PageApi } from '../../terminal/web/api.mjs';

const bytes = (...values) => Uint8Array.from(values);
const stubOwner = () => ({ origin: 'https://terminal.example',
  async begin(nonce) { return { pass: `fake-pass-${nonce}`, challenge: bytes(9, 9), challenge64: 'CQk' }; },
  async commit() {}, async clear() {},
  async signTab(purpose) { return { nonce: 'fake-nonce', ts: 1, signature: `fake-${purpose}` }; } });
function apiFixture(replies) {
  const calls = [];
  const api = new PageApi(async (path, options) => {
    calls.push({ path, body: options.body === undefined ? undefined : JSON.parse(options.body) });
    const reply = replies.shift();
    return { ok: true, status: reply.status ?? 200, json: async () => reply.body };
  }, {}, 'Browser', undefined, stubOwner());
  return { api, calls };
}

test('th1e: endShell posts the id with the name, on the hub and on another machine, and only when set', async () => {
  const { api, calls } = apiFixture([{ status: 204 }, { status: 204 }, { status: 204 }]);
  await api.endShell('lab-term-1', undefined, 'fake-shell-id-0001');
  await api.endShell('lab-term-2', 'beta', 'fake-shell-id-0002');
  await api.endShell('lab-term-3', 'beta');
  assert.deepEqual(calls, [
    { path: '/api/shells/end', body: { name: 'lab-term-1', id: 'fake-shell-id-0001' } },
    { path: '/api/shells/end', body: { machine: 'beta', name: 'lab-term-2', id: 'fake-shell-id-0002', tab: { nonce: 'fake-nonce', ts: 1, signature: 'fake-end' } } },
    { path: '/api/shells/end', body: { machine: 'beta', name: 'lab-term-3', tab: { nonce: 'fake-nonce', ts: 1, signature: 'fake-end' } } },
  ]);
});

// A small page: one machine, alpha, listing one shell with an id.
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
const buttons = (element, text) => all(element).filter(e => e.tagName === 'button' && e.textContent === text);
function page() {
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const calls = [], store = {};
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }), styleSheets: [] };
  const window = { innerHeight: 600, location: { host: 'terminal.example', origin: 'https://terminal.example' }, history: { replaceState() {} },
    addEventListener() {}, setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} };
  const storage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
  const api = { platform: 'Browser', inApp: false, endError: null,
    async me() { return { stepUpFresh: true, machine: 'alpha' }; },
    async machines() { calls.push(['machines']); return { machines: [{ name: 'alpha', online: true, local: true }] }; },
    async shells() { calls.push(['shells']); return { machine: 'alpha', max: 8, shells: [{ name: 'lab-term-1', id: 'fake-shell-id-0001', attached: false }] }; },
    async endShell(...args) { calls.push(['end', ...args]); if (this.endError) throw { code: this.endError }; },
    async ticket() { return { ticket: 't', id: 'fake-shell-id-0001' }; },
  };
  const app = new TerminalApp({ document, window, api, storage, confirm: () => true,
    createPane: () => ({ keys: {}, setActive() {}, dispose() {}, output() {} }),
    makeConnection() { return { start() {}, stop() {} }; } });
  return { app, nodes, api, calls };
}

test('th1e: the picker row End button ends the shell by name and its id', async () => {
  const p = page(); await p.app.start(); await p.app.picker();
  await buttons(p.nodes['panel-body'], 'End')[0].click();
  assert.deepEqual(p.calls.filter(c => c[0] === 'end'), [['end', 'lab-term-1', undefined, 'fake-shell-id-0001']]);
});

test('th1e: an end answered not_found does not detach, says the shell changed and refreshes the picker', async () => {
  const p = page(); await p.app.start();
  await p.app.open('alpha/lab-term-1', { id: 'fake-shell-id-0001' });
  await p.app.picker();
  const before = p.calls.filter(c => c[0] === 'machines').length;
  p.api.endError = 'not_found';
  await buttons(p.nodes['panel-body'], 'End')[0].click();
  assert.deepEqual(p.app.tabs.names, ['alpha/lab-term-1'], 'the open tab stays');
  assert.equal(p.nodes.message.textContent, 'Shell changed');
  assert.equal(p.nodes.message.hidden, false);
  assert.equal(p.calls.filter(c => c[0] === 'machines').length, before + 1, 'the picker was refreshed');
});
