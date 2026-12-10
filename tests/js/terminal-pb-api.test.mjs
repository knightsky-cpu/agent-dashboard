// PB-web (docs/briefs/pb-owner-pass.md items 8 to 10 and the lead rulings Q1, Q2, Q4): the ceremonies
// carry a pass, agent-machine tickets and ends carry a signed tab, and Approve endorses a device.
// Every key and value here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { Api, friendlyError } from '../../terminal/web/api.mjs';
import { OwnerPass, MemoryStore, PASS_LIFETIME } from '../../terminal/web/owner.mjs';
import { Connection } from '../../terminal/web/socket.mjs';

const ORIGIN = 'https://hub.example:8443';
const ISSUED = 'aXNzdWVkLWNoYWxsZW5nZQ';
const sha = text => createHash('sha256').update(Buffer.from(text, 'utf8')).digest();
const b64 = bytes => Buffer.from(bytes).toString('base64url');
const bytes = (...values) => Uint8Array.from(values);

function testOwner(clock = { now: 1767225600000 }) {
  let n = 0;
  return new OwnerPass({ subtle: webcrypto.subtle, store: new MemoryStore(), origin: ORIGIN, now: () => clock.now,
    random: size => Uint8Array.from({ length: size }, () => ++n % 256), later: () => ({}), cancel: () => {} });
}
function appBridge(reply = { publicKey: 'BAE', signature: 'MEU' }) {
  const posts = [];
  return { posts, postMessage: async message => { posts.push(message); if (reply instanceof Error) throw reply; return reply; } };
}
// A fake hub: answers by path, in order, and records each request.
function hub(routes, { credentials = {}, bridge = null, owner = testOwner() } = {}) {
  const calls = [];
  const api = new Api(async (path, init) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push([path, body]);
    const list = routes[path];
    assert.ok(list?.length, `unexpected request ${path}`);
    const reply = typeof list[0] === 'function' ? list.shift()(body) : list.shift();
    return { ok: (reply.status ?? 200) < 400, status: reply.status ?? 200, json: async () => reply.body };
  }, credentials, 'Browser', bridge, owner);
  return { api, calls, owner };
}
const passFields = pass => pass.split('\n');

test('in the app, unlock sends C = SHA-256(pass) to the bridge and the pass with the issued challenge', async () => {
  const bridge = appBridge();
  const f = hub({ '/api/challenge': [{ body: { challenge: ISSUED } }], '/api/stepup/key': [{ body: { stepUpUntil: 1 } }] }, { bridge });
  assert.deepEqual(await f.api.unlock(), { stepUpUntil: 1 });
  const [, [, finish]] = f.calls;
  assert.deepEqual(Object.keys(finish).sort(), ['challenge', 'pass', 'publicKey', 'signature']);
  assert.equal(finish.challenge, ISSUED);
  assert.equal(finish.publicKey, 'BAE');
  assert.equal(finish.signature, 'MEU');
  assert.equal(passFields(finish.pass)[4], ISSUED, 'the pass nonce is the issued challenge');
  assert.equal(passFields(finish.pass)[1], ORIGIN);
  assert.deepEqual(bridge.posts, [{ action: 'sign', ceremony: 'assert', challenge: b64(sha(finish.pass)) }]);
  assert.equal((await f.owner.current()).pass, finish.pass, 'kept once the hub accepts it');
});

test('in the app, sign-in does the same on the sign-in routes', async () => {
  const bridge = appBridge();
  const f = hub({ '/api/signin/challenge': [{ body: { challenge: ISSUED } }], '/api/signin/key': [{ body: {} }] }, { bridge });
  await f.api.signIn();
  assert.deepEqual(f.calls[0], ['/api/signin/challenge', { ceremony: 'devicekey' }]);
  const finish = f.calls[1][1];
  assert.equal(finish.challenge, ISSUED);
  assert.equal(passFields(finish.pass)[4], ISSUED);
  assert.deepEqual(bridge.posts, [{ action: 'sign', ceremony: 'assert', challenge: b64(sha(finish.pass)) }]);
  assert.equal((await f.owner.current()).pass, finish.pass);
});

