// FT2, web half (docs/briefs/audit-fixes.md, "Pass FT2"): item 6, reattach by shell id
// (audit terminal-web-5), and item 7, forget the pairing only on not_paired (terminal-web-2).
// The gateway's contract: every shell in the list, create and ticket replies carries "id"
// (16 to 64 of [A-Za-z0-9_-], stable for the shell's life, never reused); a ticket asked for
// by id refuses a shell whose id differs; "not_paired" means the device's key is not in the registry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TerminalApp } from '../../terminal/web/app.mjs';
import { Connection } from '../../terminal/web/socket.mjs';
import { Api, friendlyError } from '../../terminal/web/api.mjs';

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
function memoryStorage(initial = {}) {
  const store = { ...initial };
  return { store, getItem: key => store[key] ?? null, setItem: (key, value) => { store[key] = String(value); },
    removeItem: key => { delete store[key]; } };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

// A fake gateway shared by every page and device in a test: live shells per machine, name -> id.
// Names are reused (the lowest free one), ids never are.
function gateway() {
  let serial = 0;
  const newId = () => `fake-shell-id-${String(++serial).padStart(4, '0')}`;
  const live = { alpha: new Map(), beta: new Map() };
  const calls = [];
  return {
    live, calls, newId,
    create(machine = 'alpha') {
      let n = 1; while (live[machine].has(`lab-term-${n}`)) n++;
      const name = `lab-term-${n}`, id = newId();
      live[machine].set(name, id);
      return { name, id };
    },
    end(name, machine = 'alpha') { live[machine].delete(name); },
    idOf(name, machine = 'alpha') { return live[machine].get(name); },
  };
}

// One page instance: the real TerminalApp and Connection, a fake API over the fake gateway, a fake WebSocket.
function page({ gw = gateway(), storage = memoryStorage(), paired = '1', me = null } = {}) {
  if (paired !== null) storage.setItem('terminal-paired', paired);
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }), styleSheets: [] };
  const events = {};
  const window = { innerHeight: 600, location: { host: 'terminal.example', origin: 'https://terminal.example' },
    addEventListener: (name, fn) => { events[name] = fn; },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} };
  const sockets = [], connections = [], calls = gw.calls;
  let session = me;
  class Socket {
    readyState = 0; sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    close() { this.readyState = 3; this.onclose?.(); }
    send(value) { this.sent.push(value); }
  }
  const list = machine => [...gw.live[machine ?? 'alpha']].map(([name, id]) => ({ name, id, attached: false }));
  const api = {
    platform: 'Browser', inApp: false,
    async me() { if (session) throw { code: session }; return { stepUpFresh: true, machine: 'alpha' }; },
    async machines() { return { machines: [{ name: 'alpha', online: true, local: true }, { name: 'beta', online: true, local: false }] }; },
    async shells(machine) { return { machine: machine ?? 'alpha', max: 8, shells: list(machine) }; },
    async createShell(machine) { calls.push(['create', machine]); return gw.create(machine ?? 'alpha'); },
    async endShell(name, machine) { gw.end(name, machine ?? 'alpha'); },
    async ticket(shell, machine, id) {
      calls.push(['ticket', shell, machine, id]);
      const have = gw.idOf(shell, machine ?? 'alpha');
      if (have === undefined || have !== id) throw { code: 'not_found' };
      return { ticket: 'fake-ticket', expiresAt: 1, id: have };
    },
    async signIn() { if (this.signInError) throw { code: this.signInError }; session = null; },
    async unlock() { if (this.unlockError) throw { code: this.unlockError }; session = null; },
    async pair() { session = null; },
  };
  const app = new TerminalApp({ document, window, api, storage, confirm: () => true,
    createPane({ connection }) {
      return { connection, keys: {}, setActive() {}, dispose() { this.disposed = true; connection.stop(); },
        latest() {}, key() {}, output() {}, type(data) { return connection.send(data); } };
    },
    makeConnection(options) {
      const connection = new Connection({ ...options, Socket, later: () => 0, cancel: () => {} });
      connections.push(connection); return connection;
    },
  });
  return { app, nodes, api, gw, sockets, connections, calls, storage, events,
    stored: () => JSON.parse(storage.getItem('terminal-tabs')),
    tickets: () => calls.filter(c => c[0] === 'ticket'),
    state: () => nodes['connection-state'].textContent };
}
const submit = p => p.nodes['signin-form'].onsubmit({ preventDefault() {} });
// Opens a shell from the picker, as the user does.
async function pick(p, name, machine = 'alpha') {
  await p.app.picker(); await settle();
  const head = p.nodes['panel-body'].children.findIndex(c => c.tagName === 'h3' && c.textContent === machine);
  assert.ok(head >= 0, `no ${machine} in the picker`);
  const section = p.nodes['panel-body'].children[head + 1];
  await button(section, name).click(); await settle();
}

