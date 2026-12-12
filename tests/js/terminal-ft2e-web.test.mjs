// FT2e: every terminal tab showed "Connected" with a blank pane. The connection called
// the browser's setTimeout as a method of itself (this.later(...)); a browser's
// setTimeout refuses any `this` but the window ("Illegal invocation" in Chromium, "Can
// only call Window.setTimeout on instances of Window" in WebKit). Since FT2b every output
// frame starts the ack timer before the pane sees it, so every frame threw: nothing was
// shown and nothing was acked. The same call in retry() meant a closed socket never
// reconnected. The other tests pass their own later/cancel, so they never hit the
// defaults; these use the defaults, with timers that refuse a `this` as a browser's do.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection, ACK_DELAY, ACK_BYTES } from '../../terminal/web/socket.mjs';

const ID = 'fake-shell-id-0001';

// Browser-like timers on the global object: a call whose `this` is neither undefined
// nor the global object throws, as WebIDL's WindowOrWorkerGlobalScope operations do (setTimeout is one).
function browserTimers(t) {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const jobs = [];
  const check = self => {
    if (self !== undefined && self !== globalThis) throw new TypeError('Illegal invocation');
  };
  globalThis.setTimeout = function setTimeout(fn, delay) { check(this); const job = { fn, delay }; jobs.push(job); return job; };
  globalThis.clearTimeout = function clearTimeout(job) { check(this); if (job) job.cancelled = true; };
  t.after(() => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; });
  const run = delay => { for (const job of jobs.filter(j => !j.cancelled && !j.ran && j.delay === delay)) { job.ran = true; job.fn(); } };
  return { jobs, run };
}

function connection() {
  const sockets = [], outputs = [], states = [];
  class Socket {
    readyState = 0; sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    close() { this.readyState = 3; this.onclose?.(); }
    send(value) { this.sent.push(value); }
  }
  let tickets = 0;
  // No later and no cancel: the page builds its connections this way (app.mjs makeConnection).
  const c = new Connection({ api: { ticket: async () => ({ ticket: `fake-${++tickets}`, id: ID }) },
    shell: 'lab-term-1', id: ID, host: 'terminal.example', Socket,
    onData: (data, done) => { outputs.push(data.length); done(); }, onState: state => states.push(state) });
  return { c, sockets, outputs, states, tickets: () => tickets };
}

test('FT2e: output reaches the pane and is acked with the default, browser-like timers', async t => {
  const timers = browserTimers(t);
  const f = connection();
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  assert.equal(f.states.at(-1), 'Connected');
  // An output frame from the gateway: the handler must not throw, and the pane gets it.
  assert.doesNotThrow(() => socket.onmessage({ data: new Uint8Array(1212).buffer }));
  assert.deepEqual(f.outputs, [1212]);
  // The ack goes out once the timer fires.
  timers.run(ACK_DELAY);
  assert.deepEqual(socket.sent.filter(v => typeof v === 'string').map(v => JSON.parse(v)), [{ type: 'ack', bytes: 1212 }]);
  // A second frame starts a fresh timer; stop() cancels it through the default cancel.
  socket.onmessage({ data: new Uint8Array(532).buffer });
  assert.deepEqual(f.outputs, [1212, 532]);
  assert.doesNotThrow(() => f.c.stop());
  assert.equal(timers.jobs.at(-1).cancelled, true);
});

test('FT2e: a closed socket reconnects with the default, browser-like timers', async t => {
  const timers = browserTimers(t);
  const f = connection();
  await f.c.start();
  f.sockets[0].open();
  // The gateway ends the socket (its heartbeat, a restart): the page must schedule a reconnect.
  assert.doesNotThrow(() => f.sockets[0].close());
  assert.equal(f.states.at(-1), 'Reconnecting…');
  const retry = timers.jobs.find(job => job.delay === 500);
  assert.ok(retry, 'a reconnect is scheduled');
  await retry.fn();
  assert.equal(f.tickets(), 2);
  assert.equal(f.sockets.length, 2);
});

// FT2e-F1: the other timer paths, also with the default, browser-like timers.
const acks = socket => socket.sent.filter(v => typeof v === 'string').map(v => JSON.parse(v)).filter(m => m.type === 'ack');

test('FT2e: stop() cancels a pending reconnect timer through the default cancel', async t => {
  const timers = browserTimers(t);
  const f = connection();
  await f.c.start();
  f.sockets[0].open();
  f.sockets[0].close();
  const retry = timers.jobs.find(job => job.delay === 500);
  assert.ok(retry && !retry.cancelled, 'a reconnect is pending');
  assert.doesNotThrow(() => f.c.stop());
  assert.equal(retry.cancelled, true, 'stop() cancelled the reconnect timer');
  timers.run(500);
  assert.equal(f.tickets(), 1, 'no reconnect happens after stop()');
  assert.equal(f.sockets.length, 1);
});

test('FT2e: a socket close cancels its pending ack timer through the default cancel', async t => {
  const timers = browserTimers(t);
  const f = connection();
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  socket.onmessage({ data: new Uint8Array(100).buffer });
  const ack = timers.jobs.find(job => job.delay === ACK_DELAY);
  assert.ok(ack && !ack.cancelled, 'an ack timer is pending');
  assert.doesNotThrow(() => socket.close());
  assert.equal(ack.cancelled, true, 'the close cancelled the ack timer');
  timers.run(ACK_DELAY);
  assert.deepEqual(acks(socket), [], 'the cancelled timer acks nothing');
});

test('FT2e: 64 KiB of new output acks at once and cancels the pending ack timer', async t => {
  const timers = browserTimers(t);
  const f = connection();
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  socket.onmessage({ data: new Uint8Array(100).buffer });
  const ack = timers.jobs.find(job => job.delay === ACK_DELAY);
  assert.ok(ack && !ack.cancelled, 'a small frame starts the ack timer');
  assert.doesNotThrow(() => socket.onmessage({ data: new Uint8Array(ACK_BYTES).buffer }));
  assert.deepEqual(acks(socket), [{ type: 'ack', bytes: 100 + ACK_BYTES }], 'acked at once');
  assert.equal(ack.cancelled, true, 'the timer was cancelled by the immediate ack');
  timers.run(ACK_DELAY);
  assert.equal(acks(socket).length, 1, 'no second ack from the cancelled timer');
});
