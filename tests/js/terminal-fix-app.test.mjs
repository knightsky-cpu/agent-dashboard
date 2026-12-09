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
function descendants(element) { return [element, ...element.children.flatMap(child => descendants(child))]; }
function button(element, text) {
  const found = descendants(element).find(child => child.tagName === 'button' && child.textContent === text);
  assert.ok(found, `missing button ${text}`); return found;
}

// A shared browser storage, so two page instances can use the same one.
function memoryStorage(initial = {}) {
  const store = { ...initial };
  return { store, getItem: key => store[key] ?? null, setItem: (key, value) => { store[key] = String(value); },
    removeItem: key => { delete store[key]; } };
}

// FT2: a machine's live shells, by name, each with the gateway's id. The id is fixed by the name and
// how many times that name has been made, so two fixtures agree, and a reused name gets a new id.
class LiveShells extends Set {
  add(name) {
    this.made ??= new Map(); // Set's constructor calls add() before fields exist
    if (!this.has(name)) this.made.set(name, (this.made.get(name) ?? 0) + 1);
    return super.add(name);
  }
  idOf(name) { return this.has(name) ? `fake-${name}-g${this.made.get(name)}` : undefined; }
}
const keyOf = entry => `${entry.machine}/${entry.name}`;
// A saved entry for a hub shell made once.
const savedEntry = name => ({ machine: 'alpha', id: `fake-${name}-g1`, name });