// ---------------------------------------------------------------------------
// Item 6: reattach by id.

test('a saved tab stores the machine, the shell id and the name', async () => {
  const gw = gateway(); gw.create(); gw.create('beta');
  const p = page({ gw }); await p.app.start();
  await pick(p, 'lab-term-1');
  await pick(p, 'lab-term-1', 'beta');
  assert.deepEqual(p.stored(), [
    { machine: 'alpha', id: gw.idOf('lab-term-1'), name: 'lab-term-1' },
    { machine: 'beta', id: gw.idOf('lab-term-1', 'beta'), name: 'lab-term-1' },
  ]);
  // "+ new" saves the id the gateway gave the new shell.
  await p.app.picker(); await settle();
  await button(p.nodes['panel-body'], '+ new on alpha').click(); await settle();
  assert.deepEqual(p.stored().at(-1), { machine: 'alpha', id: gw.idOf('lab-term-2'), name: 'lab-term-2' });
});

test('every ticket names the tab\'s shell id, and a reload reattaches a shell whose id is listed', async () => {
  const gw = gateway(); gw.create(); gw.create('beta');
  const storage = memoryStorage();
  const p = page({ gw, storage }); await p.app.start();
  await pick(p, 'lab-term-1'); await pick(p, 'lab-term-1', 'beta');
  assert.deepEqual(p.tickets(), [['ticket', 'lab-term-1', undefined, gw.idOf('lab-term-1')],
    ['ticket', 'lab-term-1', 'beta', gw.idOf('lab-term-1', 'beta')]]);
  const again = page({ gw, storage }); await again.app.start(); await settle();
  assert.deepEqual(again.app.tabs.names, ['alpha/lab-term-1', 'beta/lab-term-1']);
  assert.equal(again.sockets.length, 2, 'both reattached');
});

// The original terminal-web-5 reproduction, as a regression test.
test('terminal-web-5: device B ends lab-term-1 and makes a new lab-term-1 while A is locked; A\'s unlock never attaches it', async () => {
  const gw = gateway(); gw.create();
  const a = page({ gw }); await a.app.start();
  await pick(a, 'lab-term-1');
  a.sockets[0].open();
  assert.equal(a.state(), 'Connected');
  // A locks: its step-up went stale.
  a.app.handleError({ code: 'stepup_required' });
  assert.equal(a.app.mode, 'unlock');
  // Device B ends lab-term-1 and creates a new shell, which gets the same name.
  gw.end('lab-term-1');
  assert.equal(gw.create().name, 'lab-term-1');
  // A unlocks.
  const before = a.sockets.length;
  await submit(a); await settle();
  assert.equal(a.app.mode, 'ready');
  assert.equal(a.sockets.length, before, 'no socket to the new, unrelated shell');
  assert.ok(!a.tickets().some(c => c[3] === gw.idOf('lab-term-1')), 'no ticket for the new shell');
  assert.deepEqual(a.app.tabs.names, ['alpha/lab-term-1'], 'the tab stays, so the user sees what happened');
  assert.match(a.state(), /ended/i, 'the tab shows its shell has ended');
  // Typing goes nowhere rather than into the other shell.
  assert.equal(a.app.panes.get('alpha/lab-term-1').pane.type('ls\r'), false);
});

test('a reconnect never attaches a same-name shell with another id; the tab shows its shell has ended', async () => {
  const gw = gateway(); gw.create();
  const p = page({ gw }); await p.app.start();
  await pick(p, 'lab-term-1');
  p.sockets[0].open();
  const old = gw.idOf('lab-term-1');
  gw.end('lab-term-1'); gw.create();
  p.sockets[0].close();
  await p.connections[0].start(); // the retry the timer would run
  assert.equal(p.sockets.length, 1, 'no new socket');
  assert.deepEqual(p.tickets().at(-1), ['ticket', 'lab-term-1', undefined, old], 'the retry asks for the tab\'s own id');
  assert.equal(p.connections[0].stopped, true);
  assert.match(p.state(), /ended/i);
});

