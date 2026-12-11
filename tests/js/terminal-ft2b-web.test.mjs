// FT2b, web half (docs/briefs/audit-fixes.md, "Pass FT2b"): item 1, acks from the page
// (application flow control: the hub keeps at most 256 KiB of output beyond the last ack);
// item 6, review 198 F3 (start() persists the cleaned tab list); item 8, review 198 F11
// (a ticket reply without an id is refused, whatever the connection was built with).
import test from 'node:test';
import assert from 'node:assert/strict';
import { TerminalApp } from '../../terminal/web/app.mjs';
import { Connection } from '../../terminal/web/socket.mjs';

const ID = 'fake-shell-id-0001';
const KiB = 1024;

// A Connection with a fake WebSocket and a fake timer queue; nothing runs until the test says so.
function connection(options = {}) {
  // { id: undefined } builds a connection with no id at all.
  const id = 'id' in options ? options.id : ID, ticket = options.ticket;
  const sockets = [], timers = [], errors = [], outputs = [];
  class Socket {
    readyState = 0; sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    close() { this.readyState = 3; this.onclose?.(); }
    send(value) { this.sent.push(value); }
    // The gateway sends output as binary frames.
    output(length) { this.onmessage({ data: new Uint8Array(length).buffer }); }
  }
  const c = new Connection({ api: { ticket: ticket ?? (async () => ({ ticket: 'fake-ticket', id: ID })) },
    shell: 'lab-term-1', id, host: 'terminal.example', Socket,
    later: (fn, delay) => { const job = { fn, delay }; timers.push(job); return job; },
    cancel: job => { job.cancelled = true; },
    onData: (data, done) => { outputs.push(data.length); done(); }, onError: error => errors.push(error) });
  // The ack timers still pending (retry timers are 500 ms and more).
  const ackTimers = () => timers.filter(job => !job.cancelled && !job.ran && job.delay <= 100);
  const runAckTimers = () => { for (const job of ackTimers()) { job.ran = true; job.fn(); } };
  const acks = socket => socket.sent.filter(v => typeof v === 'string' && JSON.parse(v).type === 'ack').map(v => JSON.parse(v));
  return { c, sockets, timers, errors, outputs, ackTimers, runAckTimers, acks };
}

// ---------------------------------------------------------------------------
// Item 1: acks.

test('an ack is a text frame like resize, {"type":"ack","bytes":N}, with N the bytes received on this socket', async () => {
  const f = connection();
  f.c.resize(24, 80);
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  socket.output(64 * KiB);
  assert.deepEqual(f.outputs, [64 * KiB], 'the output still reaches the pane');
  const resize = socket.sent[0], ack = socket.sent.at(-1);
  assert.equal(typeof resize, 'string');
  assert.equal(typeof ack, 'string', 'the same frame kind as resize: a JSON string');
  assert.equal(ack, '{"type":"ack","bytes":65536}');
});

test('small output is acked within 100 ms, with one timer at a time, and the count is cumulative', async () => {
  const f = connection();
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  socket.output(100);
  socket.output(20);
  assert.deepEqual(f.acks(socket), [], 'not at once for a little output');
  assert.equal(f.ackTimers().length, 1, 'one pending ack');
  assert.ok(f.ackTimers()[0].delay <= 100 && f.ackTimers()[0].delay > 0);
  f.runAckTimers();
  assert.deepEqual(f.acks(socket), [{ type: 'ack', bytes: 120 }]);
  // Nothing new: no ack and no timer.
  f.runAckTimers();
  assert.equal(f.ackTimers().length, 0);
  assert.equal(f.acks(socket).length, 1);
  socket.output(30);
  f.runAckTimers();
  assert.deepEqual(f.acks(socket).map(a => a.bytes), [120, 150]);
});

