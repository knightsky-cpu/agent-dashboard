// PBc2 (docs/briefs/pbc-purpose-signing.md, "PBc2: only real input resets the idle lock", review 237 F1):
// the page's 15-minute idle clock restarts only on real input to a pane (an xterm key, a key-bar tap,
// a paste, an IME composition or a text input), never on the replies xterm sends by itself through
// onData (status answers, focus reports). Those replies still reach the shell unchanged.
// Every key, label and value here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TerminalPane } from '../../terminal/web/terminal.mjs';
import { readFileSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import { Api } from '../../terminal/web/api.mjs';
import { OwnerPass, MemoryStore, canonicalKey, challengeOf, endorseStatementV2, matchingCode, passStatement } from '../../terminal/web/owner.mjs';

// A pane over a fake xterm. `fire(type)` dispatches a DOM event on the terminal's element the
// way a browser would reach a capturing listener there; `events.*` are xterm's own events.
function pane({ hardwareKeys = true } = {}) {
  const events = {}, sent = [], listeners = [];
  const element = { addEventListener(type, fn, options) { listeners.push({ type, fn, options }); } };
  const term = {
    buffer: { active: { viewportY: 0, baseY: 0 } }, rows: 24, cols: 80, modes: { applicationCursorKeysMode: false },
    element, loadAddon() {}, open() {},
    onData(fn) { events.data = fn; }, onBinary(fn) { events.binary = fn; }, onKey(fn) { events.key = fn; },
    onScroll(fn) { events.scroll = fn; },
    write(data, done) { done(); }, scrollToBottom() {}, focus() {}, dispose() {}, scrollPages() {},
    attachCustomKeyEventHandler(fn) { events.customKey = fn; }, input(data) { events.data(data); },
  };
  let inputs = 0;
  const p = new TerminalPane({ host: { hidden: false }, Terminal: class { constructor() { return term; } }, FitAddon: class { fit() {} },
    WebglAddon: class { onContextLoss() {} }, ResizeObserver: class { observe() {} disconnect() {} }, viewport: null,
    connection: { send: v => sent.push(v), resize() {}, stop() {} }, onInput: () => { inputs++; }, hardwareKeys });
  const fire = (type, event = {}) => {
    const found = listeners.filter(l => l.type === type);
    for (const l of found) l.fn({ type, ...event });
    return found.length;
  };
  return { pane: p, term, events, sent, listeners, fire, inputs: () => inputs };
}
const keyEvent = (key, more = {}) => ({ type: 'keydown', key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...more });

// The review's reproduction: no user input at all, while the shell asks xterm for its cursor
// position and device attributes. xterm answers through onData; the clock must not restart.
test('status replies with no key event leave the idle clock alone, and still reach the shell unchanged', () => {
  const f = pane();
  const replies = ['\x1b[24;1R', '\x1b[?1;2c', '\x1b[I', '\x1b[O', '\x1b[0n', '\x1b]11;rgb:1010/1717/1313\x1b\\', '\x9b?6c', '0c'];
  for (const reply of replies) f.events.data(reply);
  assert.equal(f.inputs(), 0, `no user input, yet onInput fired ${f.inputs()} times`);
  assert.deepEqual(f.sent, replies, 'every reply goes out as it came');
});

test('a mouse report through onBinary alone leaves the idle clock alone and is still sent', () => {
  const f = pane();
  f.events.binary('\x1b[M !!');
  assert.equal(f.inputs(), 0);
  assert.equal(f.sent.length, 1);
  assert.deepEqual([...f.sent[0]], [...'\x1b[M !!'].map(c => c.charCodeAt(0)));
});

test('a typed key restarts the idle clock once; the data xterm sends for it does not count again', () => {
  const f = pane();
  f.events.key({ key: 'a', domEvent: keyEvent('a') });
  assert.equal(f.inputs(), 1);
  f.events.data('a');
  assert.equal(f.inputs(), 1, 'the key already counted');
  assert.deepEqual(f.sent, ['a']);
  f.events.key({ key: '\x1b[A', domEvent: keyEvent('ArrowUp') });
  assert.equal(f.inputs(), 2);
});

test("a hardware key the pane maps itself (Esc, Ctrl-C, Shift+Page Up) restarts the idle clock; one it leaves to xterm does not", () => {
  const f = pane();
  assert.equal(f.events.customKey(keyEvent('Escape')), false);
  assert.equal(f.inputs(), 1);
  assert.deepEqual(f.sent, ['\x1b']);
  assert.equal(f.events.customKey(keyEvent('c', { ctrlKey: true })), false);
  assert.equal(f.inputs(), 2);
  assert.equal(f.events.customKey(keyEvent('PageUp', { shiftKey: true })), false);
  assert.equal(f.inputs(), 3);
  // Plain typing goes on to xterm, whose onKey then counts it once.
  assert.equal(f.events.customKey(keyEvent('a')), true);
  assert.equal(f.events.customKey({ ...keyEvent('Escape'), type: 'keyup' }), true);
  assert.equal(f.inputs(), 3);
});

test('a key-bar tap restarts the idle clock, Ctrl and Alt included', () => {
  const f = pane();
  f.pane.key('esc'); assert.equal(f.inputs(), 1);
  f.pane.key('ctrl'); assert.equal(f.inputs(), 2);
  f.pane.key('c'); assert.equal(f.inputs(), 3);
  assert.deepEqual(f.sent, ['\x1b', '\x03']);
});

test('a paste restarts the idle clock; the pasted data does not count again and is sent unchanged', () => {
  const f = pane();
  assert.ok(f.fire('paste') > 0, 'the pane listens for paste');
  assert.equal(f.inputs(), 1);
  f.events.data('\x1b[200~echo hi\x1b[201~');
  assert.equal(f.inputs(), 1);
  assert.deepEqual(f.sent, ['\x1b[200~echo hi\x1b[201~']);
});

test('IME composition and text input (dictation, the on-screen keyboard) restart the idle clock', () => {
  const f = pane();
  f.fire('compositionstart'); f.fire('compositionupdate');
  assert.ok(f.fire('compositionend') > 0, 'the pane listens for composition');
  const composed = f.inputs();
  assert.ok(composed >= 1, 'composition counts');
  // xterm sends the composed text a turn later, through onData: it is not counted again.
  f.events.data('日本');
  assert.equal(f.inputs(), composed);
  assert.deepEqual(f.sent, ['日本']);
  assert.ok(f.fire('input', { inputType: 'insertText', data: 'x' }) > 0, 'the pane listens for text input');
  assert.equal(f.inputs(), composed + 1);
});

test("the pane's DOM listeners capture, so xterm's own handlers cannot stop them first", () => {
  const f = pane();
  const types = new Set(f.listeners.map(l => l.type));
  for (const type of ['paste', 'compositionstart', 'compositionupdate', 'compositionend', 'input']) assert.ok(types.has(type), type);
  for (const l of f.listeners) assert.ok(l.options === true || l.options?.capture === true, `${l.type} captures`);
});

test('opening, fitting, activating, scrolling and output are not input', () => {
  const f = pane();
  f.pane.setActive(true); f.events.scroll(); f.pane.fit(); f.pane.output("\x1b[6n");
  assert.equal(f.inputs(), 0);
});

// ---- The shared vectors (review 237 finding 2) ----
// The page builds the same statements, hashes, version 2 requests and matching codes as the gateway and
// the app, from the one vector file the Go tests read (terminal/gateway/internal/agentproto/testdata).
const vectors = JSON.parse(readFileSync(new URL('../../terminal/gateway/internal/agentproto/testdata/pbc-vectors.json', import.meta.url), 'utf8'));
const unb64 = text => Buffer.from(text, 'base64url');
const b64 = bytes => Buffer.from(bytes).toString('base64url');
const hash64 = async text => b64(await challengeOf(text, webcrypto.subtle));
// A DER ECDSA signature as the 64-byte r||s WebCrypto verifies.
function rawSignature(der) {
  const bytes = unb64(der), out = Buffer.alloc(64);
  assert.equal(bytes[0], 0x30);
  let at = 2;
  for (const half of [0, 32]) {
    assert.equal(bytes[at], 0x02);
    let length = bytes[at + 1], start = at + 2;
    at = start + length;
    while (length > 32) { start++; length--; }
    bytes.copy(out, half + 32 - length, start, start + length);
  }
  return out;
}
const approveCases = () => vectors.approve.map((v, i) => [`approve ${i} (${v.key.kind})`, v]);
const allCases = () => [['unlock', vectors.unlock], ...approveCases()];

test('shared vectors: every device-key message is the v2 message over the hash of the statement, signed by the vector key', async () => {
  const signer = await webcrypto.subtle.importKey('raw', unb64(vectors.signer.key.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.equal(allCases().length, 3);
  for (const [name, v] of allCases()) {
    assert.equal(await hash64(v.statement), v.statementHash, name);
    assert.equal(v.message, `lab-term-devicekey-v2\n${v.purpose}\n${vectors.origin}\n${v.statementHash}`, name);
    assert.equal(createHash('sha256').update(v.message).digest('hex'), v.messageHashHex, name);
    assert.ok(await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, signer, rawSignature(v.signature),
      new TextEncoder().encode(v.message)), `${name} signature`);
  }
});

test("shared vectors: the page's canonical keys and matching codes", async () => {
  const keys = [[vectors.signer.key, vectors.signer.canonicalKey, vectors.signer.code], ...vectors.approve.map(v => [v.key, v.canonicalKey, v.code])];
  for (const [key, canonical, code] of keys) {
    assert.equal(canonicalKey(key), canonical);
    assert.equal(await matchingCode(key, webcrypto.subtle), code);
    assert.match(code, /^[0-9A-F]{4}-[0-9A-F]{4}$/);
  }
});

test("shared vectors: the page's unlock pass and its version 2 request match byte for byte; a browser signs the same hash", async () => {
  const v = vectors.unlock;
  const [, origin, sessionKey, expires, nonce] = v.statement.split('\n');
  assert.equal(origin, vectors.origin);
  assert.equal(passStatement({ origin, publicKey: sessionKey, expires: Number(expires), nonce }), v.statement);
  // The page's own one-hour pass, with the vector's session key, clock and hub nonce.
  const subtle = { ...webcrypto.subtle, generateKey: (...a) => webcrypto.subtle.generateKey(...a), digest: (...a) => webcrypto.subtle.digest(...a),
    exportKey: async () => new Uint8Array(unb64(sessionKey)).buffer };
  const owner = () => new OwnerPass({ subtle, store: new MemoryStore(), origin, now: () => Number(expires) - 60 * 60 * 1000,
    later: () => ({}), cancel: () => {} });
  const passkeyDraft = await owner().begin(nonce);
  assert.equal(passkeyDraft.pass, v.statement);
  assert.equal(passkeyDraft.challenge64, v.statementHash, 'a passkey signs the same SHA-256 of the pass');
  const posts = [], calls = [];
  const api = new Api(async (path, init) => {
    calls.push([path, JSON.parse(init.body)]);
    return { ok: true, status: 200, json: async () => (path === '/api/challenge' ? { challenge: nonce } : {}) };
  }, {}, 'Browser', { postMessage: async message => { posts.push(message); return { publicKey: vectors.signer.key.publicKey, signature: v.signature }; } }, owner());
  await api.unlock();
  assert.deepEqual(posts, [{ action: 'sign', purpose: v.purpose, statement: v.statement }]);
  assert.deepEqual(Object.keys(posts[0]), ['action', 'purpose', 'statement']);
  assert.deepEqual(calls[1], ['/api/stepup/key', { challenge: nonce, publicKey: vectors.signer.key.publicKey, signature: v.signature, pass: v.statement }]);
});

test("shared vectors: the page's approve statements and version 2 requests match byte for byte", async () => {
  for (const [name, v] of approveCases()) {
    assert.equal(endorseStatementV2(vectors.origin, v.key, v.label), v.statement, name);
    const posts = [], calls = [];
    const api = new Api(async (path, init) => { calls.push([path, JSON.parse(init.body)]); return { ok: true, status: 204, json: async () => ({}) }; },
      {}, 'Browser', { postMessage: async message => { posts.push(message); return { publicKey: vectors.signer.key.publicKey, signature: v.signature }; } },
      new OwnerPass({ subtle: webcrypto.subtle, store: new MemoryStore(), origin: vectors.origin, later: () => ({}), cancel: () => {} }));
    await api.endorse('device-b', v.key, v.label);
    assert.deepEqual(posts, [{ action: 'sign', purpose: v.purpose, statement: v.statement }], name);
    assert.deepEqual(calls, [['/api/devices/endorse', { target: 'device-b', proof: { kind: 'devicekey', publicKey: vectors.signer.key.publicKey, signature: v.signature } }]], name);
  }
});

test("shared vectors: the page takes exactly the vector's valid labels", () => {
  assert.ok(vectors.labels.valid.length > 0 && vectors.labels.invalid.length > 0);
  for (const label of vectors.labels.valid) assert.doesNotThrow(() => endorseStatementV2(vectors.origin, vectors.signer.key, label), JSON.stringify(label));
  for (const label of vectors.labels.invalid)
    assert.throws(() => endorseStatementV2(vectors.origin, vectors.signer.key, label), { name: 'TypeError' }, JSON.stringify(label));
});
