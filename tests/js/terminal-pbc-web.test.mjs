// PBc-web (docs/briefs/pbc-purpose-signing.md, the shared contract and the PBc-web section): the app signs
// statements it reads itself (version 2 bridge requests), Approve is the app's alone, the pass lasts one
// hour, an idle page drops its pass after 15 minutes, and each device shows its own matching code.
// Every key, label and value here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { Api, ApiError, friendlyError } from '../../terminal/web/api.mjs';
import { OwnerPass, MemoryStore, PASS_LIFETIME, endorseStatementV2, matchingCode } from '../../terminal/web/owner.mjs';
import { TerminalApp, IDLE_LOCK } from '../../terminal/web/app.mjs';
import { TerminalPane } from '../../terminal/web/terminal.mjs';

const ORIGIN = 'https://hub.example:8443';
const ISSUED = 'aXNzdWVkLWNoYWxsZW5nZQ';
// 0x04 then the bytes 1..64: a fixed, invented 65-byte point string.
const POINT = 'BAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0A';
const DEVICE_KEY = { kind: 'devicekey', publicKey: POINT };
const PASSKEY = { kind: 'passkey', credentialId: 'Y3JlZA', publicKey: POINT };
const sha = text => createHash('sha256').update(Buffer.from(text, 'utf8')).digest();
const codeOf = text => { const hex = sha(text).subarray(0, 4).toString('hex').toUpperCase(); return `${hex.slice(0, 4)}-${hex.slice(4)}`; };

// ---- The statements and the code (owner.mjs) ----

test('the pass lasts one hour', async () => {
  assert.equal(PASS_LIFETIME, 60 * 60 * 1000);
  const owner = new OwnerPass({ subtle: webcrypto.subtle, store: new MemoryStore(), origin: ORIGIN, now: () => 1767225600000,
    later: () => ({}), cancel: () => {} });
  const draft = await owner.begin(ISSUED);
  assert.equal(draft.expires, 1767225600000 + 3600000);
  assert.equal(draft.pass.split('\n')[3], '1767229200000');
});

test('the version 2 approve statement is byte-exact, with the canonical key and the label', async () => {
  const statement = endorseStatementV2(ORIGIN, { publicKey: POINT, kind: 'devicekey' }, 'Lab phone-2');
  assert.equal(statement, `lab-term-endorse-v2\nhttps://hub.example:8443\n{"kind":"devicekey","publicKey":"${POINT}"}\nLab phone-2`);
  assert.equal(sha(statement).toString('hex'), '394e94f5ba36ccc6490c0f61ff6a8d3d9944967ac9ac77372bd4ca446f0852fb');
  assert.equal(endorseStatementV2(ORIGIN, { credentialId: 'Y3JlZA', publicKey: POINT, kind: 'passkey' }, 'Laptop'),
    `lab-term-endorse-v2\nhttps://hub.example:8443\n{"kind":"passkey","credentialId":"Y3JlZA","publicKey":"${POINT}"}\nLaptop`);
});

test("the approve statement takes a label only by the hub's label rules", () => {
  const forty = 'a'.repeat(40);
  for (const label of ['x', forty, 'A-z 0.9_', 'Browser']) assert.doesNotThrow(() => endorseStatementV2(ORIGIN, DEVICE_KEY, label), label);
  for (const label of ['', forty + 'a', 'a\nb', 'a\rb', 'phone/1', 'café', 'a\tb', 'a"b', undefined, 7])
    assert.throws(() => endorseStatementV2(ORIGIN, DEVICE_KEY, label), { name: 'TypeError' }, JSON.stringify(label));
  assert.throws(() => endorseStatementV2('a\nb', DEVICE_KEY, 'x'), { name: 'TypeError' });
  assert.throws(() => endorseStatementV2(ORIGIN, { kind: 'devicekey', publicKey: POINT, extra: 1 }, 'x'), { name: 'TypeError' });
});

test('the matching code is the first 4 bytes of SHA-256(canonical key), upper-case, as XXXX-XXXX', async () => {
  assert.equal(await matchingCode(DEVICE_KEY, webcrypto.subtle), '0F07-A263');
  assert.equal(await matchingCode({ publicKey: POINT, credentialId: 'Y3JlZA', kind: 'passkey' }, webcrypto.subtle), '2C2C-C995');
  assert.equal(await matchingCode(DEVICE_KEY, webcrypto.subtle), codeOf(`{"kind":"devicekey","publicKey":"${POINT}"}`));
  await assert.rejects(matchingCode({ kind: 'devicekey' }, webcrypto.subtle), { name: 'TypeError' });
});