test('an ack goes out at once each time 64 KiB more has arrived, without waiting for a timer', async () => {
  const f = connection();
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  for (let i = 0; i < 3; i++) socket.output(16 * KiB);
  assert.deepEqual(f.acks(socket), [], 'under 64 KiB: the timer acks');
  socket.output(16 * KiB);
  assert.deepEqual(f.acks(socket).map(a => a.bytes), [64 * KiB]);
  assert.equal(f.ackTimers().length, 0, 'the ack sent at once replaces the pending one');
  socket.output(1);
  assert.deepEqual(f.acks(socket).map(a => a.bytes), [64 * KiB], 'one byte more waits for the timer');
  assert.equal(f.ackTimers().length, 1);
  socket.output(70 * KiB - 1);
  assert.deepEqual(f.acks(socket).map(a => a.bytes), [64 * KiB, 134 * KiB]);
  // The ack sent at once cancelled the pending timer: nothing more goes out.
  f.runAckTimers();
  assert.deepEqual(f.acks(socket).map(a => a.bytes), [64 * KiB, 134 * KiB]);
});

// A background tab's timers may be held back for a long time; its socket's messages still arrive.
test('with timers held back, as in a background tab, acks keep the hub\'s 256 KiB window open', async () => {
  const f = connection();
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  let received = 0;
  for (let i = 0; i < 1024; i++) {
    const length = 1 + ((i * 7919) % (4 * KiB)); // uneven frames
    socket.output(length);
    received += length;
    const acked = f.acks(socket).at(-1)?.bytes ?? 0;
    assert.ok(received - acked < 64 * KiB, `unacked ${received - acked} after ${received}`);
  }
  assert.ok(received > 1024 * KiB);
});

test('each socket counts from zero; a closed or stopped socket sends no more acks', async () => {
  const f = connection();
  await f.c.start();
  const first = f.sockets[0];
  first.open();
  first.output(1000);
  assert.equal(f.ackTimers().length, 1);
  first.close();
  assert.equal(f.ackTimers().length, 0, 'the close cancels the pending ack');
  assert.deepEqual(f.acks(first), []);
  // The retry opens a new socket.
  await f.timers.find(job => job.delay >= 500).fn();
  const second = f.sockets[1];
  second.open();
  second.output(10);
  f.runAckTimers();
  assert.deepEqual(f.acks(second), [{ type: 'ack', bytes: 10 }], 'counted on this socket only');
  second.output(5);
  f.c.stop();
  assert.equal(f.ackTimers().length, 0, 'stop cancels the pending ack');
  const before = second.sent.length;
  second.onmessage?.({ data: new Uint8Array(64 * KiB).buffer });
  assert.equal(second.sent.length, before, 'nothing is sent after stop');
});

test('a pending ack is not sent on a socket that is no longer open', async () => {
  const f = connection();
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  socket.output(10);
  const [job] = f.ackTimers();
  socket.readyState = 2; // closing, before the close event
  job.fn();
  assert.deepEqual(f.acks(socket), []);
});

test('text frames are not output and are not counted; an empty frame is not acked', async () => {
  const f = connection();
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  socket.output(0);
  f.runAckTimers();
  assert.deepEqual(f.acks(socket), [], 'nothing to ack');
  socket.onmessage({ data: 'x'.repeat(70 * KiB) });
  socket.output(5);
  f.runAckTimers();
  assert.deepEqual(f.acks(socket), [{ type: 'ack', bytes: 5 }]);
});

// ---------------------------------------------------------------------------
// Item 8 (review 198 F11): a ticket reply without an id is refused, whatever the connection was built with.

test('a ticket reply without an id is refused even by a connection built without one', async () => {
  for (const reply of [{ ticket: 't' }, { ticket: 't', id: ID }, { ticket: 't', id: 'short' }]) {
    const f = connection({ id: undefined, ticket: async () => reply });
    await f.c.start();
    assert.equal(f.sockets.length, 0, JSON.stringify(reply));
    assert.equal(f.c.stopped, true);
    assert.equal(f.errors[0]?.code, 'not_found');
  }
  // A connection with an id still refuses a reply whose id is not valid, even if it matches.
  const g = connection({ id: 'short', ticket: async () => ({ ticket: 't', id: 'short' }) });
  await g.c.start();
  assert.equal(g.sockets.length, 0);
});

// ---------------------------------------------------------------------------
// Item 6 (review 198 F3): start() saves the cleaned tab list even when no saved tab opened.

