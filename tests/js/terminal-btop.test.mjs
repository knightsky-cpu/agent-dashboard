// BT1: the btop deep link. The Machines page opens the terminal at
// #open=<machine>&run=btop; the page opens a new shell there and runs btop once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TerminalApp } from '../../terminal/web/app.mjs';
import { parseLink, linkMachine } from '../../terminal/web/model.mjs';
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
function fixture({ hash = '', me = null, paired = '1', saved = [] } = {}) {
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }), styleSheets: [] };
  const calls = [], sockets = [], connections = [], replaced = [];
  const location = { host: 'terminal.example', origin: 'https://terminal.example', pathname: '/', search: '', hash };
  const history = { state: null, replaceState(state, title, url) { replaced.push(url); location.hash = ''; } };
  const listeners = {};
  const window = { innerHeight: 600, location, history,
    addEventListener: (type, listener) => { (listeners[type] ??= []).push(listener); },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} };
  const store = { 'terminal-paired': paired, 'terminal-tabs': JSON.stringify(saved.map(entryOf)) };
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
    async signIn() { calls.push(['signIn']); session = null; },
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
  return { app, nodes, api, calls, sockets, connections, replaced, location, settle, typed, fire, socketFor, open,
    created: () => calls.filter(c => c[0] === 'create') };
}
const submit = f => f.nodes['signin-form'].onsubmit({ preventDefault() {} });

test('a btop link opens a new shell on that machine and types btop and Enter once it connects', async () => {
  const f = fixture({ hash: '#open=beta&run=btop' });
  await f.app.start();
  await f.settle();
  assert.deepEqual(f.created(), [['create', 'beta']], 'one new shell, on beta');
  assert.deepEqual(f.app.tabs.names, ['beta/lab-term-101']);
  assert.equal(f.app.tabs.current, 'beta/lab-term-101', 'the new tab is in front');
  assert.equal(f.connections.length, 1);
  assert.equal(f.connections[0].machine, 'beta');
  assert.equal(f.connections[0].shell, 'lab-term-101');
  assert.equal(f.sockets.length, 1);
  assert.deepEqual(f.typed(f.sockets[0]), [], 'nothing is typed before the shell connects');
  f.sockets[0].open();
  assert.deepEqual(f.typed(f.sockets[0]), ['btop\r']);
});

test('a btop link for the hub opens the hub\'s own shell, naming no machine', async () => {
  const f = fixture({ hash: '#open=alpha&run=btop' });
  await f.app.start();
  await f.settle();
  assert.deepEqual(f.created(), [['create', undefined]]);
  assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-101']);
  f.sockets[0].open();
  assert.deepEqual(f.typed(f.sockets[0]), ['btop\r']);
});

test('btop runs once: not again on a reconnect, a later start or a second connect', async () => {
  const f = fixture({ hash: '#open=beta&run=btop' });
  await f.app.start();
  await f.settle();
  f.sockets[0].open();
  f.sockets[0].close();
  await f.connections[0].retryLater();
  await f.settle();
  assert.equal(f.sockets.length, 2, 'the connection reconnected');
  f.sockets[1].open();
  assert.deepEqual(f.typed(f.sockets[1]), [], 'a reconnect types nothing');
  // The page comes back from the back-forward cache: start runs again.
  await f.app.start();
  await f.settle();
  assert.equal(f.created().length, 1, 'no second shell');
  assert.deepEqual(f.sockets.flatMap(s => f.typed(s)), ['btop\r']);
});

test('the hash is cleared at once with history.replaceState, before any request', async () => {
  const f = fixture({ hash: '#open=beta&run=btop' });
  assert.deepEqual(f.replaced, ['/'], 'cleared as the page loads');
  assert.equal(f.calls.length, 0, 'before the session is even checked');
  assert.equal(f.location.hash, '');
  await f.app.start();
  assert.deepEqual(f.replaced, ['/'], 'cleared once');
});

test('clearing keeps the path and query of the page', async () => {
  const f = fixture({ hash: '#open=beta&run=btop' });
  assert.deepEqual(f.replaced, ['/']);
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const replaced = [];
  const location = { host: 'terminal.example', origin: 'https://terminal.example', pathname: '/terminal/', search: '?a=1', hash: '#open=beta&run=btop' };
  // eslint-disable-next-line no-new
  new TerminalApp({ document: { getElementById: id => nodes[id], createElement: () => new Element(), styleSheets: [] },
    window: { innerHeight: 600, location, history: { state: null, replaceState: (s, t, url) => replaced.push(url) }, addEventListener: () => {} },
    api: {}, storage: null, createPane: () => ({}) });
  assert.deepEqual(replaced, ['/terminal/?a=1']);
});

test('a reload after the link (no hash) runs nothing', async () => {
  const f = fixture({ hash: '' });
  await f.app.start();
  await f.settle();
  assert.deepEqual(f.replaced, [], 'no hash, nothing to clear');
  assert.equal(f.created().length, 0);
  assert.equal(f.calls.some(c => c[0] === 'machines'), false, 'no machine list is asked for');
});

test('run accepts only btop: any other command opens nothing', async () => {
  for (const run of ['rm', 'top', 'BTOP', 'btop ', ' btop', 'htop', 'bash', '']) {
    const f = fixture({ hash: `#open=beta&run=${encodeURIComponent(run)}` });
    await f.app.start();
    await f.settle();
    assert.equal(f.created().length, 0, `run=${JSON.stringify(run)}`);
    assert.equal(f.connections.length, 0, `run=${JSON.stringify(run)}`);
    assert.deepEqual(f.replaced, ['/'], `run=${JSON.stringify(run)} is still cleared`);
  }
});

test('a machine the hub does not list opens nothing', async () => {
  for (const machine of ['delta', 'betas', 'beta ', '', 'alpha/beta', '../beta']) {
    const f = fixture({ hash: `#open=${encodeURIComponent(machine)}&run=btop` });
    await f.app.start();
    await f.settle();
    assert.equal(f.created().length, 0, `open=${JSON.stringify(machine)}`);
    assert.equal(f.connections.length, 0, `open=${JSON.stringify(machine)}`);
    assert.deepEqual(f.replaced, ['/']);
  }
});

