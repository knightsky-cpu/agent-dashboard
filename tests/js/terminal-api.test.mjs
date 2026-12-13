import test from 'node:test';
import assert from 'node:assert/strict';
import { Api as PageApi, ApiError, encode64, decode64, friendlyError } from '../../terminal/web/api.mjs';

const bytes = (...values) => Uint8Array.from(values);
// PB: a stand-in for the session key and pass (owner.mjs has its own tests, terminal-pb-*): every
// ceremony gets the fixed pass "fake-pass-<issued challenge>" whose challenge C is the bytes 9, 9,
// and every agent-machine tab is a fixed one.
function stubOwner() {
  return { origin: 'https://terminal.example',
    async begin(nonce) { return { pass: `fake-pass-${nonce}`, challenge: bytes(9, 9), challenge64: 'CQk' }; },
    async commit() {}, async clear() {},
    async signTab(purpose) { return { nonce: 'fake-nonce', ts: 1, signature: `fake-${purpose}` }; } };
}
class Api extends PageApi {
  constructor(fetcher, credentials, platform, bridge, owner = stubOwner()) { super(fetcher, credentials, platform, bridge, owner); }
}

const registration = {
  challenge: 'AP_-', rpId: 'terminal.example', timeoutMs: 60000, userVerification: 'required',
  rp: { id: 'terminal.example', name: 'Lab terminal' },
  user: { id: 'AQI', name: 'lab-terminal · Browser', displayName: 'Browser' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }], attestation: 'none',
};
function fixture(replies, credentials = {}) {
  const calls = [];
  const api = new Api(async (path, options) => {
    calls.push({ path, ...options, body: options.body === undefined ? undefined : JSON.parse(options.body) });
    const reply = replies.shift();
    assert.ok(reply, `unexpected request ${path}`);
    return { ok: reply.status === undefined || reply.status < 400, status: reply.status ?? 200,
      json: async () => reply.body };
  }, credentials, 'Browser');
  return { api, calls };
}

test('base64url round trips every byte, array buffers and offset views without padding', () => {
  const value = Uint8Array.from({ length: 256 }, (_, i) => i);
  assert.deepEqual(decode64(encode64(value.buffer)), value);
  assert.equal(encode64(bytes(0, 255, 254)), 'AP_-');
  assert.equal(encode64(bytes(9, 1, 2, 9).subarray(1, 3)), 'AQI');
  assert.equal(encode64(bytes()), '');
  assert.deepEqual(decode64('AQI'), bytes(1, 2));
});

test('enrollment creates an ES256 verified passkey with binary challenge/user and finishes by grant', async () => {
  let options;
  const { api, calls } = fixture([{ body: { grant: 'fake-grant' } }, { body: registration },
    { body: { device: { id: 'device-a', label: 'Browser' } } }], {
    create: async value => {
      options = value.publicKey;
      return { response: { clientDataJSON: bytes(3).buffer, attestationObject: bytes(4).buffer } };
    },
  });
  assert.deepEqual(await api.enroll('fake-code'), { device: { id: 'device-a', label: 'Browser' } });
  assert.deepEqual(options, {
    challenge: bytes(0, 255, 254), rp: registration.rp,
    user: { ...registration.user, id: bytes(1, 2) },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 60000,
    authenticatorSelection: { userVerification: 'required' }, attestation: 'none',
  });
  // Review 129 F1: creation options define userVerification only inside
  // authenticatorSelection; a top-level member is ignored and means "preferred".
  assert.equal('userVerification' in options, false);
  assert.deepEqual(calls.map(c => [c.path, c.body]), [
    ['/api/enroll/begin', { code: 'fake-code' }],
    ['/api/challenge', { ceremony: 'register', grant: 'fake-grant' }],
    ['/api/enroll/finish', { grant: 'fake-grant', label: 'Browser', challenge: 'AP_-', clientDataJSON: 'Aw', attestationObject: 'BA' }],
  ]);
  for (const call of calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.credentials, 'same-origin');
    assert.equal(call.headers['Content-Type'], 'application/json');
  }
});