// ---- The bridge requests (api.mjs) ----

// A subtle that records each digest, so a test can see the page never hashes before the app call.
function spySubtle(log) {
  return { generateKey: (...a) => webcrypto.subtle.generateKey(...a), exportKey: (...a) => webcrypto.subtle.exportKey(...a),
    sign: (...a) => webcrypto.subtle.sign(...a), digest: (...a) => { log.push('digest'); return webcrypto.subtle.digest(...a); } };
}
function testOwner(log = [], clock = { now: 1767225600000 }) {
  return new OwnerPass({ subtle: spySubtle(log), store: new MemoryStore(), origin: ORIGIN, now: () => clock.now,
    random: size => new Uint8Array(size).fill(7), later: () => ({}), cancel: () => {} });
}
function appBridge(log = [], reply = { publicKey: 'BAE', signature: 'MEU' }) {
  const posts = [];
  return { posts, postMessage: async message => { log.push('post'); posts.push(message); if (reply instanceof Error) throw reply; return reply; } };
}
function hub(routes, { credentials = {}, bridge = null, owner = testOwner() } = {}) {
  const calls = [];
  const api = new Api(async (path, init) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push([path, body]);
    const list = routes[path];
    assert.ok(list?.length, `unexpected request ${path}`);
    const reply = list.shift();
    return { ok: (reply.status ?? 200) < 400, status: reply.status ?? 200, json: async () => reply.body };
  }, credentials, 'Browser', bridge, owner);
  return { api, calls, owner };
}

test('in the app, unlock sends the version 2 request with the pass itself, and the page hashes nothing first', async () => {
  const log = [];
  const bridge = appBridge(log);
  const f = hub({ '/api/challenge': [{ body: { challenge: ISSUED } }], '/api/stepup/key': [{ body: { stepUpUntil: 1 } }] },
    { bridge, owner: testOwner(log) });
  await f.api.unlock();
  const finish = f.calls[1][1];
  assert.deepEqual(bridge.posts, [{ action: 'sign', purpose: 'unlock', statement: finish.pass }]);
  assert.deepEqual(Object.keys(bridge.posts[0]), ['action', 'purpose', 'statement']);
  assert.equal(finish.pass.split('\n')[0], 'lab-term-pass-v1');
  assert.equal(finish.pass.split('\n')[4], ISSUED);
  assert.deepEqual(finish, { challenge: ISSUED, publicKey: 'BAE', signature: 'MEU', pass: finish.pass });
  assert.deepEqual(log, ['post'], 'no digest before (or after) the app call');
  assert.equal((await f.owner.current()).pass, finish.pass);
});

test('in the app, sign-in sends the same version 2 unlock request on the sign-in routes', async () => {
  const log = [];
  const bridge = appBridge(log);
  const f = hub({ '/api/signin/challenge': [{ body: { challenge: ISSUED } }], '/api/signin/key': [{ body: {} }] },
    { bridge, owner: testOwner(log) });
  await f.api.signIn();
  assert.deepEqual(f.calls[0], ['/api/signin/challenge', { ceremony: 'devicekey' }]);
  const finish = f.calls[1][1];
  assert.deepEqual(bridge.posts, [{ action: 'sign', purpose: 'unlock', statement: finish.pass }]);
  assert.deepEqual(log, ['post']);
});

test('in the app, Approve sends the version 2 approve request with the label, and the device-key proof', async () => {
  const log = [];
  const bridge = appBridge(log);
  const f = hub({ '/api/devices/endorse': [{ status: 204 }] }, { bridge, owner: testOwner(log) });
  await f.api.endorse('device-b', PASSKEY, 'Laptop');
  assert.deepEqual(bridge.posts, [{ action: 'sign', purpose: 'approve',
    statement: `lab-term-endorse-v2\n${ORIGIN}\n{"kind":"passkey","credentialId":"Y3JlZA","publicKey":"${POINT}"}\nLaptop` }]);
  assert.deepEqual(Object.keys(bridge.posts[0]), ['action', 'purpose', 'statement']);
  assert.deepEqual(f.calls, [['/api/devices/endorse', { target: 'device-b', proof: { kind: 'devicekey', publicKey: 'BAE', signature: 'MEU' } }]]);
  assert.deepEqual(log, ['post'], 'no digest before the app call');
});