test('a listed machine whose name cannot make a tab opens no shell', async () => {
  for (const name of ['beta.lab', 'b'.repeat(25)]) {
    const f = fixture({ hash: `#open=${name}&run=btop` });
    f.api.machines = async () => ({ machines: [{ name: 'alpha', online: true, local: true }, { name, online: true, local: false }] });
    await f.app.start();
    await f.settle();
    assert.equal(f.created().length, 0, `${name}: no shell is left running without a tab`);
  }
});

test('the two keys may come in either order', async () => {
  const f = fixture({ hash: '#run=btop&open=beta' });
  await f.app.start();
  await f.settle();
  assert.deepEqual(f.created(), [['create', 'beta']]);
});

test('hostile hashes open nothing and are cleared', async () => {
  const hostile = [
    '#open=beta&run=rm',
    '#open=beta&run=rm%20-rf%20~',
    '#open=beta&run=btop%0Drm',
    '#open=beta&run=btop%0D%0Arm%20-rf%20~',
    '#open=beta&run=btop%3Brm',
    '#open=beta&run=btop+rm',
    '#open=beta&run=btop%00',
    '#open=beta&run=btop&run=rm',
    '#open=beta&run=rm&run=btop',
    '#open=beta&run=btop&run=btop',
    '#open=beta&open=alpha&run=btop',
    '#open=beta%2Fevil&run=btop',
    '#open=beta%0D&run=btop',
    '#open=beta',
    '#run=btop',
    '#open=beta&run=btop&cmd=rm',
    '#open=beta;run=btop',
    '#open=beta&run=bt%6Fp%0A',
    '#open=beta&run=%E2%80%8Bbtop',
    '#open%3Dbeta%26run%3Dbtop',
  ];
  for (const hash of hostile) {
    const f = fixture({ hash });
    await f.app.start();
    await f.settle();
    assert.equal(f.created().length, 0, hash);
    assert.equal(f.connections.length, 0, hash);
    assert.deepEqual(f.replaced, ['/'], `${hash} is cleared`);
    assert.equal(f.app.mode, 'ready', `${hash} leaves the page usable`);
  }
});

test('what is typed is the allow-listed command itself, never text from the hash', async () => {
  // Percent-encoding that decodes to exactly "btop" is the same command; the page types its own constant.
  const f = fixture({ hash: '#open=beta&run=%62top' });
  await f.app.start();
  await f.settle();
  assert.equal(f.created().length, 1);
  f.sockets[0].open();
  assert.deepEqual(f.typed(f.sockets[0]), ['btop\r']);
});

test('signed out: the link waits for sign-in, then opens the shell and runs btop', async () => {
  const f = fixture({ hash: '#open=beta&run=btop', me: 'unauthorized' });
  await f.app.start();
  await f.settle();
  assert.equal(f.app.mode, 'signin');
  assert.deepEqual(f.replaced, ['/'], 'cleared even while signed out');
  assert.equal(f.created().length, 0, 'nothing opens before sign-in');
  assert.equal(f.calls.some(c => c[0] === 'machines'), false);
  await submit(f);
  await f.settle();
  assert.ok(f.calls.findIndex(c => c[0] === 'signIn') < f.calls.findIndex(c => c[0] === 'create'), 'sign-in comes first');
  assert.deepEqual(f.created(), [['create', 'beta']]);
  f.sockets[0].open();
  assert.deepEqual(f.typed(f.sockets[0]), ['btop\r']);
});

test('a page that needs unlocking keeps the link until Touch ID succeeds', async () => {
  const f = fixture({ hash: '#open=beta&run=btop', me: 'stepup_required' });
  await f.app.start();
  await f.settle();
  assert.equal(f.app.mode, 'unlock');
  assert.equal(f.created().length, 0);
  await submit(f);
  await f.settle();
  assert.deepEqual(f.created(), [['create', 'beta']]);
});

test('the link opens after the saved tabs are restored and is the tab in front', async () => {
  const f = fixture({ hash: '#open=beta&run=btop', saved: ['alpha/lab-term-1'] });
  await f.app.start();
  await f.settle();
  assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-1', 'beta/lab-term-101']);
  assert.equal(f.app.tabs.current, 'beta/lab-term-101');
});

test('with six tabs open the link starts no shell and says why', async () => {
  const saved = Array.from({ length: 6 }, (_, i) => `alpha/lab-term-${i + 1}`);
  const f = fixture({ hash: '#open=beta&run=btop', saved });
  f.api.shells = async () => ({ machine: 'alpha', max: 8, shells: saved.map(key => ({ name: key.split('/')[1], attached: false })) });
  await f.app.start();
  await f.settle();
  assert.equal(f.app.tabs.names.length, 6);
  assert.equal(f.created().length, 0, 'no shell is left running without a tab');
  assert.match(f.nodes.message.textContent, /six/i);
});

// BT1c (review 189): the first ready session takes the link before it waits; a lock during
// the wait loses it, and the session after the unlock opens nothing (the user clicks btop again).
test('a lock while the machine list is loading loses the link: the new session opens nothing', async () => {
  const f = fixture({ hash: '#open=beta&run=btop' });
  let answer;
  const machines = f.api.machines;
  f.api.machines = () => { f.calls.push(['machines']); return new Promise(resolve => { answer = resolve; }); };
  const starting = f.app.start();
  await f.settle();
  f.app.handleError({ code: 'stepup_required' }); // the session needs Touch ID again
  answer(await machines());
  await starting;
  await f.settle();
  assert.equal(f.created().length, 0, 'the old session opens nothing');
  f.api.machines = machines;
  await submit(f);
  await f.settle();
  assert.equal(f.app.mode, 'ready');
  assert.equal(f.created().length, 0, 'the new session opens nothing either');
  assert.equal(f.connections.length, 0);
});

test('a lock while the shell is starting opens no tab in the new session', async () => {
  const f = fixture({ hash: '#open=beta&run=btop' });
  let made;
  f.api.createShell = machine => { f.calls.push(['create', machine]); return new Promise(resolve => { made = resolve; }); };
  const starting = f.app.start();
  await f.settle();
  assert.equal(f.created().length, 1);
  f.app.handleError({ code: 'stepup_required' });
  // Touch ID succeeds before the old start answers (as in review 153 F3 for "+ new").
  await submit(f);
  await f.settle();
  assert.equal(f.app.mode, 'ready');
  made({ name: 'lab-term-101' });
  await starting;
  await f.settle();
  assert.equal(f.connections.length, 0, 'the old start opens no tab in the new session');
  assert.deepEqual(f.app.tabs.names, []);
  assert.equal(f.created().length, 1, 'the link is used up once its shell was asked for');
});