test('reopening an ended tab from the picker attaches the shell the user picked, and saves its id', async () => {
  const gw = gateway(); gw.create();
  const storage = memoryStorage();
  const a = page({ gw, storage }); await a.app.start();
  await pick(a, 'lab-term-1');
  a.app.handleError({ code: 'stepup_required' });
  gw.end('lab-term-1'); gw.create();
  await submit(a); await settle();
  assert.match(a.state(), /ended/i);
  const sockets = a.sockets.length;
  await pick(a, 'lab-term-1');
  assert.equal(a.sockets.length, sockets + 1, 'the picked shell attaches');
  assert.equal(a.app.tabs.names.length, 1, 'still one tab');
  assert.deepEqual(a.stored(), [{ machine: 'alpha', id: gw.idOf('lab-term-1'), name: 'lab-term-1' }]);
});

test('a reload keeps showing a tab whose shell was replaced as ended, and drops one whose name is gone', async () => {
  const gw = gateway(); gw.create(); gw.create();
  const storage = memoryStorage();
  const p = page({ gw, storage }); await p.app.start();
  await pick(p, 'lab-term-1'); await pick(p, 'lab-term-2');
  gw.end('lab-term-1'); gw.end('lab-term-2'); gw.create(); // lab-term-1 again, with a new id
  const again = page({ gw, storage }); await again.app.start(); await settle();
  assert.deepEqual(again.app.tabs.names, ['alpha/lab-term-1']);
  assert.equal(again.sockets.length, 0);
  assert.ok(!again.tickets().some(c => c[3] === gw.idOf('lab-term-1')));
  assert.match(again.state(), /ended/i);
  assert.equal(again.nodes.message.hidden, true, 'quietly: no banner on a reload');
});

test('tabs saved before FT2 (names with no id) are dropped once, quietly', async () => {
  const gw = gateway(); gw.create(); gw.create();
  const legacy = ['alpha/lab-term-1', 'lab-term-2', 'beta/lab-term-1'];
  const storage = memoryStorage({ 'terminal-tabs': JSON.stringify(legacy) });
  const p = page({ gw, storage }); await p.app.start(); await settle();
  assert.deepEqual(p.app.tabs.names, [], 'nothing reattached by name');
  assert.equal(p.sockets.length, 0);
  assert.deepEqual(p.tickets(), []);
  assert.equal(p.nodes.message.hidden, true);
  assert.deepEqual(p.stored(), [], 'the old entries are gone from storage');
  // A mixed list keeps the new entries and drops only the old ones.
  const entry = { machine: 'alpha', id: gw.idOf('lab-term-2'), name: 'lab-term-2' };
  const mixed = memoryStorage({ 'terminal-tabs': JSON.stringify(['alpha/lab-term-1', entry]) });
  const q = page({ gw, storage: mixed }); await q.app.start(); await settle();
  assert.deepEqual(q.app.tabs.names, ['alpha/lab-term-2']);
  assert.deepEqual(q.stored(), [entry]);
});