test('an app that refuses or is cancelled sends nothing to the hub; a reset key asks to pair again', async () => {
  for (const [error, check] of [[new Error('refused'), e => e.name === 'NotAllowedError'], [new Error('cancelled'), e => e.name === 'NotAllowedError'],
    [new Error('reset'), e => e.code === 'key_reset']]) {
    const f = hub({}, { bridge: appBridge([], error) });
    await assert.rejects(f.api.endorse('device-b', PASSKEY, 'Laptop'), check);
    assert.equal(f.calls.length, 0);
  }
});

test('in a browser, Approve is refused with approve_in_app before any passkey or request', async () => {
  let asked = 0;
  const f = hub({}, { credentials: { get: async () => { asked++; return null; } } });
  await assert.rejects(f.api.endorse('device-b', PASSKEY, 'Laptop'), e => e instanceof ApiError && e.code === 'approve_in_app'
    && e.message === 'Approve from the Lab Ops app');
  assert.equal(asked, 0);
  assert.equal(f.calls.length, 0);
});

test("the hub's approve_in_app refusal shows the same words", async () => {
  assert.equal(friendlyError({ code: 'approve_in_app' }), 'Approve from the Lab Ops app');
  const f = hub({ '/api/devices/endorse': [{ status: 403, body: { error: 'approve_in_app' } }] }, { bridge: appBridge() });
  await assert.rejects(f.api.endorse('device-b', PASSKEY, 'Laptop'), e => e.code === 'approve_in_app' && e.message === 'Approve from the Lab Ops app');
});

test('in a browser, unlock still uses a passkey over SHA-256(pass)', async () => {
  const seen = [];
  const credentials = { get: async value => { seen.push(value.publicKey); return { rawId: Uint8Array.of(5).buffer,
    response: { clientDataJSON: Uint8Array.of(6).buffer, authenticatorData: Uint8Array.of(7).buffer, signature: Uint8Array.of(8).buffer } }; } };
  const f = hub({ '/api/challenge': [{ body: { challenge: ISSUED, rpId: 'hub.example', timeoutMs: 60000, allowCredentials: [] } }],
    '/api/stepup/finish': [{ body: {} }] }, { credentials });
  await f.api.unlock();
  assert.deepEqual(seen[0].challenge, new Uint8Array(sha(f.calls[1][1].pass)));
});

// ---- The page (app.mjs) ----

class Element {
  children = []; hidden = false; textContent = ''; value = ''; disabled = false; attributes = {};
  classList = { add() {}, remove() {}, toggle() {} };
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  remove() { this.removed = true; }
  focus() {}
  addEventListener(name, fn) { this['on' + name] = fn; }
  click() { return this.onclick?.({ preventDefault() {}, stopPropagation() {} }); }
}
const ids = ['app', 'terminal-screen', 'signin-screen', 'signin-form', 'enroll-fields', 'code', 'label', 'code-label', 'kind-pair',
  'kind-setup', 'kind-setup-option', 'signin-pair', 'font-button', 'signin-title', 'signin-submit', 'tabs', 'current-tab', 'add-shell',
  'devices-button', 'terminal-stack', 'latest', 'keybar', 'key-cells', 'symbol-toggle', 'message', 'panel', 'panel-title', 'panel-body',
  'panel-close', 'empty', 'connection-state'];
const all = element => [element, ...element.children.flatMap(all)];
const texts = element => all(element).map(e => e.textContent);
const buttons = (element, text) => all(element).filter(e => e.tagName === 'button' && e.textContent === text);
const settle = () => new Promise(resolve => setImmediate(resolve));
const NOT_APPROVED = "This device isn't approved for your machines yet. Approve it from another device: Devices → Approve.";
const SELF_CODE = '0F07-A263';