// BT1b, review 185 F1, and BT1c, review 189: the link is used up by the first attempt in a
// ready session, whatever happens, a lock that interrupts the wait included.
const failures = [{ code: 'http_error' }, new TypeError('Failed to fetch')];

test('a machine list that fails without locking uses the link up: a later unlock opens nothing', async () => {
  for (const failure of failures) {
    const f = fixture({ hash: '#open=beta&run=btop' });
    const machines = f.api.machines;
    f.api.machines = async () => { f.calls.push(['machines']); throw failure; };
    await f.app.start();
    await f.settle();
    assert.equal(f.app.mode, 'ready', `${failure.code ?? failure.name}: the page stays usable`);
    assert.notEqual(f.nodes.message.textContent, '', 'the failure is shown');
    f.api.machines = machines;
    f.app.handleError({ code: 'stepup_required' }); // later, the session needs Touch ID
    await submit(f);
    await f.settle();
    assert.equal(f.app.mode, 'ready');
    assert.equal(f.created().length, 0, `${failure.code ?? failure.name}: no shell long after the click`);
    assert.equal(f.connections.length, 0);
  }
});

test('a machine list that fails without locking uses the link up: a page back from the cache opens nothing', async () => {
  for (const failure of failures) {
    const f = fixture({ hash: '#open=beta&run=btop' });
    const machines = f.api.machines;
    f.api.machines = async () => { f.calls.push(['machines']); throw failure; };
    await f.app.start();
    await f.settle();
    f.api.machines = machines;
    await f.fire('pagehide');
    await f.fire('pageshow', { persisted: true });
    await f.settle();
    assert.equal(f.app.mode, 'ready');
    assert.equal(f.created().length, 0, `${failure.code ?? failure.name}: no shell long after the click`);
    assert.equal(f.connections.length, 0);
  }
});

test('leaving the page while the machine list loads uses the link up', async () => {
  const f = fixture({ hash: '#open=beta&run=btop' });
  let answer;
  const machines = f.api.machines;
  f.api.machines = () => { f.calls.push(['machines']); return new Promise(resolve => { answer = resolve; }); };
  const starting = f.app.start();
  await f.settle();
  await f.fire('pagehide'); // not a lock
  answer(await machines());
  await starting;
  f.api.machines = machines;
  await f.fire('pageshow', { persisted: true });
  await f.settle();
  assert.equal(f.app.mode, 'ready');
  assert.equal(f.created().length, 0);
});

test('a machine list refused with a lock loses the link: nothing opens after the unlock', async () => {
  for (const code of ['stepup_required', 'unauthorized']) {
    const f = fixture({ hash: '#open=beta&run=btop' });
    const machines = f.api.machines;
    f.api.machines = async () => { f.calls.push(['machines']); throw { code }; };
    await f.app.start();
    await f.settle();
    assert.notEqual(f.app.mode, 'ready', `${code} locks the page`);
    f.api.machines = machines;
    await submit(f);
    await f.settle();
    assert.equal(f.app.mode, 'ready', code);
    assert.equal(f.created().length, 0, `${code}: the link was taken before the wait and is gone`);
    assert.equal(f.calls.filter(c => c[0] === 'machines').length, 1, `${code}: the new session asks for no machine list`);
    await f.fire('pagehide');
    await f.fire('pageshow', { persisted: true });
    await f.settle();
    assert.equal(f.created().length, 0, `${code}: nor later`);
  }
});

test('the machine not listed, or a full tab row, uses the link up for good', async () => {
  const f = fixture({ hash: '#open=delta&run=btop' });
  await f.app.start();
  await f.settle();
  f.api.machines = async () => ({ machines: [{ name: 'alpha', online: true, local: true }, { name: 'delta', online: true, local: false }] });
  await f.fire('pagehide');
  await f.fire('pageshow', { persisted: true });
  await f.settle();
  assert.equal(f.created().length, 0, 'a machine that appears later opens nothing');
  const saved = Array.from({ length: 6 }, (_, i) => `alpha/lab-term-${i + 1}`);
  const g = fixture({ hash: '#open=beta&run=btop', saved });
  g.api.shells = async () => ({ machine: 'alpha', max: 8, shells: saved.map(key => ({ name: key.split('/')[1], attached: false })) });
  await g.app.start();
  await g.settle();
  g.app.detach(saved[0]);
  await g.fire('pagehide');
  await g.fire('pageshow', { persisted: true });
  await g.settle();
  assert.equal(g.created().length, 0, 'a tab freed later opens nothing');
});

// Review 185 F2: only the allow-list's own keys, never what every object inherits.
test('run names an object\'s inherited members: refused', async () => {
  for (const run of ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty', 'isPrototypeOf', '__defineGetter__']) {
    assert.equal(parseLink(`#open=beta&run=${run}`), null, run);
    const f = fixture({ hash: `#open=beta&run=${run}` });
    await f.app.start();
    await f.settle();
    assert.equal(f.created().length, 0, run);
  }
});

// Review 185 F3: the gateway's /api/me answers HTTP 200 { stepUpFresh: false } for a
// session that needs Touch ID; the link waits for the unlock.
test('a session that is not fresh (the real /api/me answer) asks nothing until Touch ID succeeds', async () => {
  const f = fixture({ hash: '#open=beta&run=btop', me: 'stale' });
  await f.app.start();
  await f.settle();
  assert.equal(f.app.mode, 'unlock');
  assert.equal(f.calls.some(c => c[0] === 'machines'), false, 'no machine list before the unlock');
  assert.equal(f.created().length, 0, 'no shell before the unlock');
  await submit(f);
  await f.settle();
  const unlock = f.calls.findIndex(c => c[0] === 'unlock');
  assert.ok(unlock >= 0 && unlock < f.calls.findIndex(c => c[0] === 'machines'), 'Touch ID comes first');
  assert.deepEqual(f.created(), [['create', 'beta']]);
  f.socketFor('lab-term-101').open();
  assert.deepEqual(f.typed(f.socketFor('lab-term-101')), ['btop\r']);
});

