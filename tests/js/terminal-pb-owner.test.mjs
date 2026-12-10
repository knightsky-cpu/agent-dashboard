// PB-web (Phase B, docs/briefs/pb-owner-pass.md items 8 and 9): the statements, the session key and pass,
// and where they are kept. Every vector here is invented; the digests were computed outside this code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { passStatement, tabStatement, endorseStatementV2, challengeOf, OwnerPass, IdbStore, MemoryStore, PASS_LIFETIME }
  from '../../terminal/web/owner.mjs';

const ORIGIN = 'https://hub.example:8443';
// 0x04 then the bytes 1..64: a fixed, invented 65-byte point string.
const POINT = 'BAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0A';
const NONCE = 'bm9uY2UtZnJvbS10aGUtaHVi';
const hex = bytes => Buffer.from(bytes).toString('hex');
const b64 = bytes => Buffer.from(bytes).toString('base64url');
const sha = text => createHash('sha256').update(Buffer.from(text, 'utf8')).digest();

test('the pass statement is byte-exact and its challenge is SHA-256 of it', async () => {
  const pass = passStatement({ origin: ORIGIN, publicKey: POINT, expires: 1767268800000, nonce: NONCE });
  assert.equal(pass, `lab-term-pass-v1\nhttps://hub.example:8443\n${POINT}\n1767268800000\n${NONCE}`);
  const c = await challengeOf(pass, webcrypto.subtle);
  assert.ok(c instanceof Uint8Array);
  assert.equal(hex(c), '19ad001e33de79e431b01b6e6675ce642ffd08952d26835f6e6c67f7f8eadca3');
});

test('the tab statement is byte-exact for attach and end', async () => {
  const nonce = 'AAECAwQFBgcICQoLDA0ODw';
  const attach = tabStatement({ origin: ORIGIN, purpose: 'attach', machine: 'beta', shell: 'lab-term-1', nonce, ts: 1767225600000 });
  assert.equal(attach, `lab-term-tab-v1\nhttps://hub.example:8443\nattach\nbeta\nlab-term-1\n${nonce}\n1767225600000`);
  assert.equal(hex(await challengeOf(attach, webcrypto.subtle)), '860a7093eb60f20db2e01dfe4bb7bd42191abeba95884d17ca578ba1c05dee16');
  assert.equal(tabStatement({ origin: ORIGIN, purpose: 'end', machine: 'beta', shell: 'lab-term-2', nonce, ts: 5 }),
    `lab-term-tab-v1\nhttps://hub.example:8443\nend\nbeta\nlab-term-2\n${nonce}\n5`);
});

test('a statement refuses a field that could split it or an unknown purpose', () => {
  const tab = { origin: ORIGIN, purpose: 'attach', machine: 'beta', shell: 'lab-term-1', nonce: 'AA', ts: 1 };
  assert.throws(() => tabStatement({ ...tab, purpose: 'create' }));
  assert.throws(() => tabStatement({ ...tab, machine: 'beta\nattach' }));
  assert.throws(() => tabStatement({ ...tab, shell: '' }));
  assert.throws(() => tabStatement({ ...tab, ts: 1.5 }));
  assert.throws(() => passStatement({ origin: ORIGIN, publicKey: POINT, expires: 1, nonce: 'a\nb' }));
  assert.throws(() => passStatement({ origin: ORIGIN, publicKey: POINT, expires: '1', nonce: NONCE }));
});