const passkey = seen => ({ get: async value => { seen.push(value.publicKey); return { rawId: bytes(5).buffer,
  response: { clientDataJSON: bytes(6).buffer, authenticatorData: bytes(7).buffer, signature: bytes(8).buffer } }; } });

test('in a browser, unlock and sign-in ask WebAuthn for C and send the pass', async () => {
  for (const [method, begin, finishPath, allow] of [['unlock', '/api/challenge', '/api/stepup/finish', [{ type: 'public-key', id: 'BQ' }]],
    ['signIn', '/api/signin/challenge', '/api/signin/passkey', []]]) {
    const seen = [];
    const f = hub({ [begin]: [{ body: { challenge: ISSUED, rpId: 'hub.example', timeoutMs: 60000, allowCredentials: allow } }],
      [finishPath]: [{ body: {} }] }, { credentials: passkey(seen) });
    await f.api[method]();
    const finish = f.calls[1][1];
    assert.equal(f.calls[1][0], finishPath);
    assert.deepEqual(finish, { challenge: ISSUED, credentialId: 'BQ', clientDataJSON: 'Bg', authenticatorData: 'Bw', signature: 'CA', pass: finish.pass });
    assert.equal(passFields(finish.pass)[4], ISSUED);
    assert.deepEqual(seen[0].challenge, new Uint8Array(sha(finish.pass)), method);
    assert.equal(seen[0].userVerification, 'required');
    assert.equal((await f.owner.current()).pass, finish.pass);
  }
});

test('a ceremony the hub refuses, or the owner cancels, keeps no pass', async () => {
  const f = hub({ '/api/challenge': [{ body: { challenge: ISSUED } }], '/api/stepup/key': [{ status: 400, body: { error: 'bad_request' } }] },
    { bridge: appBridge() });
  await assert.rejects(f.api.unlock(), e => e.code === 'bad_request');
  assert.equal(await f.owner.current(), null);
  const g = hub({ '/api/challenge': [{ body: { challenge: ISSUED } }] }, { bridge: appBridge(new Error('cancelled')) });
  await assert.rejects(g.api.unlock(), e => e.name === 'NotAllowedError');
  assert.equal(await g.owner.current(), null);
});

async function withPass(f) {
  const draft = await f.owner.begin(ISSUED);
  await f.owner.commit(draft);
  return draft;
}
const verifyTab = (draft, purpose, machine, shell, tab) => webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, draft.keyPair.publicKey,
  Buffer.from(tab.signature, 'base64url'), Buffer.from(`lab-term-tab-v1\n${ORIGIN}\n${purpose}\n${machine}\n${shell}\n${tab.nonce}\n${tab.ts}`));

test('a ticket and an end on an agent machine carry a tab signed with the session key', async () => {
  const clock = { now: 1767225600000 };
  const f = hub({ '/api/ticket': [{ body: { ticket: 't', id: 'x' } }], '/api/shells/end': [{ status: 204 }] }, { owner: testOwner(clock) });
  const draft = await withPass(f);
  clock.now += 5000;
  await f.api.ticket('lab-term-1', 'beta', 'fake-id-1');
  await f.api.endShell('lab-term-2', 'beta');
  const [[, ticket], [, end]] = f.calls;
  assert.deepEqual(Object.keys(ticket).sort(), ['id', 'machine', 'shell', 'tab']);
  assert.deepEqual([ticket.machine, ticket.shell, ticket.id], ['beta', 'lab-term-1', 'fake-id-1']);
  assert.deepEqual(Object.keys(ticket.tab).sort(), ['nonce', 'signature', 'ts']);
  assert.equal(ticket.tab.ts, clock.now);
  assert.equal(Buffer.from(ticket.tab.nonce, 'base64url').length, 16);
  assert.equal(await verifyTab(draft, 'attach', 'beta', 'lab-term-1', ticket.tab), true);
  assert.deepEqual(Object.keys(end).sort(), ['machine', 'name', 'tab']);
  assert.equal(await verifyTab(draft, 'end', 'beta', 'lab-term-2', end.tab), true);
  assert.notEqual(end.tab.nonce, ticket.tab.nonce);
});

