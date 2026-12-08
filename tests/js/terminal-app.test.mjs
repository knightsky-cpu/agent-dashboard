import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TerminalApp } from '../../terminal/web/app.mjs';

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
function fixture({ error, fresh = true, saved = [], answer = true, mintNeedsUnlock = false, hold = {}, inApp = false, unlockError = null,
  paired = null, font = null, signInError = null } = {}) {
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
    setInterval: fn => { timers.set(++timerId, fn); return timerId; }, clearInterval: id => { timers.delete(id); } };
  const timers = new Map(); let timerId = 0; const clock = { now: 1000000 };
  const store = { 'terminal-tabs': JSON.stringify(saved), 'terminal-paired': paired, 'terminal-font': font };
  const storage = { getItem: key => store[key] ?? null, setItem: (key, value) => { store[key] = String(value); },
    removeItem: key => { store[key] = null; } };
  const shellList = Array.from({ length: 7 }, (_, i) => ({ name: `lab-term-${i + 1}`, attached: false }));
  const api = {
    platform: 'Browser', inApp,
    async me() { calls.push(['me']); if (error) throw { code: error }; return { device: { id: 'device-a' }, stepUpFresh: fresh, machine: 'alpha' }; },
    async shells(machine) { calls.push(['shells', machine]); if (machine === 'gamma') throw { code: 'unavailable' };
      return { machine: machine ?? 'alpha', max: 8, shells: shellList }; },
    async machines() { return { machines: [{ name: 'alpha', online: true, local: true }, { name: 'beta', online: true, local: false },
      { name: 'gamma', online: false, local: false }] }; },
    async createShell() { calls.push(['create']); return { name: 'lab-term-8' }; },
    async endShell(name) { calls.push(['end', name]); },
    async enroll(code, label) { calls.push(['enroll', code, label]); error = null; fresh = false; },
    async unlock() { calls.push(['unlock']); if (hold.unlock) await hold.unlock; if (unlockError) throw { code: unlockError }; fresh = true; },
    async devices() { return { devices: [{ id: 'device-a', label: 'Browser', self: true, passkeys: 1 },
      { id: 'device-b', label: '<fake label>', self: false, passkeys: 1 }] }; },
    async revoke(target) { calls.push(['revoke', target]); },
    async pair(code, label) { calls.push(['pair', code, label]); error = null; fresh = false; },
    async signIn() { calls.push(['signIn']); if (signInError) throw { code: signInError }; error = null; fresh = true; },
    async mintPairing() {
      calls.push(['mint']);
      if (hold.mint && calls.filter(c => c[0] === 'mint').length === 1) await hold.mint;
      if (mintNeedsUnlock && !calls.some(c => c[0] === 'unlock')) throw { code: 'stepup_required' };
      return { code: '123456', expiresAt: clock.now + 120000 };
    },
  };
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
  return { app, nodes, api, calls, paneOptions, connections, confirms, events, viewportEvents, rules, timers, clock,
    store, stored: () => JSON.parse(store['terminal-tabs']), tick() { for (const fn of [...timers.values()]) fn(); } };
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
  for (let i = 2; i <= 6; i++) await f.app.open(`lab-term-${i}`);
  await f.app.open('lab-term-7');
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
  const f = fixture(); await f.app.start(); await f.app.open('lab-term-1');
  assert.equal(f.nodes['key-cells'].children.length, 8);
  await button(f.nodes['key-cells'], 'ctrl').click();
  assert.deepEqual(f.calls.at(-1), ['key', 'ctrl']);
  f.nodes['symbol-toggle'].click();
  assert.deepEqual(f.nodes['key-cells'].children.map(c => c.textContent), ['|', '~', '/', '-', '_', '\\', '`', '$']);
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
    const f = fixture(); await f.app.start(); await f.app.open('lab-term-1');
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

test('a refused sign-in forgets the pairing and asks for a code', async () => {
  const f = fixture({ error: 'unauthorized', paired: '1', signInError: 'forbidden' }); await f.app.start();
  await f.nodes['signin-form'].onsubmit({ preventDefault() {} });
  assert.equal(f.store['terminal-paired'], null);
  assert.equal(f.nodes['signin-title'].textContent, 'Sign in this device');
  assert.match(f.nodes.message.textContent, /not paired/);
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
  await f.app.open('beta/lab-term-1');
  const conn = f.connections.at(-1);
  assert.equal(conn.options.shell, 'lab-term-1');
  assert.equal(conn.options.machine, 'beta');
  const tab = descendants(f.nodes.tabs).find(c => c.textContent === 'beta 1');
  assert.ok(tab, 'tab labelled beta 1');
  assert.deepEqual(f.stored(), ['beta/lab-term-1']);
});

test('the hub\'s own shells connect without naming a machine', async () => {
  const f = fixture(); await f.app.start();
  await f.app.open('alpha/lab-term-2');
  assert.equal(f.connections.at(-1).options.machine, undefined);
});

test('tabs saved before machines existed reopen as the hub\'s shells', async () => {
  const f = fixture({ saved: ['lab-term-1'] }); await f.app.start();
  assert.deepEqual(f.stored(), ['alpha/lab-term-1']);
  assert.equal(f.paneOptions.length, 1);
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
  const g = fixture(); await g.app.start(); await g.app.open('lab-term-1');
  g.connections[0].options.onError({ code: 'stepup_required' });
  await g.app.picker();
  assert.equal(g.nodes.panel.hidden, true, 'picker opened while locked');
});

// Review 153 F2: a late answer from before a lock cannot lock the new session or banner a newer picker.
test('late answers from before a lock and unlock are ignored', async () => {
  const f = fixture(); await f.app.start(); await f.app.open('lab-term-1');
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
  const f = fixture(); await f.app.start(); await f.app.open('lab-term-1');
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
  const f = fixture(); await f.app.start(); await f.app.open('lab-term-1');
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