// Review 185 F4: btop goes to the new shell's own connection only.
test('switching tabs before the new shell connects: btop goes to the new shell only', async () => {
  const f = fixture({ hash: '#open=beta&run=btop', saved: ['alpha/lab-term-1'] });
  await f.app.start();
  await f.settle();
  const alpha = f.socketFor('lab-term-1'), beta = f.socketFor('lab-term-101');
  alpha.open();
  f.app.select('alpha/lab-term-1');
  assert.equal(f.app.tabs.current, 'alpha/lab-term-1');
  beta.open();
  assert.deepEqual(f.typed(beta), ['btop\r']);
  assert.deepEqual(f.typed(alpha), [], 'nothing typed into the tab in front');
});

test('detaching the new tab before it connects types nothing, then or on a reopen', async () => {
  const f = fixture({ hash: '#open=beta&run=btop', saved: ['alpha/lab-term-1'] });
  await f.app.start();
  await f.settle();
  const alpha = f.socketFor('lab-term-1'), beta = f.socketFor('lab-term-101');
  alpha.open();
  f.app.detach('beta/lab-term-101');
  beta.open();
  await f.open('beta/lab-term-101');
  await f.settle();
  const again = f.socketFor('lab-term-101');
  assert.notEqual(again, beta, 'the reopen has its own socket');
  again.open();
  assert.deepEqual(f.sockets.flatMap(s => f.typed(s)), [], 'nothing typed anywhere');
});

test('a lock before the new shell connects types nothing, then or after the unlock', async () => {
  const f = fixture({ hash: '#open=beta&run=btop', saved: ['alpha/lab-term-1'] });
  f.api.shells = async machine => ({ machine: machine ?? 'alpha', max: 8,
    shells: [{ name: 'lab-term-1', attached: false }, { name: 'lab-term-101', attached: false }] });
  await f.app.start();
  await f.settle();
  const beta = f.socketFor('lab-term-101');
  f.app.handleError({ code: 'stepup_required' });
  beta.open();
  await submit(f);
  await f.settle();
  assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-1', 'beta/lab-term-101'], 'both tabs come back');
  for (const shell of ['lab-term-1', 'lab-term-101']) f.socketFor(shell).open();
  assert.notEqual(f.socketFor('lab-term-101'), beta);
  assert.deepEqual(f.sockets.flatMap(s => f.typed(s)), [], 'nothing typed anywhere');
  assert.equal(f.created().length, 1);
});

// Review 185 F5: a typed command only ever goes to a connection this call starts.
test('open() with onConnected never types into a pane that is already open for that name', async () => {
  const f = fixture();
  await f.app.start();
  await f.settle();
  await f.open('beta/lab-term-1');
  await f.settle();
  const first = f.socketFor('lab-term-1');
  first.open();
  let called = 0;
  await f.open('beta/lab-term-1', { onConnected: connection => { called++; connection.send('btop\r'); } });
  await f.settle();
  assert.equal(f.sockets.length, 1, 'the live pane is reused');
  first.close();
  await f.connections[0].retryLater();
  await f.settle();
  f.socketFor('lab-term-1').open();
  assert.equal(called, 0);
  assert.deepEqual(f.sockets.flatMap(s => f.typed(s)), []);
});

// Review 185 F6: the hash is read once, when the page loads.
test('a hash set after the page loaded is never read', async () => {
  const f = fixture();
  await f.app.start();
  await f.settle();
  f.location.hash = '#open=beta&run=btop';
  await f.app.start();
  await f.fire('pagehide');
  await f.fire('pageshow', { persisted: true });
  await f.settle();
  assert.equal(f.created().length, 0);
  const g = fixture({ hash: '#open=beta&run=btop' });
  await g.app.start();
  await g.settle();
  g.location.hash = '#open=alpha&run=btop';
  await g.app.start();
  await g.settle();
  assert.deepEqual(g.created(), [['create', 'beta']], 'only the link the page loaded with');
});

// Review 185 F7: the shape check itself takes exactly the two keys, with a machine string.
test('parseLink takes exactly two parameters, open and run', () => {
  assert.deepEqual(parseLink('#open=beta&run=btop'), { machine: 'beta', keys: 'btop\r' });
  assert.deepEqual(parseLink('open=beta&run=btop'), { machine: 'beta', keys: 'btop\r' });
  for (const hash of ['#open%2Crun=1', '#open%2Crun=btop', '#open%2Crun', '#open,run=btop', '#run%2Copen=btop',
    '#open=beta&run=btop&open=beta', '#open=beta&run=btop&run=btop', '#open=beta&run=btop&=', '#&open=beta&run=btop&x',
    '#open&run=btop', '#open=&run=btop', '', '#', null, undefined]) {
    assert.equal(parseLink(hash), null, String(hash));
  }
});

// The lead's BT1b addition: the Machines page sends its own machine id, which may differ in
// case from the hub's name. Exactly one hub machine must match; the hub's name is used after.
test('a link in another case opens the hub\'s machine under the hub\'s own name', async () => {
  const f = fixture({ hash: '#open=kilo-2&run=btop' });
  f.api.machines = async () => { f.calls.push(['machines']); return { machines: [{ name: 'alpha', online: true, local: true },
    { name: 'Kilo-2', online: true, local: false }] }; };
  await f.app.start();
  await f.settle();
  assert.deepEqual(f.created(), [['create', 'Kilo-2']], 'the shell is made on the hub\'s name');
  assert.deepEqual(f.app.tabs.names, ['Kilo-2/lab-term-101'], 'the tab uses the hub\'s name');
  assert.equal(f.connections[0].machine, 'Kilo-2', 'and so does the connection');
  f.socketFor('lab-term-101').open();
  assert.deepEqual(f.typed(f.socketFor('lab-term-101')), ['btop\r']);
  const g = fixture({ hash: '#open=BETA&run=btop' });
  await g.app.start();
  await g.settle();
  assert.deepEqual(g.created(), [['create', 'beta']]);
  assert.deepEqual(g.app.tabs.names, ['beta/lab-term-101']);
});

