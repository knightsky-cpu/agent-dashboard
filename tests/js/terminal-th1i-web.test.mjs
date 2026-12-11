// TH1I, the page: the app's onData wiring passes done through, and a replaced socket's pending ack timer
// does not block the new socket's timer. Every value here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TerminalApp } from '../../terminal/web/app.mjs';
import { Connection } from '../../terminal/web/socket.mjs';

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
async function openedApp() {
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const store = {}, outputs = [], connections = [];
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }), styleSheets: [] };
  const window = { innerHeight: 600, location: { host: 'terminal.example', origin: 'https://terminal.example' }, history: { replaceState() {} },
    addEventListener() {}, setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} };
  const storage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
  const api = { platform: 'Browser', inApp: false,
    async me() { return { stepUpFresh: true, machine: 'alpha' }; },
    async machines() { return { machines: [{ name: 'alpha', online: true, local: true }] }; },
    async shells() { return { machine: 'alpha', max: 8, shells: [{ name: 'lab-term-1', id: 'fake-shell-id-0001', attached: false }] }; },
    async endShell() {}, async ticket() { return { ticket: 't', id: 'fake-shell-id-0001' }; } };
  const app = new TerminalApp({ document, window, api, storage, confirm: () => true,
    createPane: () => ({ keys: {}, setActive() {}, dispose() {}, output(data, done) { outputs.push({ data, done }); } }),
    makeConnection(options) { connections.push(options); return { start() {}, stop() {} }; } });
  await app.start();
  await app.open('alpha/lab-term-1', { id: 'fake-shell-id-0001' });
  assert.equal(connections.length, 1);
  return { app, outputs, onData: connections[0].onData };
}

test('th1i: the app onData hands the bytes and the same done to the pane output', async () => {
  const f = await openedApp();
  const data = Uint8Array.from([1, 2, 3]);
  let calls = 0;
  const spy = () => { calls++; };
  f.onData(data, spy);
  assert.equal(f.outputs.length, 1);
  assert.equal(f.outputs[0].data, data);
  assert.equal(f.outputs[0].done, spy);
  f.outputs[0].done();
  assert.equal(calls, 1);
});

test('th1i: onData for a tab whose pane entry is gone calls done at once', async () => {
  const f = await openedApp();
  f.app.panes.clear();
  let calls = 0;
  f.onData(Uint8Array.from([1]), () => { calls++; });
  assert.equal(calls, 1);
  assert.equal(f.outputs.length, 0);
});

test('th1i: a replaced socket pending ack timer does not stop the new socket from acking small output', async () => {
  const sockets = [], timers = [];
  class Socket {
    readyState = 0; sent = [];
    constructor() { sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    close() { this.readyState = 3; }
    send(value) { this.sent.push(value); }
    output(length) { this.onmessage({ data: new Uint8Array(length).buffer }); }
  }
  const c = new Connection({ api: { ticket: async () => ({ ticket: 't', id: 'th1i-shell-id-0001' }) }, shell: 'th1i-term', id: 'th1i-shell-id-0001',
    host: 'terminal.example', Socket, later: (fn, delay) => { const job = { fn, delay }; timers.push(job); return job; },
    cancel: job => { job.cancelled = true; }, onData: (data, done) => done() });
  await c.start();
  sockets[0].open(); sockets[0].output(100);
  await c.start();
  sockets[1].open(); sockets[1].output(200);
  for (const job of timers) if (!job.cancelled && !job.ran) { job.ran = true; job.fn(); }
  const acks = s => s.sent.filter(v => typeof v === 'string' && JSON.parse(v).type === 'ack').map(v => JSON.parse(v).bytes);
  assert.deepEqual(acks(sockets[1]), [200]);
});
