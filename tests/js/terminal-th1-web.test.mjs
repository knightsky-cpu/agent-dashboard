// TH1-8 (docs/briefs/th1-terminal-defects.md): output is acknowledged only as far as the terminal
// has drawn it, plus a bounded lead of 4 MiB so a hidden tab never stalls on ordinary output.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection } from '../../terminal/web/socket.mjs';
import { TerminalPane } from '../../terminal/web/terminal.mjs';

const ID = 'th1d-shell-id-0001';
const KiB = 1024, MiB = 1024 * KiB;

function th1dConnection({ onData } = {}) {
  const sockets = [], timers = [], states = [], dones = [];
  class Socket {
    readyState = 0; sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    close() { this.readyState = 3; this.onclose?.(); }
    send(value) { this.sent.push(value); }
    output(length) { this.onmessage({ data: new Uint8Array(length).buffer }); }
  }
  const c = new Connection({ api: { ticket: async () => ({ ticket: 'th1d-ticket', id: ID }) },
    shell: 'th1d-term', id: ID, host: 'terminal.example', Socket,
    later: (fn, delay) => { const job = { fn, delay }; timers.push(job); return job; },
    cancel: job => { job.cancelled = true; },
    onData: onData ?? ((data, done) => dones.push(done)), onState: state => states.push(state) });
  const ackTimers = () => timers.filter(job => !job.cancelled && !job.ran && job.delay <= 100);
  const runAckTimers = () => { for (const job of ackTimers()) { job.ran = true; job.fn(); } };
  const acks = socket => socket.sent.filter(v => typeof v === 'string' && JSON.parse(v).type === 'ack').map(v => JSON.parse(v).bytes);
  return { c, sockets, timers, states, dones, ackTimers, runAckTimers, acks };
}

test('TH1D: with done held, acks stop 4 MiB past what was processed, and move on as frames complete', async () => {
  const f = th1dConnection();
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  for (let i = 0; i < 64; i++) socket.output(64 * KiB);
  assert.equal(f.acks(socket).at(-1), 4 * MiB);
  for (let i = 0; i < 3; i++) socket.output(64 * KiB);
  f.runAckTimers();
  assert.equal(f.acks(socket).at(-1), 4 * MiB, 'nothing past the lead while nothing is drawn');
  f.dones[0]();
  assert.equal(f.acks(socket).at(-1), 4 * MiB + 64 * KiB, 'the ack moved by what was processed');
  f.dones[1]();
  assert.equal(f.acks(socket).at(-1), 4 * MiB + 128 * KiB);
});

test('TH1D: done called twice for one frame counts the frame once', async () => {
  const f = th1dConnection();
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  for (let i = 0; i < 70; i++) socket.output(64 * KiB);
  f.dones[0](); f.dones[0]();
  f.runAckTimers();
  assert.equal(f.acks(socket).at(-1), 4 * MiB + 64 * KiB);
});

test('TH1D: an old socket done after a reconnect does not ack or schedule on the new socket', async () => {
  const f = th1dConnection();
  await f.c.start();
  const old = f.sockets[0];
  old.open();
  for (let i = 0; i < 65; i++) old.output(64 * KiB);
  // A second start replaces the socket while the old one is still open and its frames still queued.
  await f.c.start();
  const fresh = f.sockets[1];
  fresh.open();
  fresh.output(100);
  const pending = f.ackTimers();
  assert.equal(pending.length, 1);
  assert.ok(pending[0].delay <= 100);
  const before = f.timers.length, oldAcks = f.acks(old).length;
  f.dones[0]();
  assert.equal(f.acks(old).length, oldAcks, 'the old frame never acks on the old socket after it is replaced');
  assert.deepEqual(f.acks(fresh), [], 'nor on the new socket');
  assert.equal(f.timers.length, before, 'and schedules nothing');
  assert.equal(pending[0].cancelled, undefined, 'and does not cancel the new socket timer');
  f.runAckTimers();
  assert.deepEqual(f.acks(fresh), [100]);
});

test('TH1D: a throwing onData still acks the frame and the state reads Output lost', async () => {
  const f = th1dConnection({ onData: () => { throw new Error('th1d boom'); } });
  await f.c.start();
  const socket = f.sockets[0];
  socket.open();
  for (let i = 0; i < 70; i++) socket.output(64 * KiB);
  assert.equal(f.acks(socket).at(-1), 70 * 64 * KiB, 'every frame is completed, so the lead never limits it');
  assert.ok(f.states.includes('Output lost'));
});

test('TH1D: the default onData completes each frame at once', async () => {
  const f = new Connection({ api: { ticket: async () => ({ ticket: 't', id: ID }) }, shell: 'th1d-term', id: ID, host: 'terminal.example',
    Socket: class { readyState = 1; sent = []; constructor() { th1dSockets.push(this); } send(v) { this.sent.push(v); } close() {} },
    later: () => ({}), cancel: () => {} });
  const th1dSockets = [];
  await f.start();
  const socket = th1dSockets[0];
  for (let i = 0; i < 70; i++) socket.onmessage({ data: new Uint8Array(64 * KiB).buffer });
  assert.equal(JSON.parse(socket.sent.at(-1)).bytes, 70 * 64 * KiB);
});

test('TH1D: pane.output passes done to term.write, and done runs before the disposed check', () => {
  const writes = [];
  const pane = Object.create(TerminalPane.prototype);
  Object.assign(pane, { disposed: true, scrollVersion: 0, onLatest() {},
    atBottom: () => true, term: { write: (data, cb) => writes.push(cb), scrollToBottom() {} } });
  let done = 0;
  pane.output(new Uint8Array(1), () => { done++; });
  writes[0]();
  assert.equal(done, 1);
  pane.output(new Uint8Array(1));
  writes[1]();
});