// PBc: the endorse statement is version 2, with the target's label after its key.
test('the endorse statement names the owner key as canonical JSON in the fixed key order', async () => {
  const passkey = { publicKey: POINT, credentialId: 'Y3JlZA', kind: 'passkey' };
  const statement = endorseStatementV2(ORIGIN, passkey, 'Phone');
  assert.equal(statement, `lab-term-endorse-v2\nhttps://hub.example:8443\n{"kind":"passkey","credentialId":"Y3JlZA","publicKey":"${POINT}"}\nPhone`);
  assert.equal(hex(await challengeOf(statement, webcrypto.subtle)), hex(sha(statement)));
  assert.equal(endorseStatementV2(ORIGIN, { publicKey: POINT, kind: 'devicekey' }, 'Phone'),
    `lab-term-endorse-v2\nhttps://hub.example:8443\n{"kind":"devicekey","publicKey":"${POINT}"}\nPhone`);
  for (const bad of [null, { kind: 'devicekey' }, { kind: 'passkey', publicKey: POINT }, { kind: 'other', publicKey: POINT },
    { kind: 'devicekey', publicKey: 'a"b' }, { kind: 'devicekey', publicKey: POINT, extra: 1 }])
    assert.throws(() => endorseStatementV2(ORIGIN, bad, 'Phone'), JSON.stringify(bad));
});

function owner({ store = new MemoryStore(), clock = { now: 1767225600000 }, randoms = [] } = {}) {
  const timers = [];
  const pass = new OwnerPass({ subtle: webcrypto.subtle, store, origin: ORIGIN, now: () => clock.now,
    random: n => { randoms.push(n); return Uint8Array.from({ length: n }, (_, i) => (i + randoms.length) % 256); },
    later: (fn, delay) => { const t = { fn, delay }; timers.push(t); return t; }, cancel: t => { t.cancelled = true; } });
  return { pass, store, clock, randoms, timers };
}

test('a ceremony makes a non-extractable P-256 key and a 1-hour pass (PBc) whose nonce is the hub challenge', async () => {
  const f = owner();
  const draft = await f.pass.begin(NONCE);
  assert.equal(PASS_LIFETIME, 60 * 60 * 1000);
  assert.equal(draft.expires, 1767225600000 + 60 * 60 * 1000);
  const fields = draft.pass.split('\n');
  assert.deepEqual([fields[0], fields[1], fields[3], fields[4]], ['lab-term-pass-v1', ORIGIN, String(draft.expires), NONCE]);
  assert.equal(fields.length, 5);
  assert.equal(draft.keyPair.privateKey.extractable, false);
  assert.deepEqual(draft.keyPair.privateKey.algorithm, { name: 'ECDSA', namedCurve: 'P-256' });
  const raw = new Uint8Array(await webcrypto.subtle.exportKey('raw', draft.keyPair.publicKey));
  assert.equal(raw.length, 65);
  assert.equal(fields[2], b64(raw));
  assert.equal(hex(draft.challenge), hex(sha(draft.pass)));
  assert.equal(draft.challenge64, b64(sha(draft.pass)));
  // Nothing is kept until the hub accepts the ceremony.
  assert.equal(await f.store.load(), undefined);
  assert.equal(await f.pass.current(), null);
  // Every ceremony makes a new key.
  const again = await f.pass.begin(NONCE);
  assert.notEqual(again.pass.split('\n')[2], fields[2]);
});

test('a committed pass is kept, survives a reload, and signs tabs with a fresh 16-byte nonce', async () => {
  const f = owner();
  const draft = await f.pass.begin(NONCE);
  await f.pass.commit(draft);
  const kept = await f.store.load();
  assert.equal(kept.pass, draft.pass);
  assert.equal(kept.expires, draft.expires);
  assert.equal(kept.keyPair.privateKey, draft.keyPair.privateKey);
  // A reload: a new page instance over the same store.
  const reloaded = owner({ store: f.store, clock: f.clock });
  assert.equal((await reloaded.pass.current()).pass, draft.pass);
  f.clock.now += 1234;
  const one = await reloaded.pass.signTab('attach', 'beta', 'lab-term-1');
  const two = await reloaded.pass.signTab('end', 'beta', 'lab-term-1');
  assert.deepEqual(reloaded.randoms, [16, 16]);
  assert.equal(Buffer.from(one.nonce, 'base64url').length, 16);
  assert.notEqual(one.nonce, two.nonce);
  assert.equal(one.ts, f.clock.now);
  const sig = Buffer.from(one.signature, 'base64url');
  assert.equal(sig.length, 64);
  const statement = `lab-term-tab-v1\n${ORIGIN}\nattach\nbeta\nlab-term-1\n${one.nonce}\n${one.ts}`;
  const verify = (s, text) => webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, draft.keyPair.publicKey, s, Buffer.from(text, 'utf8'));
  assert.equal(await verify(sig, statement), true);
  assert.equal(await verify(sig, statement.replace('attach', 'end')), false);
  assert.equal(await verify(Buffer.from(two.signature, 'base64url'),
    `lab-term-tab-v1\n${ORIGIN}\nend\nbeta\nlab-term-1\n${two.nonce}\n${two.ts}`), true);
});