test('saved entries that do not fit are dropped: a bad id, machine or name, or a missing field', async () => {
  const gw = gateway(); gw.create();
  const id = gw.idOf('lab-term-1');
  const good = { machine: 'alpha', id, name: 'lab-term-1' };
  const bad = [
    { machine: 'alpha', name: 'lab-term-1' }, { machine: 'alpha', id: 'short', name: 'lab-term-1' },
    { machine: 'alpha', id: 'x'.repeat(65), name: 'lab-term-1' }, { machine: 'alpha', id: `${id.slice(1)}!`, name: 'lab-term-1' },
    { machine: 'alpha', id: 7, name: 'lab-term-1' }, { machine: 'al/pha', id, name: 'lab-term-1' },
    { machine: 'alpha', id, name: 'other-1' }, { id, name: 'lab-term-1' }, null, [good],
  ];
  const storage = memoryStorage({ 'terminal-tabs': JSON.stringify([...bad, good, { ...good }]) });
  const p = page({ gw, storage }); await p.app.start(); await settle();
  assert.deepEqual(p.app.tabs.names, ['alpha/lab-term-1']);
  assert.deepEqual(p.stored(), [good], 'one entry: repeats are dropped too');
  // An id of 16 to 64 of [A-Za-z0-9_-] fits; 15 or 65 does not.
  for (const [shellId, fits] of [['a'.repeat(16), true], ['a_'.repeat(32), true], ['Z9-_'.repeat(4), true],
    ['a'.repeat(15), false], ['a'.repeat(65), false], [`${'a'.repeat(16)}.`, false]]) {
    const g = gateway(); g.live.alpha.set('lab-term-1', shellId);
    const s = memoryStorage({ 'terminal-tabs': JSON.stringify([{ machine: 'alpha', id: shellId, name: 'lab-term-1' }]) });
    const q = page({ gw: g, storage: s }); await q.app.start(); await settle();
    assert.deepEqual(q.app.tabs.names, fits ? ['alpha/lab-term-1'] : [], shellId);
  }
});

test('a listed shell with no valid id is not opened', async () => {
  const gw = gateway();
  gw.live.alpha.set('lab-term-1', 'short');
  const p = page({ gw }); await p.app.start();
  await pick(p, 'lab-term-1');
  assert.deepEqual(p.app.tabs.names, []);
  assert.equal(p.connections.length, 0);
  assert.equal(p.nodes.message.hidden, false, 'the user is told why');
  gw.live.alpha.delete('lab-term-1');
  p.api.createShell = async () => ({ name: 'lab-term-1' });
  await p.app.picker(); await settle();
  await button(p.nodes['panel-body'], '+ new on alpha').click(); await settle();
  assert.equal(p.connections.length, 0, '+ new with no id opens nothing');
});

// The per-instance storage behaviour (FT1) is kept with the new entries.
test('two pages in one browser keep each other\'s saved tabs, by id', async () => {
  const gw = gateway(); gw.create(); gw.create();
  const storage = memoryStorage();
  const one = page({ gw, storage }), two = page({ gw, storage });
  await one.app.start(); await two.app.start();
  await pick(one, 'lab-term-1');
  await pick(two, 'lab-term-2');
  const e1 = { machine: 'alpha', id: gw.idOf('lab-term-1'), name: 'lab-term-1' };
  const e2 = { machine: 'alpha', id: gw.idOf('lab-term-2'), name: 'lab-term-2' };
  assert.deepEqual(new Set(one.stored().map(e => e.id)), new Set([e1.id, e2.id]));
  one.app.detach('alpha/lab-term-1');
  assert.deepEqual(one.stored(), [e2], 'page one forgets only its own tab');
  const reloaded = page({ gw, storage }); await reloaded.app.start(); await settle();
  assert.deepEqual(reloaded.app.tabs.names, ['alpha/lab-term-2']);
});

test('a page never removes another page\'s entry for a same-name shell with another id', async () => {
  const gw = gateway(); gw.create();
  const storage = memoryStorage();
  const one = page({ gw, storage }); await one.app.start();
  await pick(one, 'lab-term-1');
  const old = { machine: 'alpha', id: gw.idOf('lab-term-1'), name: 'lab-term-1' };
  gw.end('lab-term-1'); gw.create();
  const fresh = { machine: 'alpha', id: gw.idOf('lab-term-1'), name: 'lab-term-1' };
  const two = page({ gw, storage }); await two.app.start(); await settle();
  // Page two loaded page one's entry; it shows ended there. Page two then picks the new shell.
  await pick(two, 'lab-term-1');
  assert.deepEqual(two.stored(), [fresh]);
  // Page one still owns its old entry; saving keeps page two's new one.
  one.app.persist();
  assert.deepEqual(one.stored(), [old, fresh]);
  // A new page with both entries for the one name attaches the live shell, not the ended one.
  const three = page({ gw, storage }); await three.app.start(); await settle();
  assert.deepEqual(three.app.tabs.names, ['alpha/lab-term-1']);
  assert.equal(three.sockets.length, 1);
  assert.deepEqual(three.tickets().at(-1), ['ticket', 'lab-term-1', undefined, fresh.id]);
  assert.doesNotMatch(three.state(), /ended/i);
});