test('step-up uses assertion options and sends the five contract fields', async () => {
  let options;
  const { api, calls } = fixture([{ body: { ...registration, allowCredentials: [{ type: 'public-key', id: 'BQ' }] } },
    { body: { stepUpUntil: 123000 } }], {
    get: async value => {
      options = value.publicKey;
      return { rawId: bytes(5).buffer, response: { clientDataJSON: bytes(6), authenticatorData: bytes(7), signature: bytes(8) } };
    },
  });
  assert.deepEqual(await api.unlock(), { stepUpUntil: 123000 });
  // PB: the passkey signs the pass's challenge C; the finish keeps the issued challenge and adds the pass.
  assert.deepEqual(options, { challenge: bytes(9, 9), rpId: 'terminal.example', timeout: 60000,
    userVerification: 'required', allowCredentials: [{ type: 'public-key', id: bytes(5) }] });
  assert.deepEqual(calls.map(c => [c.path, c.body]), [
    ['/api/challenge', { ceremony: 'assert' }],
    ['/api/stepup/finish', { challenge: 'AP_-', credentialId: 'BQ', clientDataJSON: 'Bg', authenticatorData: 'Bw', signature: 'CA', pass: 'fake-pass-AP_-' }],
  ]);
});

test('shell and device methods use only contract routes, bodies and methods; 204 needs no JSON', async () => {
  const { api, calls } = fixture([{ body: { machine: 'alpha' } }, { body: { devices: [] } }, { status: 204 },
    { body: { machine: 'alpha', max: 8, shells: [] } }, { status: 201, body: { name: 'lab-term-1' } },
    { status: 204 }, { body: { ticket: 'fake-ticket', expiresAt: 123000 } }]);
  assert.deepEqual(await api.me(), { machine: 'alpha' });
  await api.devices(); await api.revoke('device-b'); await api.shells(); await api.createShell();
  assert.equal(await api.endShell('lab-term-1'), undefined);
  await api.ticket('lab-term-1');
  assert.deepEqual(calls.map(c => [c.path, c.method, c.body]), [
    ['/api/me', 'GET', undefined], ['/api/devices', 'GET', undefined],
    ['/api/devices/revoke', 'POST', { target: 'device-b' }], ['/api/shells', 'GET', undefined],
    ['/api/shells', 'POST', {}], ['/api/shells/end', 'POST', { name: 'lab-term-1' }],
    ['/api/ticket', 'POST', { shell: 'lab-term-1' }],
  ]);
});

test('errors retain routing codes internally and show plain words only, including unavailable passkeys', async () => {
  for (const [status, code] of [[400, 'bad_request'], [401, 'unauthorized'], [403, 'stepup_required'],
    [403, 'forbidden'], [404, 'not_found'], [409, 'limit'], [503, 'killed']]) {
    const { api } = fixture([{ status, body: { error: code } }]);
    await assert.rejects(api.me(), error => {
      assert.equal(error.code, code);
      assert.ok(friendlyError(error).length > 10);
      assert.notEqual(friendlyError(error), code);
      assert.equal(friendlyError(error).includes('_'), false);
      return true;
    });
  }
  assert.equal(friendlyError(new Error('private detail')), 'Could not connect. Please try again.');
  assert.match(friendlyError({ name: 'NotAllowedError' }), /cancelled|try again/i);
  const { api, calls } = fixture([{ body: { grant: 'fake-grant' } }, { body: registration }]);
  await assert.rejects(api.enroll('fake-code'), e => e.code === 'passkeys_unavailable');
  assert.equal(calls.length, 2);
  assert.ok(friendlyError(new ApiError('passkeys_unavailable')).includes('passkeys'));
});