test('the hub itself named in another case opens the hub\'s own shell, naming no machine', async () => {
  const f = fixture({ hash: '#open=ALPHA&run=btop' });
  await f.app.start();
  await f.settle();
  assert.deepEqual(f.created(), [['create', undefined]]);
  assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-101']);
  assert.equal(f.connections[0].machine, undefined);
});

test('two hub machines that differ only in case: the link opens nothing', async () => {
  for (const link of ['kilo', 'KILO', 'Kilo']) {
    const f = fixture({ hash: `#open=${link}&run=btop` });
    f.api.machines = async () => { f.calls.push(['machines']); return { machines: [{ name: 'alpha', online: true, local: true },
      { name: 'kilo', online: true, local: false }, { name: 'KILO', online: true, local: false }] }; };
    await f.app.start();
    await f.settle();
    assert.equal(f.created().length, 0, link);
    assert.equal(f.connections.length, 0, link);
  }
});

test('a hub name that only matches through Unicode case folding opens nothing', async () => {
  // U+212A KELVIN SIGN lowercases to "k"; such a name cannot make a tab.
  const f = fixture({ hash: '#open=kilo&run=btop' });
  f.api.machines = async () => { f.calls.push(['machines']); return { machines: [{ name: 'alpha', online: true, local: true },
    { name: 'Kilo', online: true, local: false }] }; };
  await f.app.start();
  await f.settle();
  assert.equal(f.created().length, 0);
});

// BT1c, review 189: the first start() that reaches the ready page takes the link before
// it waits (BT1d: in the same step that makes it ready), and nothing puts it back.
// Leaving the page drops a link not yet taken.
const hubList = () => ({ machines: [{ name: 'alpha', online: true, local: true },
  { name: 'beta', online: true, local: false }, { name: 'gamma', online: false, local: false }] });
const hubShells = () => ({ machine: 'alpha', max: 8, shells: [{ name: 'lab-term-1', attached: false }] });
// Makes an API method wait until the test answers each call; release() puts the fixture's own back.
function hold(f, method) {
  const own = f.api[method], held = [];
  f.api[method] = (...args) => { f.calls.push([method, ...args]); return new Promise((resolve, reject) => held.push({ resolve, reject })); };
  return { held, release: () => { f.api[method] = own; } };
}
const fresh = f => { f.api.me = async () => { f.calls.push(['me']); return { stepUpFresh: true, machine: 'alpha' }; }; };
const asks = (f, name) => f.calls.filter(c => c[0] === name).length;

test('review 189 F1: leaving the page while the saved tabs are restored drops the link; back from the cache, nothing is typed', async () => {
  const f = fixture({ hash: '#open=beta&run=btop', saved: ['alpha/lab-term-1'] });
  const shells = hold(f, 'shells');
  const starting = f.app.start();
  await f.settle();
  assert.equal(f.app.mode, 'ready', 'signed in, restoring the saved tabs');
  assert.equal(shells.held.length, 1);
  await f.fire('pagehide');
  shells.held[0].resolve(hubShells());
  await starting;
  shells.release();
  await f.fire('pageshow', { persisted: true });
  await f.settle();
  for (const socket of f.sockets) socket.open();
  assert.equal(f.app.mode, 'ready');
  assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-1'], 'the saved tab comes back');
  assert.deepEqual(f.created(), [], 'no shell');
  assert.equal(asks(f, 'machines'), 0, 'no machine list');
  assert.deepEqual(f.sockets.flatMap(s => f.typed(s)), [], 'nothing typed');
});

test('review 189 F1: leaving the page before sign-in drops a link not yet taken', async () => {
  for (const me of ['unauthorized', 'stepup_required', 'stale', 'killed', 'key_reset', 'http_error']) {
    const f = fixture({ hash: '#open=beta&run=btop', me });
    await f.app.start();
    await f.settle();
    assert.notEqual(f.app.mode, 'ready', me);
    fresh(f);
    await f.fire('pagehide');
    await f.fire('pageshow', { persisted: true });
    await f.settle();
    assert.equal(f.app.mode, 'ready', me);
    assert.equal(f.created().length, 0, `${me}: nothing opens back from the cache`);
    assert.equal(asks(f, 'machines'), 0, me);
  }
});

test('a failure before the page is ready keeps the link for the first ready page (Continue)', async () => {
  const f = fixture({ hash: '#open=beta&run=btop', me: 'http_error' });
  await f.app.start();
  await f.settle();
  assert.notEqual(f.app.mode, 'ready');
  fresh(f);
  await submit(f);
  await f.settle();
  assert.equal(f.app.mode, 'ready');
  assert.deepEqual(f.created(), [['create', 'beta']]);
});

test('review 189 F1: leaving and coming back before the machine list answers opens nothing', async () => {
  for (const old of ['resolve', 'reject']) {
    const f = fixture({ hash: '#open=beta&run=btop' });
    const machines = hold(f, 'machines');
    const starting = f.app.start();
    await f.settle();
    assert.equal(machines.held.length, 1);
    await f.fire('pagehide');
    machines.release();
    await f.fire('pageshow', { persisted: true });
    await f.settle();
    if (old === 'resolve') machines.held[0].resolve(hubList()); else machines.held[0].reject(new TypeError('Failed to fetch'));
    await starting;
    await f.settle();
    assert.equal(f.app.mode, 'ready', old);
    assert.equal(f.created().length, 0, old);
    assert.equal(asks(f, 'machines'), 1, `${old}: the page back from the cache asks for no machine list`);
    assert.equal(f.nodes.message.textContent, '', `${old}: the old answer banners nothing`);
  }
});

test('review 189 F5: a machine list that fails after the page was left opens nothing after the unlock that follows', async () => {
  for (const failure of [new TypeError('Failed to fetch'), { code: 'http_error' }, { code: 'stepup_required' }]) {
    const name = failure.code ?? failure.name;
    const f = fixture({ hash: '#open=beta&run=btop' });
    const machines = hold(f, 'machines');
    const starting = f.app.start();
    await f.settle();
    await f.fire('pagehide');
    machines.release();
    const me = f.api.me;
    f.api.me = async () => { f.calls.push(['me']); return { stepUpFresh: false, machine: 'alpha' }; };
    await f.fire('pageshow', { persisted: true });
    await f.settle();
    assert.equal(f.app.mode, 'unlock', name);
    machines.held[0].reject(failure);
    await starting;
    await f.settle();
    assert.equal(f.app.mode, 'unlock', `${name}: the old failure changes nothing`);
    f.api.me = me;
    await submit(f);
    await f.settle();
    assert.equal(f.app.mode, 'ready', name);
    assert.equal(f.created().length, 0, `${name}: nothing opens after the unlock`);
    assert.equal(f.connections.length, 0, name);
  }
});