test('picking a same-name shell with another id replaces a tab that has not yet seen its shell end', async () => {
  const gw = gateway(); gw.create();
  const p = page({ gw }); await p.app.start();
  await pick(p, 'lab-term-1');
  p.sockets[0].open();
  gw.end('lab-term-1'); gw.create(); // the old socket has not closed yet
  await pick(p, 'lab-term-1');
  assert.equal(p.connections.length, 2, 'a new connection for the picked shell');
  assert.equal(p.connections[0].stopped, true, 'the old one is stopped');
  assert.deepEqual(p.tickets().at(-1), ['ticket', 'lab-term-1', undefined, gw.idOf('lab-term-1')]);
  assert.equal(p.sockets.length, 2);
});

// The Connection itself refuses a ticket for another shell (a gateway that did not check the id).
test('a ticket answer for another shell id opens no socket and ends the connection', async () => {
  const sockets = [], errors = [], states = [], asked = [];
  class Socket { constructor(url) { sockets.push(url); } }
  for (const answer of [{ ticket: 't', id: 'fake-shell-id-other' }, { ticket: 't' }]) {
    const connection = new Connection({ api: { async ticket(...args) { asked.push(args); return answer; } },
      shell: 'lab-term-1', id: 'fake-shell-id-0001', machine: 'beta', host: 'terminal.example', Socket,
      later: () => 0, cancel: () => {}, onState: s => states.push(s), onError: e => errors.push(e) });
    await connection.start();
    assert.equal(connection.stopped, true);
  }
  assert.deepEqual(asked, [['lab-term-1', 'beta', 'fake-shell-id-0001'], ['lab-term-1', 'beta', 'fake-shell-id-0001']]);
  assert.deepEqual(sockets, []);
  assert.deepEqual(errors.map(e => e.code), ['not_found', 'not_found']);
  // The matching id opens the socket; the URL is unchanged (the gateway's /ws takes no id).
  const ok = new Connection({ api: { async ticket() { return { ticket: 't', id: 'fake-shell-id-0001' }; } },
    shell: 'lab-term-1', id: 'fake-shell-id-0001', host: 'terminal.example', Socket, later: () => 0, cancel: () => {} });
  await ok.start();
  assert.deepEqual(sockets, ['wss://terminal.example/ws?ticket=t&shell=lab-term-1']);
});

test('the ticket request names the shell id', async () => {
  const calls = [];
  const api = new Api(async (path, options) => {
    calls.push([path, JSON.parse(options.body)]);
    return { ok: true, status: 200, json: async () => ({ ticket: 't', id: 'fake-shell-id-0001' }) };
  // PB: a stand-in pass, so an agent ticket carries its tab (terminal-pb-* test the real one).
  }, {}, 'Browser', null, { signTab: async () => ({ nonce: 'fake-nonce', ts: 1, signature: 'fake-sig' }) });
  await api.ticket('lab-term-1', undefined, 'fake-shell-id-0001');
  await api.ticket('lab-term-1', 'beta', 'fake-shell-id-0002');
  assert.deepEqual(calls, [['/api/ticket', { shell: 'lab-term-1', id: 'fake-shell-id-0001' }],
    ['/api/ticket', { machine: 'beta', shell: 'lab-term-1', id: 'fake-shell-id-0002', tab: { nonce: 'fake-nonce', ts: 1, signature: 'fake-sig' } }]]);
});

// ---------------------------------------------------------------------------
// Item 7: forget the pairing only on not_paired.

test('not_paired from sign-in forgets the pairing and asks to pair again', async () => {
  const p = page({ me: 'unauthorized' }); await p.app.start();
  assert.equal(p.app.mode, 'signin');
  p.api.signInError = 'not_paired';
  await submit(p);
  assert.equal(p.storage.getItem('terminal-paired'), null);
  assert.equal(p.app.mode, 'enroll');
  assert.equal(p.nodes['signin-title'].textContent, 'Sign in this device');
  assert.match(p.nodes.message.textContent, /not paired/i);
  assert.equal(p.nodes.message.textContent, friendlyError({ code: 'not_paired' }));
  // A reload starts with pairing.
  const again = page({ storage: p.storage, paired: null, me: 'unauthorized' }); await again.app.start();
  assert.equal(again.app.mode, 'enroll');
});