function page({ inApp = false, devices, endorseErrors = [] } = {}) {
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const calls = [], connections = [], paneOptions = [], timeouts = new Map();
  let timerId = 0;
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }), styleSheets: [] };
  const window = { innerHeight: 600, location: { host: 'terminal.example', origin: 'https://terminal.example' }, history: { replaceState() {} },
    addEventListener() {}, setInterval: () => 1, clearInterval() {},
    setTimeout: (fn, delay) => { timeouts.set(++timerId, { fn, delay }); return timerId; }, clearTimeout: id => { timeouts.delete(id); } };
  const store = {};
  const storage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
  const list = devices ?? [{ id: 'device-a', label: 'This one', self: true, endorsed: true, ownerKeys: [DEVICE_KEY, PASSKEY] },
    { id: 'device-b', label: 'Laptop', self: false, endorsed: false, ownerKeys: [PASSKEY] },
    { id: 'device-c', label: 'Tablet', self: false, endorsed: true, ownerKeys: [PASSKEY] }];
  const api = { platform: 'Browser', inApp,
    async me() { calls.push(['me']); return { stepUpFresh: true, machine: 'alpha' }; },
    async shells(machine) { return { machine: machine ?? 'alpha', max: 8, shells: [] }; },
    async machines() { return { machines: [] }; },
    async endShell(name, machine) { calls.push(['end', name, machine]); if (this.endError) throw { code: this.endError }; },
    async unlock() { calls.push(['unlock']); },
    async devices() { calls.push(['devices']); return { devices: list }; },
    async revoke(target) { calls.push(['revoke', target]); },
    async endorse(...args) { calls.push(['endorse', ...args]); const error = endorseErrors.shift(); if (error) throw new ApiError(error); },
    async dropPass() { calls.push(['dropPass']); },
  };
  // A digest that answers within the same turn, so settle() is enough for the code to show.
  const subtle = { digest: async (name, data) => { assert.equal(name, 'SHA-256'); return Uint8Array.from(createHash('sha256').update(data).digest()).buffer; } };
  const app = new TerminalApp({ document, window, api, storage, confirm: () => true, subtle,
    createPane(options) { paneOptions.push(options); return { keys: {}, setActive() {}, dispose() {}, output() {} }; },
    makeConnection(options) { const c = { options, start() {}, stop() { this.stopped = true; } }; connections.push(c); return c; } });
  return { app, nodes, api, calls, connections, paneOptions, timeouts, store };
}
const rowsOf = p => p.nodes['panel-body'].children.filter(c => c.className === 'list-row');
const rowOf = (p, label) => rowsOf(p).find(r => texts(r).some(t => t.startsWith(label)));
const drops = p => p.calls.filter(c => c[0] === 'dropPass').length;
const idleTimers = p => [...p.timeouts.values()].filter(t => t.delay === IDLE_LOCK);

test('in a browser, the Devices panel says to approve from the app instead of offering Approve', async () => {
  const p = page(); await p.app.start(); await p.app.devices();
  assert.ok(texts(rowOf(p, 'Laptop')).includes('Not approved for machines'));
  assert.ok(texts(rowOf(p, 'Laptop')).includes('Approve from the Lab Ops app'));
  assert.equal(buttons(p.nodes['panel-body'], 'Approve').length, 0);
  assert.equal(texts(rowOf(p, 'Tablet')).includes('Approve from the Lab Ops app'), false, 'an approved device needs nothing');
});

test("in the app, Approve endorses the device's first owner key with its label", async () => {
  const p = page({ inApp: true }); await p.app.start(); await p.app.devices();
  assert.equal(texts(p.nodes['panel-body']).includes('Approve from the Lab Ops app'), false);
  const approve = buttons(rowOf(p, 'Laptop'), 'Approve');
  assert.equal(approve.length, 1);
  await approve[0].click();
  assert.deepEqual(p.calls.filter(c => c[0] === 'endorse'), [['endorse', 'device-b', PASSKEY, 'Laptop']]);
});

test('a hub that answers approve_in_app shows the same words on the page', async () => {
  const p = page({ inApp: true, endorseErrors: ['approve_in_app'] }); await p.app.start(); await p.app.devices();
  await buttons(p.nodes['panel-body'], 'Approve')[0].click();
  assert.equal(p.nodes.message.textContent, 'Approve from the Lab Ops app');
  assert.equal(p.nodes.message.hidden, false);
  assert.equal(p.app.mode, 'ready');
});

test("the Devices panel shows this device's own code from its first owner key", async () => {
  const p = page(); await p.app.start(); await p.app.devices();
  assert.ok(texts(rowOf(p, 'This one')).includes(`This device's code: ${SELF_CODE}`));
  assert.equal(texts(rowOf(p, 'Laptop')).some(t => t.startsWith("This device's code")), false, 'only on this device');
  const q = page({ devices: [{ id: 'device-a', label: 'This one', self: true, endorsed: false, ownerKeys: [] }] });
  await q.app.start(); await q.app.devices();
  assert.equal(texts(q.nodes['panel-body']).some(t => t.startsWith("This device's code")), false, 'no key, no code');
});