test('the switched-off screen loses the link, whether it was taken or not', async () => {
  // Taken: the machine list is refused because the terminal was switched off.
  const f = fixture({ hash: '#open=beta&run=btop' });
  const machines = f.api.machines;
  f.api.machines = async () => { f.calls.push(['machines']); throw { code: 'killed' }; };
  await f.app.start();
  await f.settle();
  assert.equal(f.app.mode, 'killed');
  f.api.machines = machines;
  await f.fire('pagehide');
  await f.fire('pageshow', { persisted: true });
  await f.settle();
  assert.equal(f.app.mode, 'ready');
  assert.equal(f.created().length, 0, 'taken: gone');
  await f.app.start();
  await f.settle();
  assert.equal(f.created().length, 0, 'taken: gone for good');
});

test('review 189 F2 and F6: a machine list from before a lock that answers after the unlock changes nothing', async () => {
  const answers = [['resolve'], ['reject', { code: 'stepup_required' }], ['reject', { code: 'unauthorized' }],
    ['reject', { code: 'http_error' }], ['reject', new TypeError('Failed to fetch')]];
  for (const [how, failure] of answers) {
    const name = failure ? failure.code ?? failure.name : how;
    const f = fixture({ hash: '#open=beta&run=btop', saved: ['alpha/lab-term-1'] });
    const machines = hold(f, 'machines');
    const starting = f.app.start();
    await f.settle();
    assert.equal(machines.held.length, 1);
    f.app.handleError({ code: 'stepup_required' });
    machines.release();
    await submit(f);
    await f.settle();
    assert.equal(f.app.mode, 'ready', name);
    assert.equal(f.created().length, 0, `${name}: the link was taken before the wait, so the new session opens nothing`);
    assert.equal(asks(f, 'machines'), 1, `${name}: and asks for no machine list`);
    if (how === 'resolve') machines.held[0].resolve(hubList()); else machines.held[0].reject(failure);
    await starting;
    await f.settle();
    assert.equal(f.app.mode, 'ready', `${name}: the old answer locks nothing`);
    assert.equal(f.nodes.message.textContent, '', `${name}: and banners nothing`);
    assert.equal(f.created().length, 0, `${name}: and opens nothing`);
    assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-1'], name);
  }
});

test('review 189 F2: an old machine list that answers while the unlocked session restores changes nothing', async () => {
  for (const old of ['resolve', 'reject']) {
    const f = fixture({ hash: '#open=beta&run=btop', saved: ['alpha/lab-term-1'] });
    const machines = hold(f, 'machines');
    const starting = f.app.start();
    await f.settle();
    f.app.handleError({ code: 'stepup_required' });
    machines.release();
    const shells = hold(f, 'shells');
    const unlocking = submit(f);
    await f.settle();
    assert.equal(f.app.mode, 'ready');
    assert.equal(shells.held.length, 1, 'the new session is restoring');
    if (old === 'resolve') machines.held[0].resolve(hubList()); else machines.held[0].reject({ code: 'stepup_required' });
    await starting;
    await f.settle();
    shells.held[0].resolve(hubShells());
    shells.release();
    await unlocking;
    await f.settle();
    assert.equal(f.app.mode, 'ready', old);
    assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-1'], old);
    assert.equal(f.created().length, 0, old);
    assert.equal(asks(f, 'machines'), 1, old);
    assert.equal(f.nodes.message.textContent, '', old);
  }
});

test('review 189 F7: every lock screen during the machine list wait loses the link', async () => {
  const lockScreens = [['unauthorized', '1', 'signin'], ['unauthorized', '', 'enroll'], ['key_reset', '1', 'enroll'],
    ['stepup_required', '1', 'unlock'], ['killed', '1', 'killed']];
  for (const [code, paired, screen] of lockScreens) {
    for (const old of ['resolve', 'reject']) {
      const name = `${code}/${screen}/${old}`;
      const f = fixture({ hash: '#open=beta&run=btop', paired });
      const machines = hold(f, 'machines');
      const starting = f.app.start();
      await f.settle();
      f.app.handleError({ code });
      assert.equal(f.app.mode, screen, name);
      if (old === 'resolve') machines.held[0].resolve(hubList()); else machines.held[0].reject(new TypeError('Failed to fetch'));
      await starting;
      await f.settle();
      assert.equal(f.created().length, 0, `${name}: the old session opens nothing`);
      machines.release();
      // The sign-in, pairing or unlock that follows reaches the ready page.
      await f.app.start();
      await f.settle();
      assert.equal(f.app.mode, 'ready', name);
      assert.equal(f.created().length, 0, `${name}: the new session opens nothing`);
      assert.equal(asks(f, 'machines'), 1, name);
    }
  }
});

test('review 189 F4: odd hub machine names are never matched or used', async () => {
  const list = async () => ({ machines: [{ name: 'alpha', online: true, local: true }, { name: null, online: true },
    { name: undefined, online: true }, { name: 123, online: true }, { name: '', online: true }, { online: true },
    { name: 'beta', online: true, local: false }] });
  const f = fixture({ hash: '#open=beta&run=btop' });
  f.api.machines = list;
  await f.app.start();
  await f.settle();
  assert.deepEqual(f.created(), [['create', 'beta']], 'the one good name still matches');
  for (const link of ['null', 'undefined', '123', 'NULL', 'Undefined']) {
    const g = fixture({ hash: `#open=${link}&run=btop` });
    g.api.machines = list;
    await g.app.start();
    await g.settle();
    assert.equal(g.created().length, 0, link);
    assert.equal(g.connections.length, 0, link);
  }
  assert.equal(linkMachine([null, undefined, 123, '', {}, 'beta'], 'beta'), 'beta');
  assert.equal(linkMachine([123], '123'), null);
  assert.equal(linkMachine([null], 'null'), null);
  assert.equal(linkMachine([undefined], 'undefined'), null);
  assert.equal(linkMachine([['beta']], 'beta'), null);
});