test('with no pass, or an expired one, nothing signs and an expired pass is deleted', async () => {
  const f = owner();
  assert.equal(await f.pass.signTab('attach', 'beta', 'lab-term-1'), null);
  await f.pass.commit(await f.pass.begin(NONCE));
  f.clock.now += PASS_LIFETIME - 1;
  assert.ok(await f.pass.signTab('attach', 'beta', 'lab-term-1'), 'usable one millisecond before expiry');
  assert.ok(await f.store.load());
  f.clock.now += 1;
  assert.equal(await f.pass.signTab('attach', 'beta', 'lab-term-1'), null, 'expired at its expiry');
  assert.equal(await f.store.load(), undefined, 'deleted at expiry');
});

test('a malformed kept record is never used and is deleted', async () => {
  for (const record of [{ pass: 'x' }, { pass: 1, expires: 2e12, keyPair: {} }, { pass: 'x', expires: '2e12', keyPair: { privateKey: {} } }, 'x']) {
    const store = new MemoryStore();
    await store.save(record);
    const f = owner({ store });
    assert.equal(await f.pass.current(), null, JSON.stringify(record));
    assert.equal(await store.load(), undefined);
  }
});

test('clear deletes the pass, and a ceremony begun before it keeps nothing', async () => {
  const f = owner();
  await f.pass.commit(await f.pass.begin(NONCE));
  const early = await f.pass.begin(NONCE);
  await f.pass.clear();
  assert.equal(await f.store.load(), undefined);
  assert.equal(await f.pass.current(), null);
  await f.pass.commit(early);
  assert.equal(await f.store.load(), undefined, 'a draft from before the clear is dropped');
  await f.pass.commit(await f.pass.begin(NONCE));
  assert.ok(await f.store.load(), 'a ceremony after the clear is kept');
});

test('the pass is deleted at its expiry by a timer, which only deletes an expired pass', async () => {
  const f = owner();
  const draft = await f.pass.begin(NONCE);
  await f.pass.commit(draft);
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].delay, PASS_LIFETIME);
  // A newer pass replaces the timer.
  f.clock.now += 1000;
  const newer = await f.pass.begin(NONCE);
  await f.pass.commit(newer);
  assert.equal(f.timers[0].cancelled, true);
  assert.equal(f.timers[1].delay, PASS_LIFETIME);
  // The old timer firing late never deletes the newer, live pass.
  f.clock.now += PASS_LIFETIME - 1000;
  await f.timers[0].fn();
  assert.equal((await f.store.load()).pass, newer.pass);
  f.clock.now += 1000;
  await f.timers[1].fn();
  assert.equal(await f.store.load(), undefined);
  // A reloaded page schedules the timer for the pass it finds.
  const g = owner({ clock: { now: 0 } });
  await g.pass.commit(await g.pass.begin(NONCE));
  const h = owner({ store: g.store, clock: { now: 5000 } });
  await h.pass.current();
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].delay, PASS_LIFETIME - 5000);
  await h.pass.current();
  assert.equal(h.timers.length, 2);
  assert.equal(h.timers[0].cancelled, true);
});

test('clearIfExpired deletes only an expired pass', async () => {
  const f = owner();
  await f.pass.commit(await f.pass.begin(NONCE));
  await f.pass.clearIfExpired();
  assert.ok(await f.store.load());
  f.clock.now += PASS_LIFETIME;
  await f.pass.clearIfExpired();
  assert.equal(await f.store.load(), undefined);
});