test('unknown error codes including object property names always become generic plain words', () => {
  for (const code of ['constructor', '__proto__', 'toString', 'fake_unknown'])
    assert.equal(friendlyError({ code }), 'Could not connect. Please try again.');
});

// Pass W3: a new device pairs with a 6-digit code from a trusted device, then
// registers its own passkey exactly as enrollment does, finishing by grant.
test('pairing redeems the code, registers a verified ES256 passkey and finishes by grant', async () => {
  let options;
  const { api, calls } = fixture([{ body: { grant: 'fake-pair-grant' } }, { body: registration },
    { body: { device: { id: 'device-b', label: 'Phone' } } }], {
    create: async value => {
      options = value.publicKey;
      return { response: { clientDataJSON: bytes(3).buffer, attestationObject: bytes(4).buffer } };
    },
  });
  assert.deepEqual(await api.pair('123456', 'Phone'), { device: { id: 'device-b', label: 'Phone' } });
  assert.deepEqual(options.authenticatorSelection, { userVerification: 'required' });
  assert.deepEqual(options.pubKeyCredParams, [{ type: 'public-key', alg: -7 }]);
  assert.equal(options.attestation, 'none');
  assert.deepEqual(calls.map(c => [c.path, c.method, c.body]), [
    ['/api/pair/redeem', 'POST', { code: '123456' }],
    ['/api/challenge', 'POST', { ceremony: 'register', grant: 'fake-pair-grant' }],
    ['/api/pair/finish', 'POST', { grant: 'fake-pair-grant', label: 'Phone', challenge: 'AP_-', clientDataJSON: 'Aw', attestationObject: 'BA' }],
  ]);
});

test('a trusted device mints a pairing code with an empty JSON body', async () => {
  const { api, calls } = fixture([{ body: { code: '123456', expiresAt: 120000 } }]);
  assert.deepEqual(await api.mintPairing(), { code: '123456', expiresAt: 120000 });
  assert.deepEqual(calls.map(c => [c.path, c.method, c.body]), [['/api/pair/mint', 'POST', {}]]);
});

test('signing in names both kinds of code', () => {
  assert.equal(friendlyError({ code: 'unauthorized' }), 'Sign in with a code from another device or a first-time setup code.');
});

// Pass W6 (D10): inside the Lab Ops app the page signs with the app's own Touch
// ID key through its one message handler, never a web passkey.
function appBridge(reply = { publicKey: 'BAE', signature: 'MEU' }) {
  const posts = [];
  return { posts, postMessage: async message => { posts.push(message); if (reply instanceof Error) throw reply; return reply; } };
}

test('inside the app, pairing signs a register challenge with the app key and finishes by key', async () => {
  const bridge = appBridge();
  const calls = [];
  const replies = [{ body: { grant: 'fake-pair-grant' } }, { body: { challenge: 'AP_-', rpId: 'terminal.example', timeoutMs: 60000 } },
    { body: { device: { id: 'device-b', label: 'Phone' } } }];
  const api = new Api(async (path, options) => {
    calls.push([path, JSON.parse(options.body)]);
    const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body };
  }, { create: async () => assert.fail('no web passkey inside the app') }, 'Browser', bridge);
  assert.equal(api.inApp, true);
  assert.deepEqual(await api.pair('123456', 'Phone'), { device: { id: 'device-b', label: 'Phone' } });
  assert.deepEqual(bridge.posts, [{ action: 'sign', ceremony: 'register', challenge: 'AP_-' }]);
  assert.deepEqual(calls, [
    ['/api/pair/redeem', { code: '123456' }],
    ['/api/challenge', { ceremony: 'devicekey', grant: 'fake-pair-grant' }],
    ['/api/pair/finish-key', { grant: 'fake-pair-grant', label: 'Phone', challenge: 'AP_-', publicKey: 'BAE', signature: 'MEU' }],
  ]);
});

