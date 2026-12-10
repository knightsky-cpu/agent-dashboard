import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TerminalApp, IDLE_LOCK } from '../../terminal/web/app.mjs';

class Element {
  children = []; hidden = false; textContent = ''; value = ''; disabled = false; attributes = {};
  classList = { add: (...names) => names.forEach(n => this.classes.add(n)),
    remove: (...names) => names.forEach(n => this.classes.delete(n)),
    toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name) };
  classes = new Set();
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  remove() { this.removed = true; }
  focus() { this.focused = true; }
  addEventListener(name, fn) { this['on' + name] = fn; }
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
// FT2: every shell has a gateway id. The fixtures' fake gateway gives each one a fixed, invented id
// from its machine and name; the saved tabs are { machine, id, name } entries.
const fakeId = (machine, name) => `fake-${machine}-${name}`;
const keyOf = entry => `${entry.machine}/${entry.name}`;
const entryOf = key => {
  const [machine, name] = key.includes('/') ? key.split('/') : ['alpha', key];
  return { machine, id: fakeId(machine, name), name };
};
// The fake API, with the ids added to every shell it lists or creates, also when a test replaces
// shells or createShell; an id the reply already carries is kept.
function withIds(api) {
  const listed = (machine, reply) => reply && { ...reply,
    shells: reply.shells?.map(s => ({ id: fakeId(reply.machine ?? machine ?? 'alpha', s.name), ...s })) };
  return new Proxy(api, { get(target, prop) {
    const value = target[prop];
    if (prop === 'shells') return (...args) => Promise.resolve(value.apply(target, args)).then(reply => listed(args[0], reply));
    if (prop === 'createShell') return (...args) => Promise.resolve(value.apply(target, args))
      .then(made => made && { id: fakeId(args[0] ?? 'alpha', made.name), ...made });
    return value;
  } });
}
function fixture({ error, fresh = true, saved = [], answer = true, mintNeedsUnlock = false, hold = {}, inApp = false, unlockError = null,
  paired = null, font = null, signInError = null, storageOverride, rawTabs, revokeError = null } = {}) {
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  const rules = {};
  const document = { getElementById: id => nodes[id], createElement: tag => Object.assign(new Element(), { tagName: tag }),
    styleSheets: [{ href: 'https://terminal.example/assets/app.css', cssRules: [{ selectorText: ':root',
      style: { setProperty: (key, value) => { rules[key] = value; } } }] }] };
  const events = {}, viewportEvents = {}, calls = [], paneOptions = [], connections = [], confirms = [];
  const window = { innerHeight: 562, location: { host: 'terminal.example', origin: 'https://terminal.example' },
    visualViewport: { height: 310, width: 382, offsetTop: 12, offsetLeft: 0,
      addEventListener: (name, fn) => { viewportEvents[name] = fn; } },
    addEventListener: (name, fn) => { events[name] = fn; },
    setInterval: fn => { timers.set(++timerId, fn); return timerId; }, clearInterval: id => { timers.delete(id); },
    setTimeout: (fn, delay) => { timeouts.set(++timerId, { fn, delay }); return timerId; }, clearTimeout: id => { timeouts.delete(id); } };
  const timers = new Map(), timeouts = new Map(); let timerId = 0; const clock = { now: 1000000 };
  const store = { 'terminal-tabs': rawTabs ?? JSON.stringify(saved.map(entryOf)), 'terminal-paired': paired, 'terminal-font': font };
  const storage = storageOverride !== undefined ? storageOverride : { getItem: key => store[key] ?? null,
    setItem: (key, value) => { store[key] = String(value); }, removeItem: key => { store[key] = null; } };
  const shellList = Array.from({ length: 7 }, (_, i) => ({ name: `lab-term-${i + 1}`, attached: false }));
  const api = withIds({
    platform: 'Browser', inApp,
    async me() { calls.push(['me']); if (error) throw { code: error }; return { device: { id: 'device-a' }, stepUpFresh: fresh, machine: 'alpha' }; },
    async shells(machine) { calls.push(['shells', machine]); if (machine === 'gamma') throw { code: 'unavailable' };
      return { machine: machine ?? 'alpha', max: 8, shells: shellList }; },
    async machines() { return { machines: [{ name: 'alpha', online: true, local: true }, { name: 'beta', online: true, local: false },
      { name: 'gamma', online: false, local: false }] }; },
    async createShell(machine) { calls.push(['create', machine]); return { name: 'lab-term-8' }; },
    async endShell(name, machine) { calls.push(['end', name, machine]); },
    async enroll(code, label) { calls.push(['enroll', code, label]); error = null; fresh = false; },
    async unlock() { calls.push(['unlock']); if (hold.unlock) await hold.unlock; if (unlockError) throw { code: unlockError }; fresh = true; },
    async devices() { return { devices: [{ id: 'device-a', label: 'Browser', self: true, passkeys: 1 },
      { id: 'device-b', label: '<fake label>', self: false, passkeys: 1 }] }; },
    async revoke(target) { calls.push(['revoke', target]); if (revokeError) throw { code: revokeError }; },
    async pair(code, label) { calls.push(['pair', code, label]); error = null; fresh = false; },
    async signIn() { calls.push(['signIn']); if (signInError) throw { code: signInError }; error = null; fresh = true; },
    async mintPairing() {
      calls.push(['mint']);
      if (hold.mint && calls.filter(c => c[0] === 'mint').length === 1) await hold.mint;
      if (mintNeedsUnlock && !calls.some(c => c[0] === 'unlock')) throw { code: 'stepup_required' };
      return { code: '123456', expiresAt: clock.now + 120000 };
    },
  });
  const app = new TerminalApp({ document, window, api, storage, now: () => clock.now, confirm: message => { confirms.push(message); return answer; },
    createPane(options) {
      paneOptions.push(options);
      return { keys: {}, setActive(active) { this.active = active; }, dispose() { this.disposed = true; },
        setFontSize(size) { this.fontSize = size; },
        latest() { this.jumped = true; }, key(value) { calls.push(['key', value]); }, output(data) { calls.push(['output', data]); } };
    },
    makeConnection(options) {
      const conn = { options, start() { this.started = true; }, stop() { this.stopped = true; } };
      connections.push(conn); return conn;
    },
  });
  // Opens a shell as the picker does, with the fake gateway's id for it.
  const open = (key, options = {}) => app.open(key, { id: entryOf(key).id, ...options });
  // The saved tabs as "<machine>/<name>" keys; each entry carries its shell's id.
  const stored = () => JSON.parse(store['terminal-tabs']).map(entry => {
    assert.deepEqual(entry, entryOf(keyOf(entry)), 'a saved entry is machine, id and name'); return keyOf(entry);
  });
  return { app, nodes, api, calls, paneOptions, connections, confirms, events, viewportEvents, rules, timers, timeouts, clock,
    store, stored, open, tick() { for (const fn of [...timers.values()]) fn(); } };
}

test('no session enrolls with platform label then requires explicit passkey unlock; no code persists', async () => {
  const f = fixture({ error: 'unauthorized' }); await f.app.start();
  assert.equal(f.nodes['signin-title'].textContent, 'Sign in this device');
  assert.equal(f.nodes.label.value, 'Browser');
  assert.equal(f.nodes['terminal-screen'].hidden, true);
  f.nodes['kind-pair'].checked = false; f.nodes['kind-setup'].checked = true; f.nodes['kind-setup'].onchange();
  assert.equal(f.nodes['code-label'].textContent, 'First-time setup code');
  assert.equal(f.nodes.code.type, 'password');
  f.nodes.code.value = 'fake-code';
  await f.nodes['signin-form'].onsubmit({ preventDefault() {} });
  assert.ok(f.calls.some(c => c[0] === 'enroll' && c[1] === 'fake-code' && c[2] === 'Browser'));
  assert.equal(f.nodes.code.value, '');
  assert.equal(f.nodes['signin-title'].textContent, 'Unlock with Touch ID');
  assert.equal(f.nodes['enroll-fields'].hidden, true);
  await f.nodes['signin-form'].onsubmit({ preventDefault() {} });
  assert.ok(f.calls.some(c => c[0] === 'unlock'));
  assert.equal(f.nodes['signin-screen'].hidden, true);
  assert.deepEqual(f.stored(), []);
});

test('restores only available shells, switches tabs, caps six and detaches without ending a shell', async () => {
  const f = fixture({ saved: ['lab-term-1', 'lab-term-gone'] }); await f.app.start();
  assert.equal(f.connections.length, 1);
  assert.equal(f.connections[0].options.host, 'terminal.example');
  for (let i = 2; i <= 6; i++) await f.open(`lab-term-${i}`);
  await f.open('lab-term-7');
  assert.equal(f.connections.length, 6);
  assert.match(f.nodes.message.textContent, /six/i);
  f.app.select('alpha/lab-term-2');
  assert.equal(f.nodes['current-tab'].textContent, 'alpha · lab-term-2');
  assert.equal(f.nodes.tabs.children.length, 6);
  f.app.showTabs();
  await button(f.nodes['panel-body'], 'alpha · lab-term-1').click();
  assert.equal(f.nodes['current-tab'].textContent, 'alpha · lab-term-1');
  f.app.detach('alpha/lab-term-1');
  assert.equal(f.stored().length, 5);
  assert.ok(f.stored().every(k => k.startsWith('alpha/lab-term-')));
  assert.equal(f.calls.some(c => c[0] === 'end'), false);
  assert.ok(f.connections.every(c => c.started));
});

test('picker lists machine shells, disconnected machines, creates a shell and confirms shell ending', async () => {
  const f = fixture(); await f.app.start(); await f.app.picker();
  assert.equal(f.nodes['panel-title'].textContent, 'Shells');
  assert.ok(descendants(f.nodes['panel-body']).some(c => c.textContent === 'gamma · offline'));
  assert.equal(button(f.nodes['panel-body'], '+ new on alpha').disabled, false);
  await button(f.nodes['panel-body'], '+ new on alpha').click();
  assert.ok(f.calls.some(c => c[0] === 'create'));
  assert.deepEqual(f.stored(), ['alpha/lab-term-8']);
  await f.app.endShell('alpha/lab-term-8');
  assert.equal(f.confirms.length, 1);
  assert.ok(f.calls.some(c => c[0] === 'end' && c[1] === 'lab-term-8'));
  assert.deepEqual(f.stored(), []);
  const refused = fixture({ answer: false }); await refused.app.endShell('alpha/lab-term-1');
  assert.equal(refused.calls.some(c => c[0] === 'end'), false);
});