test("the not-approved message adds this device's own code", async () => {
  const p = page(); await p.app.start();
  await p.app.open('beta/lab-term-1', { id: 'fake-shell-id-0001' });
  p.connections[0].options.onError({ code: 'owner_unverified' });
  assert.equal(p.nodes.message.textContent, NOT_APPROVED, 'the words at once');
  await settle(); await settle();
  assert.equal(p.nodes.message.textContent, `${NOT_APPROVED} This device's code: ${SELF_CODE}`);
  assert.equal(p.app.mode, 'ready');
  // An End refused the same way says the same.
  p.api.endError = 'owner_unverified';
  await p.app.run(() => p.app.endShell('beta/lab-term-1'));
  await settle(); await settle();
  assert.equal(p.nodes.message.textContent, `${NOT_APPROVED} This device's code: ${SELF_CODE}`);
});

test('a later message is never overwritten by the code, and a device with no key shows the words alone', async () => {
  const p = page(); await p.app.start();
  p.app.handleError({ code: 'owner_unverified' });
  p.app.message('Something else');
  await settle(); await settle();
  assert.equal(p.nodes.message.textContent, 'Something else');
  const q = page({ devices: [{ id: 'device-a', label: 'This one', self: true, endorsed: false, ownerKeys: [] }] }); await q.app.start();
  q.app.handleError({ code: 'owner_unverified' });
  await settle(); await settle();
  assert.equal(q.nodes.message.textContent, NOT_APPROVED);
});

test('the idle lock is 15 minutes, armed when the page is ready', async () => {
  assert.equal(IDLE_LOCK, 15 * 60 * 1000);
  const p = page();
  assert.equal(idleTimers(p).length, 0, 'not before the page is ready');
  await p.app.start();
  assert.equal(idleTimers(p).length, 1);
});

test('after 15 minutes idle the page drops its pass and says it locked; the page stays open', async () => {
  const p = page(); await p.app.start();
  await p.app.open('beta/lab-term-1', { id: 'fake-shell-id-0001' });
  const [timer] = idleTimers(p);
  await timer.fn();
  assert.equal(drops(p), 1);
  assert.equal(p.nodes.message.textContent, 'Locked after 15 minutes idle');
  assert.equal(p.nodes.message.hidden, false);
  assert.equal(p.app.mode, 'ready', 'the next action unlocks with one Touch ID');
  assert.equal(p.connections[0].stopped, undefined);
  const again = idleTimers(p).filter(t => t !== timer);
  assert.equal(again.length, 1, 'armed again, for a pass minted later');
  await again[0].fn();
  assert.equal(drops(p), 2);
});

test('input to any pane restarts the idle clock', async () => {
  const p = page(); await p.app.start();
  await p.app.open('beta/lab-term-1', { id: 'fake-shell-id-0001' });
  await p.app.open('alpha/lab-term-2', { id: 'fake-shell-id-0002' });
  for (const options of p.paneOptions) {
    const [before] = idleTimers(p);
    options.onInput();
    const after = idleTimers(p);
    assert.equal(after.length, 1, 'one idle timer at a time');
    assert.notEqual(after[0], before, 'the old timer is cancelled and a new one starts');
  }
  assert.equal(drops(p), 0);
});

test('a new tab restarts the idle clock', async () => {
  const p = page(); await p.app.start();
  const [before] = idleTimers(p);
  await p.app.open('beta/lab-term-1', { id: 'fake-shell-id-0001' });
  const after = idleTimers(p);
  assert.equal(after.length, 1);
  assert.notEqual(after[0], before);
});

test('a lock or sign-out stops the idle clock, and a stale timer drops nothing', async () => {
  const p = page(); await p.app.start();
  const [timer] = idleTimers(p);
  p.app.handleError({ code: 'stepup_required' });
  assert.equal(idleTimers(p).length, 0);
  const before = drops(p);
  await timer.fn();
  assert.equal(drops(p), before, 'a timer from the ready page does nothing on the unlock screen');
  assert.notEqual(p.nodes.message.textContent, 'Locked after 15 minutes idle');
});

test('an idle timer from before a lock and unlock drops nothing in the new session', async () => {
  const p = page(); await p.app.start();
  const [old] = idleTimers(p);
  p.app.handleError({ code: 'stepup_required' });
  await p.app.start();
  assert.equal(p.app.mode, 'ready');
  const before = drops(p);
  await old.fn();
  assert.equal(drops(p), before);
  assert.notEqual(p.nodes.message.textContent, 'Locked after 15 minutes idle');
  assert.equal(idleTimers(p).length, 1, "only the new session's timer");
});