test('a store that fails keeps the pass for this page only', async () => {
  const broken = { load: async () => { throw new Error('x'); }, save: async () => { throw new Error('x'); }, clear: async () => { throw new Error('x'); } };
  const f = owner({ store: broken });
  const draft = await f.pass.begin(NONCE);
  await f.pass.commit(draft);
  assert.equal((await f.pass.current()).pass, draft.pass);
  assert.ok(await f.pass.signTab('attach', 'beta', 'lab-term-1'));
  await f.pass.clear();
  assert.equal(await f.pass.current(), null);
});

// A small fake of the IndexedDB request API: values are structured-cloned as the browser does.
function fakeIndexedDB() {
  const dbs = new Map(), log = [];
  const later = fn => setImmediate(fn);
  const request = () => ({ result: undefined, error: null });
  return { dbs, log, open(name, version) {
    log.push(['open', name, version]);
    const req = request();
    later(() => {
      let db = dbs.get(name);
      const fresh = !db;
      if (fresh) dbs.set(name, db = { version, stores: new Map() });
      req.result = {
        createObjectStore(store) { log.push(['createObjectStore', store]); db.stores.set(store, new Map()); },
        transaction(store, mode) {
          const data = db.stores.get(store);
          assert.ok(data, `no store ${store}`);
          const tx = {};
          const op = fn => { const r = request(); later(() => { r.result = fn(); later(() => tx.oncomplete?.()); }); return r; };
          tx.objectStore = name => {
            assert.equal(name, store);
            return {
              get: key => op(() => structuredClone(data.get(key))),
              put: (value, key) => { assert.equal(mode, 'readwrite'); return op(() => { data.set(key, structuredClone(value)); return key; }); },
              delete: key => { assert.equal(mode, 'readwrite'); return op(() => { data.delete(key); }); },
            };
          };
          return tx;
        },
      };
      if (fresh) req.onupgradeneeded?.();
      req.onsuccess?.();
    });
    return req;
  } };
}

test('the IndexedDB store keeps the key pair and pass for this origin, across a reload, until deleted', async () => {
  const idb = fakeIndexedDB();
  const f = owner({ store: new IdbStore(idb) });
  const draft = await f.pass.begin(NONCE);
  await f.pass.commit(draft);
  const [name] = [...idb.dbs.keys()];
  const stored = [...idb.dbs.get(name).stores.values()][0];
  assert.equal(stored.size, 1);
  const [record] = stored.values();
  assert.equal(record.pass, draft.pass);
  assert.equal(record.keyPair.privateKey.extractable, false, 'the cloned key stays non-extractable');
  // A reload opens the same database and signs with the kept key.
  const reloaded = owner({ store: new IdbStore(idb), clock: f.clock });
  const tab = await reloaded.pass.signTab('attach', 'beta', 'lab-term-1');
  assert.equal(await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, draft.keyPair.publicKey, Buffer.from(tab.signature, 'base64url'),
    Buffer.from(`lab-term-tab-v1\n${ORIGIN}\nattach\nbeta\nlab-term-1\n${tab.nonce}\n${tab.ts}`)), true);
  await reloaded.pass.clear();
  assert.equal(stored.size, 0);
  assert.equal(await owner({ store: new IdbStore(idb), clock: f.clock }).pass.current(), null);
  assert.equal(idb.log.filter(e => e[0] === 'createObjectStore').length, 1);
});

test('the IndexedDB store reports a failed open, and tries again later', async () => {
  let fail = true;
  const idb = fakeIndexedDB();
  const flaky = { open(...args) {
    if (!fail) return idb.open(...args);
    const req = { error: new Error('blocked') }; setImmediate(() => req.onerror?.()); return req;
  } };
  const store = new IdbStore(flaky);
  await assert.rejects(store.load());
  fail = false;
  assert.equal(await store.load(), undefined);
});
