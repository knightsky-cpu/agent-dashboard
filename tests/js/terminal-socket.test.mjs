import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection } from '../../terminal/web/socket.mjs';

// FT2: the connection names its shell's id; the gateway's ticket reply carries the same id.
const ID = 'fake-shell-id-0001';
function fixture(ticket, machine) {
  let tickets = 0;
  ticket ??= async () => ({ ticket: `fake-${++tickets}`, id: ID });
  const sockets = [], pending = [], states = [], outputs = [], errors = [];
  class Socket {
    readyState = 0;
    sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    close() { this.readyState = 3; this.onclose?.(); }
    send(value) { this.sent.push(value); }
  }
  const connection = new Connection({ api: { ticket }, shell: 'lab-term-1', id: ID, machine, host: 'terminal.example',
    Socket, later: (fn, delay) => { const job = { fn, delay }; pending.push(job); return job; },
    cancel: job => { job.cancelled = true; }, onState: value => states.push(value),
    onData: (value, done) => { outputs.push(value); done(); }, onError: error => errors.push(error),
  });
  return { connection, sockets, pending, states, outputs, errors, count: () => tickets };
}

test('socket uses an encoded same-host wss ticket, binary input/output and text resize first', async () => {
  const f = fixture(async shell => {
    assert.equal(shell, 'lab-term-1'); return { ticket: 'fake+/=', id: ID };
  });
  f.connection.resize(24, 80);
  await f.connection.start();
  assert.equal(f.sockets.length, 1);
  const socket = f.sockets[0];
  assert.equal(socket.url, 'wss://terminal.example/ws?ticket=fake%2B%2F%3D&shell=lab-term-1');
  assert.equal(socket.binaryType, 'arraybuffer');
  assert.equal(f.connection.send('ignored while connecting'), false);
  socket.open();
  assert.deepEqual(socket.sent, ['{"type":"resize","rows":24,"cols":80}']);
  f.connection.send('é\r');
  assert.deepEqual(socket.sent[1], new TextEncoder().encode('é\r'));
  f.connection.send(new Uint8Array([255]));
  assert.deepEqual(socket.sent[2], new Uint8Array([255]));
  f.connection.resize(30, 90);
  assert.deepEqual(JSON.parse(socket.sent.at(-1)), { type: 'resize', rows: 30, cols: 90 });
  const data = new Uint8Array([0, 255]).buffer;
  socket.onmessage({ data });
  socket.onmessage({ data: 'unexpected text' });
  assert.deepEqual(f.outputs, [new Uint8Array(data)]);
  assert.equal(f.states.at(-1), 'Connected');
});

test('every reconnect mints a fresh ticket with capped exponential backoff, reset after open', async () => {
  const f = fixture();
  await f.connection.start();
  for (const delay of [500, 1000, 2000, 4000, 8000, 10000, 10000]) {
    f.sockets.at(-1).close();
    assert.equal(f.pending.at(-1).delay, delay);
    await f.pending.at(-1).fn();
  }
  assert.equal(f.count(), 8);
  assert.equal(new Set(f.sockets.map(s => s.url)).size, 8);
  f.sockets.at(-1).open();
  f.sockets.at(-1).close();
  assert.equal(f.pending.at(-1).delay, 500);
  f.connection.stop();
  assert.equal(f.pending.at(-1).cancelled, true);
  const count = f.count();
  await f.pending.at(-1).fn();
  assert.equal(f.count(), count);
});

test('network failures retry, session/step-up/kill refusals stop and notify the UI', async () => {
  const f = fixture(async () => { throw new Error('offline'); });
  await f.connection.start();
  assert.equal(f.pending[0].delay, 500);
  for (const code of ['unauthorized', 'stepup_required', 'killed', 'forbidden', 'not_found']) {
    const failed = fixture(async () => { throw { code }; });
    await failed.connection.start();
    assert.equal(failed.pending.length, 0);
    assert.equal(failed.errors[0].code, code);
  }
});

test('detaching closes only this socket; late tickets, messages and events cannot reopen it', async () => {
  let resolve;
  const f = fixture(() => new Promise(done => { resolve = done; }));
  const start = f.connection.start();
  f.connection.stop();
  resolve({ ticket: 'fake-late', id: ID }); await start;
  assert.equal(f.sockets.length, 0);
  const g = fixture(); await g.connection.start();
  const socket = g.sockets[0]; socket.open(); g.connection.stop();
  assert.equal(socket.readyState, 3);
  socket.onmessage?.({ data: new Uint8Array([1]).buffer });
  socket.onclose?.();
  assert.equal(g.pending.length, 0);
  assert.equal(g.outputs.length, 0);
  assert.equal(g.connection.send('x'), false);
});

// T4: a shell on another machine names it in the ticket request and the socket URL.
test('a shell on another machine names it in the ticket and the socket', async () => {
  const f = fixture(async (shell, machine, id) => { assert.equal(shell, 'lab-term-1'); assert.equal(machine, 'beta'); assert.equal(id, ID); return { ticket: 't', id }; }, 'beta');
  await f.connection.start();
  assert.equal(f.sockets[0].url, 'wss://terminal.example/ws?ticket=t&shell=lab-term-1&machine=beta');
});
