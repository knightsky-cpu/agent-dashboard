// BT1: the btop deep link. The Machines page opens the terminal at
// #open=<machine>&run=btop; the page opens a new shell there and runs btop once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TerminalApp } from '../../terminal/web/app.mjs';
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
function fixture({ hash = '', me = null, paired = '1', saved = [] } = {}) {
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }), styleSheets: [] };
  const calls = [], sockets = [], connections = [], replaced = [];
  const location = { host: 'terminal.example', origin: 'https://terminal.example', pathname: '/', search: '', hash };
  const history = { state: null, replaceState(state, title, url) { replaced.push(url); location.hash = ''; } };
  const window = { innerHeight: 600, location, history, addEventListener: () => {},
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} };
  const store = { 'terminal-paired': paired, 'terminal-tabs': JSON.stringify(saved) };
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
  const api = {
    platform: 'Browser', inApp: false,
    async me() { calls.push(['me']); if (session) throw { code: session }; return { stepUpFresh: true, machine: 'alpha' }; },
    async machines() { calls.push(['machines']); return { machines: [{ name: 'alpha', online: true, local: true },
      { name: 'beta', online: true, local: false }, { name: 'gamma', online: false, local: false }] }; },
    async shells(machine) { calls.push(['shells', machine]); return { machine: machine ?? 'alpha', max: 8, shells: [{ name: 'lab-term-1', attached: false }] }; },
    async createShell(machine) { calls.push(['create', machine]); return { name: `lab-term-${100 + next++}` }; },
    async ticket() { return { ticket: 'fake-ticket' }; },
    async signIn() { calls.push(['signIn']); session = null; },
    async unlock() { calls.push(['unlock']); session = null; },
  };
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
  return { app, nodes, api, calls, sockets, connections, replaced, location, settle, typed,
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
  for (const machine of ['delta', 'Beta', 'beta ', '', 'alpha/beta', '../beta']) {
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

test('a lock while the machine list is loading keeps the link for after the unlock', async () => {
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
  assert.deepEqual(f.created(), [['create', 'beta']], 'the new session runs the kept link');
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