test('inside the app, unlock has the app key sign its pass (PBc: version 2 unlock)', async () => {
  const bridge = appBridge();
  const calls = [];
  const replies = [{ body: { challenge: 'AP_-', rpId: 'terminal.example', timeoutMs: 60000 } }, { body: { stepUpUntil: 123000 } }];
  const api = new Api(async (path, options) => {
    calls.push([path, JSON.parse(options.body)]);
    const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body };
  }, { get: async () => assert.fail('no web passkey inside the app') }, 'Browser', bridge);
  assert.deepEqual(await api.unlock(), { stepUpUntil: 123000 });
  assert.deepEqual(bridge.posts, [{ action: 'sign', purpose: 'unlock', statement: 'fake-pass-AP_-' }]);
  assert.deepEqual(calls, [['/api/challenge', { ceremony: 'devicekey' }],
    ['/api/stepup/key', { challenge: 'AP_-', publicKey: 'BAE', signature: 'MEU', pass: 'fake-pass-AP_-' }]]);
});

test('a cancelled Touch ID in the app reads as a cancelled request; outside the app nothing changes', async () => {
  const replies = [{ body: { challenge: 'AP_-', rpId: 'terminal.example', timeoutMs: 60000 } }];
  const api = new Api(async () => { const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body }; },
    {}, 'Browser', appBridge(new Error('cancelled')));
  await assert.rejects(api.unlock(), error => error.name === 'NotAllowedError');
  assert.equal(new Api(async () => ({}), {}, 'Browser').inApp, false);
});

test('a reset app key asks the owner to pair this phone again', async () => {
  const replies = [{ body: { challenge: 'AP_-', rpId: 'terminal.example', timeoutMs: 60000 } }];
  const api = new Api(async () => { const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body }; },
    {}, 'Browser', appBridge(new Error('reset')));
  await assert.rejects(api.unlock(), error => error.code === 'key_reset');
  assert.equal(friendlyError({ code: 'key_reset' }), "This phone's Touch ID key was reset. Pair it again with a code from another device, then revoke its old row in Devices.");
});

// Pass W8: a paired device signs in again with no code.
test('inside the app, signing in again has the app key sign its pass (PBc: version 2 unlock)', async () => {
  const bridge = appBridge();
  const calls = [];
  const replies = [{ body: { challenge: 'AP_-', rpId: 'terminal.example', timeoutMs: 60000, allowCredentials: [] } }, { body: { stepUpUntil: 1 } }];
  const api = new Api(async (path, options) => {
    calls.push([path, JSON.parse(options.body)]);
    const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body };
  }, {}, 'Browser', bridge);
  await api.signIn();
  assert.deepEqual(bridge.posts, [{ action: 'sign', purpose: 'unlock', statement: 'fake-pass-AP_-' }]);
  assert.deepEqual(calls, [['/api/signin/challenge', { ceremony: 'devicekey' }],
    ['/api/signin/key', { challenge: 'AP_-', publicKey: 'BAE', signature: 'MEU', pass: 'fake-pass-AP_-' }]]);
});

test('in a browser, signing in again asks for any passkey of this site and sends the assertion', async () => {
  let options;
  const calls = [];
  const replies = [{ body: { challenge: 'AP_-', rpId: 'terminal.example', timeoutMs: 60000, allowCredentials: [] } }, { body: { stepUpUntil: 1 } }];
  const api = new Api(async (path, init) => {
    calls.push([path, JSON.parse(init.body)]);
    const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body };
  }, { get: async value => { options = value.publicKey; return { rawId: bytes(5).buffer,
    response: { clientDataJSON: bytes(6).buffer, authenticatorData: bytes(7).buffer, signature: bytes(8).buffer } }; } }, 'Browser');
  await api.signIn();
  assert.deepEqual(options, { challenge: bytes(9, 9), rpId: 'terminal.example', timeout: 60000, userVerification: 'required', allowCredentials: [] });
  assert.deepEqual(calls, [['/api/signin/challenge', { ceremony: 'assert' }],
    ['/api/signin/passkey', { challenge: 'AP_-', credentialId: 'BQ', clientDataJSON: 'Bg', authenticatorData: 'Bw', signature: 'CA', pass: 'fake-pass-AP_-' }]]);
});