test('review 189 F3: linkMachine checks its own arguments', () => {
  assert.equal(linkMachine(['beta'], 'beta'), 'beta');
  assert.equal(linkMachine(['Beta'], 'BETA'), 'Beta', 'the hub\'s own name');
  assert.equal(linkMachine(['kilo'], 'Kilo'), null, 'a link name that only matches through Unicode case folding');
  assert.equal(linkMachine(['null'], null), null);
  assert.equal(linkMachine(['undefined'], undefined), null);
  assert.equal(linkMachine(['123'], 123), null);
  assert.equal(linkMachine(['beta'], ['beta']), null, 'an array is not a name');
  assert.equal(linkMachine(['beta.lab'], 'beta.lab'), null, 'a name that cannot make a tab');
  assert.equal(linkMachine('beta', 'beta'), null, 'the names must be a list');
  assert.equal(linkMachine(null, 'beta'), null);
  assert.equal(linkMachine({ filter: () => ['beta'] }, 'beta'), null, 'a look-alike list is refused');
});

test('review 189 F8: parseLink refuses a leading "?" and empty "&" parts', async () => {
  for (const hash of ['#?open=beta&run=btop', '?open=beta&run=btop', '#?run=btop&open=beta', '#&open=beta&run=btop',
    '&open=beta&run=btop', '#open=beta&run=btop&', '#open=beta&&run=btop', '#&run=btop&open=beta']) {
    assert.equal(parseLink(hash), null, hash);
    const f = fixture({ hash });
    await f.app.start();
    await f.settle();
    assert.equal(f.created().length, 0, hash);
    assert.deepEqual(f.replaced, ['/'], `${hash} is cleared`);
    assert.equal(f.app.mode, 'ready', hash);
  }
  assert.deepEqual(parseLink('#run=btop&open=beta'), { machine: 'beta', keys: 'btop\r' });
});

// BT1d (review 190): the first ready page takes the link in the same step that makes it
// ready, before the saved tabs are restored, and passes it to openLink, which checks the
// session is still live before and after every wait. Only the first sign-in or unlock
// screen the page needs keeps a link not yet taken; any other screen drops it.
const lockScreen = { unauthorized: 'signin', stepup_required: 'unlock', key_reset: 'enroll', killed: 'killed' };
// The fixture's ticket, refused once with `code` the first time it is asked for.
function refuseTicket(f, code) {
  const own = f.api.ticket;
  let first = true;
  f.api.ticket = async (...args) => {
    f.calls.push(['ticket', ...args]);
    if (first) { first = false; throw { code }; }
    return own(...args);
  };
}
// Records the page's mode at each machine-list request, so a request from a locked page shows.
function watchMachines(f) {
  const own = f.api.machines, modes = [];
  f.api.machines = async (...args) => { modes.push(f.app.mode); return own(...args); };
  return modes;
}

test('review 190 F1: a lock from the saved-tab restore\'s shell list loses the link; the sign-in after it opens nothing', async () => {
  for (const code of ['stepup_required', 'unauthorized', 'key_reset']) {
    const f = fixture({ hash: '#open=beta&run=btop', saved: ['alpha/lab-term-1'] });
    const shells = f.api.shells;
    f.api.shells = async machine => { f.calls.push(['shells', machine]); throw { code }; };
    await f.app.start();
    await f.settle();
    assert.equal(f.app.mode, lockScreen[code], code);
    assert.equal(f.app.link, null, `${code}: the ready page took the link before the restore`);
    f.api.shells = shells;
    // The sign-in, pairing or unlock that follows reaches a second ready page.
    if (code === 'key_reset') await f.app.start(); else await submit(f);
    await f.settle();
    for (const socket of f.sockets) socket.open();
    assert.equal(f.app.mode, 'ready', code);
    assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-1'], `${code}: the saved tab comes back`);
    assert.deepEqual(f.created(), [], `${code}: no shell`);
    assert.equal(asks(f, 'machines'), 0, `${code}: no machine list`);
    assert.deepEqual(f.sockets.flatMap(s => f.typed(s)), [], `${code}: nothing typed`);
  }
});

test('review 190 F1: a lock while the restore waits for a slow machine loses the link; the unlock after it opens nothing', async () => {
  const f = fixture({ hash: '#open=beta&run=btop', saved: ['gamma/lab-term-1'] });
  const shells = hold(f, 'shells');
  const starting = f.app.start();
  await f.settle();
  assert.equal(f.app.mode, 'ready');
  assert.equal(shells.held.length, 1, 'waiting for gamma');
  // The user opens a tab meanwhile; its ticket is refused because Touch ID is needed again.
  refuseTicket(f, 'stepup_required');
  await f.open('alpha/lab-term-1');
  await f.settle();
  assert.equal(f.app.mode, 'unlock');
  shells.held[0].resolve(hubShells());
  shells.release();
  await starting;
  await submit(f);
  await f.settle();
  for (const socket of f.sockets) socket.open();
  assert.equal(f.app.mode, 'ready');
  assert.deepEqual(f.created(), [], 'no shell');
  assert.equal(asks(f, 'machines'), 0, 'no machine list');
  assert.deepEqual(f.sockets.flatMap(s => f.typed(s)), [], 'nothing typed');
});

test('review 190 F2: a lock from a restored tab\'s ticket: the locked page asks for no machine list and opens nothing', async () => {
  for (const code of ['stepup_required', 'unauthorized', 'killed']) {
    const f = fixture({ hash: '#open=beta&run=btop', saved: ['alpha/lab-term-1'] });
    const modes = watchMachines(f);
    refuseTicket(f, code);
    await f.app.start();
    await f.settle();
    assert.equal(f.app.mode, lockScreen[code], code);
    assert.deepEqual(modes.filter(mode => mode !== 'ready'), [], `${code}: no machine list from a locked page`);
    assert.equal(f.created().length, 0, `${code}: no shell`);
    if (code === 'killed') continue;
    await submit(f);
    await f.settle();
    for (const socket of f.sockets) socket.open();
    assert.equal(f.app.mode, 'ready', code);
    assert.deepEqual(f.created(), [], `${code}: nothing opens after the unlock`);
    assert.deepEqual(modes.filter(mode => mode !== 'ready'), [], code);
    assert.deepEqual(f.sockets.flatMap(s => f.typed(s)), [], `${code}: nothing typed`);
  }
});