test('device screen marks self, renders labels as text, offers pairing and confirms revocation', async () => {
  const f = fixture(); await f.app.start(); await f.app.devices();
  const text = descendants(f.nodes['panel-body']).map(c => c.textContent).join(' ');
  assert.match(text, /this device/i); assert.match(text, /<fake label>/); assert.match(text, /Pair a device/);
  await f.app.revoke({ id: 'device-b', label: 'Other', self: false });
  assert.ok(f.calls.some(c => c[0] === 'revoke' && c[1] === 'device-b'));
  await f.app.revoke({ id: 'device-a', label: 'Browser', self: true });
  assert.equal(f.nodes['signin-title'].textContent, 'Sign in this device');
  const refused = fixture({ answer: false }); await refused.app.revoke({ id: 'device-b' });
  assert.equal(refused.calls.some(c => c[0] === 'revoke'), false);
});

test('key bar has eight normal or symbol cells plus toggle; input and latest reach current pane', async () => {
  const f = fixture(); await f.app.start(); await f.open('lab-term-1');
  assert.equal(f.nodes['key-cells'].children.length, 8);
  await button(f.nodes['key-cells'], 'ctrl').click();
  assert.deepEqual(f.calls.at(-1), ['key', 'ctrl']);
  f.nodes['symbol-toggle'].click();
  assert.deepEqual(f.nodes['key-cells'].children.map(c => c.textContent), ['|', '~', '/', '-', '_', '`', '\\', '$']);
  f.paneOptions[0].onLatest(true); assert.equal(f.nodes.latest.hidden, false);
  f.nodes.latest.click();
  f.connections[0].options.onState('Reconnecting…');
  assert.equal(f.nodes['connection-state'].textContent, 'Reconnecting…');
  f.connections[0].options.onError({ code: 'stepup_required' });
  assert.equal(f.nodes['signin-title'].textContent, 'Unlock with Touch ID');
  assert.equal(f.nodes['terminal-screen'].hidden, true);
});