// T4: machines and the machine on shell, ticket and end requests (omitted means the hub).
test('machine requests name the machine only when it is not the hub', async () => {
  const { api, calls } = fixture([{ body: { machines: [] } }, { body: { shells: [] } }, { status: 201, body: { name: 'lab-term-1' } },
    { status: 204 }, { body: { ticket: 't', expiresAt: 1 } }, { body: { shells: [] } }]);
  await api.machines(); await api.shells('beta'); await api.createShell('beta'); await api.endShell('lab-term-1', 'beta');
  await api.ticket('lab-term-1', 'beta'); await api.shells();
  assert.deepEqual(calls.map(c => [c.path, c.method, c.body]), [
    ['/api/machines', 'GET', undefined], ['/api/shells?machine=beta', 'GET', undefined],
    // PB: an agent machine's end and ticket carry a signed tab.
    ['/api/shells', 'POST', { machine: 'beta' }],
    ['/api/shells/end', 'POST', { machine: 'beta', name: 'lab-term-1', tab: { nonce: 'fake-nonce', ts: 1, signature: 'fake-end' } }],
    ['/api/ticket', 'POST', { machine: 'beta', shell: 'lab-term-1', tab: { nonce: 'fake-nonce', ts: 1, signature: 'fake-attach' } }],
    ['/api/shells', 'GET', undefined],
  ]);
});

// Review 146 F2: an error with no JSON code is not reported as an offline machine.
test('a response without an error code says could not connect, not machine offline', async () => {
  const api = new Api(async () => ({ ok: false, status: 502, json: () => Promise.reject(new SyntaxError('x')) }));
  await assert.rejects(api.me(), e => e.code !== 'unavailable' && friendlyError(e) === 'Could not connect. Please try again.');
  assert.match(friendlyError({ code: 'unavailable' }), /offline/);
});

// H5 hardening. Review 129 F5: every request skips the HTTP cache and sends only same-origin cookies.
test('every request, GET or POST, skips the cache and keeps credentials same-origin', async () => {
  const { api, calls } = fixture([{ body: {} }, { body: {} }, { status: 204 }]);
  await api.me(); await api.mintPairing(); await api.endShell('lab-term-1');
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.cache, 'no-store', call.path);
    assert.equal(call.credentials, 'same-origin', call.path);
    assert.equal(call.headers['Content-Type'], 'application/json', call.path);
  }
});

// Review 129 F5: a passkey prompt that returns nothing is a cancelled request, and nothing is sent on.
test('a passkey prompt that returns nothing reads as cancelled and finishes nothing', async () => {
  for (const method of ['enroll', 'pair']) {
    const { api, calls } = fixture([{ body: { grant: 'fake-grant' } }, { body: registration }], { create: async () => null });
    await assert.rejects(api[method]('123456', 'Phone'), e => e.name === 'NotAllowedError', method);
    assert.equal(calls.length, 2, method);
  }
  for (const method of ['unlock', 'signIn']) {
    const { api, calls } = fixture([{ body: { ...registration, allowCredentials: [] } }], { get: async () => null });
    await assert.rejects(api[method](), e => e.name === 'NotAllowedError', method);
    assert.equal(calls.length, 1, method);
  }
});

// Review 129 F5: a browser without credentials.get cannot unlock or sign in with a passkey.
test('a browser without credentials.get says passkeys are unavailable', async () => {
  for (const credentials of [{}, { create: async () => null }, null]) {
    for (const method of ['unlock', 'signIn']) {
      const { calls } = { calls: [] };
      const replies = [{ body: { ...registration, allowCredentials: [] } }];
      const api = new Api(async (path) => { calls.push(path); const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body }; },
        credentials, 'Browser', null);
      await assert.rejects(api[method](), e => e.code === 'passkeys_unavailable', method);
      assert.equal(calls.length, 1, method);
    }
  }
});