class Element {
  children = []; hidden = false; textContent = ''; value = ''; disabled = false; attributes = {};
  classList = { toggle: () => {} };
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  remove() { this.removed = true; }
  focus() {}
  click() { return this.onclick?.({ preventDefault() {}, stopPropagation() {} }); }
}
const nodeIds = ['app', 'terminal-screen', 'signin-screen', 'signin-form', 'enroll-fields', 'code', 'label',
  'code-label', 'kind-pair', 'kind-setup', 'kind-setup-option', 'signin-pair', 'font-button',
  'signin-title', 'signin-submit', 'tabs', 'current-tab', 'add-shell', 'devices-button', 'terminal-stack',
  'latest', 'keybar', 'key-cells', 'symbol-toggle', 'message', 'panel', 'panel-title', 'panel-body',
  'panel-close', 'empty', 'connection-state'];
function memoryStorage(initial = {}) {
  const store = { ...initial };
  return { store, getItem: key => store[key] ?? null, setItem: (key, value) => { store[key] = String(value); },
    removeItem: key => { delete store[key]; } };
}
const entry = (name, n, machine = 'alpha') => ({ machine, id: `fake-shell-id-${String(n).padStart(4, '0')}`, name });
// One page over shared storage; `live` is what each machine lists ({ name, id } shells).
function page(storage, live) {
  const nodes = Object.fromEntries(nodeIds.map(id => [id, new Element()]));
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }), styleSheets: [] };
  const window = { innerHeight: 600, location: { host: 'terminal.example', origin: 'https://terminal.example' },
    addEventListener: () => {}, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} };
  let session = null;
  const api = {
    platform: 'Browser', inApp: false,
    async me() { if (session) throw { code: session }; return { stepUpFresh: true, machine: 'alpha' }; },
    async shells(machine) {
      const m = machine ?? 'alpha';
      if (!live[m]) throw { code: 'unavailable' };
      return { machine: m, max: 8, shells: live[m].map(s => ({ ...s, attached: false })) };
    },
    async ticket(shell, machine, id) { return { ticket: 'fake-ticket', id }; },
    async unlock() { session = null; },
  };
  const connections = [];
  const app = new TerminalApp({ document, window, api, storage, confirm: () => true,
    createPane: () => ({ keys: {}, setActive() {}, dispose() {}, latest() {}, key() {}, output() {} }),
    makeConnection(options) { const conn = { options, start() {}, stop() { this.stopped = true; } }; connections.push(conn); return conn; } });
  return { app, nodes, connections, lock() { app.handleError({ code: 'stepup_required' }); },
    unlock: () => nodes['signin-form'].onsubmit({ preventDefault() {} }) };
}
const storedIds = storage => JSON.parse(storage.getItem('terminal-tabs')).map(e => e.id);

test('review 198 F3: a restore that opens nothing still drops the saved tabs whose shells are gone', async () => {
  const gone = entry('lab-term-1', 1);
  const storage = memoryStorage({ 'terminal-tabs': JSON.stringify([gone]) });
  const live = { alpha: [] };
  const p = page(storage, live);
  await p.app.start();
  assert.deepEqual(p.app.tabs.names, []);
  assert.deepEqual(storedIds(storage), [], 'the gone tab is no longer saved');
  assert.deepEqual(p.app.saved, []);
  // Another device then makes a new lab-term-1: neither an unlock nor a reload brings the old tab back.
  live.alpha.push({ name: 'lab-term-1', id: entry('lab-term-1', 2).id });
  p.lock(); await p.unlock();
  assert.equal(p.app.mode, 'ready');
  assert.deepEqual(p.app.tabs.names, [], 'no ended tab after an unlock');
  const again = page(storage, live); await again.app.start();
  assert.deepEqual(again.app.tabs.names, [], 'no ended tab after a reload');
});

test('review 198 F3: that save keeps offline tabs and another page\'s tabs', async () => {
  const gone = entry('lab-term-1', 1), away = entry('lab-term-1', 3, 'beta');
  const storage = memoryStorage({ 'terminal-tabs': JSON.stringify([gone, away]) });
  const live = { alpha: [{ name: 'lab-term-2', id: entry('lab-term-2', 2).id }] }; // beta is offline
  const a = page(storage, live);
  // Another page saves its own tab after page a loaded.
  const theirs = entry('lab-term-2', 2);
  storage.setItem('terminal-tabs', JSON.stringify([gone, away, theirs]));
  await a.app.start();
  assert.deepEqual(a.app.tabs.names, []);
  assert.deepEqual(storedIds(storage), [away.id, theirs.id], 'offline tab and the other page\'s tab kept; the gone one dropped');
});

