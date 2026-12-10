// PBb-web (docs/briefs/pb-owner-pass.md, "PBb: review 231 fixes"): an agent refusing the owner reaches
// the page as a WebSocket close with code 4403 (F1), and the statement builders refuse a carriage
// return and a negative time (F10). Every value here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection } from '../../terminal/web/socket.mjs';
import { TerminalApp } from '../../terminal/web/app.mjs';
import { passStatement, tabStatement } from '../../terminal/web/owner.mjs';

const ID = 'fake-shell-id-0001';
const NOT_APPROVED = "This device isn't approved for your machines yet. Approve it from another device: Devices → Approve.";

// A fake browser WebSocket. A server close after the upgrade fires only close, with its code and
// reason; a failed upgrade or a dropped link fires error, then close with 1006 and no reason.
class FakeSocket {
  readyState = 0; sent = [];
  constructor(url, sockets) { this.url = url; sockets.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  serverClose(code, reason) { this.readyState = 3; this.onclose?.({ code, reason, wasClean: true }); }
  drop() { this.readyState = 3; this.onerror?.({}); this.onclose?.({ code: 1006, reason: '', wasClean: false }); }
  close() { this.readyState = 3; }
  send(value) { this.sent.push(value); }
}

function connection(machine = 'beta') {
  let tickets = 0;
  const sockets = [], pending = [], states = [], errors = [];
  const Socket = class extends FakeSocket { constructor(url) { super(url, sockets); } };
  const c = new Connection({ api: { ticket: async () => ({ ticket: `fake-${++tickets}`, id: ID }) }, shell: 'lab-term-1', id: ID,
    machine, host: 'terminal.example', Socket,
    later: (fn, delay) => { const job = { fn, delay }; pending.push(job); return job; }, cancel: job => { job.cancelled = true; },
    onState: value => states.push(value), onError: error => errors.push(error) });
  return { c, sockets, pending, states, errors, tickets: () => tickets };
}

test('F1: a close with code 4403 after the upgrade stops the connection with owner_unverified and no retry', async () => {
  const f = connection();
  await f.c.start();
  assert.equal(f.tickets(), 1);
  f.sockets[0].open();
  f.sockets[0].serverClose(4403, 'owner_unverified');
  assert.equal(f.pending.length, 0, 'no retry is scheduled');
  assert.equal(f.c.stopped, true);
  assert.deepEqual(f.errors, [{ code: 'owner_unverified' }]);
  assert.equal(f.states.includes('Reconnecting…'), false);
  assert.equal(f.tickets(), 1, 'one ticket only');
  assert.equal(f.sockets.length, 1);
});

test('F1: a 4403 close before the socket opened also stops with owner_unverified', async () => {
  const f = connection();
  await f.c.start();
  f.sockets[0].serverClose(4403, 'owner_unverified');
  assert.equal(f.pending.length, 0);
  assert.deepEqual(f.errors, [{ code: 'owner_unverified' }]);
  assert.equal(f.tickets(), 1);
});

test('F1: a close with code 1006, or any other code, still retries with a fresh ticket', async () => {
  for (const close of [s => s.drop(), s => s.serverClose(1000, ''), s => s.serverClose(1011, 'owner_unverified'),
    s => s.serverClose(4400, 'owner_unverified')]) {
    const f = connection();
    await f.c.start();
    close(f.sockets[0]);
    assert.equal(f.errors.length, 0);
    assert.equal(f.c.stopped, false);
    assert.equal(f.pending.length, 1);
    assert.equal(f.pending[0].delay, 500);
    assert.equal(f.states.at(-1), 'Reconnecting…');
    await f.pending[0].fn();
    assert.equal(f.tickets(), 2);
    assert.equal(f.sockets.length, 2);
  }
});

test('F1: a 4403 on a socket this connection has already left changes nothing', async () => {
  const f = connection();
  await f.c.start();
  const old = f.sockets[0];
  old.drop();
  await f.pending[0].fn();
  old.serverClose(4403, 'owner_unverified');
  assert.equal(f.errors.length, 0);
  assert.equal(f.c.stopped, false);
});

// The app with the real Connection and a fake socket: the tab on an agent machine shows the
// not-approved words and stays unlocked, with one ticket.
const ids = ['app', 'terminal-screen', 'signin-screen', 'signin-form', 'enroll-fields', 'code', 'label', 'code-label', 'kind-pair',
  'kind-setup', 'kind-setup-option', 'signin-pair', 'font-button', 'signin-title', 'signin-submit', 'tabs', 'current-tab', 'add-shell',
  'devices-button', 'terminal-stack', 'latest', 'keybar', 'key-cells', 'symbol-toggle', 'message', 'panel', 'panel-title', 'panel-body',
  'panel-close', 'empty', 'connection-state'];
class Element {
  children = []; hidden = false; textContent = ''; value = ''; disabled = false; attributes = {};
  classList = { add() {}, remove() {}, toggle() {} };
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  remove() { this.removed = true; }
  focus() {}
  addEventListener(name, fn) { this['on' + name] = fn; }
}
function page() {
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }), styleSheets: [] };
  const window = { innerHeight: 600, location: { host: 'terminal.example', origin: 'https://terminal.example' }, history: { replaceState() {} },
    addEventListener() {}, setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} };
  const store = {};
  const storage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
  const sockets = [], pending = [], tickets = [], calls = [];
  const Socket = class extends FakeSocket { constructor(url) { super(url, sockets); } };
  const api = { platform: 'Browser', inApp: false,
    async me() { return { stepUpFresh: true, machine: 'alpha' }; },
    async shells(machine) { return { machine: machine ?? 'alpha', max: 8, shells: [] }; },
    async machines() { return { machines: [] }; },
    async ticket(shell, machine, id) { tickets.push([shell, machine]); return { ticket: `fake-${tickets.length}`, id }; },
    async dropPass() { calls.push(['dropPass']); },
  };
  const app = new TerminalApp({ document, window, api, storage, confirm: () => true,
    createPane: () => ({ keys: {}, setActive() {}, dispose() {}, output() {} }),
    makeConnection: options => new Connection({ ...options, Socket,
      later: (fn, delay) => { const job = { fn, delay }; pending.push(job); return job; }, cancel: job => { job.cancelled = true; } }) });
  return { app, nodes, sockets, pending, tickets, calls };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('F1: a 4403 close on an agent machine shows the not-approved words once, with one ticket and no retry', async () => {
  const p = page();
  await p.app.start();
  assert.equal(p.app.mode, 'ready');
  await p.app.open('beta/lab-term-1', { id: ID });
  await settle();
  assert.equal(p.sockets.length, 1);
  assert.deepEqual(p.tickets, [['lab-term-1', 'beta']]);
  p.app.$('message').textContent = '';
  p.sockets[0].open();
  p.sockets[0].serverClose(4403, 'owner_unverified');
  await settle();
  assert.equal(p.pending.length, 0, 'no retry is scheduled');
  assert.equal(p.tickets.length, 1, 'one ticket');
  assert.equal(p.nodes.message.textContent, NOT_APPROVED);
  assert.equal(p.nodes.message.hidden, false);
  assert.equal(p.nodes['connection-state'].textContent, NOT_APPROVED);
  assert.equal(p.app.mode, 'ready', 'the page stays unlocked');
  assert.equal(p.calls.filter(c => c[0] === 'dropPass').length, 0, 'the pass is kept: it has not expired');
});

