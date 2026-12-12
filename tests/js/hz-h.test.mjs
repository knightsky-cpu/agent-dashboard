// HZ lane H: hardening follow-up tests for the terminal page (batch 1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { TerminalApp } from '../../terminal/web/app.mjs';
import * as model from '../../terminal/web/model.mjs';
import { Connection } from '../../terminal/web/socket.mjs';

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
const ids = ['app', 'terminal-screen', 'signin-screen', 'signin-form', 'enroll-fields', 'code', 'label',
  'code-label', 'kind-pair', 'kind-setup', 'kind-setup-option', 'signin-pair', 'font-button',
  'signin-title', 'signin-submit', 'tabs', 'current-tab', 'add-shell', 'devices-button', 'terminal-stack',
  'latest', 'keybar', 'key-cells', 'symbol-toggle', 'message', 'panel', 'panel-title', 'panel-body',
  'panel-close', 'empty', 'connection-state'];

// The app with the real Connection, a fake API and a fake WebSocket. The hub is
// "alpha"; it lists "beta" too, and "gamma" offline. Names are invented.
// me: null (a fresh session), an error code /api/me refuses with, or 'stale': the
// gateway's real answer for a session that needs Touch ID, HTTP 200 { stepUpFresh: false }.
// FT2: every shell has a gateway id. This fake gateway gives each one a fixed, invented id from its
// machine and name, in every list, create and ticket reply, also when a test replaces one of them
// (an id a reply already carries is kept). Saved tabs are { machine, id, name } entries.
const fakeId = (machine, name) => `fake-${machine}-${name}`;
const entryOf = key => { const [machine, name] = key.split('/'); return { machine, id: fakeId(machine, name), name }; };
function withIds(api) {
  return new Proxy(api, { get(target, prop) {
    const value = target[prop];
    const then = fill => (...args) => Promise.resolve(value.apply(target, args)).then(reply => reply && fill(reply, args));
    if (prop === 'shells') return then((reply, [machine]) => ({ ...reply,
      shells: reply.shells?.map(s => ({ id: fakeId(reply.machine ?? machine ?? 'alpha', s.name), ...s })) }));
    if (prop === 'createShell') return then((made, [machine]) => ({ id: fakeId(machine ?? 'alpha', made.name), ...made }));
    if (prop === 'ticket') return then((reply, [shell, machine]) => ({ id: fakeId(machine ?? 'alpha', shell), ...reply }));
    return value;
  } });
}
function fixture({ hash = '', me = null, paired = '1', saved = [], rawTabs } = {}) {
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }), styleSheets: [] };
  const calls = [], sockets = [], connections = [], replaced = [];
  const location = { host: 'terminal.example', origin: 'https://terminal.example', pathname: '/', search: '', hash };
  const history = { state: null, replaceState(state, title, url) { replaced.push(url); location.hash = ''; } };
  const listeners = {};
  const window = { innerHeight: 600, location, history,
    addEventListener: (type, listener) => { (listeners[type] ??= []).push(listener); },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} };
  const store = { 'terminal-paired': paired, 'terminal-tabs': rawTabs ?? JSON.stringify(saved.map(entryOf)) };
  const storage = { getItem: key => store[key] ?? null, setItem: (key, value) => { store[key] = String(value); },
    removeItem: key => { delete store[key]; } };
  let session = me, next = 1;
  class Socket {
    readyState = 0; sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    close() { this.readyState = 3; this.onclose?.(); }
    send(value) { this.sent.push(value); }
  }
  const api = withIds({
    platform: 'Browser', inApp: false,
    async me() {
      calls.push(['me']);
      if (session === 'stale') return { stepUpFresh: false, machine: 'alpha' };
      if (session) throw { code: session };
      return { stepUpFresh: true, machine: 'alpha' };
    },
    async machines() { calls.push(['machines']); return { machines: [{ name: 'alpha', online: true, local: true },
      { name: 'beta', online: true, local: false }, { name: 'gamma', online: false, local: false }] }; },
    async shells(machine) { calls.push(['shells', machine]); return { machine: machine ?? 'alpha', max: 8, shells: [{ name: 'lab-term-1', attached: false }] }; },
    async createShell(machine) { calls.push(['create', machine]); return { name: `lab-term-${100 + next++}` }; },
    async ticket() { return { ticket: 'fake-ticket' }; },
    async devices() { calls.push(['devices']); return { devices: [{ id: 'dev-a', label: 'Alpha phone', self: true }, { id: 'dev-b', label: 'Bravo tablet', self: false, endorsed: true }] }; },
    revokeError: null,
    async endorse(id) { calls.push(['endorse', id]); return this.endorseImpl(); },
    endorseImpl: async () => ({}),
    async revoke(id) { calls.push(['revoke', id]); if (this.revokeError) throw { code: this.revokeError }; },
    signInError: null,
    async signIn() { calls.push(['signIn']); if (this.signInError) throw { code: this.signInError }; session = null; },
    async unlock() { calls.push(['unlock']); session = null; },
  });
  const app = new TerminalApp({ document, window, api, storage, confirm: () => true,
    createPane({ connection }) {
      return { connection, keys: {}, setActive() {}, dispose() { connection.stop(); }, latest() {}, key() {}, output() {} };
    },
    makeConnection(options) {
      const connection = new Connection({ ...options, Socket, later: fn => { connection.retryLater = fn; return 1; }, cancel: () => {} });
      connections.push(connection); return connection;
    },
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  // The text the page typed into each socket (resize messages are JSON strings, not typing).
  const typed = socket => socket.sent.filter(value => value instanceof Uint8Array).map(value => new TextDecoder().decode(value));
  // Fires a window event the page listens for (pagehide, pageshow).
  const fire = (type, event = {}) => Promise.all((listeners[type] ?? []).map(listener => listener(event)));
  // The newest socket for a shell, found by its URL.
  const socketFor = shell => sockets.filter(s => new URL(s.url).searchParams.get('shell') === shell).at(-1);
  // Opens a shell as the picker does, with the fake gateway's id for it.
  const open = (key, options = {}) => app.open(key, { id: entryOf(key).id, ...options });
  return { app, nodes, api, calls, storage, stored: () => JSON.parse(store['terminal-tabs']),
     sockets, connections, replaced, location, settle, typed, fire, socketFor, open,
    created: () => calls.filter(c => c[0] === 'create') };
}
const submit = f => f.nodes['signin-form'].onsubmit({ preventDefault() {} });

// PG3-btop-unused: the Machines page no longer has a btop button, so the terminal ignores a
// "#open=<machine>&run=btop" fragment: no machine list, no new shell, nothing typed.
test('PG3-btop-unused: a run=btop fragment opens nothing and types nothing', async () => {
  for (const hash of ['#open=beta&run=btop', '#open=alpha&run=btop']) {
    const f = fixture({ hash });
    await f.app.start();
    await f.settle();
    assert.equal(f.app.mode, 'ready');
    assert.equal(f.created().length, 0, 'no shell is started for the link');
    assert.equal(f.calls.some(c => c[0] === 'machines'), false, 'the machine list is not asked for');
    assert.deepEqual(f.app.tabs.names, []);
    assert.deepEqual(f.sockets.flatMap(s => f.typed(s)), [], 'nothing is typed into any shell');
  }
});

test('PG3-btop-unused: the model no longer exports the link parser', () => {
  assert.equal('parseLink' in model, false);
  assert.equal('linkMachine' in model, false);
});

// FT2-203-F4 (M40): tabs saved before FT2 (names with no id) are dropped by the constructor, so a page
// that loads locked (Touch ID needed) has them gone from storage before anyone unlocks it.
test('FT2-203-F4: pre-FT2 saved tabs are cleaned on a locked load, before the unlock', async () => {
  const keep = entryOf('alpha/lab-term-1');
  const f = fixture({ me: 'stale', rawTabs: JSON.stringify(['alpha/lab-term-2', 'lab-term-3', keep]) });
  assert.deepEqual(f.stored(), [keep], 'cleaned by the constructor, with no request made');
  assert.equal(f.calls.length, 0);
  await f.app.start();
  await f.settle();
  assert.equal(f.app.mode, 'unlock', 'the page is locked');
  assert.deepEqual(f.stored(), [keep], 'still cleaned while locked');
  assert.equal(f.sockets.length, 0);
  await submit(f);
  await f.settle();
  assert.equal(f.app.mode, 'ready');
  assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-1'], 'after unlock only the saved entry with an id reopens');
  assert.deepEqual(f.stored(), [keep]);
});

// FT2-203-F5 (M37): an ack timer that fires after its socket was replaced sends nothing, on the old
// socket or the new one. The old socket here still reports readyState 1, so only the stale-socket
// check in ack() (not the readyState check) can stop it.
test('FT2-203-F5: an ack timer from a replaced socket sends nothing on either socket', async () => {
  const ID = 'fake-shell-id-0001';
  const sockets = [], timers = [];
  class FakeSocket {
    readyState = 0; sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    send(value) { this.sent.push(value); }
    close() {}
  }
  const c = new Connection({ api: { ticket: async () => ({ ticket: 'fake', id: ID }) }, shell: 'lab-term-1', id: ID,
    host: 'terminal.example', Socket: FakeSocket, later: (fn, delay) => { timers.push({ fn, delay }); return timers.length; }, cancel: () => {},
    onData: (data, done) => done() });
  await c.start();
  const [old] = sockets;
  old.readyState = 1; old.onopen();
  old.onmessage({ data: new Uint8Array(10).buffer });
  const ackTimer = timers.find(t => t.delay === 100);
  assert.ok(ackTimer, 'the ack timer for the first socket is pending');
  // The first socket is replaced (its close is reported while it still reads as open).
  old.onclose({});
  timers.find(t => t.delay === 500).fn();
  await settleTicks();
  assert.equal(sockets.length, 2);
  const fresh = sockets[1];
  fresh.readyState = 1; fresh.onopen();
  ackTimer.fn(); // the timer fires late, after the swap
  const acks = socket => socket.sent.filter(v => typeof v === 'string').map(v => JSON.parse(v)).filter(m => m.type === 'ack');
  assert.deepEqual(acks(old), [], 'nothing on the old socket');
  assert.deepEqual(acks(fresh), [], 'nothing on the new socket');
});
const settleTicks = () => new Promise(resolve => setImmediate(resolve));

// FT2-203-F6 (M39): a sign-in the gateway refuses for a reason that may be temporary shows one exact
// banner, keeps the sign-in form usable for a retry, and the retry clears the banner.
test('FT2-203-F6: a refused sign-in shows the retry banner and the form retries sign-in', async () => {
  const f = fixture({ me: 'unauthorized' });
  await f.app.start();
  assert.equal(f.app.mode, 'signin');
  f.api.signInError = 'forbidden';
  await submit(f);
  assert.equal(f.nodes.message.textContent,
    'Sign-in did not go through. Try again, or choose Pair this device instead if it was removed.');
  assert.equal(f.nodes.message.hidden, false, 'the banner is shown');
  assert.equal(f.nodes['signin-submit'].disabled, false, 'the retry button is usable again');
  assert.equal(f.nodes['signin-submit'].hidden, false);
  assert.equal(f.nodes['signin-submit'].textContent, 'Unlock with Touch ID');
  assert.equal(f.nodes['signin-pair'].hidden, false, 'pairing again is offered');
  assert.equal(f.storage.getItem('terminal-paired'), '1', 'the pairing is kept');
  assert.equal(f.calls.filter(c => c[0] === 'signIn').length, 1);
  // The retry action is the same form: it signs in again, and the banner goes.
  f.api.signInError = null;
  await submit(f);
  assert.equal(f.calls.filter(c => c[0] === 'signIn').length, 2, 'the retry asks the gateway again');
  assert.equal(f.app.mode, 'ready');
  assert.equal(f.nodes.message.hidden, true, 'the banner is gone after the retry');
  assert.equal(f.nodes.message.textContent, '');
});

// DS1-F6: after revoking another device with a save failure, the not-saved message shows only if the
// page is still in the same session once the refreshed device list is back (review 158 M1).
const NOT_SAVED = "Revoked for now, but not saved: a restart could bring this device back. Check the gateway's disk.";
const bravo = { id: 'dev-b', label: 'Bravo tablet', self: false, endorsed: true };

test('DS1-F6: a revoke not saved says so while the session is unchanged', async () => {
  const f = fixture();
  await f.app.start();
  f.api.revokeError = 'not_saved';
  await f.app.revoke(bravo);
  assert.equal(f.nodes.message.textContent, NOT_SAVED);
});

test('DS1-F6: a session change while the device list reloads shows no not-saved message', async () => {
  const f = fixture();
  await f.app.start();
  f.api.revokeError = 'not_saved';
  const devices = f.api.devices;
  let answer;
  f.api.devices = () => new Promise(resolve => { answer = resolve; });
  const revoking = f.app.revoke(bravo);
  await f.settle();
  assert.equal(typeof answer, 'function', 'the list refresh is waiting');
  f.app.signin('unlock'); // the page locks: the session changed
  assert.equal(f.app.mode, 'unlock');
  answer(await devices.call(f.api));
  await revoking;
  await f.settle();
  assert.equal(f.app.mode, 'unlock');
  assert.doesNotMatch(f.nodes.message.textContent, /not saved/i, 'the old session\'s warning never banners the new screen');
  assert.equal(f.nodes.message.textContent, '');
});

// PB-F11: an Approve that finishes after the Devices panel was closed neither reopens it nor reloads
// the list; closing the panel while the list loads keeps it closed.
const phone = { id: 'dev-c', label: 'Charlie phone', self: false, endorsed: false, ownerKeys: [{ kind: 'devicekey', publicKey: 'fake-key' }] };
const devicesCalls = f => f.calls.filter(c => c[0] === 'devices').length;

test('PB-F11: closing the Devices panel before a stale-step-up Approve finishes keeps it closed', async () => {
  const f = fixture();
  await f.app.start();
  await f.app.devices();
  assert.equal(f.nodes.panel.hidden, false, 'the Devices panel is open');
  assert.equal(devicesCalls(f), 1);
  let tries = 0, finish;
  f.api.endorseImpl = () => {
    if (++tries === 1) throw { code: 'stepup_required' }; // the step-up went stale: unlock in place
    return new Promise(resolve => { finish = resolve; });
  };
  const approving = f.app.approve(phone);
  await f.settle();
  assert.equal(tries, 2, 'the second endorse (after the unlock) is waiting');
  f.app.closePanel();
  assert.equal(f.nodes.panel.hidden, true);
  finish({});
  await approving;
  await f.settle();
  assert.equal(f.nodes.panel.hidden, true, 'the panel stays closed');
  assert.equal(devicesCalls(f), 1, 'the list is not loaded again for a closed panel');
});

test('PB-F11: Approve with the panel still open reloads the list', async () => {
  const f = fixture();
  await f.app.start();
  await f.app.devices();
  await f.app.approve(phone);
  assert.equal(devicesCalls(f), 2);
  assert.equal(f.nodes.panel.hidden, false);
});

test('PB-F11: closing the panel while the device list loads keeps it closed', async () => {
  const f = fixture();
  await f.app.start();
  const real = f.api.devices;
  let answer;
  f.api.devices = () => new Promise(resolve => { answer = resolve; });
  const opening = f.app.devices();
  await f.settle();
  f.app.closePanel(); // the user closes the panel while the list is loading
  answer(await real.call(f.api));
  await opening;
  assert.equal(f.nodes.panel.hidden, true, 'the late list does not reopen the closed panel');
});
