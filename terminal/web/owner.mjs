// Phase B (D56(b), docs/briefs/pb-owner-pass.md items 8 and 9): every sign-in and unlock makes a
// session key and a pass that the owner's Touch ID or passkey signs in the same ceremony. The agents
// check the pass, and the session key signs each attach and end, so a hub cannot open shells alone.
// The statements are the fixed protocol both the page and the gateway build byte for byte.
// PBc (owner, 2026-12-10): a pass lasts one hour.
export const PASS_LIFETIME = 60 * 60 * 1000;
export const TAB_NONCE_BYTES = 16;
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };
const B64URL = /^[A-Za-z0-9_-]+$/;

function b64url(value) {
  const bytes = new Uint8Array(value instanceof ArrayBuffer ? value : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
// A field never holds a line break, so no field can be read as another.
function field(value) {
  if (typeof value !== 'string' || !value || /[\r\n]/.test(value)) throw new TypeError('bad statement field');
  return value;
}
function millis(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('bad statement time');
  return String(value);
}
export function passStatement({ origin, publicKey, expires, nonce }) {
  return ['lab-term-pass-v1', field(origin), field(publicKey), millis(expires), field(nonce)].join('\n');
}
export function tabStatement({ origin, purpose, machine, shell, nonce, ts }) {
  if (purpose !== 'attach' && purpose !== 'end') throw new TypeError('bad tab purpose');
  return ['lab-term-tab-v1', field(origin), purpose, field(machine), field(shell), field(nonce), millis(ts)].join('\n');
}
// An owner key as canonical JSON: its fields in the protocol's order, no spaces.
export function canonicalKey(key) {
  const names = key?.kind === 'devicekey' ? ['kind', 'publicKey'] : key?.kind === 'passkey' ? ['kind', 'credentialId', 'publicKey'] : null;
  if (!names || Object.keys(key).length !== names.length) throw new TypeError('bad owner key');
  for (const name of names.slice(1)) if (typeof key[name] !== 'string' || !B64URL.test(key[name])) throw new TypeError('bad owner key');
  return JSON.stringify(Object.fromEntries(names.map(name => [name, key[name]])));
}
// A device label as the hub stores it (its validLabel rules): 1 to 40 of these characters.
const LABEL = /^[A-Za-z0-9 ._-]{1,40}$/;
// PBc: the Approve statement the app reads, shows and signs for the purpose "approve".
export function endorseStatementV2(origin, key, label) {
  if (typeof label !== 'string' || !LABEL.test(label)) throw new TypeError('bad statement label');
  return ['lab-term-endorse-v2', field(origin), canonicalKey(key), label].join('\n');
}
// C = SHA-256(statement), the challenge the owner's key signs.
export async function challengeOf(statement, subtle) {
  return new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(statement)));
}
// PBc: an owner key's matching code, the first 4 bytes of SHA-256(canonical key) as XXXX-XXXX.
export async function matchingCode(key, subtle) {
  const hex = [...(await challengeOf(canonicalKey(key), subtle)).subarray(0, 4)]
    .map(byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
}

// Where the key pair and pass are kept: IndexedDB for this origin, so a reload keeps them.
const DATABASE = 'lab-terminal-owner', STORE = 'pass', KEY = 'current';
export class IdbStore {
  constructor(indexedDB) { this.indexedDB = indexedDB; this.db = null; }
  open() {
    this.db ??= new Promise((resolve, reject) => {
      const request = this.indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    // A failed open is tried again next time.
    return this.db.catch(error => { this.db = null; throw error; });
  }
  async run(mode, use) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = use(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error ?? request.error);
    });
  }
  load() { return this.run('readonly', store => store.get(KEY)); }
  save(record) { return this.run('readwrite', store => store.put(record, KEY)); }
  clear() { return this.run('readwrite', store => store.delete(KEY)); }
}
export class MemoryStore {
  async load() { return this.record; }
  async save(record) { this.record = record; }
  async clear() { this.record = undefined; }
}
const usable = record => typeof record?.pass === 'string' && Number.isSafeInteger(record.expires) && Boolean(record.keyPair?.privateKey);

export class OwnerPass {
  constructor({ subtle = globalThis.crypto?.subtle, random = n => globalThis.crypto.getRandomValues(new Uint8Array(n)),
    store = globalThis.indexedDB ? new IdbStore(globalThis.indexedDB) : new MemoryStore(),
    origin = globalThis.location?.origin ?? '', now = () => Date.now(),
    // Called as this.later(...): wrap the browser's timers (FT2e).
    later = (fn, delay) => setTimeout(fn, delay), cancel = timer => clearTimeout(timer) } = {}) {
    Object.assign(this, { subtle, random, store, origin, now, later, cancel });
    // Bumped by clear(): a ceremony begun before a lock or sign-out keeps nothing.
    this.generation = 0;
    // This page's own pass, used only when the store cannot be read.
    this.memory = null;
    this.timer = null;
  }
  // hash: false for the Lab Ops app, which hashes the pass it reads itself (PBc); a passkey signs C.
  async begin(nonce, { hash = true } = {}) {
    const generation = this.generation;
    const keyPair = await this.subtle.generateKey(ECDSA, false, ['sign', 'verify']);
    const publicKey = b64url(await this.subtle.exportKey('raw', keyPair.publicKey));
    const expires = this.now() + PASS_LIFETIME;
    const pass = passStatement({ origin: this.origin, publicKey, expires, nonce });
    if (!hash) return { pass, expires, keyPair, generation };
    const challenge = await challengeOf(pass, this.subtle);
    return { pass, expires, keyPair, challenge, challenge64: b64url(challenge), generation };
  }
  async commit(draft) {
    if (draft.generation !== this.generation) return;
    const record = { pass: draft.pass, expires: draft.expires, keyPair: draft.keyPair };
    this.memory = record;
    try { await this.store.save(record); } catch { /* This page still has it. */ }
    this.schedule(record);
  }
  // The kept pass while it is live; an expired or malformed one is deleted.
  async current() {
    let record;
    try { record = await this.store.load(); } catch { record = this.memory; }
    if (!usable(record) || record.expires <= this.now()) {
      if (record !== undefined && record !== null) await this.clear();
      return null;
    }
    this.schedule(record);
    return record;
  }
  // Deletes the pass at its expiry, even when nothing asks for it.
  schedule(record) {
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = this.later(() => this.clearIfExpired(), record.expires - this.now());
  }
  async clearIfExpired() {
    let record;
    try { record = await this.store.load(); } catch { record = this.memory; }
    if (record && (!usable(record) || record.expires <= this.now())) await this.clear();
  }
  async clear() {
    this.generation++;
    this.memory = null;
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    try { await this.store.clear(); } catch { /* Nothing more to delete. */ }
  }
  // A tab statement signed with the session key, or null with no live pass.
  async signTab(purpose, machine, shell) {
    const record = await this.current();
    if (!record) return null;
    const nonce = b64url(this.random(TAB_NONCE_BYTES));
    const ts = this.now();
    const statement = tabStatement({ origin: this.origin, purpose, machine, shell, nonce, ts });
    const signature = b64url(await this.subtle.sign(SIGN, record.keyPair.privateKey, new TextEncoder().encode(statement)));
    return { nonce, ts, signature };
  }
}