test('review 190 F3: the switched-off screen drops a link not yet taken; a later submit or start opens nothing', async () => {
  // Switched off at the first check.
  const f = fixture({ hash: '#open=beta&run=btop', me: 'killed' });
  await f.app.start();
  await f.settle();
  assert.equal(f.app.mode, 'killed');
  assert.equal(f.app.link, null, 'dropped at once');
  fresh(f);
  await submit(f);
  await f.settle();
  assert.equal(f.app.mode, 'ready');
  await f.app.start();
  await f.settle();
  assert.equal(f.created().length, 0, 'nothing opens');
  assert.equal(asks(f, 'machines'), 0);
  // Switched off while the sign-in screen waits.
  const g = fixture({ hash: '#open=beta&run=btop', me: 'unauthorized' });
  await g.app.start();
  await g.settle();
  assert.equal(g.app.mode, 'signin');
  g.api.signIn = async () => { g.calls.push(['signIn']); throw { code: 'killed' }; };
  await submit(g);
  await g.settle();
  assert.equal(g.app.mode, 'killed');
  fresh(g);
  await g.app.start();
  await g.settle();
  assert.equal(g.app.mode, 'ready');
  assert.equal(g.created().length, 0, 'nothing opens after the switched-off screen');
});

test('review 190: a second sign-in screen before the first ready page drops the link', async () => {
  // The unlock is refused because the session is gone: the page asks for a sign-in instead.
  const f = fixture({ hash: '#open=beta&run=btop', me: 'stale' });
  await f.app.start();
  await f.settle();
  assert.equal(f.app.mode, 'unlock');
  f.api.unlock = async () => { f.calls.push(['unlock']); throw { code: 'unauthorized' }; };
  await submit(f);
  await f.settle();
  assert.equal(f.app.mode, 'signin');
  await submit(f);
  await f.settle();
  assert.equal(f.app.mode, 'ready');
  assert.equal(f.created().length, 0);
  assert.equal(asks(f, 'machines'), 0);
  // Choosing to pair instead also shows another screen.
  const g = fixture({ hash: '#open=beta&run=btop', me: 'unauthorized' });
  await g.app.start();
  await g.settle();
  g.nodes['signin-pair'].click();
  assert.equal(g.app.mode, 'enroll');
  fresh(g);
  await g.app.start(); // as a completed pairing does
  await g.settle();
  assert.equal(g.app.mode, 'ready');
  assert.equal(g.created().length, 0);
});

test('review 190: the first sign-in, pairing or unlock screen the page needs keeps the link', async () => {
  for (const [me, paired, screen] of [['unauthorized', '1', 'signin'], ['unauthorized', '', 'enroll'],
    ['key_reset', '1', 'enroll'], ['stepup_required', '1', 'unlock'], ['stale', '1', 'unlock']]) {
    const name = `${me}/${screen}`;
    const f = fixture({ hash: '#open=beta&run=btop', me, paired });
    await f.app.start();
    await f.settle();
    assert.equal(f.app.mode, screen, name);
    fresh(f);
    await f.app.start(); // as the sign-in, pairing or unlock that succeeds does
    await f.settle();
    assert.equal(f.app.mode, 'ready', name);
    assert.deepEqual(f.created(), [['create', 'beta']], name);
    f.socketFor('lab-term-101').open();
    assert.deepEqual(f.typed(f.socketFor('lab-term-101')), ['btop\r'], name);
  }
});

test('review 190 F4: parseLink takes one leading "#" only, and no "#" elsewhere', () => {
  for (const hash of ['##open=beta&run=btop', 'open=beta&run=#btop', '#open=beta&run=btop#x', '#open=#beta&run=btop',
    'open=beta#&run=btop']) {
    assert.equal(parseLink(hash), null, hash);
  }
});

test('review 190 F5: a machine name of 24 characters is taken, 25 or an underscore is not', async () => {
  const long = 'b'.repeat(24);
  assert.deepEqual(parseLink(`#open=${long}&run=btop`), { machine: long, keys: 'btop\r' });
  assert.equal(parseLink(`#open=${long}b&run=btop`), null);
  assert.equal(linkMachine([long], long.toUpperCase()), long);
  assert.equal(linkMachine([`${long}b`], `${long}b`), null);
  for (const name of ['beta_1', '_beta', 'be_ta']) {
    assert.equal(parseLink(`#open=${name}&run=btop`), null, name);
    assert.equal(linkMachine([name], name), null, name);
  }
  const f = fixture({ hash: `#open=${long}&run=btop` });
  f.api.machines = async () => ({ machines: [{ name: 'alpha', online: true, local: true }, { name: long, online: true, local: false }] });
  await f.app.start();
  await f.settle();
  assert.deepEqual(f.created(), [['create', long]]);
  assert.deepEqual(f.app.tabs.names, [`${long}/lab-term-101`]);
  const g = fixture({ hash: '#open=beta_1&run=btop' });
  g.api.machines = async () => ({ machines: [{ name: 'alpha', online: true, local: true }, { name: 'beta_1', online: true, local: false }] });
  await g.app.start();
  await g.settle();
  assert.equal(g.created().length, 0, 'no shell is left running without a tab');
});

test('review 190 F6: clearing the hash keeps the history entry\'s own state', () => {
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const state = { scroll: 3 }, replaced = [];
  const location = { host: 'terminal.example', origin: 'https://terminal.example', pathname: '/', search: '', hash: '#open=beta&run=btop' };
  // eslint-disable-next-line no-new
  new TerminalApp({ document: { getElementById: id => nodes[id], createElement: () => new Element(), styleSheets: [] },
    window: { innerHeight: 600, location, history: { state, replaceState: (...args) => replaced.push(args) }, addEventListener: () => {} },
    api: {}, storage: null, createPane: () => ({}) });
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0][0], state, 'the same state object');
  assert.equal(replaced[0][2], '/');
});