test('visual viewport changes external CSS rules; page hides secrets and has no inline code/style', async () => {
  const f = fixture(); await f.app.start();
  assert.equal(f.rules['--viewport-height'], '310px');
  assert.equal(f.rules['--viewport-top'], '12px');
  assert.equal(f.rules['--viewport-width'], '382px');
  assert.equal(typeof f.viewportEvents.resize, 'function');
  assert.equal(typeof f.viewportEvents.scroll, 'function');
  assert.equal(typeof f.events.resize, 'function');
  const html = readFileSync(new URL('../../terminal/web/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /<style|\sstyle=|\son\w+=|<script(?![^>]*\bsrc=)/i);
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), `missing ${id}`);
  const css = readFileSync(new URL('../../terminal/web/app.css', import.meta.url), 'utf8');
  assert.match(css, /100dvh/); assert.match(css, /safe-area-inset-bottom/);
  assert.match(css, /@media\s*\(max-width:\s*599px\)/);
  assert.match(css, /@media\s*\(pointer:\s*coarse\)/);
  for (const file of ['app.mjs', 'api.mjs', 'socket.mjs', 'terminal.mjs', 'boot.mjs']) {
    const source = readFileSync(new URL(`../../terminal/web/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /console\.|innerHTML|sessionStorage/);
  }
});

test('pending panels cannot reappear after the session is locked', async () => {
  for (const method of ['picker', 'devices']) {
    const f = fixture(); await f.app.start(); await f.open('lab-term-1');
    let finish;
    const reply = method === 'picker' ? { machines: [{ name: 'alpha', online: true, local: true }] } : { devices: [] };
    f.api[method === 'picker' ? 'machines' : 'devices'] = () => new Promise(resolve => { finish = resolve; });
    const pending = f.app[method]();
    f.connections[0].options.onError({ code: 'stepup_required' });
    finish(reply); await pending;
    assert.equal(f.nodes.panel.hidden, true);
    assert.equal(f.nodes['terminal-screen'].hidden, true);
  }
});

test('returning from the browser back-forward cache rechecks the session and restores attachments', async () => {
  const f = fixture({ saved: ['lab-term-1'] }); await f.app.start();
  f.events.pagehide();
  assert.equal(typeof f.events.pageshow, 'function');
  await f.events.pageshow({ persisted: true });
  assert.equal(f.connections.length, 2);
  assert.equal(f.nodes.tabs.children.length, 1);
});

test('a shell created after leaving the page does not open a new attachment', async () => {
  const f = fixture(); await f.app.start(); await f.app.picker();
  let finish;
  f.api.createShell = () => new Promise(resolve => { finish = resolve; });
  const pending = button(f.nodes['panel-body'], '+ new on alpha').click();
  f.events.pagehide();
  finish({ name: 'lab-term-8' }); await pending;
  assert.equal(f.connections.length, 0);
});

// Pass W3: pairing.
test('a new device pairs by default with a 6-digit code from a trusted device, then unlocks', async () => {
  const f = fixture({ error: 'unauthorized' }); await f.app.start();
  assert.equal(f.nodes['kind-pair'].checked, true);
  assert.equal(f.nodes['kind-setup'].checked, false);
  assert.equal(f.nodes['code-label'].textContent, 'Pairing code from another device');
  assert.equal(f.nodes.code.type, 'text');
  assert.equal(f.nodes.code.attributes.inputmode, 'numeric');
  assert.equal(f.nodes.code.attributes.autocomplete, 'one-time-code');
  f.nodes.label.value = 'Phone';
  f.nodes.code.value = ' 123 456 ';
  await f.nodes['signin-form'].onsubmit({ preventDefault() {} });
  assert.ok(f.calls.some(c => c[0] === 'pair' && c[1] === '123456' && c[2] === 'Phone'));
  assert.equal(f.calls.some(c => c[0] === 'enroll'), false);
  assert.equal(f.nodes.code.value, '');
  assert.equal(f.nodes['signin-title'].textContent, 'Unlock with Touch ID');
  await f.nodes['signin-form'].onsubmit({ preventDefault() {} });
  assert.equal(f.nodes['signin-screen'].hidden, true);
});

test('signing in again resets the choice to a pairing code', async () => {
  const f = fixture({ error: 'unauthorized' }); await f.app.start();
  f.nodes['kind-pair'].checked = false; f.nodes['kind-setup'].checked = true; f.nodes['kind-setup'].onchange();
  f.app.signin('enroll');
  assert.equal(f.nodes['kind-pair'].checked, true);
  assert.equal(f.nodes['code-label'].textContent, 'Pairing code from another device');
});

test('a trusted device shows a pairing code with a countdown that expires and can be renewed', async () => {
  const f = fixture(); await f.app.start(); await f.app.devices();
  await button(f.nodes['panel-body'], 'Show pairing code').click();
  assert.ok(f.calls.some(c => c[0] === 'mint'));
  const text = () => descendants(f.nodes['panel-body']).map(c => c.textContent).join(' ');
  assert.match(text(), /123 456/);
  assert.match(text(), /Expires in 2:00/);
  f.clock.now += 61000; f.tick();
  assert.match(text(), /Expires in 0:59/);
  f.clock.now += 60000; f.tick();
  assert.doesNotMatch(text(), /123 456/);
  assert.match(text(), /Code expired/);
  assert.equal(f.timers.size, 0);
  await button(f.nodes['panel-body'], 'Show a new code').click();
  assert.equal(f.calls.filter(c => c[0] === 'mint').length, 2);
  f.app.closePanel();
  assert.equal(f.timers.size, 0);
});

test('a stale unlock asks for Touch ID in place and keeps the open terminals', async () => {
  const f = fixture({ mintNeedsUnlock: true, saved: ['lab-term-1'] }); await f.app.start(); await f.app.devices();
  await button(f.nodes['panel-body'], 'Show pairing code').click();
  assert.deepEqual(f.calls.filter(c => c[0] === 'mint' || c[0] === 'unlock').map(c => c[0]), ['mint', 'unlock', 'mint']);
  assert.equal(f.nodes['terminal-screen'].hidden, false);
  assert.equal(f.paneOptions.length, 1);
  assert.equal(f.connections[0].stopped, undefined);
  assert.match(descendants(f.nodes['panel-body']).map(c => c.textContent).join(' '), /123 456/);
});

// Review 134 fixes.
function later() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
const settle = () => new Promise(r => setImmediate(r));

test('closing or switching panels during the in-place unlock mints nothing more and starts no countdown', async () => {
  for (const leave of ['close', 'switch']) {
    const unlock = later();
    const f = fixture({ mintNeedsUnlock: true, hold: { unlock: unlock.promise } }); await f.app.start(); await f.app.devices();
    const pending = button(f.nodes['panel-body'], 'Show pairing code').click();
    await settle();
    if (leave === 'close') f.app.closePanel(); else await f.app.picker();
    unlock.resolve(); await pending;
    assert.equal(f.calls.filter(c => c[0] === 'mint').length, 1, leave);
    assert.equal(f.timers.size, 0, leave);
  }
});

test('a code that arrives after the panel closed starts no countdown and leaves a newer panel alone', async () => {
  const mint = later();
  const f = fixture({ hold: { mint: mint.promise } }); await f.app.start(); await f.app.devices();
  const first = f.nodes['panel-body'];
  const pending = button(first, 'Show pairing code').click();
  await settle();
  f.app.closePanel();
  mint.resolve(); await pending;
  assert.equal(f.timers.size, 0);
  assert.equal(f.nodes.panel.hidden, true);
});

test('leaving the page stops the countdown', async () => {
  const f = fixture(); await f.app.start(); await f.app.devices();
  await button(f.nodes['panel-body'], 'Show pairing code').click();
  assert.equal(f.timers.size, 1);
  f.events.pagehide();
  assert.equal(f.timers.size, 0);
});

test('switching away from the setup code clears what was typed before the field becomes visible', async () => {
  const f = fixture({ error: 'unauthorized' }); await f.app.start();
  f.nodes['kind-pair'].checked = false; f.nodes['kind-setup'].checked = true; f.nodes['kind-setup'].onchange();
  f.nodes.code.value = 'fake-setup-secret';
  f.nodes['kind-setup'].checked = false; f.nodes['kind-pair'].checked = true; f.nodes['kind-pair'].onchange();
  assert.equal(f.nodes.code.type, 'text');
  assert.equal(f.nodes.code.value, '');
  f.nodes['kind-pair'].checked = false; f.nodes['kind-setup'].checked = true; f.nodes['kind-setup'].onchange();
  f.nodes.code.value = 'fake-setup-secret';
  f.app.signin('enroll');
  assert.equal(f.nodes.code.value, '');
});

test('a code expiring between render and timer start still shows as expired', async () => {
  const f = fixture(); await f.app.start(); await f.app.devices();
  let reads = 0; const base = f.clock.now;
  // The mint reads now once for expiresAt; then the page reads it on render and on scheduling.
  Object.defineProperty(f.clock, 'now', { get: () => (reads++ < 2 ? base : base + 120000) });
  await button(f.nodes['panel-body'], 'Show pairing code').click();
  const text = descendants(f.nodes['panel-body']).map(c => c.textContent).join(' ');
  assert.ok(/Code expired/.test(text) || f.timers.size === 1, 'stuck code with no countdown');
});

test('a double tap requests one pairing code', async () => {
  const mint = later();
  const f = fixture({ hold: { mint: mint.promise } }); await f.app.start(); await f.app.devices();
  const show = button(f.nodes['panel-body'], 'Show pairing code');
  const first = show.click(); const second = show.click();
  mint.resolve(); await first; await second;
  assert.equal(f.calls.filter(c => c[0] === 'mint').length, 1);
});

// Review 136 fixes.
test('an unlock is never asked for once the panel or the page is gone', async () => {
  for (const leave of ['close', 'switch', 'pagehide']) {
    const mint = later();
    const f = fixture({ mintNeedsUnlock: true, hold: { mint: mint.promise } }); await f.app.start(); await f.app.devices();
    const pending = button(f.nodes['panel-body'], 'Show pairing code').click();
    await settle();
    if (leave === 'close') f.app.closePanel(); else if (leave === 'switch') await f.app.picker(); else f.events.pagehide();
    mint.resolve(); await pending;
    assert.equal(f.calls.filter(c => c[0] === 'unlock').length, 0, leave);
  }
});

test('leaving the page closes the panel so no stale code is shown on return', async () => {
  const f = fixture(); await f.app.start(); await f.app.devices();
  await button(f.nodes['panel-body'], 'Show pairing code').click();
  f.events.pagehide();
  assert.equal(f.nodes.panel.hidden, true);
});

test('a reopened devices panel can show a code while an abandoned request is still out', async () => {
  const mint = later();
  const f = fixture({ hold: { mint: mint.promise } }); await f.app.start(); await f.app.devices();
  const first = button(f.nodes['panel-body'], 'Show pairing code').click();
  await settle();
  f.app.closePanel(); await f.app.devices();
  const second = button(f.nodes['panel-body'], 'Show pairing code').click();
  mint.resolve(); await first; await second;
  assert.equal(f.calls.filter(c => c[0] === 'mint').length, 2);
  assert.match(descendants(f.nodes['panel-body']).map(c => c.textContent).join(' '), /123 456/);
  assert.equal(f.timers.size, 1);
});

// Pass W6: inside the Lab Ops app there is no first-time setup (that needs a
// browser passkey); a new phone pairs with a code from a trusted device.
test('inside the app the sign-in offers pairing only, with Touch ID', async () => {
  const f = fixture({ error: 'unauthorized', inApp: true }); await f.app.start();
  assert.equal(f.nodes['kind-setup-option'].hidden, true);
  assert.equal(f.nodes['kind-setup'].checked, false);
  assert.equal(f.nodes['signin-submit'].textContent, 'Pair with Touch ID');
  const browser = fixture({ error: 'unauthorized' }); await browser.app.start();
  assert.equal(browser.nodes['kind-setup-option'].hidden, false);
  assert.equal(browser.nodes['signin-submit'].textContent, 'Create passkey');
});

test('a reset app key goes back to pairing instead of looping on unlock', async () => {
  const f = fixture({ fresh: false, inApp: true, unlockError: 'key_reset' }); await f.app.start();
  assert.equal(f.nodes['signin-title'].textContent, 'Unlock with Touch ID');
  await f.nodes['signin-form'].onsubmit({ preventDefault() {} });
  assert.equal(f.nodes['signin-title'].textContent, 'Sign in this device');
  assert.equal(f.nodes['signin-submit'].textContent, 'Pair with Touch ID');
  assert.match(f.nodes.message.textContent, /Pair it again/);
});

// Pass W8: a paired device unlocks with Touch ID on reopen instead of pairing again.
test('a paired device with no session unlocks with Touch ID, not a code', async () => {
  const f = fixture({ error: 'unauthorized', paired: '1', saved: ['lab-term-1'] }); await f.app.start();
  assert.equal(f.nodes['signin-title'].textContent, 'Unlock with Touch ID');
  assert.equal(f.nodes['enroll-fields'].hidden, true);
  assert.equal(f.nodes['signin-pair'].hidden, false);
  await f.nodes['signin-form'].onsubmit({ preventDefault() {} });
  assert.ok(f.calls.some(c => c[0] === 'signIn'));
  assert.equal(f.calls.some(c => c[0] === 'pair' || c[0] === 'enroll'), false);
  assert.equal(f.nodes['signin-screen'].hidden, true);
  assert.equal(f.paneOptions.length, 1);
});

test('a device that was never paired still starts with pairing', async () => {
  const f = fixture({ error: 'unauthorized' }); await f.app.start();
  assert.equal(f.nodes['signin-title'].textContent, 'Sign in this device');
  assert.equal(f.nodes['signin-pair'].hidden, true);
});

test('pairing remembers the device is paired; revoking itself forgets it', async () => {
  const f = fixture({ error: 'unauthorized' }); await f.app.start();
  f.nodes.code.value = '123456';
  await f.nodes['signin-form'].onsubmit({ preventDefault() {} });
  assert.equal(f.store['terminal-paired'], '1');
  await f.nodes['signin-form'].onsubmit({ preventDefault() {} });
  await f.app.revoke({ id: 'device-a', label: 'Browser', self: true });
  assert.equal(f.store['terminal-paired'], null);
  assert.equal(f.nodes['signin-title'].textContent, 'Sign in this device');
});

// Audit terminal-web-2: the gateway's 403 does not tell an unknown device from a temporary
// failure, so a refused sign-in keeps the pairing and offers a retry (was: forgets it).
test('a refused sign-in keeps the pairing and offers a retry or pairing again', async () => {
  const f = fixture({ error: 'unauthorized', paired: '1', signInError: 'forbidden' }); await f.app.start();
  await f.nodes['signin-form'].onsubmit({ preventDefault() {} });
  assert.equal(f.store['terminal-paired'], '1');
  assert.equal(f.nodes['signin-title'].textContent, 'Unlock with Touch ID');
  assert.equal(f.nodes['signin-pair'].hidden, false);
  assert.match(f.nodes.message.textContent, /Try again/);
});

test('"Pair this device instead" switches to pairing', async () => {
  const f = fixture({ error: 'unauthorized', paired: '1' }); await f.app.start();
  f.nodes['signin-pair'].onclick();
  assert.equal(f.nodes['signin-title'].textContent, 'Sign in this device');
  assert.equal(f.nodes['enroll-fields'].hidden, false);
});

// Owner, 2026-12-08: the text was too large on the phone.
test('text size starts smaller on a narrow screen, A+ and A- change every pane and are remembered', async () => {
  const f = fixture({ saved: ['lab-term-1', 'lab-term-2'] }); await f.app.start();
  assert.equal(f.paneOptions[0].fontSize, 11);
  f.nodes['font-button'].onclick();
  assert.equal(f.nodes['panel-title'].textContent, 'Text size');
  await button(f.nodes['panel-body'], 'A+').click();
  assert.equal(f.store['terminal-font'], '12');
  for (const { pane } of f.app.panes.values()) assert.equal(pane.fontSize, 12);
  await button(f.nodes['panel-body'], 'A−').click();
  await button(f.nodes['panel-body'], 'A−').click();
  assert.equal(f.store['terminal-font'], '10');
  const again = fixture({ saved: ['lab-term-1'], font: '10' }); await again.app.start();
  assert.equal(again.paneOptions[0].fontSize, 10);
});

// T4: the picker lists every machine; a tab is one machine's shell.
test('the picker lists every machine, opens another machine\'s shell and labels and colours its tab', async () => {
  const f = fixture(); await f.app.start(); await f.app.picker();
  const text = descendants(f.nodes['panel-body']).map(c => c.textContent).join(' | ');
  assert.match(text, /alpha/); assert.match(text, /beta/); assert.match(text, /gamma.*offline/);
  assert.ok(text.indexOf('alpha') < text.indexOf('beta'));
  await f.open('beta/lab-term-1');
  const conn = f.connections.at(-1);
  assert.equal(conn.options.shell, 'lab-term-1');
  assert.equal(conn.options.machine, 'beta');
  const tab = descendants(f.nodes.tabs).find(c => c.textContent === 'beta 1');
  assert.ok(tab, 'tab labelled beta 1');
  assert.deepEqual(f.stored(), ['beta/lab-term-1']);
});

test('the hub\'s own shells connect without naming a machine', async () => {
  const f = fixture(); await f.app.start();
  await f.open('alpha/lab-term-2');
  assert.equal(f.connections.at(-1).options.machine, undefined);
});

// FT2 (deliberate change): tabs saved before FT2 named no shell id, so they are dropped rather than
// reattached by name: plain names from before T4 (were: reopened as the hub's) and "<machine>/<name>" keys.
test('tabs saved before FT2, with no shell id, are dropped instead of reopening', async () => {
  const f = fixture({ rawTabs: JSON.stringify(['lab-term-1', 'alpha/lab-term-2']) }); await f.app.start();
  assert.deepEqual(f.stored(), []);
  assert.equal(f.paneOptions.length, 0);
});

test('a paired device unlocking after a closed app sees no code banner', async () => {
  const f = fixture({ error: 'unauthorized', paired: '1' }); await f.app.start();
  assert.equal(f.nodes['signin-title'].textContent, 'Unlock with Touch ID');
  assert.equal(f.nodes.message.hidden, true);
});

// Review 146 F1: a session refusal while listing a machine's shells locks the page; it is not "offline".
test('a session refusal while listing shells locks the page instead of marking machines offline', async () => {
  for (const [code, mode] of [['killed', 'killed'], ['stepup_required', 'unlock'], ['unauthorized', 'enroll']]) {
    const f = fixture(); await f.app.start();
    f.api.shells = async () => { throw { code }; };
    await f.app.run(() => f.app.picker());
    assert.equal(f.nodes.panel.hidden, true, code);
    assert.equal(f.nodes['signin-screen'].hidden, false, code);
    assert.equal(f.app.mode, mode, code);
    const g = fixture({ saved: ['alpha/lab-term-1'] });
    g.api.shells = async () => { throw { code }; };
    await g.app.start();
    assert.equal(g.nodes['terminal-screen'].hidden, true, code);
    assert.equal(g.app.mode, mode, code);
    assert.equal(g.connections.length, 0, code);
  }
});

// The + picker opens at once and asks every machine together; each machine's
// shells appear as that machine answers, so a slow one holds only its own row.
test('the picker opens at once, asks machines together and fills each as it answers', async () => {
  const f = fixture(); await f.app.start();
  const held = {};
  f.api.shells = machine => { f.calls.push(['shells', machine]); return new Promise(resolve => { held[machine ?? 'alpha'] = resolve; }); };
  const pending = f.app.picker();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.nodes.panel.hidden, false, 'panel shown before any shell list');
  assert.equal(f.nodes['panel-title'].textContent, 'Shells');
  assert.deepEqual(Object.keys(held).sort(), ['alpha', 'beta'], 'both online machines asked at once');
  held.beta({ machine: 'beta', max: 8, shells: [{ name: 'lab-term-1', attached: false }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(button(f.nodes['panel-body'], '+ new on beta'), 'beta usable while alpha is slow');
  assert.ok(descendants(f.nodes['panel-body']).some(c => c.textContent === 'Loading…' && !c.hidden), 'alpha still loading');
  held.alpha({ machine: 'alpha', max: 8, shells: [] });
  await pending;
  assert.ok(button(f.nodes['panel-body'], '+ new on alpha'));
  assert.ok(!descendants(f.nodes['panel-body']).some(c => c.textContent === 'Loading…' && !c.hidden));
  assert.ok(descendants(f.nodes['panel-body']).some(c => c.textContent === 'gamma · offline'));
});

// A second tap while a shell is starting must not start another one.
test('repeated taps on + new start one shell', async () => {
  const f = fixture(); await f.app.start(); await f.app.picker();
  let finish;
  f.api.createShell = () => { f.calls.push(['create']); return new Promise(resolve => { finish = resolve; }); };
  const create = button(f.nodes['panel-body'], '+ new on alpha');
  const first = create.click();
  const second = create.click();
  const other = button(f.nodes['panel-body'], '+ new on beta').click();
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 1);
  assert.equal(create.disabled, true);
  finish({ name: 'lab-term-8' }); await Promise.all([first, second, other]);
  assert.deepEqual(f.stored(), ['alpha/lab-term-8']);
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 1);
});

// Review 153 F1: the picker never opens unless the session is ready.
test('the picker does not open after the page is left or the session locks', async () => {
  const f = fixture(); await f.app.start();
  f.events.pagehide();
  await f.app.picker();
  assert.equal(f.nodes.panel.hidden, true, 'picker opened while suspended');
  const g = fixture(); await g.app.start(); await g.open('lab-term-1');
  g.connections[0].options.onError({ code: 'stepup_required' });
  await g.app.picker();
  assert.equal(g.nodes.panel.hidden, true, 'picker opened while locked');
});

// Review 153 F2: a late answer from before a lock cannot lock the new session or banner a newer picker.
test('late answers from before a lock and unlock are ignored', async () => {
  const f = fixture(); await f.app.start(); await f.open('lab-term-1');
  let reject;
  f.api.shells = machine => machine === 'beta' ? new Promise((_, r) => { reject = r; }) : Promise.resolve({ machine: 'alpha', max: 8, shells: [] });
  const pending = f.app.run(() => f.app.picker());
  await new Promise(resolve => setImmediate(resolve));
  f.connections[0].options.onError({ code: 'stepup_required' });
  assert.equal(f.app.mode, 'unlock');
  await f.app.start();
  assert.equal(f.app.mode, 'ready');
  reject({ code: 'stepup_required' }); await pending;
  assert.equal(f.app.mode, 'ready', 'a stale refusal locked the unlocked session');
  assert.equal(f.nodes['terminal-screen'].hidden, false);
  // A first picker failing after a second one opened shows no banner over it.
  const g = fixture(); await g.app.start();
  let failFirst; let first = true;
  g.api.machines = () => first ? (first = false, new Promise((_, r) => { failFirst = r; })) : Promise.resolve({ machines: [{ name: 'alpha', online: true, local: true }] });
  const one = g.app.run(() => g.app.picker());
  await g.app.run(() => g.app.picker());
  failFirst({ code: 'http_error' }); await one;
  assert.equal(g.nodes.message.hidden, true, 'stale error bannered the open picker');
  assert.equal(g.nodes.panel.hidden, false);
});

// Review 153 F3: a "+ new" from before a lock neither blocks new taps nor opens its shell later.
test('a shell started before a lock does not block or open after the unlock', async () => {
  const f = fixture(); await f.app.start(); await f.open('lab-term-1');
  const finish = [];
  f.api.createShell = () => { f.calls.push(['create']); return new Promise(resolve => finish.push(resolve)); };
  await f.app.picker();
  const old = button(f.nodes['panel-body'], '+ new on alpha').click();
  f.connections[0].options.onError({ code: 'stepup_required' });
  await f.app.start(); await f.app.picker();
  const fresh = button(f.nodes['panel-body'], '+ new on alpha').click();
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 2, 'the new tap was ignored');
  finish[0]({ name: 'lab-term-8' }); await old;
  assert.ok(!f.stored().includes('alpha/lab-term-8'), 'the stale shell opened');
  finish[1]({ name: 'lab-term-9' }); await fresh;
  assert.ok(f.stored().includes('alpha/lab-term-9'));
});

// Review 153 F2/F3: a "+ new" from before a lock that fails later cannot lock the new session.
test('a stale failed shell start does not lock the unlocked session', async () => {
  const f = fixture(); await f.app.start(); await f.open('lab-term-1');
  let fail;
  f.api.createShell = () => new Promise((_, reject) => { fail = reject; });
  await f.app.picker();
  const old = button(f.nodes['panel-body'], '+ new on alpha').click();
  f.connections[0].options.onError({ code: 'stepup_required' });
  await f.app.start();
  fail({ code: 'stepup_required' }); await old;
  assert.equal(f.app.mode, 'ready');
  assert.equal(f.nodes.message.hidden, true);
});

// Review 156 R1/R2: an End that finishes after a lock neither wipes saved tabs nor locks the new session.
test('a stale End neither wipes saved tabs nor locks the unlocked session', async () => {
  const f = fixture({ saved: ['alpha/lab-term-1', 'alpha/lab-term-2'] }); await f.app.start();
  let finish;
  f.api.endShell = () => new Promise(resolve => { finish = resolve; });
  const ending = f.app.run(() => f.app.endShell('alpha/lab-term-3'));
  f.app.handleError({ code: 'stepup_required' });
  finish(); await ending;
  assert.deepEqual(f.stored(), ['alpha/lab-term-1', 'alpha/lab-term-2'], 'saved tabs wiped by a stale End');
  await f.app.start();
  assert.deepEqual([...f.app.tabs.names].sort(), ['alpha/lab-term-1', 'alpha/lab-term-2'], 'tabs not restored after unlock');
  const g = fixture({ saved: ['alpha/lab-term-1'] }); await g.app.start();
  let fail;
  g.api.endShell = () => new Promise((_, reject) => { fail = reject; });
  const stale = g.app.run(() => g.app.endShell('alpha/lab-term-2'));
  g.app.handleError({ code: 'stepup_required' });
  await g.app.start();
  fail({ code: 'stepup_required' }); await stale;
  assert.equal(g.app.mode, 'ready', 'a stale End refusal locked the session');
  assert.equal(g.nodes.message.hidden, true);
});

// Review 156 R3: a restore that fails after a lock and unlock does not reopen tabs in the new session.
test('a stale restore failure opens nothing in the new session', async () => {
  const f = fixture({ saved: ['alpha/lab-term-1', 'beta/lab-term-2'] });
  let failBeta; let held = true;
  const shells = f.api.shells;
  f.api.shells = machine => machine === 'beta' && held ? (held = false, new Promise((_, reject) => { failBeta = reject; })) : shells(machine);
  const first = f.app.start();
  await new Promise(resolve => setImmediate(resolve));
  f.app.handleError({ code: 'stepup_required' });
  await f.app.start();
  f.app.detach('alpha/lab-term-1');
  const before = f.stored();
  failBeta({ code: 'unavailable' }); await first;
  assert.deepEqual(f.stored(), before, 'a stale restore reopened tabs');
});

// Review 157 V1/V3: any action's error that answers after the session changed is dropped, in one place (run).
test('late errors from an older session never lock, sign out or banner the newer one', async () => {
  // V1: the sign-in check of an older start() fails after a newer start() is ready.
  const f = fixture({ saved: ['alpha/lab-term-1'], paired: '1' }); await f.app.start();
  let failMe; const me = f.api.me;
  f.api.me = () => new Promise((_, reject) => { failMe = reject; });
  const old = f.app.start();
  f.app.handleError({ code: 'stepup_required' });
  f.api.me = me; await f.app.start();
  assert.equal(f.app.mode, 'ready');
  failMe({ code: 'stepup_required' }); await old;
  assert.equal(f.app.mode, 'ready', 'a stale sign-in failure locked the new session');
  assert.equal(f.nodes.message.hidden, true);
  assert.equal(f.app.tabs.names.length, 1);
  // V3: a Devices list that fails after a lock and unlock.
  const g = fixture(); await g.app.start();
  let failDevices;
  g.api.devices = () => new Promise((_, reject) => { failDevices = reject; });
  const stale = g.app.run(() => g.app.devices());
  g.app.handleError({ code: 'stepup_required' });
  await g.app.start();
  failDevices({ code: 'stepup_required' }); await stale;
  assert.equal(g.app.mode, 'ready', 'a stale Devices refusal locked the new session');
  // A current error is still handled.
  g.api.devices = async () => { throw { code: 'stepup_required' }; };
  await g.app.run(() => g.app.devices());
  assert.equal(g.app.mode, 'unlock');
});

// ---------------------------------------------------------------------------
// H5 hardening (docs/briefs/hardening.md, lane HW).
const panelText = f => descendants(f.nodes['panel-body']).map(c => c.textContent).join(' ');
const submit = f => f.nodes['signin-form'].onsubmit({ preventDefault() {} });

// Review 129 F3: a network error on the first session check is retried by Continue.
test('a network error on the first session check retries on Continue instead of sending an empty code', async () => {
  const f = fixture();
  let offline = true; const me = f.api.me;
  f.api.me = () => offline ? (f.calls.push(['me']), Promise.reject(new TypeError('fake network error'))) : me();
  await f.app.start();
  assert.equal(f.nodes.message.textContent, 'Could not connect. Please try again.');
  assert.equal(f.nodes['signin-screen'].hidden, false);
  offline = false;
  await submit(f);
  assert.deepEqual(f.calls.filter(c => ['pair', 'enroll', 'signIn', 'unlock'].includes(c[0])), [], 'no sign-in was sent');
  assert.equal(f.calls.filter(c => c[0] === 'me').length, 2);
  assert.equal(f.app.mode, 'ready');
  assert.equal(f.nodes['terminal-screen'].hidden, false);
  assert.equal(f.nodes.message.hidden, true);
});

// Review 129 F4: an End that finishes after the page is left never rewrites the saved tabs.
test('an End that finishes after the page is left keeps the saved tabs', async () => {
  const f = fixture({ saved: ['alpha/lab-term-1', 'alpha/lab-term-2'] }); await f.app.start();
  let finish;
  f.api.endShell = () => new Promise(resolve => { finish = resolve; });
  const ending = f.app.run(() => f.app.endShell('alpha/lab-term-1'));
  f.events.pagehide();
  finish(); await ending;
  assert.deepEqual(f.stored(), ['alpha/lab-term-1', 'alpha/lab-term-2']);
  await f.events.pageshow({ persisted: true });
  assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-1', 'alpha/lab-term-2']);
});

// Review 129 F5: the switched-off screen.
test('a switched-off terminal shows the killed screen with no button and no terminals', async () => {
  for (const how of ['socket', 'start']) {
    const f = how === 'start' ? fixture({ error: 'killed' }) : fixture({ saved: ['alpha/lab-term-1'] });
    await f.app.start();
    if (how === 'socket') f.connections[0].options.onError({ code: 'killed' });
    assert.equal(f.app.mode, 'killed', how);
    assert.equal(f.nodes['signin-title'].textContent, 'Terminal switched off', how);
    assert.equal(f.nodes['signin-submit'].hidden, true, how);
    assert.equal(f.nodes['enroll-fields'].hidden, true, how);
    assert.equal(f.nodes['signin-pair'].hidden, true, how);
    assert.equal(f.nodes['terminal-screen'].hidden, true, how);
    assert.equal(f.nodes['signin-screen'].hidden, false, how);
    assert.equal(f.nodes['add-shell'].disabled, true, how);
    assert.equal(f.nodes['devices-button'].disabled, true, how);
    assert.equal(f.nodes.message.textContent, 'The terminal is switched off. Contact the owner.', how);
    assert.equal(f.app.panes.size, 0, how);
    f.app.signin('unlock');
    assert.equal(f.nodes['signin-submit'].hidden, false, `${how}: the button returns on the next screen`);
  }
});

// Reviews 129 F5 and 153 F4: the frame, tabs and picker carry each machine's colour.
test('the frame, the tab rows and the picker headings carry the machine colour', async () => {
  const f = fixture({ saved: ['alpha/lab-term-1', 'beta/lab-term-2'] }); await f.app.start();
  const colours = node => [...node.classes].filter(c => /^machine-\d$/.test(c));
  assert.deepEqual(colours(f.nodes.app), ['machine-4'], 'beta is current');
  f.app.select('alpha/lab-term-1');
  assert.deepEqual(colours(f.nodes.app), ['machine-2']);
  assert.deepEqual(f.nodes.tabs.children.map(row => row.className), ['session-tab machine-2', 'session-tab machine-4']);
  await f.app.picker();
  const heads = descendants(f.nodes['panel-body']).filter(c => c.tagName === 'h3').map(c => [c.textContent, c.className]);
  assert.deepEqual(heads, [['alpha', 'machine-head machine-2'], ['beta', 'machine-head machine-4'], ['gamma · offline', 'machine-head machine-5']]);
  f.app.detach('alpha/lab-term-1'); f.app.detach('beta/lab-term-2');
  assert.deepEqual(colours(f.nodes.app), ['machine-2'], 'no tab: the hub\'s colour');
});

// Review 129 F5: touching the key bar never takes focus from the terminal.
test('pressing on the key bar prevents the default so the keyboard stays up', async () => {
  const f = fixture(); await f.app.start();
  let prevented = 0;
  f.nodes.keybar.onpointerdown({ preventDefault() { prevented++; } });
  assert.equal(prevented, 1);
});

// Review 130 F3: the tab buttons show the short text and carry the full title.
test('tab buttons show machine and shell number, with the full name as their title', async () => {
  const f = fixture({ saved: ['alpha/lab-term-1', 'beta/lab-term-3'] }); await f.app.start();
  const tabs = f.nodes.tabs.children.map(row => row.children[0]);
  assert.deepEqual(tabs.map(b => b.textContent), ['alpha 1', 'beta 3']);
  assert.deepEqual(tabs.map(b => b.title), ['alpha · lab-term-1', 'beta · lab-term-3']);
  assert.deepEqual(tabs.map(b => b.attributes.role), ['tab', 'tab']);
  assert.deepEqual(tabs.map(b => b.attributes['aria-selected']), ['false', 'true']);
  assert.deepEqual(f.nodes.tabs.children.map(row => row.children[1].attributes['aria-label']),
    ['Detach alpha/lab-term-1', 'Detach beta/lab-term-3']);
  assert.equal(f.nodes['current-tab'].textContent, 'beta · lab-term-3');
  assert.equal(f.nodes['current-tab'].title, 'beta · lab-term-3');
  await tabs[0].click();
  assert.equal(f.nodes['current-tab'].textContent, 'alpha · lab-term-1');
});

// Review 134 F6: opening any other panel while a code counts down stops the countdown.
test('switching to another panel while a pairing code counts down stops the countdown', async () => {
  for (const other of ['picker', 'showTabs', 'fontPanel', 'devices', 'closePanel']) {
    const f = fixture({ saved: ['alpha/lab-term-1'] }); await f.app.start(); await f.app.devices();
    await button(f.nodes['panel-body'], 'Show pairing code').click();
    assert.equal(f.timers.size, 1, other);
    await f.app[other]();
    assert.equal(f.timers.size, 0, other);
    if (other === 'closePanel') assert.equal(f.nodes.panel.hidden, true);
    else assert.doesNotMatch(panelText(f), /123 456|Expires in/, other);
  }
});

// Review 134 F6 and review 136 F136-5: a cancelled or failed in-place unlock, or a
// failed code request, leaves the terminals attached, and the next tap works.
test('a cancelled or failed in-place unlock keeps the terminals and the next tap shows a code', async () => {
  for (const failure of [{ name: 'NotAllowedError' }, { code: 'forbidden' }]) {
    const f = fixture({ mintNeedsUnlock: true, saved: ['alpha/lab-term-1'] }); await f.app.start(); await f.app.devices();
    const unlock = f.api.unlock;
    f.api.unlock = async () => { f.calls.push(['unlock']); throw failure; };
    await button(f.nodes['panel-body'], 'Show pairing code').click();
    const label = JSON.stringify(failure);
    assert.match(f.nodes.message.textContent, failure.name ? /cancelled/ : /could not be allowed/, label);
    assert.equal(f.app.mode, 'ready', label);
    assert.equal(f.nodes['terminal-screen'].hidden, false, label);
    assert.equal(f.nodes.panel.hidden, false, label);
    assert.equal(f.connections[0].stopped, undefined, label);
    assert.equal(f.calls.filter(c => c[0] === 'mint').length, 1, label);
    assert.equal(f.timers.size, 0, label);
    f.api.unlock = unlock;
    await button(f.nodes['panel-body'], 'Show pairing code').click();
    assert.equal(f.calls.filter(c => c[0] === 'mint').length, 2, `${label}: the next tap was ignored`);
    assert.match(panelText(f), /123 456/, label);
    assert.equal(f.nodes.message.hidden, true, label);
  }
});
test('a failed code request leaves the button working', async () => {
  const f = fixture(); await f.app.start(); await f.app.devices();
  const mint = f.api.mintPairing; let failing = true;
  f.api.mintPairing = () => failing ? (f.calls.push(['mint']), Promise.reject({ code: 'limit' })) : mint();
  await button(f.nodes['panel-body'], 'Show pairing code').click();
  assert.match(f.nodes.message.textContent, /limit/);
  failing = false;
  await button(f.nodes['panel-body'], 'Show pairing code').click();
  assert.equal(f.calls.filter(c => c[0] === 'mint').length, 2);
  assert.match(panelText(f), /123 456/);
});

// Review 137 F137-1: an abandoned pairing request's error never shows over a newer panel.
test('an abandoned pairing request\'s error never banners a newer panel', async () => {
  for (const [stage, code] of [['mint', 'limit'], ['mint', undefined], ['unlock', 'forbidden'], ['unlock', undefined]]) {
    const held = later();
    const f = fixture({ mintNeedsUnlock: stage === 'unlock', hold: stage === 'unlock' ? { unlock: held.promise } : {} });
    await f.app.start(); await f.app.devices();
    const label = `${stage} ${code}`;
    const failure = code ? { code } : new TypeError('fake network error');
    if (stage === 'mint') f.api.mintPairing = () => held.promise.then(() => { throw failure; });
    else { const unlock = f.api.unlock; f.api.unlock = async () => { await unlock(); throw failure; }; }
    const pending = button(f.nodes['panel-body'], 'Show pairing code').click();
    await settle();
    f.app.closePanel(); await f.app.devices();
    held.resolve(); await pending;
    assert.equal(f.nodes.message.hidden, true, label);
    assert.equal(f.nodes.panel.hidden, false, label);
    assert.equal(f.nodes['panel-title'].textContent, 'Devices', label);
    assert.equal(f.app.mode, 'ready', label);
  }
  // The panel's own request still reports its failure.
  const g = fixture(); await g.app.start(); await g.app.devices();
  g.api.mintPairing = () => Promise.reject({ code: 'limit' });
  await button(g.nodes['panel-body'], 'Show pairing code').click();
  assert.match(g.nodes.message.textContent, /limit/);
});

// Review 137 F137-2: the abandoned request finishing first must not clear the newer panel's guard.
test('an abandoned request finishing first leaves the newer panel\'s double-tap guard in place', async () => {
  const f = fixture(); await f.app.start(); await f.app.devices();
  const holds = [];
  f.api.mintPairing = () => { f.calls.push(['mint']); const d = later(); holds.push(d); return d.promise.then(() => ({ code: '123456', expiresAt: f.clock.now + 120000 })); };
  const abandoned = button(f.nodes['panel-body'], 'Show pairing code').click();
  await settle();
  f.app.closePanel(); await f.app.devices();
  const show = button(f.nodes['panel-body'], 'Show pairing code');
  const newer = show.click();
  await settle();
  holds[0].resolve(); await abandoned;
  const doubleTap = show.click();
  await settle();
  assert.equal(f.calls.filter(c => c[0] === 'mint').length, 2, 'the double tap requested another code');
  holds[1].resolve(); await newer; await doubleTap;
  assert.equal(f.calls.filter(c => c[0] === 'mint').length, 2);
  assert.match(panelText(f), /123 456/);
  assert.equal(f.timers.size, 1);
});

// Review 137 F137-3: after leaving and coming back, no stale code or countdown returns.
test('coming back to the page after leaving shows no stale code or countdown', async () => {
  // With no tab to restore, nothing on return closes the panel for us.
  for (const saved of [[], ['alpha/lab-term-1']]) {
    const f = fixture({ saved }); await f.app.start(); await f.app.devices();
    await button(f.nodes['panel-body'], 'Show pairing code').click();
    f.events.pagehide();
    await f.events.pageshow({ persisted: true });
    assert.equal(f.app.mode, 'ready', `${saved.length} tabs`);
    assert.equal(f.nodes.panel.hidden, true, `${saved.length} tabs`);
    assert.equal(f.timers.size, 0, `${saved.length} tabs`);
    f.clock.now += 200000; f.tick();
    assert.equal(f.nodes.panel.hidden, true, `${saved.length} tabs`);
  }
});

// Review 139 F3: the in-app sign-in form pairs with the app's key, never a setup code.
test('inside the app the form pairs with the typed code and the default label', async () => {
  const f = fixture({ error: 'unauthorized', inApp: true }); await f.app.start();
  f.nodes.label.value = '  ';
  f.nodes.code.value = ' 123 456 ';
  await submit(f);
  assert.deepEqual(f.calls.filter(c => c[0] === 'pair' || c[0] === 'enroll'), [['pair', '123456', 'Browser']]);
  assert.equal(f.store['terminal-paired'], '1');
  assert.equal(f.nodes['signin-title'].textContent, 'Unlock with Touch ID');
  assert.equal(f.nodes['signin-submit'].textContent, 'Unlock with Touch ID');
});
test('inside the app a setup choice left checked still pairs instead of sending a setup code', async () => {
  const f = fixture({ error: 'unauthorized', inApp: true }); await f.app.start();
  f.nodes['kind-setup'].checked = true; f.nodes['kind-pair'].checked = false;
  f.nodes.code.value = '123456';
  await submit(f);
  assert.deepEqual(f.calls.filter(c => c[0] === 'pair' || c[0] === 'enroll'), [['pair', '123456', 'Browser']]);
});

// Review 141 F2: a reset app key, during the in-place unlock or the unlock screen, goes back to pairing.
function assertPairingScreen(f, label) {
  assert.equal(f.store['terminal-paired'], null, label);
  assert.equal(f.app.mode, 'enroll', label);
  assert.equal(f.nodes['signin-title'].textContent, 'Sign in this device', label);
  assert.equal(f.nodes['signin-screen'].hidden, false, label);
  assert.equal(f.nodes['terminal-screen'].hidden, true, label);
  assert.equal(f.nodes['enroll-fields'].hidden, false, label);
  assert.equal(f.nodes['kind-setup-option'].hidden, true, label);
  assert.equal(f.nodes['kind-pair'].checked, true, label);
  assert.equal(f.nodes['kind-setup'].checked, false, label);
  assert.equal(f.nodes.code.required, true, label);
  assert.equal(f.nodes.code.value, '', label);
  assert.equal(f.nodes.code.type, 'text', label);
  assert.equal(f.nodes['signin-pair'].hidden, true, label);
  assert.equal(f.nodes['signin-submit'].hidden, false, label);
  assert.equal(f.nodes['signin-submit'].disabled, false, label);
  assert.equal(f.nodes['signin-submit'].textContent, 'Pair with Touch ID', label);
  assert.equal(f.nodes.panel.hidden, true, label);
  assert.equal(f.app.panes.size, 0, label);
  assert.match(f.nodes.message.textContent, /Pair it again/, label);
}
test('a reset app key during the in-place unlock or on the unlock screen goes back to pairing', async () => {
  const f = fixture({ inApp: true, mintNeedsUnlock: true, unlockError: 'key_reset', paired: '1', saved: ['alpha/lab-term-1'] });
  await f.app.start(); await f.app.devices();
  await button(f.nodes['panel-body'], 'Show pairing code').click();
  assertPairingScreen(f, 'in place');
  const g = fixture({ fresh: false, inApp: true, unlockError: 'key_reset', paired: '1' }); await g.app.start();
  assert.equal(g.app.mode, 'unlock');
  await submit(g);
  assertPairingScreen(g, 'unlock screen');
});

// Review 143 F1 (already fixed by 4b7b677): a paired device losing its session mid-use gets no code banner.
test('a paired device whose session ends while in use goes to Touch ID with no code banner', async () => {
  const f = fixture({ paired: '1', saved: ['alpha/lab-term-1'] }); await f.app.start();
  f.connections[0].options.onError({ code: 'unauthorized' });
  assert.equal(f.app.mode, 'signin');
  assert.equal(f.nodes['signin-title'].textContent, 'Unlock with Touch ID');
  assert.equal(f.nodes.message.hidden, true);
  const g = fixture({ saved: ['alpha/lab-term-1'] }); await g.app.start();
  g.connections[0].options.onError({ code: 'unauthorized' });
  assert.equal(g.app.mode, 'enroll');
  assert.match(g.nodes.message.textContent, /Sign in with a code/, 'an unpaired device still sees the code banner');
});

// Review 143 F2: sign-in, the paired flag and storage.
test('a cancelled or refused sign-in keeps the pairing; other errors show as usual', async () => {
  const f = fixture({ error: 'unauthorized', paired: '1' }); await f.app.start();
  f.api.signIn = async () => { throw { name: 'NotAllowedError' }; };
  await submit(f);
  assert.equal(f.store['terminal-paired'], '1');
  assert.equal(f.app.mode, 'signin');
  assert.match(f.nodes.message.textContent, /cancelled/);
  assert.equal(f.nodes['signin-submit'].disabled, false);
  const g = fixture({ error: 'unauthorized', paired: '1', signInError: 'unauthorized' }); await g.app.start();
  await submit(g);
  assert.equal(g.store['terminal-paired'], '1');
  assert.equal(g.app.mode, 'signin');
  assert.match(g.nodes.message.textContent, /Try again/);
  const h = fixture({ error: 'unauthorized', paired: '1', signInError: 'killed' }); await h.app.start();
  await submit(h);
  assert.equal(h.store['terminal-paired'], '1');
  assert.equal(h.app.mode, 'killed');
});
test('only the stored value 1 marks the device as paired, and a setup code also remembers it', async () => {
  for (const value of ['0', 'true', '', ' 1', '1 ', 'yes']) {
    const f = fixture({ error: 'unauthorized', paired: value }); await f.app.start();
    assert.equal(f.app.mode, 'enroll', JSON.stringify(value));
  }
  const f = fixture({ error: 'unauthorized' }); await f.app.start();
  f.nodes['kind-pair'].checked = false; f.nodes['kind-setup'].checked = true; f.nodes['kind-setup'].onchange();
  f.nodes.code.value = 'fake-setup-code';
  await submit(f);
  assert.equal(f.store['terminal-paired'], '1');
});
test('the page works with storage that throws or is missing', async () => {
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  for (const storageOverride of [broken, null]) {
    const f = fixture({ error: 'unauthorized', storageOverride });
    await f.app.start();
    assert.equal(f.app.mode, 'enroll');
    f.nodes.code.value = '123456';
    await submit(f);
    await submit(f);
    assert.equal(f.app.mode, 'ready');
    await f.open('alpha/lab-term-1');
    await f.app.fontPanel(); await button(f.nodes['panel-body'], 'A+').click();
    await button(f.nodes['panel-body'], 'Default for this screen').click();
    f.app.detach('alpha/lab-term-1');
    await f.app.revoke({ id: 'device-a', label: 'Browser', self: true });
    assert.equal(f.nodes.message.hidden, true);
  }
});

// Review 143 F2, F3 and F4: text size bounds, the default button, blank values and the px unit.
test('text size stays within 8 and 22 px, shows px, and Default for this screen forgets the choice', async () => {
  const f = fixture({ saved: ['alpha/lab-term-1'], font: '21' }); await f.app.start();
  assert.equal(f.paneOptions[0].fontSize, 21);
  await f.app.fontPanel();
  assert.match(panelText(f), /\b21 px\b/);
  await button(f.nodes['panel-body'], 'A+').click(); await button(f.nodes['panel-body'], 'A+').click();
  assert.equal(f.store['terminal-font'], '22');
  assert.match(panelText(f), /\b22 px\b/);
  await button(f.nodes['panel-body'], 'Default for this screen').click();
  assert.equal(f.store['terminal-font'], null);
  assert.equal(f.app.panes.get('alpha/lab-term-1').pane.fontSize, 11);
  assert.match(panelText(f), /\b11 px\b/);
  assert.doesNotMatch(panelText(f), /pt\b/);
  const small = fixture({ font: '8' }); await small.app.start(); await small.app.fontPanel();
  await button(small.nodes['panel-body'], 'A−').click();
  assert.equal(small.store['terminal-font'], '8');
  for (const blank of ['', '  ', '\t']) {
    const b = fixture({ saved: ['alpha/lab-term-1'], font: blank }); await b.app.start();
    assert.equal(b.paneOptions[0].fontSize, 11, JSON.stringify(blank));
  }
});

// Reviews 146 F3 and 153 F4: "+ new" and End name the machine only when it is not the hub.
test('+ new and End name the machine for other machines and not for the hub', async () => {
  const f = fixture(); await f.app.start(); await f.app.picker();
  await button(f.nodes['panel-body'], '+ new on beta').click();
  assert.deepEqual(f.calls.filter(c => c[0] === 'create'), [['create', 'beta']]);
  assert.deepEqual(f.stored(), ['beta/lab-term-8']);
  assert.equal(f.connections.at(-1).options.machine, 'beta');
  await f.app.picker();
  await button(f.nodes['panel-body'], '+ new on alpha').click();
  assert.deepEqual(f.calls.filter(c => c[0] === 'create'), [['create', 'beta'], ['create', undefined]]);
  await f.app.endShell('beta/lab-term-2');
  await f.app.endShell('alpha/lab-term-1');
  assert.deepEqual(f.calls.filter(c => c[0] === 'end'), [['end', 'lab-term-2', 'beta'], ['end', 'lab-term-1', undefined]]);
  assert.deepEqual(f.confirms, ['End lab-term-2 on beta? Its running work will stop.', 'End lab-term-1 on alpha? Its running work will stop.']);
});

// Reviews 146 F3 and 153 F4: one machine failing leaves the others usable, with no banner.
test('one machine failing to list its shells leaves the others usable', async () => {
  for (const failure of [{ code: 'unavailable' }, new TypeError('fake network error'), { code: 'http_error' }]) {
    const f = fixture(); await f.app.start();
    const shells = f.api.shells;
    f.api.shells = machine => machine === 'beta' ? Promise.reject(failure) : shells(machine);
    await f.app.run(() => f.app.picker());
    const heads = descendants(f.nodes['panel-body']).filter(c => c.tagName === 'h3').map(c => c.textContent);
    assert.deepEqual(heads, ['alpha', 'beta · offline', 'gamma · offline'], String(failure.code));
    assert.equal(button(f.nodes['panel-body'], '+ new on alpha').disabled, false);
    assert.equal(f.nodes.message.hidden, true);
    assert.equal(f.app.mode, 'ready');
    assert.equal(f.nodes.panel.hidden, false);
  }
});

// Reviews 146 F3 and 153 F4: a picker closed while its shell lists are out stays empty.
test('a picker closed while shell lists are pending is not filled in afterwards', async () => {
  for (const outcome of ['answer', 'fail']) {
    const f = fixture(); await f.app.start();
    const held = {};
    f.api.shells = machine => new Promise((resolve, reject) => { held[machine ?? 'alpha'] = { resolve, reject }; });
    const pending = f.app.run(() => f.app.picker());
    await settle();
    f.app.closePanel();
    for (const machine of ['alpha', 'beta']) {
      if (outcome === 'answer') held[machine].resolve({ machine, max: 8, shells: [{ name: 'lab-term-1', attached: false }] });
      else held[machine].reject({ code: 'unavailable' });
    }
    await pending;
    const text = panelText(f);
    assert.doesNotMatch(text, /\+ new on|lab-term-1|alpha · offline|beta · offline/, outcome);
    assert.equal(f.nodes.panel.hidden, true, outcome);
    assert.equal(f.nodes.message.hidden, true, outcome);
  }
});

// Review 146 F4: an invalid tab key is ignored instead of throwing.
test('an invalid tab key is ignored instead of throwing', async () => {
  const f = fixture(); await f.app.start();
  await assert.doesNotReject(f.app.endShell('bad/key'));
  await f.app.run(() => f.app.endShell('also/bad/key'));
  assert.deepEqual(f.confirms, []);
  assert.equal(f.calls.some(c => c[0] === 'end'), false);
  await f.open('bad/key');
  assert.equal(f.connections.length, 0);
  assert.equal(f.nodes.message.hidden, true, 'no six-tab message for an invalid key');
  // A hub whose name does not fit a tab key restores the other machines' tabs without an error.
  // (FT2: a saved tab always names its machine, so there is no hub-relative name to skip any more.)
  const g = fixture({ saved: ['beta/lab-term-2'] });
  const me = g.api.me;
  g.api.me = async () => ({ ...(await me()), machine: 'fake.hub.name' });
  await g.app.start();
  assert.equal(g.app.mode, 'ready');
  assert.equal(g.nodes.message.hidden, true);
  assert.deepEqual(g.app.tabs.names, ['beta/lab-term-2']);
});

// Review 156 R4: a "+ new" that never answers gives up after 20 seconds and works again.
// PBc: the page's idle-lock timer is not one of these.
const startTimers = f => [...f.timeouts.values()].filter(t => t.delay !== IDLE_LOCK);
test('a + new that never answers gives up after 20 seconds with a message, and works again', async () => {
  const f = fixture(); await f.app.start(); await f.app.picker();
  const held = [];
  f.api.createShell = machine => { f.calls.push(['create', machine]); const d = later(); held.push(d); return d.promise; };
  const create = button(f.nodes['panel-body'], '+ new on alpha');
  const first = create.click();
  await settle();
  assert.equal(create.disabled, true);
  assert.deepEqual(startTimers(f).map(t => t.delay), [20000]);
  for (const { fn } of startTimers(f)) fn();
  await first;
  assert.match(f.nodes.message.textContent, /did not start in time/);
  assert.equal(create.disabled, false);
  assert.equal(create.textContent, '+ new on alpha');
  const second = create.click();
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 2, 'the button works again');
  assert.equal(f.nodes.message.hidden, true);
  held[0].resolve({ name: 'lab-term-8' }); await settle();
  assert.ok(!f.stored().includes('alpha/lab-term-8'), 'the abandoned start opened a tab');
  held[1].resolve({ name: 'lab-term-9' }); await second;
  assert.deepEqual(f.stored(), ['alpha/lab-term-9']);
  assert.equal(startTimers(f).length, 0, 'the timer is cleared once the shell opens');
});
test('a + new that times out after a lock and unlock shows nothing in the new session', async () => {
  const f = fixture({ saved: ['alpha/lab-term-1'] }); await f.app.start(); await f.app.picker();
  f.api.createShell = () => new Promise(() => {});
  const old = button(f.nodes['panel-body'], '+ new on alpha').click();
  await settle();
  f.connections[0].options.onError({ code: 'stepup_required' });
  await f.app.start();
  for (const { fn } of startTimers(f)) fn();
  await old;
  assert.equal(f.app.mode, 'ready');
  assert.equal(f.nodes.message.hidden, true);
});

// Review 156 R7: a saved tab whose machine is offline at restore stays saved and reopens later.
test('a saved tab on a machine offline at restore stays saved and reopens on a later restore', async () => {
  const f = fixture({ saved: ['beta/lab-term-2', 'alpha/lab-term-1', 'beta/lab-term-3', 'alpha/lab-term-gone'] });
  let betaDown = true; const shells = f.api.shells;
  f.api.shells = machine => machine === 'beta' && betaDown ? Promise.reject({ code: 'unavailable' }) : shells(machine);
  await f.app.start();
  assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-1']);
  assert.deepEqual(f.stored(), ['alpha/lab-term-1', 'beta/lab-term-2', 'beta/lab-term-3'], 'offline tabs kept; a gone shell dropped');
  await f.open('alpha/lab-term-4');
  f.app.detach('alpha/lab-term-1');
  assert.deepEqual(f.stored(), ['alpha/lab-term-4', 'beta/lab-term-2', 'beta/lab-term-3']);
  // Still offline at the next restore: still kept.
  f.events.pagehide(); await f.events.pageshow({ persisted: true });
  assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-4']);
  assert.deepEqual(f.stored(), ['alpha/lab-term-4', 'beta/lab-term-2', 'beta/lab-term-3']);
  // Back online: both reopen.
  betaDown = false;
  f.events.pagehide();
  const before = f.connections.length;
  await f.events.pageshow({ persisted: true });
  assert.deepEqual([...f.app.tabs.names].sort(), ['alpha/lab-term-4', 'beta/lab-term-2', 'beta/lab-term-3']);
  assert.deepEqual(f.connections.slice(before).map(c => c.options.machine ?? 'hub').sort(), ['beta', 'beta', 'hub']);
  f.app.detach('beta/lab-term-2');
  assert.ok(!f.stored().includes('beta/lab-term-2'), 'a detached tab is not kept');
});
test('a saved tab opened by hand while its machine was offline at restore is dropped when detached', async () => {
  const f = fixture({ saved: ['beta/lab-term-2'] });
  let betaDown = true; const shells = f.api.shells;
  f.api.shells = machine => machine === 'beta' && betaDown ? Promise.reject({ code: 'unavailable' }) : shells(machine);
  await f.app.start();
  assert.deepEqual(f.stored(), ['beta/lab-term-2']);
  betaDown = false;
  await f.open('beta/lab-term-2');
  f.app.detach('beta/lab-term-2');
  assert.deepEqual(f.stored(), []);
});

// Review 158 M1: a revoke started before a lock does not open Devices in the new session.
test('a revoke that finishes after a lock and unlock does not reopen Devices', async () => {
  const f = fixture(); await f.app.start(); await f.app.devices();
  let finish;
  f.api.revoke = target => { f.calls.push(['revoke', target]); return new Promise(resolve => { finish = resolve; }); };
  const pending = f.app.run(() => f.app.revoke({ id: 'device-b', label: 'Other', self: false }));
  f.app.handleError({ code: 'stepup_required' });
  await f.app.start();
  finish(); await pending;
  assert.equal(f.nodes.panel.hidden, true, 'Devices reopened in the new session');
  // In the same session a revoke still refreshes the list.
  const g = fixture(); await g.app.start();
  await g.app.revoke({ id: 'device-b', label: 'Other', self: false });
  assert.equal(g.nodes.panel.hidden, false);
  assert.equal(g.nodes['panel-title'].textContent, 'Devices');
});

// Review 158 M2: a "killed" answer to an action pending across a lock shows the killed state.
test('a killed answer to an action pending across a lock shows the switched-off screen', async () => {
  const paths = {
    devices: f => { f.api.devices = () => new Promise((_, r) => { f.fail = r; }); return f.app.run(() => f.app.devices()); },
    end: f => { f.api.endShell = () => new Promise((_, r) => { f.fail = r; }); return f.app.run(() => f.app.endShell('alpha/lab-term-2')); },
    create: async f => {
      await f.app.picker();
      f.api.createShell = () => new Promise((_, r) => { f.fail = r; });
      return button(f.nodes['panel-body'], '+ new on alpha').click();
    },
    machines: f => { f.api.machines = () => new Promise((_, r) => { f.fail = r; }); return f.app.run(() => f.app.picker()); },
    // Both online machines are asked; every held list fails, so a surviving mutant fails an assertion (review 161 F4).
    shells: f => {
      const rejecters = [];
      f.api.shells = () => new Promise((_, r) => { rejecters.push(r); });
      f.fail = reason => { assert.equal(rejecters.length, 2); for (const r of rejecters) r(reason); };
      return f.app.run(() => f.app.picker());
    },
    mint: async f => {
      await f.app.devices();
      f.api.mintPairing = () => new Promise((_, r) => { f.fail = r; });
      return button(f.nodes['panel-body'], 'Show pairing code').click();
    },
    restore: f => {
      f.api.shells = () => new Promise((_, r) => { f.fail = r; });
      return f.app.start();
    },
  };
  for (const [name, begin] of Object.entries(paths)) {
    for (const lock of ['stepup_required', 'unauthorized']) {
      const f = fixture({ saved: ['alpha/lab-term-1'] }); await f.app.start();
      const pending = begin(f);
      await settle();
      f.app.handleError({ code: lock });
      assert.notEqual(f.app.mode, 'killed', name);
      f.fail({ code: 'killed' });
      await pending;
      assert.equal(f.app.mode, 'killed', `${name} after ${lock}`);
      assert.equal(f.nodes['signin-title'].textContent, 'Terminal switched off', `${name} after ${lock}`);
    }
  }
});
test('a stale killed answer is dropped once a newer session is ready, and other stale errors stay dropped', async () => {
  const f = fixture(); await f.app.start();
  let fail;
  f.api.devices = () => new Promise((_, r) => { fail = r; });
  const stale = f.app.run(() => f.app.devices());
  f.app.handleError({ code: 'stepup_required' });
  await f.app.start();
  fail({ code: 'killed' }); await stale;
  assert.equal(f.app.mode, 'ready');
  assert.equal(f.nodes.message.hidden, true);
  const g = fixture(); await g.app.start();
  g.api.devices = () => new Promise((_, r) => { fail = r; });
  const other = g.app.run(() => g.app.devices());
  g.app.handleError({ code: 'stepup_required' });
  fail({ code: 'forbidden' }); await other;
  assert.equal(g.app.mode, 'unlock');
  assert.equal(g.nodes.message.textContent, 'Unlock with Touch ID to continue.');
});

// Review 161 F1: the saved tabs in memory keep the same six-tab cap as storage; open tabs win.
test('saved tabs stay within six in memory, so a later restore never passes six', async () => {
  // The fixture's gamma never answers, so beta plays the machine that goes and comes back.
  // Case 1: two open, one offline; four more opened; the machine returns; a lock and Touch ID unlock.
  const f = fixture({ saved: ['alpha/lab-term-1', 'alpha/lab-term-2', 'beta/lab-term-1'] });
  let betaDown = true; const shells = f.api.shells;
  f.api.shells = machine => machine === 'beta' && betaDown ? Promise.reject({ code: 'unavailable' }) : shells(machine);
  await f.app.start();
  for (let i = 3; i <= 6; i++) await f.open(`alpha/lab-term-${i}`);
  assert.equal(f.app.saved.length, 6);
  assert.deepEqual(f.app.saved.map(keyOf), f.stored(), 'memory and storage agree');
  betaDown = false;
  f.app.handleError({ code: 'stepup_required' });
  await submit(f);
  assert.equal(f.app.mode, 'ready');
  assert.equal(f.nodes.message.hidden, true, 'six-tab banner after an unlock');
  assert.deepEqual(f.app.tabs.names, ['alpha/lab-term-1', 'alpha/lab-term-2', 'alpha/lab-term-3', 'alpha/lab-term-4',
    'alpha/lab-term-5', 'alpha/lab-term-6']);
  // Case 2: three hub tabs and three offline; three more opened; the page is left and comes back.
  const g = fixture({ saved: ['alpha/lab-term-1', 'alpha/lab-term-2', 'alpha/lab-term-3', 'beta/lab-term-1',
    'beta/lab-term-2', 'beta/lab-term-3'] });
  let down = true; const gShells = g.api.shells;
  g.api.shells = machine => machine === 'beta' && down ? Promise.reject({ code: 'unavailable' }) : gShells(machine);
  await g.app.start();
  assert.deepEqual(g.stored().length, 6);
  for (let i = 4; i <= 6; i++) await g.open(`alpha/lab-term-${i}`);
  assert.deepEqual(g.app.saved.map(keyOf), g.stored(), 'memory and storage agree');
  down = false;
  g.events.pagehide(); await g.events.pageshow({ persisted: true });
  assert.equal(g.nodes.message.hidden, true, 'six-tab banner after a back-forward return');
  assert.equal(g.app.tabs.names.length, 6);
  assert.ok(g.app.tabs.names.every(key => key.startsWith('alpha/')), 'open tabs win');
});

// Review 161 F2: an abandoned pairing request drops only errors that do not lock; lock errors lock, as in the picker.
test('a lock error from an abandoned pairing request still locks the page, as the picker does', async () => {
  for (const [code, mode] of [['unauthorized', 'enroll'], ['key_reset', 'enroll'], ['killed', 'killed']]) {
    const mint = later();
    const f = fixture({ hold: { mint: mint.promise } }); await f.app.start(); await f.app.devices();
    f.api.mintPairing = () => mint.promise.then(() => { throw { code }; });
    const pending = button(f.nodes['panel-body'], 'Show pairing code').click();
    await settle();
    f.app.closePanel();
    mint.resolve(); await pending;
    assert.equal(f.app.mode, mode, code);
    // The same answer to a closed picker does the same.
    const g = fixture(); await g.app.start();
    const machines = later();
    g.api.machines = () => machines.promise.then(() => { throw { code }; });
    const picking = g.app.run(() => g.app.picker());
    await settle();
    g.app.closePanel();
    machines.resolve(); await picking;
    assert.equal(g.app.mode, mode, `picker ${code}`);
  }
  // A first code request needing Touch ID after its panel closed still asks for nothing and stays unlocked (review 136).
  const mint = later();
  const h = fixture({ mintNeedsUnlock: true, hold: { mint: mint.promise } }); await h.app.start(); await h.app.devices();
  const pending = button(h.nodes['panel-body'], 'Show pairing code').click();
  await settle();
  h.app.closePanel();
  mint.resolve(); await pending;
  assert.equal(h.app.mode, 'ready');
  assert.equal(h.calls.filter(c => c[0] === 'unlock').length, 0);
});

// Review 161 F5: an old-session "+ new" finishing must not clear the new session's one-at-a-time guard.
test('an old-session + new finishing leaves the new session\'s pending start guarded', async () => {
  const f = fixture({ saved: ['alpha/lab-term-1'] }); await f.app.start(); await f.app.picker();
  const held = [];
  f.api.createShell = machine => { f.calls.push(['create', machine]); const d = later(); held.push(d); return d.promise; };
  const old = button(f.nodes['panel-body'], '+ new on alpha').click();
  await settle();
  f.connections[0].options.onError({ code: 'stepup_required' });
  await f.app.start(); await f.app.picker();
  const fresh = button(f.nodes['panel-body'], '+ new on alpha').click();
  await settle();
  held[0].resolve({ name: 'lab-term-8' }); await old;
  const other = button(f.nodes['panel-body'], '+ new on beta');
  const taps = [other.click(), other.click()];
  await settle();
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 2, 'a tap started a second shell while one was pending');
  held[1].resolve({ name: 'lab-term-9' }); await fresh; await Promise.all(taps);
  assert.ok(f.stored().includes('alpha/lab-term-9'));
  assert.ok(!f.stored().includes('alpha/lab-term-8'));
});

// DS1: a revoke the gateway made but could not save says so, and the list is refreshed;
// a self-revoke shows it and keeps today's path (forget, then sign in again).
const NOT_SAVED = "Revoked for now, but not saved: a restart could bring this device back. Check the gateway's disk.";
test('a not-saved revoke of another device refreshes the list and banners the message', async () => {
  const f = fixture({ revokeError: 'not_saved' }); await f.app.start();
  let listed = 0; const devices = f.api.devices.bind(f.api); f.api.devices = async () => { listed++; return devices(); };
  await f.app.run(() => f.app.revoke({ id: 'device-b', label: 'Other', self: false }));
  assert.equal(listed, 1, 'the list was refreshed');
  assert.equal(f.nodes.message.textContent, NOT_SAVED);
  assert.equal(f.nodes.message.hidden, false);
  assert.equal(f.nodes['panel-title'].textContent, 'Devices');
});
test('a not-saved self-revoke banners the message, forgets the pairing and goes to sign-in', async () => {
  const f = fixture({ revokeError: 'not_saved', paired: '1' }); await f.app.start();
  await f.app.run(() => f.app.revoke({ id: 'device-a', label: 'Browser', self: true }));
  assert.equal(f.store['terminal-paired'], null);
  assert.equal(f.nodes['signin-title'].textContent, 'Sign in this device');
  assert.equal(f.nodes.message.textContent, NOT_SAVED);
  assert.equal(f.nodes.message.hidden, false);
});
test('a saved revoke shows no message; another revoke error is handled as before', async () => {
  const f = fixture(); await f.app.start();
  await f.app.run(() => f.app.revoke({ id: 'device-b', label: 'Other', self: false }));
  assert.equal(f.nodes.message.hidden, true);
  const g = fixture({ revokeError: 'forbidden' }); await g.app.start();
  let listed = 0; const devices = g.api.devices.bind(g.api); g.api.devices = async () => { listed++; return devices(); };
  await g.app.run(() => g.app.revoke({ id: 'device-b', label: 'Other', self: false }));
  assert.equal(listed, 0, 'a refused revoke does not refresh');
  assert.match(g.nodes.message.textContent, /could not be allowed/);
});