// Review 129 F5: an error reply whose body is not a JSON object still gives a plain error.
test('an error reply with a malformed body is a plain http error', async () => {
  for (const json of [() => Promise.reject(new SyntaxError('x')), async () => null, async () => 'text', async () => ({}),
    async () => [], async () => 42]) {
    const api = new Api(async () => ({ ok: false, status: 500, json }), {}, 'Browser', null);
    await assert.rejects(api.me(), e => e instanceof ApiError && e.code === 'http_error');
  }
});

// Review 129 F5: the page fixes the passkey's security options whatever the server sends.
test('the page fixes ES256, user verification and no attestation whatever the server options say', async () => {
  const hostile = { ...registration, pubKeyCredParams: [{ type: 'public-key', alg: -257 }], attestation: 'direct',
    userVerification: 'discouraged', authenticatorSelection: { userVerification: 'discouraged', authenticatorAttachment: 'cross-platform' },
    excludeCredentials: [{ type: 'public-key', id: 'AQ' }], extensions: { fake: true } };
  let created;
  const reg = fixture([{ body: { grant: 'fake-grant' } }, { body: hostile }, { body: {} }], {
    create: async value => { created = value.publicKey; return { response: { clientDataJSON: bytes(3).buffer, attestationObject: bytes(4).buffer } }; } });
  await reg.api.pair('123456', 'Phone');
  assert.deepEqual(created, { challenge: bytes(0, 255, 254), rp: registration.rp, user: { ...registration.user, id: bytes(1, 2) },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 60000,
    authenticatorSelection: { userVerification: 'required' }, attestation: 'none' });
  const got = [];
  for (const method of ['unlock', 'signIn']) {
    const { api } = fixture([{ body: { ...hostile, allowCredentials: [{ type: 'public-key', id: 'BQ' }] } }, { body: {} }], {
      get: async value => { got.push(value.publicKey); return { rawId: bytes(5).buffer,
        response: { clientDataJSON: bytes(6), authenticatorData: bytes(7), signature: bytes(8) } }; } });
    await api[method]();
  }
  assert.deepEqual(got[0], { challenge: bytes(9, 9), rpId: 'terminal.example', timeout: 60000, userVerification: 'required',
    allowCredentials: [{ type: 'public-key', id: bytes(5) }] });
  assert.deepEqual(got[1], { challenge: bytes(9, 9), rpId: 'terminal.example', timeout: 60000, userVerification: 'required',
    allowCredentials: [] });
});

// Review 139 F1: without an injected bridge the page finds the app's one message handler itself.
test('the default bridge is the app\'s labDeviceKey message handler', async () => {
  const bridge = appBridge();
  const had = Object.hasOwn(globalThis, 'webkit'), old = globalThis.webkit;
  try {
    globalThis.webkit = { messageHandlers: { labDeviceKey: bridge, otherHandler: appBridge() } };
    const replies = [{ body: { challenge: 'AP_-' } }, { body: { stepUpUntil: 1 } }];
    const api = new Api(async () => { const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body }; }, {}, 'Browser');
    assert.equal(api.inApp, true);
    await api.unlock();
    assert.deepEqual(bridge.posts, [{ action: 'sign', purpose: 'unlock', statement: 'fake-pass-AP_-' }]);
    globalThis.webkit = { messageHandlers: { otherHandler: appBridge() } };
    assert.equal(new Api(async () => ({}), {}, 'Browser').inApp, false);
    delete globalThis.webkit;
    assert.equal(new Api(async () => ({}), {}, 'Browser').inApp, false);
  } finally { if (had) globalThis.webkit = old; else delete globalThis.webkit; }
});