test('not_paired from the Touch ID unlock forgets the pairing too', async () => {
  const p = page(); await p.app.start();
  p.app.handleError({ code: 'stepup_required' });
  p.api.unlockError = 'not_paired';
  await submit(p);
  assert.equal(p.storage.getItem('terminal-paired'), null);
  assert.equal(p.app.mode, 'enroll');
  assert.match(p.nodes.message.textContent, /not paired/i);
});

test('not_paired from any other request also forgets the pairing and closes the terminals', async () => {
  const gw = gateway(); gw.create();
  const p = page({ gw }); await p.app.start();
  await pick(p, 'lab-term-1');
  p.app.handleError({ code: 'not_paired' });
  assert.equal(p.storage.getItem('terminal-paired'), null);
  assert.equal(p.app.mode, 'enroll');
  assert.equal(p.app.panes.size, 0);
  // A shell list refused with not_paired locks the page too, rather than marking the machine offline.
  const q = page({ gw }); await q.app.start();
  q.api.shells = async () => { throw { code: 'not_paired' }; };
  await q.app.run(() => q.app.picker());
  assert.equal(q.app.mode, 'enroll');
  assert.equal(q.storage.getItem('terminal-paired'), null);
  // A ticket refused with not_paired stops the connection instead of retrying.
  const errors = [], later = [];
  const c = new Connection({ api: { async ticket() { throw { code: 'not_paired' }; } }, shell: 'lab-term-1', id: 'fake-shell-id-0001',
    host: 'terminal.example', Socket: class {}, later: fn => { later.push(fn); return 1; }, cancel: () => {}, onError: e => errors.push(e) });
  await c.start();
  assert.equal(c.stopped, true);
  assert.deepEqual(later, []);
  assert.equal(errors[0].code, 'not_paired');
});

test('any other sign-in refusal keeps the pairing and shows a retry message', async () => {
  for (const code of ['forbidden', 'unauthorized', 'limit', 'bad_request', 'http_error']) {
    const p = page({ me: 'unauthorized' }); await p.app.start();
    p.api.signInError = code;
    await submit(p);
    assert.equal(p.storage.getItem('terminal-paired'), '1', code);
    assert.equal(p.app.mode, 'signin', code);
    assert.equal(p.nodes['signin-title'].textContent, 'Unlock with Touch ID', code);
    assert.equal(p.nodes['signin-pair'].hidden, false, `${code}: pairing again stays one tap away`);
    assert.match(p.nodes.message.textContent, /try again/i, code);
    assert.doesNotMatch(p.nodes.message.textContent, /not paired/i, code);
    // The next try works.
    p.api.signInError = null;
    await submit(p);
    assert.equal(p.app.mode, 'ready', code);
  }
  // A network failure and a cancelled passkey keep it too.
  for (const failure of [new TypeError('fake network error'), { name: 'NotAllowedError' }]) {
    const p = page({ me: 'unauthorized' }); await p.app.start();
    p.api.signIn = async () => { throw failure; };
    await submit(p);
    assert.equal(p.storage.getItem('terminal-paired'), '1');
    assert.equal(p.app.mode, 'signin');
    assert.match(p.nodes.message.textContent, /try again/i);
  }
});

test('a sign-in refusal with its own screen still goes there', async () => {
  const p = page({ me: 'unauthorized' }); await p.app.start();
  p.api.signInError = 'passkeys_unavailable';
  await submit(p);
  assert.equal(p.nodes.message.textContent, friendlyError({ code: 'passkeys_unavailable' }));
  assert.equal(p.storage.getItem('terminal-paired'), '1');
  // The app's own key was reset: pair again (as on the unlock screen).
  const q = page({ me: 'unauthorized' }); await q.app.start();
  q.api.signInError = 'key_reset';
  await submit(q);
  assert.equal(q.app.mode, 'enroll');
  assert.equal(q.nodes.message.textContent, friendlyError({ code: 'key_reset' }));
});

test('other unlock refusals keep the pairing', async () => {
  for (const code of ['forbidden', 'unauthorized', 'limit', 'http_error']) {
    const p = page(); await p.app.start();
    p.app.handleError({ code: 'stepup_required' });
    p.api.unlockError = code;
    await submit(p);
    assert.equal(p.storage.getItem('terminal-paired'), '1', code);
  }
});
