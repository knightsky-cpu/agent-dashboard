import { OwnerPass, endorseStatement, challengeOf } from './owner.mjs';
export function encode64(value) {
  const bytes = ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function decode64(value) {
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}
const messages = {
  bad_request: 'Please check what you entered and try again.',
  unauthorized: 'Sign in with a code from another device or a first-time setup code.',
  stepup_required: 'Unlock with Touch ID to continue.',
  forbidden: 'That request could not be allowed. Please try again.',
  not_found: 'That shell or device is no longer available.',
  limit: 'The limit has been reached. Close a shell or remove a device first.',
  killed: 'The terminal is switched off. Contact the owner.',
  key_reset: "This phone's Touch ID key was reset. Pair it again with a code from another device.",
  not_paired: 'This device is not paired any more. Pair it again with a code from another device.',
  unavailable: 'That machine is offline. Try again when its agent is running.',
  passkeys_unavailable: 'This browser cannot use passkeys. Open this page in a browser that supports them.',
  // PB item 10: an agent did not accept this device's owner proof.
  owner_unverified: "This device isn't approved for your machines yet. Approve it from another device: Devices → Approve.",
};
export function friendlyError(error) {
  if (error?.name === 'NotAllowedError') return 'Passkey request cancelled. Please try again.';
  return Object.hasOwn(messages, error?.code) ? messages[error.code] : 'Could not connect. Please try again.';
}
export class ApiError extends Error {
  // expired: the hub dropped this session's pass as expired (PB ruling Q4).
  constructor(code, expired = false) { super(friendlyError({ code })); this.code = code; this.expired = expired; }
}
export class Api {
  constructor(fetcher = globalThis.fetch.bind(globalThis), credentials = globalThis.navigator?.credentials,
    platform = globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || 'Browser',
    bridge = globalThis.webkit?.messageHandlers?.labDeviceKey, owner = new OwnerPass()) {
    this.fetcher = fetcher;
    this.credentials = credentials;
    this.platform = platform;
    // Inside the Lab Ops app (D10): its one message handler signs with the app's
    // own Touch ID key, held in the phone's secure chip.
    this.bridge = bridge;
    // PB: the session key and pass each sign-in or unlock mints (owner.mjs).
    this.owner = owner;
    this.passUnlock = null;
  }
  // Only a handler that can post is the app (review 139 F4).
  get inApp() { return typeof this.bridge?.postMessage === 'function'; }
  async appSign(ceremony, challenge) {
    try { return await this.bridge.postMessage({ action: 'sign', ceremony, challenge }); }
    catch (error) {
      // The app deleted a key that stopped working (fingerprints changed): pair again.
      if (error?.message === 'reset') throw new ApiError('key_reset');
      throw { name: 'NotAllowedError' };
    }
  }
  async request(path, body) {
    const response = await this.fetcher(path, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      // A body that is not JSON, or is JSON null, still gives a plain error (review 129 F5).
      const data = await response.json().catch(() => ({}));
      throw new ApiError(data?.error || 'http_error', data?.expired === true);
    }
    return response.status === 204 ? undefined : response.json();
  }
  enroll(code, label = this.platform) { return this.register('/api/enroll/begin', '/api/enroll/finish', code, label); }
  // A new device redeems a code from a trusted device, then registers its own passkey.
  pair(code, label = this.platform) {
    if (this.inApp) return this.pairWithAppKey(code, label);
    return this.register('/api/pair/redeem', '/api/pair/finish', code, label);
  }
  async pairWithAppKey(code, label) {
    const { grant } = await this.request('/api/pair/redeem', { code });
    const { challenge } = await this.request('/api/challenge', { ceremony: 'devicekey', grant });
    const { publicKey, signature } = await this.appSign('register', challenge);
    return this.request('/api/pair/finish-key', { grant, label, challenge, publicKey, signature });
  }
  mintPairing() { return this.request('/api/pair/mint', {}); }
  async register(begin, finish, code, label) {
    const { grant } = await this.request(begin, { code });
    const options = await this.request('/api/challenge', { ceremony: 'register', grant });
    if (!this.credentials?.create) throw new ApiError('passkeys_unavailable');
    const credential = await this.credentials.create({ publicKey: {
      challenge: decode64(options.challenge), rp: options.rp,
      user: { ...options.user, id: decode64(options.user.id) },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: options.timeoutMs,
      authenticatorSelection: { userVerification: 'required' }, attestation: 'none',
    } });
    if (!credential) throw { name: 'NotAllowedError' };
    return this.request(finish, { grant, label, challenge: options.challenge,
      clientDataJSON: encode64(credential.response.clientDataJSON),
      attestationObject: encode64(credential.response.attestationObject) });
  }
  // A paired device with no session signs in again (W8): the app's key, or any
  // passkey this site's browser holds; the gateway finds the device by it.
  async signIn() {
    if (this.inApp) {
      const { challenge } = await this.request('/api/signin/challenge', { ceremony: 'devicekey' });
      const draft = await this.owner.begin(challenge);
      const { publicKey, signature } = await this.appSign('assert', draft.challenge64);
      return this.finish(draft, '/api/signin/key', { challenge, publicKey, signature });
    }
    const options = await this.request('/api/signin/challenge', { ceremony: 'assert' });
    if (!this.credentials?.get) throw new ApiError('passkeys_unavailable');
    const draft = await this.owner.begin(options.challenge);
    const credential = await this.credentials.get({ publicKey: {
      challenge: draft.challenge, rpId: options.rpId, timeout: options.timeoutMs,
      userVerification: 'required', allowCredentials: [],
    } });
    if (!credential) throw { name: 'NotAllowedError' };
    return this.finish(draft, '/api/signin/passkey', { challenge: options.challenge, credentialId: encode64(credential.rawId),
      clientDataJSON: encode64(credential.response.clientDataJSON),
      authenticatorData: encode64(credential.response.authenticatorData), signature: encode64(credential.response.signature) });
  }
  async unlock() {
    if (this.inApp) {
      const { challenge } = await this.request('/api/challenge', { ceremony: 'devicekey' });
      const draft = await this.owner.begin(challenge);
      const { publicKey, signature } = await this.appSign('assert', draft.challenge64);
      return this.finish(draft, '/api/stepup/key', { challenge, publicKey, signature });
    }
    const options = await this.request('/api/challenge', { ceremony: 'assert' });
    if (!this.credentials?.get) throw new ApiError('passkeys_unavailable');
    const draft = await this.owner.begin(options.challenge);
    const credential = await this.credentials.get({ publicKey: {
      challenge: draft.challenge, rpId: options.rpId, timeout: options.timeoutMs,
      userVerification: 'required',
      allowCredentials: options.allowCredentials.map(item => ({ ...item, id: decode64(item.id) })),
    } });
    if (!credential) throw { name: 'NotAllowedError' };
    return this.finish(draft, '/api/stepup/finish', { challenge: options.challenge, credentialId: encode64(credential.rawId),
      clientDataJSON: encode64(credential.response.clientDataJSON),
      authenticatorData: encode64(credential.response.authenticatorData), signature: encode64(credential.response.signature) });
  }
  // PB item 8 and ruling Q1: the finish request keeps the issued challenge and adds the pass, whose
  // nonce is that challenge; the owner signed C = SHA-256(pass). The pass is kept once the hub accepts it.
  async finish(draft, path, body) {
    const reply = await this.request(path, { ...body, pass: draft.pass });
    await this.owner.commit(draft);
    return reply;
  }
  dropPass() { return this.owner.clear(); }
  // PB item 9: a tab for an agent machine, signed with the session key. With no live pass the
  // page unlocks first: one Touch ID mints a pass, shared by every tab that is waiting for it.
  async tab(purpose, machine, shell) {
    let tab = await this.owner.signTab(purpose, machine, shell);
    if (tab) return tab;
    this.passUnlock ??= this.unlock().catch(error => {
      // A cancelled Touch ID asks the owner to unlock, rather than a connection asking again and again.
      if (error?.name === 'NotAllowedError' && !error.code) throw new ApiError('stepup_required');
      throw error;
    }).finally(() => { this.passUnlock = null; });
    await this.passUnlock;
    tab = await this.owner.signTab(purpose, machine, shell);
    if (!tab) throw new ApiError('stepup_required');
    return tab;
  }
  // Ruling Q4: only a refusal that says the pass expired deletes it.
  async verified(path, body) {
    try { return await this.request(path, body); } catch (error) {
      if (error?.code === 'owner_unverified' && error.expired === true) await this.owner.clear();
      throw error;
    }
  }
  // PB item 10 and ruling Q2: Approve is this device's owner proof of the Endorse statement for the
  // target's first owner key. own: this device's owner keys, whose passkeys the browser may use.
  async endorse(target, key, own = []) {
    const challenge = await challengeOf(endorseStatement(this.owner.origin, key), this.owner.subtle);
    let proof;
    if (this.inApp) {
      const { publicKey, signature } = await this.appSign('assert', encode64(challenge));
      proof = { kind: 'devicekey', publicKey, signature };
    } else {
      if (!this.credentials?.get) throw new ApiError('passkeys_unavailable');
      const credential = await this.credentials.get({ publicKey: {
        challenge, rpId: new URL(this.owner.origin).hostname, timeout: 60000, userVerification: 'required',
        allowCredentials: own.filter(item => item?.kind === 'passkey').map(item => ({ type: 'public-key', id: decode64(item.credentialId) })),
      } });
      if (!credential) throw { name: 'NotAllowedError' };
      proof = { kind: 'passkey', credentialId: encode64(credential.rawId), clientDataJSON: encode64(credential.response.clientDataJSON),
        authenticatorData: encode64(credential.response.authenticatorData), signature: encode64(credential.response.signature) };
    }
    return this.request('/api/devices/endorse', { target, proof });
  }
  me() { return this.request('/api/me'); }
  devices() { return this.request('/api/devices'); }
  revoke(target) { return this.request('/api/devices/revoke', { target }); }
  // T4: other machines are named; the hub's own shells are not.
  machines() { return this.request('/api/machines'); }
  shells(machine) { return this.request(machine ? `/api/shells?machine=${encodeURIComponent(machine)}` : '/api/shells'); }
  createShell(machine) { return this.request('/api/shells', machine ? { machine } : {}); }
  async endShell(name, machine) {
    if (!machine) return this.request('/api/shells/end', { name });
    return this.verified('/api/shells/end', { machine, name, tab: await this.tab('end', machine, name) });
  }
  // FT2: the ticket names the shell's id too; the gateway refuses a shell whose id differs.
  async ticket(shell, machine, id) {
    if (!machine) return this.request('/api/ticket', { shell, id });
    return this.verified('/api/ticket', { machine, shell, id, tab: await this.tab('attach', machine, shell) });
  }
}