// Review 139 F4: the app is only detected by a handler that can actually post.
test('only a handler with a postMessage function counts as the app', () => {
  for (const bridge of [{}, { postMessage: 'yes' }, { postMessage: null }, 1, 'bridge', true])
    assert.equal(new Api(async () => ({}), {}, 'Browser', bridge).inApp, false, JSON.stringify(bridge));
  assert.equal(new Api(async () => ({}), {}, 'Browser', { postMessage() {} }).inApp, true);
});

// Review 139 F2: a cancelled in-app pairing finishes nothing; labels default to the platform.
test('a cancelled in-app pairing reads as cancelled and never finishes', async () => {
  const calls = [];
  const replies = [{ body: { grant: 'fake-pair-grant' } }, { body: { challenge: 'AP_-' } }];
  const api = new Api(async path => { calls.push(path); const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body }; },
    {}, 'Browser', appBridge(new Error('cancelled')));
  await assert.rejects(api.pair('123456', 'Phone'), e => e.name === 'NotAllowedError');
  assert.deepEqual(calls, ['/api/pair/redeem', '/api/challenge']);
});
test('pairing and enrollment label the device with its platform by default', async () => {
  const finishes = [];
  for (const [method, inApp] of [['pair', false], ['enroll', false], ['pair', true]]) {
    const replies = [{ body: { grant: 'g' } }, { body: inApp ? { challenge: 'AP_-' } : registration }, { body: {} }];
    const api = new Api(async (path, init) => {
      if (/finish/.test(path)) finishes.push([method, inApp, JSON.parse(init.body).label]);
      const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body };
    }, { create: async () => ({ response: { clientDataJSON: bytes(3).buffer, attestationObject: bytes(4).buffer } }) },
    'FakeOS', inApp ? appBridge() : null);
    await api[method]('123456');
  }
  assert.deepEqual(finishes, [['pair', false, 'FakeOS'], ['enroll', false, 'FakeOS'], ['pair', true, 'FakeOS']]);
});
test('in-app requests use the same fetch options as the browser', async () => {
  const seen = [];
  const replies = [{ body: { grant: 'g' } }, { body: { challenge: 'AP_-' } }, { body: {} }, { body: { challenge: 'AP_-' } }, { body: {} },
    { body: { challenge: 'AP_-' } }, { body: {} }];
  const api = new Api(async (path, init) => { seen.push([path, init]); const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body }; },
    {}, 'Browser', appBridge());
  await api.pair('123456', 'Phone'); await api.unlock(); await api.signIn();
  assert.deepEqual(seen.map(s => s[0]), ['/api/pair/redeem', '/api/challenge', '/api/pair/finish-key', '/api/challenge', '/api/stepup/key',
    '/api/signin/challenge', '/api/signin/key']);
  for (const [path, init] of seen) {
    assert.equal(init.method, 'POST', path);
    assert.equal(init.credentials, 'same-origin', path);
    assert.equal(init.cache, 'no-store', path);
    assert.deepEqual(init.headers, { 'Content-Type': 'application/json' }, path);
  }
});

// Review 141 F1: a rejection that is not an Error never breaks the key-reset check.
test('non-Error rejections from the app read as a cancelled request', async () => {
  for (const reason of [null, undefined, 'reset', 'cancelled', 7, {}]) {
    const replies = [{ body: { challenge: 'AP_-' } }];
    const bridge = { postMessage: () => Promise.reject(reason) };
    const api = new Api(async () => { const r = replies.shift(); return { ok: true, status: 200, json: async () => r.body }; }, {}, 'Browser', bridge);
    await assert.rejects(api.unlock(), e => e.name === 'NotAllowedError' && e.code === undefined, String(reason));
  }
});

// Reviews 146 F3 and 153 F4: the machine name is URL-encoded in the shells query.
test('a machine name is URL-encoded in the shell list query', async () => {
  const { api, calls } = fixture([{ body: { shells: [] } }]);
  await api.shells('a b&c=d/é');
  assert.equal(calls[0].path, '/api/shells?machine=a%20b%26c%3Dd%2F%C3%A9');
});