test("the hub's own shells need no pass and carry no tab", async () => {
  const f = hub({ '/api/ticket': [{ body: { ticket: 't', id: 'x' } }], '/api/shells/end': [{ status: 204 }] });
  await f.api.ticket('lab-term-1', undefined, 'fake-id-1');
  await f.api.endShell('lab-term-1');
  assert.deepEqual(f.calls, [['/api/ticket', { shell: 'lab-term-1', id: 'fake-id-1' }], ['/api/shells/end', { name: 'lab-term-1' }]]);
});

test('with no pass, an agent ticket unlocks first with one Touch ID for any number of tabs', async () => {
  const bridge = appBridge();
  const f = hub({ '/api/challenge': [{ body: { challenge: ISSUED } }], '/api/stepup/key': [{ body: {} }],
    '/api/ticket': [{ body: { ticket: 't', id: 'a' } }, { body: { ticket: 't', id: 'b' } }],
    '/api/shells/end': [{ status: 204 }] }, { bridge });
  await Promise.all([f.api.ticket('lab-term-1', 'beta', 'a'), f.api.ticket('lab-term-2', 'gamma', 'b')]);
  assert.equal(bridge.posts.length, 1, 'one Touch ID');
  assert.deepEqual(f.calls.map(c => c[0]), ['/api/challenge', '/api/stepup/key', '/api/ticket', '/api/ticket']);
  const pass = f.calls[1][1].pass;
  for (const [, body] of f.calls.slice(2)) assert.ok(body.tab.signature);
  assert.equal((await f.owner.current()).pass, pass);
  // The pass is kept: the next request needs no Touch ID.
  await f.api.endShell('lab-term-1', 'beta');
  assert.equal(bridge.posts.length, 1);
});

test('an expired pass is replaced by unlocking first', async () => {
  const clock = { now: 1767225600000 };
  const bridge = appBridge();
  const f = hub({ '/api/challenge': [{ body: { challenge: ISSUED } }], '/api/stepup/key': [{ body: {} }],
    '/api/ticket': [{ body: { ticket: 't', id: 'a' } }] }, { bridge, owner: testOwner(clock) });
  const old = await withPass(f);
  clock.now += PASS_LIFETIME;
  await f.api.ticket('lab-term-1', 'beta', 'a');
  assert.equal(bridge.posts.length, 1);
  assert.notEqual(f.calls[1][1].pass, old.pass);
});

test('a cancelled unlock-first asks the owner to unlock and sends no ticket', async () => {
  const f = hub({ '/api/challenge': [{ body: { challenge: ISSUED } }] }, { bridge: appBridge(new Error('cancelled')) });
  await assert.rejects(f.api.ticket('lab-term-1', 'beta', 'a'), e => e.code === 'stepup_required');
  assert.deepEqual(f.calls.map(c => c[0]), ['/api/challenge']);
  const g = hub({ '/api/challenge': [{ body: { challenge: ISSUED } }] }, { bridge: appBridge(new Error('reset')) });
  await assert.rejects(g.api.endShell('lab-term-1', 'beta'), e => e.code === 'key_reset');
});

test('owner_unverified shows the not-approved words and deletes the pass only when it says expired', async () => {
  assert.equal(friendlyError({ code: 'owner_unverified' }),
    "This device isn't approved for your machines yet. Approve it from another device: Devices → Approve.");
  const f = hub({ '/api/ticket': [{ status: 403, body: { error: 'owner_unverified' } }, { status: 403, body: { error: 'owner_unverified', expired: true } }],
    '/api/shells/end': [{ status: 403, body: { error: 'owner_unverified', expired: 'true' } }, { status: 403, body: { error: 'owner_unverified', expired: true } }] });
  await withPass(f);
  await assert.rejects(f.api.ticket('lab-term-1', 'beta', 'a'), e => e.code === 'owner_unverified' && e.expired === false);
  assert.ok(await f.owner.current(), 'a plain refusal keeps the pass');
  await assert.rejects(f.api.endShell('lab-term-1', 'beta'), e => e.code === 'owner_unverified' && e.expired === false);
  assert.ok(await f.owner.current(), 'only expired: true deletes');
  await assert.rejects(f.api.ticket('lab-term-1', 'beta', 'a'), e => e.code === 'owner_unverified' && e.expired === true);
  assert.equal(await f.owner.current(), null, 'an expired refusal deletes it');
  await withPass(f);
  await assert.rejects(f.api.endShell('lab-term-1', 'beta'), e => e.expired === true);
  assert.equal(await f.owner.current(), null);
});