// The app with the real Connection, a fake API and a fake WebSocket. The gateway
// side is a set of live shells per machine; a ticket for a missing one, or for
// another id (FT2), is 404.
function fixture({ storage = memoryStorage(), paired = null, signInError = null, me = 'unauthorized' } = {}) {
  if (paired !== null) storage.setItem('terminal-paired', paired);
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }), styleSheets: [] };
  const events = {};
  const window = { innerHeight: 600, location: { host: 'terminal.example', origin: 'https://terminal.example' },
    addEventListener: (name, fn) => { events[name] = fn; },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} };
  const live = { alpha: new LiveShells(['lab-term-1']) };
  const sockets = [], panes = [], connections = [], calls = [];
  let session = me;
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
    async shells(machine) { const set = live[machine ?? 'alpha']; return { machine: machine ?? 'alpha', max: 8, shells: [...set].map(name => ({ name, id: set.idOf(name), attached: false })) }; },
    async machines() { return { machines: [{ name: 'alpha', online: true, local: true }] }; },
    async createShell() {
      let n = 1; while (live.alpha.has(`lab-term-${n}`)) n++; // the gateway reuses the lowest free name
      live.alpha.add(`lab-term-${n}`); return { name: `lab-term-${n}`, id: live.alpha.idOf(`lab-term-${n}`) };
    },
    async ticket(shell, machine, id) {
      if (!live.alpha.has(shell) || live.alpha.idOf(shell) !== id) throw { code: 'not_found' };
      return { ticket: 'fake-ticket', id };
    },
    async signIn() { calls.push(['signIn']); if (signInError) throw { code: signInError }; session = null; },
    async unlock() { session = null; },
    async pair() { session = null; },
  };
  const app = new TerminalApp({ document, window, api, storage, confirm: () => true,
    createPane({ connection }) {
      const pane = { connection, keys: {}, setActive() {}, dispose() { this.disposed = true; connection.stop(); },
        latest() {}, key() {}, output() {}, type(data) { return connection.send(data); } };
      panes.push(pane); return pane;
    },
    makeConnection(options) {
      const connection = new Connection({ ...options, Socket, later: () => 0, cancel: () => {} });
      connections.push(connection); return connection;
    },
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  // Opens a live shell as the picker does, with its current id.
  const open = key => app.open(key, { id: live.alpha.idOf(key.split('/')[1]) });
  return { app, nodes, api, live, sockets, panes, connections, calls, storage, events, settle, open,
    signedIn() { session = null; }, stored: () => JSON.parse(storage.getItem('terminal-tabs')).map(keyOf) };
}
const submit = f => f.nodes['signin-form'].onsubmit({ preventDefault() {} });

// terminal-web-1: a shell that ended leaves a pane that a reopen or "+ new" replaces.
test('after a shell ends, reopening the same name starts a live pane and typing reaches it', async () => {
  const f = fixture({ me: null });
  await f.app.start();
  await f.open('alpha/lab-term-1');
  await f.settle();
  f.sockets[0].open();
  assert.equal(f.nodes['connection-state'].textContent, 'Connected');
  // The user types exit: the gateway closes the socket and the shell is gone.
  f.live.alpha.delete('lab-term-1');
  f.sockets[0].close();
  await f.connections[0].start(); // the retry the timer would run
  assert.equal(f.connections[0].stopped, true);
  assert.notEqual(f.nodes['connection-state'].textContent, 'Connecting…', 'the pane says the shell ended');
  assert.notEqual(f.nodes['connection-state'].textContent, 'Reconnecting…');
  assert.match(f.nodes['connection-state'].textContent, /ended/i);
  // "+ new" gets the same name back from the gateway.
  await f.app.picker();
  await f.settle();
  await button(f.nodes['panel-body'], '+ new on alpha').click();
  await f.settle();
  assert.equal(f.connections.length, 2, 'a new connection for the new shell');
  assert.equal(f.panes[0].disposed, true, 'the dead pane is replaced');
  assert.equal(f.app.tabs.names.length, 1, 'still one tab');
  f.sockets.at(-1).open();
  assert.equal(f.nodes['connection-state'].textContent, 'Connected');
  assert.equal(f.panes.at(-1).type('ls\r'), true, 'typing reaches the new shell');
});

test('reopening a dead tab from the picker also replaces it, and a live tab is only selected', async () => {
  const f = fixture({ me: null });
  await f.app.start();
  await f.open('alpha/lab-term-1');
  await f.settle();
  f.sockets[0].open();
  await f.open('alpha/lab-term-1');
  assert.equal(f.connections.length, 1, 'a live pane is kept');
  f.live.alpha.delete('lab-term-1');
  f.sockets[0].close();
  await f.connections[0].start();
  f.live.alpha.add('lab-term-1');
  await f.open('alpha/lab-term-1');
  await f.settle();
  assert.equal(f.connections.length, 2);
  assert.equal(f.connections[1].stopped, false);
});

// terminal-web-2: the gateway answers 403 forbidden for every refused sign-in, an unknown
// device and a temporary failure alike, so a refusal keeps the pairing and offers a retry.
test('a refused sign-in keeps the pairing, stays on Touch ID and offers a retry', async () => {
  for (const code of ['forbidden', 'unauthorized']) {
    const f = fixture({ paired: '1', signInError: code });
    await f.app.start();
    assert.equal(f.app.mode, 'signin');
    await submit(f);
    assert.equal(f.storage.getItem('terminal-paired'), '1', code);
    assert.equal(f.app.mode, 'signin', code);
    assert.equal(f.nodes['signin-title'].textContent, 'Unlock with Touch ID');
    assert.equal(f.nodes['signin-pair'].hidden, false, 'pairing again stays one tap away');
    assert.match(f.nodes.message.textContent, /try again/i);
    assert.doesNotMatch(f.nodes.message.textContent, /not paired/);
    // The next try works once the gateway can take it.
    f.api.signIn = async () => { f.signedIn(); };
    await submit(f);
    assert.equal(f.app.mode, 'ready', code);
  }
});

test('after a refused sign-in, a reload still offers Touch ID', async () => {
  const storage = memoryStorage();
  const f = fixture({ storage, paired: '1', signInError: 'forbidden' });
  await f.app.start(); await submit(f);
  const g = fixture({ storage });
  await g.app.start();
  assert.equal(g.app.mode, 'signin');
});

// terminal-web-5: each page instance writes only the tabs it owns.
test('two pages in one browser keep each other\'s saved tabs', async () => {
  const storage = memoryStorage();
  const one = fixture({ storage, me: null }), two = fixture({ storage, me: null });
  for (const f of [one, two]) { f.live.alpha.add('lab-term-2'); await f.app.start(); }
  await one.open('alpha/lab-term-1');
  await two.open('alpha/lab-term-2');
  assert.deepEqual(new Set(one.stored()), new Set(['alpha/lab-term-1', 'alpha/lab-term-2']));
  one.app.detach('alpha/lab-term-1');
  assert.deepEqual(one.stored(), ['alpha/lab-term-2'], 'page one forgets only its own tab');
  // Page two reloads and gets its own tab back.
  const reloaded = fixture({ storage, me: null }); reloaded.live.alpha.add('lab-term-2');
  await reloaded.app.start();
  assert.deepEqual(reloaded.app.tabs.names, ['alpha/lab-term-2']);
});

test('a page still drops its own restored tabs whose shells are gone, and keeps the stored list within six', async () => {
  const storage = memoryStorage({ 'terminal-tabs': JSON.stringify(['lab-term-1', 'lab-term-9', 'lab-term-gone'].map(savedEntry)) });
  const f = fixture({ storage, me: null });
  await f.app.start();
  assert.deepEqual(f.stored(), ['alpha/lab-term-1']);
  const other = fixture({ storage, me: null });
  for (let i = 2; i <= 6; i++) other.live.alpha.add(`lab-term-${i}`);
  await other.app.start();
  other.app.detach('alpha/lab-term-1');
  for (let i = 2; i <= 6; i++) await other.open(`alpha/lab-term-${i}`);
  for (let i = 2; i <= 6; i++) f.live.alpha.add(`lab-term-${i}`);
  f.live.alpha.add('lab-term-7');
  await f.open('alpha/lab-term-7');
  assert.equal(f.stored().length, 6);
  assert.equal(f.stored()[0], 'alpha/lab-term-1', 'this page\'s own tabs come first');
});