test('a lock while the idle lock is dropping the pass keeps the lock screen and its words', async () => {
  const p = page(); await p.app.start();
  const held = [];
  p.api.dropPass = () => { p.calls.push(['dropPass']); return new Promise(resolve => { held.push(resolve); }); };
  const [timer] = idleTimers(p);
  const firing = timer.fn();
  p.app.handleError({ code: 'stepup_required' });
  const words = p.nodes.message.textContent;
  for (const release of held) release();
  await firing;
  assert.equal(p.app.mode, 'unlock');
  assert.equal(p.nodes.message.textContent, words);
  assert.notEqual(words, 'Locked after 15 minutes idle');
});

test('input from a pane of a locked page starts no idle clock', async () => {
  const p = page(); await p.app.start();
  await p.app.open('beta/lab-term-1', { id: 'fake-shell-id-0001' });
  p.app.handleError({ code: 'stepup_required' });
  p.paneOptions[0].onInput();
  assert.equal(idleTimers(p).length, 0);
});

test("a code from an earlier session's answer never shows in a later one", async () => {
  const OTHER = { kind: 'devicekey', publicKey: POINT.replace('BAEC', 'BAED') };
  const p = page(); await p.app.start();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const oldList = [{ id: 'device-a', label: 'This one', self: true, ownerKeys: [DEVICE_KEY] }];
  p.api.devices = async () => { await held; return { devices: oldList }; };
  p.app.handleError({ code: 'owner_unverified' });
  // This device is paired again in a new session, with another key, and is refused the same way.
  p.app.handleError({ code: 'unauthorized' });
  await p.app.start();
  let releaseNew;
  const heldNew = new Promise(resolve => { releaseNew = resolve; });
  p.api.devices = async () => { await heldNew; return { devices: [{ id: 'device-z', label: 'This one', self: true, ownerKeys: [OTHER] }] }; };
  p.app.handleError({ code: 'owner_unverified' });
  // The earlier answer arrives first, while the not-approved words are showing again.
  release();
  await settle(); await settle();
  assert.equal(p.nodes.message.textContent, NOT_APPROVED);
  releaseNew();
  await settle(); await settle();
  assert.equal(p.nodes.message.textContent, `${NOT_APPROVED} This device's code: ${codeOf(JSON.stringify(OTHER))}`);
});

// ---- The pane reports input (terminal.mjs) ----

// PBc2 (review 237 F1): a key event, not the data xterm sends, reports input; terminal-pbc2-web covers the rest.
test("every key a pane takes reports itself, and the pane's own fitting does not", () => {
  const events = {}, sent = [];
  const term = { buffer: { active: { viewportY: 0, baseY: 0 } }, rows: 24, cols: 80, modes: { applicationCursorKeysMode: false },
    loadAddon() {}, open() {}, onData(fn) { events.data = fn; }, onBinary(fn) { events.binary = fn; }, onScroll(fn) { events.scroll = fn; },
    onKey(fn) { events.onKey = fn; }, element: { addEventListener() {} },
    scrollToBottom() {}, focus() {}, dispose() {}, attachCustomKeyEventHandler(fn) { events.key = fn; }, input(data) { events.data(data); }, scrollPages() {} };
  let inputs = 0;
  const pane = new TerminalPane({ host: { hidden: false }, Terminal: class { constructor() { return term; } }, FitAddon: class { fit() {} },
    WebglAddon: class { onContextLoss() {} }, ResizeObserver: class { observe() {} disconnect() {} }, viewport: null,
    connection: { send: v => sent.push(v), resize() {}, stop() {} }, onInput: () => { inputs++; }, hardwareKeys: true });
  assert.equal(inputs, 0, 'opening and fitting are not input');
  events.onKey({ key: 'l' }); events.data('l'); assert.equal(inputs, 1);
  events.onKey({ key: '\x1b[A' }); events.data('\x1b[A'); assert.equal(inputs, 2);
  events.binary('\x00'); assert.equal(inputs, 2, 'a mouse report alone is not input');
  pane.key('esc'); assert.equal(inputs, 3);
  pane.key('ctrl'); assert.equal(inputs, 4);
  pane.setActive(true); events.scroll();
  assert.equal(inputs, 4);
  assert.equal(sent.length, 4);
});