// F10 (review 231 mutants M46 and M47): a field may hold neither line break, and a time is never negative.
const ORIGIN = 'https://hub.example:8443';
const POINT = 'BAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0A';
const NONCE = 'bm9uY2UtZnJvbS10aGUtaHVi';
const PASS = { origin: ORIGIN, publicKey: POINT, expires: 1767268800000, nonce: NONCE };
const TAB = { origin: ORIGIN, purpose: 'attach', machine: 'beta', shell: 'lab-term-1', nonce: 'AAECAwQFBgcICQoLDA0ODw', ts: 1767225600000 };

test('F10: a statement field with a carriage return is refused', () => {
  // The same statements without it are accepted, so each refusal is the carriage return's.
  assert.doesNotThrow(() => passStatement(PASS));
  assert.doesNotThrow(() => tabStatement(TAB));
  for (const name of ['origin', 'publicKey', 'nonce'])
    assert.throws(() => passStatement({ ...PASS, [name]: PASS[name] + '\r' }), { name: 'TypeError', message: 'bad statement field' }, name);
  for (const name of ['origin', 'machine', 'shell', 'nonce'])
    assert.throws(() => tabStatement({ ...TAB, [name]: 'a\rb' }), { name: 'TypeError', message: 'bad statement field' }, name);
});

test('F10: a negative time is refused, and zero is accepted', () => {
  assert.throws(() => passStatement({ ...PASS, expires: -1 }), { name: 'TypeError', message: 'bad statement time' });
  assert.throws(() => tabStatement({ ...TAB, ts: -1767225600000 }), { name: 'TypeError', message: 'bad statement time' });
  assert.equal(tabStatement({ ...TAB, ts: 0 }).split('\n').at(-1), '0');
  assert.equal(passStatement({ ...PASS, expires: 0 }).split('\n')[3], '0');
});
