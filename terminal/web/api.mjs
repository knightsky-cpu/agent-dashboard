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
};
export function friendlyError(error) {
  if (error?.name === 'NotAllowedError') return 'Passkey request cancelled. Please try again.';
  return Object.hasOwn(messages, error?.code) ? messages[error.code] : 'Could not connect. Please try again.';
}
export class ApiError extends Error {
  constructor(code) { super(friendlyError({ code })); this.code = code; }
}
export class Api {
  constructor(fetcher = globalThis.fetch.bind(globalThis), credentials = globalThis.navigator?.credentials,
    platform = globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || 'Browser',
    bridge = globalThis.webkit?.messageHandlers?.labDeviceKey) {
    this.fetcher = fetcher;
    this.credentials = credentials;
    this.platform = platform;
    // Inside the Lab Ops app (D10): its one message handler signs with the app's
    // own Touch ID key, held in the phone's secure chip.
    this.bridge = bridge;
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
      throw new ApiError(data?.error || 'http_error');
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
      const { publicKey, signature } = await this.appSign('assert', challenge);
      return this.request('/api/signin/key', { challenge, publicKey, signature });
    }
    const options = await this.request('/api/signin/challenge', { ceremony: 'assert' });
    if (!this.credentials?.get) throw new ApiError('passkeys_unavailable');
    const credential = await this.credentials.get({ publicKey: {
      challenge: decode64(options.challenge), rpId: options.rpId, timeout: options.timeoutMs,
      userVerification: 'required', allowCredentials: [],
    } });
    if (!credential) throw { name: 'NotAllowedError' };
    return this.request('/api/signin/passkey', { challenge: options.challenge, credentialId: encode64(credential.rawId),
      clientDataJSON: encode64(credential.response.clientDataJSON),
      authenticatorData: encode64(credential.response.authenticatorData), signature: encode64(credential.response.signature) });
  }
  async unlock() {
    if (this.inApp) {
      const { challenge } = await this.request('/api/challenge', { ceremony: 'devicekey' });
      const { publicKey, signature } = await this.appSign('assert', challenge);
      return this.request('/api/stepup/key', { challenge, publicKey, signature });
    }
    const options = await this.request('/api/challenge', { ceremony: 'assert' });
    if (!this.credentials?.get) throw new ApiError('passkeys_unavailable');
    const credential = await this.credentials.get({ publicKey: {
      challenge: decode64(options.challenge), rpId: options.rpId, timeout: options.timeoutMs,
      userVerification: 'required',
      allowCredentials: options.allowCredentials.map(item => ({ ...item, id: decode64(item.id) })),
    } });
    if (!credential) throw { name: 'NotAllowedError' };
    return this.request('/api/stepup/finish', { challenge: options.challenge, credentialId: encode64(credential.rawId),
      clientDataJSON: encode64(credential.response.clientDataJSON),
      authenticatorData: encode64(credential.response.authenticatorData), signature: encode64(credential.response.signature) });
  }
  me() { return this.request('/api/me'); }
  devices() { return this.request('/api/devices'); }
  revoke(target) { return this.request('/api/devices/revoke', { target }); }
  // T4: other machines are named; the hub's own shells are not.
  machines() { return this.request('/api/machines'); }
  shells(machine) { return this.request(machine ? `/api/shells?machine=${encodeURIComponent(machine)}` : '/api/shells'); }
  createShell(machine) { return this.request('/api/shells', machine ? { machine } : {}); }
  endShell(name, machine) { return this.request('/api/shells/end', machine ? { machine, name } : { name }); }
  // FT2: the ticket names the shell's id too; the gateway refuses a shell whose id differs.
  ticket(shell, machine, id) { return this.request('/api/ticket', machine ? { machine, shell, id } : { shell, id }); }
}