test('expired: true on another error deletes nothing', async () => {
  const f = hub({ '/api/ticket': [{ status: 403, body: { error: 'forbidden', expired: true } }] });
  await withPass(f);
  await assert.rejects(f.api.ticket('lab-term-1', 'beta', 'a'), e => e.code === 'forbidden');
  assert.ok(await f.owner.current());
});

test('dropPass deletes the pass', async () => {
  const f = hub({});
  await withPass(f);
  await f.api.dropPass();
  assert.equal(await f.owner.current(), null);
});

const POINT = 'BAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0A';
const TARGET_KEY = { kind: 'passkey', credentialId: 'Y3JlZA', publicKey: POINT };
const endorse = key => `lab-term-endorse-v1\n${ORIGIN}\n${JSON.stringify(key)}`;

test('in the app, Approve signs C of the Endorse statement for the target key and sends the proof', async () => {
  const bridge = appBridge({ publicKey: 'BAE', signature: 'MEU' });
  const f = hub({ '/api/devices/endorse': [{ status: 204 }] }, { bridge });
  await f.api.endorse('device-b', TARGET_KEY, []);
  assert.deepEqual(bridge.posts, [{ action: 'sign', ceremony: 'assert', challenge: b64(sha(endorse(TARGET_KEY))) }]);
  assert.deepEqual(f.calls, [['/api/devices/endorse', { target: 'device-b', proof: { kind: 'devicekey', publicKey: 'BAE', signature: 'MEU' } }]]);
});

test("in a browser, Approve asks for this device's own passkeys with C and sends a passkey proof", async () => {
  const seen = [];
  const f = hub({ '/api/devices/endorse': [{ status: 204 }] }, { credentials: passkey(seen) });
  const own = [{ kind: 'passkey', credentialId: 'BQ', publicKey: POINT }, { kind: 'devicekey', publicKey: POINT }, { kind: 'passkey', credentialId: 'Bg', publicKey: POINT }];
  await f.api.endorse('device-b', { kind: 'devicekey', publicKey: POINT }, own);
  assert.deepEqual(seen, [{ challenge: new Uint8Array(sha(endorse({ kind: 'devicekey', publicKey: POINT }))), rpId: 'hub.example',
    timeout: 60000, userVerification: 'required', allowCredentials: [{ type: 'public-key', id: bytes(5) }, { type: 'public-key', id: bytes(6) }] }]);
  assert.deepEqual(f.calls, [['/api/devices/endorse', { target: 'device-b', proof: { kind: 'passkey', credentialId: 'BQ',
    clientDataJSON: 'Bg', authenticatorData: 'Bw', signature: 'CA' } }]]);
  const none = hub({}, { credentials: { get: async () => null } });
  await assert.rejects(none.api.endorse('device-b', TARGET_KEY, []), e => e.name === 'NotAllowedError');
  assert.equal(none.calls.length, 0);
  const missing = hub({}, { credentials: {} });
  await assert.rejects(missing.api.endorse('device-b', TARGET_KEY, []), e => e.code === 'passkeys_unavailable');
});

test('a connection stops, without retrying, on owner_unverified or key_reset', async () => {
  for (const code of ['owner_unverified', 'key_reset']) {
    const errors = [], later = [];
    const conn = new Connection({ api: { ticket: async () => { throw { code }; } }, shell: 'lab-term-1', id: 'a', machine: 'beta', host: 'h',
      Socket: class {}, later: (fn, d) => { later.push(d); return 1; }, cancel: () => {}, onError: e => errors.push(e.code) });
    await conn.start();
    assert.equal(conn.stopped, true, code);
    assert.deepEqual(errors, [code]);
    assert.deepEqual(later, [], 'no retry');
  }
});
