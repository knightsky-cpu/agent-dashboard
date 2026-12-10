import test from 'node:test';
import assert from 'node:assert/strict';
import { OPTIONS, TerminalPane, viewportBox, readTabs, saveTabs } from '../../terminal/web/terminal.mjs';

export function paneFixture({ glFails = false, fontSize, hardwareKeys } = {}) {
  const events = {}, sent = [], sizes = [], latest = [], disposals = [];
  const term = {
    buffer: { active: { viewportY: 0, baseY: 0 } }, rows: 24, cols: 80,
    modes: { applicationCursorKeysMode: false },
    loadAddon(addon) { if (addon.isGL && glFails) throw new Error('no renderer'); },
    open(host) { this.host = host; },
    onData(fn) { events.data = fn; }, onBinary(fn) { events.binary = fn; }, onScroll(fn) { events.scroll = fn; },
    onKey(fn) { events.onKey = fn; }, element: { addEventListener() {} },
    write(data, done) { this.written = data; this.buffer.active.baseY++; done(); },
    scrollToBottom() { this.buffer.active.viewportY = this.buffer.active.baseY; this.scrolled = (this.scrolled ?? 0) + 1; },
    focus() { this.focused = true; }, dispose() { disposals.push('terminal'); },
    attachCustomKeyEventHandler(fn) { events.customKey = fn; }, input(data) { events.data(data); },
    scrollPages(n) { (this.paged ??= []).push(n); },
  };
  let options, glArgs, fitted = 0, observer, resize;
  class Terminal { constructor(value) { options = value; return term; } }
  class Fit { fit() { fitted++; } }
  class GL {
    isGL = true;
    constructor(...args) { glArgs = args; }
    onContextLoss(fn) { events.contextLoss = fn; }
    dispose() { disposals.push('webgl'); }
  }
  class Observer {
    constructor(fn) { observer = fn; }
    observe(host) { events.observed = host; }
    disconnect() { disposals.push('observer'); }
  }
  const viewport = {
    addEventListener(type, fn) { resize = fn; },
    removeEventListener(type, fn) { assert.equal(fn, resize); disposals.push('viewport'); },
  };
  const host = { hidden: false };
  const pane = new TerminalPane({ host, Terminal, FitAddon: Fit, WebglAddon: GL, ResizeObserver: Observer, ...(fontSize ? { fontSize } : {}), ...(hardwareKeys === undefined ? {} : { hardwareKeys }),
    viewport, connection: { send: v => sent.push(v), resize: (...v) => sizes.push(v), stop: () => disposals.push('socket') },
    onLatest: v => latest.push(v) });
  return { pane, term, events, sent, sizes, latest, disposals, host,
    options: () => options, glArgs: () => glArgs, fitted: () => fitted,
    observer: () => observer(), resize: () => resize() };
}

test('terminal has every Continuity setting and colour, WebGL takes no arguments and falls back silently', () => {
  const f = paneFixture();
  assert.deepEqual(f.options(), {
    cursorBlink: true, customGlyphs: true,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: 14, fontWeight: 'normal', fontWeightBold: 'bold', lineHeight: 1, letterSpacing: 0,
    drawBoldTextInBrightColors: true, scrollOnUserInput: true, convertEol: false,
    theme: { background: '#101713', foreground: '#edf4eb', cursor: '#edf4eb', cursorAccent: '#101713',
      selectionBackground: '#3b5949', selectionInactiveBackground: '#293d32', black: '#17191c', red: '#ff5f57',
      green: '#5af78e', yellow: '#f3f99d', blue: '#57c7ff', magenta: '#ff6ac1', cyan: '#9aedfe', white: '#f1f1f0',
      brightBlack: '#686868', brightRed: '#ff5f57', brightGreen: '#5af78e', brightYellow: '#f3f99d',
      brightBlue: '#57c7ff', brightMagenta: '#ff6ac1', brightCyan: '#9aedfe', brightWhite: '#ffffff' },
  });
  assert.deepEqual(f.glArgs(), []);
  f.events.contextLoss();
  assert.deepEqual(f.disposals, ['webgl']);
  assert.doesNotThrow(() => paneFixture({ glFails: true }));
  assert.equal(OPTIONS.theme.background, '#101713');
});

test('visible pane fits initially, on observer, viewport and activation then sends PTY size; dispose cleans up', () => {
  const f = paneFixture();
  assert.equal(f.fitted(), 1);
  assert.deepEqual(f.sizes, [[24, 80]]);
  assert.equal(f.events.observed, f.host);
  f.observer(); f.resize();
  assert.equal(f.fitted(), 3);
  f.pane.setActive(false); f.observer();
  assert.equal(f.fitted(), 3);
  f.pane.setActive(true);
  assert.equal(f.fitted(), 4);
  assert.equal(f.term.focused, true);
  f.pane.dispose();
  assert.deepEqual(new Set(f.disposals), new Set(['socket', 'observer', 'viewport', 'webgl', 'terminal']));
});

test('output follows newest line, keeps scrollback, latest resets and typing/keybar consume sticky modifiers', () => {
  const f = paneFixture();
  const bytes = new Uint8Array([1, 2]);
  f.pane.output(bytes);
  assert.equal(f.term.written, bytes);
  assert.equal(f.term.scrolled, 1);
  assert.equal(f.latest.at(-1), false);
  f.term.buffer.active.viewportY = 0;
  f.events.scroll(); f.pane.output(bytes);
  assert.equal(f.term.scrolled, 1);
  assert.equal(f.latest.at(-1), true);
  f.pane.latest();
  assert.equal(f.term.scrolled, 2);
  assert.equal(f.latest.at(-1), false);
  f.pane.key('ctrl'); f.events.data('c');
  assert.equal(f.sent.at(-1), '\x03');
  f.events.data('c'); assert.equal(f.sent.at(-1), 'c');
  f.pane.key('alt'); f.pane.key('up'); assert.equal(f.sent.at(-1), '\x1b\x1b[A');
  f.term.modes.applicationCursorKeysMode = true;
  f.pane.key('down'); assert.equal(f.sent.at(-1), '\x1bOB');
  f.events.data('up'); assert.equal(f.sent.at(-1), 'up');
  f.events.binary('\xff'); assert.deepEqual(f.sent.at(-1), new Uint8Array([255]));
  f.term.buffer.active.viewportY = 0;
  f.events.data('x');
  assert.equal(f.term.buffer.active.viewportY, f.term.buffer.active.baseY);
});

// FT2 (deliberate change): saved tabs are { machine, id, name } entries; names with no id are dropped.
test('viewport uses visual height and offsets for keyboard; storage contains validated shell entries only', () => {
  assert.deepEqual(viewportBox({ height: 310, offsetTop: 17, offsetLeft: 0, width: 382 }, 562),
    { height: 310, top: 17, left: 0, width: 382 });
  assert.deepEqual(viewportBox(null, 562), { height: 562, top: 0, left: 0, width: null });
  let saved;
  const storage = { getItem: () => saved, setItem: (key, value) => { assert.equal(key, 'terminal-tabs'); saved = value; } };
  const one = { machine: 'alpha', id: 'fake-shell-id-0001', name: 'lab-term-1' };
  const two = { machine: 'alpha', id: 'fake-shell-id-0002', name: 'lab-term-2' };
  saveTabs(storage, [one, 'lab-term-1', 'invalid', two]);
  assert.deepEqual(JSON.parse(saved), [one, two]);
  assert.deepEqual(readTabs(storage), [one, two]);
  saved = '{'; assert.deepEqual(readTabs(storage), []);
  saved = 'null'; assert.deepEqual(readTabs(storage), []);
  saved = JSON.stringify([one, one, 'bad']); assert.deepEqual(readTabs(storage), [one]);
  const unavailable = { getItem() { throw new Error(); }, setItem() { throw new Error(); } };
  assert.deepEqual(readTabs(unavailable), []);
  assert.doesNotThrow(() => saveTabs(unavailable, []));
});

test('scrolling up while output is pending prevents its completion from pulling the view down', () => {
  const f = paneFixture();
  f.term.buffer.active.baseY = f.term.buffer.active.viewportY = 10;
  let finish;
  f.term.write = (data, done) => { finish = done; };
  f.pane.output(new Uint8Array([1]));
  f.term.buffer.active.viewportY = 4;
  f.events.scroll();
  finish();
  assert.equal(f.term.buffer.active.viewportY, 4);
  assert.equal(f.latest.at(-1), true);
});

// Owner, 2026-12-08: the text was too large for normal output on the phone.
test('the pane starts at the chosen text size and changes it in place, then refits', () => {
  const f = paneFixture({ fontSize: 11 });
  assert.equal(f.options().fontSize, 11);
  f.term.options = { fontSize: 11 };
  const before = f.fitted();
  f.pane.setFontSize(13);
  assert.equal(f.term.options.fontSize, 13);
  assert.ok(f.fitted() > before);
});

test('on a touch device a hardware Ctrl-C reaches the shell and stops the letter', () => {
  const f = paneFixture({ hardwareKeys: true });
  assert.equal(typeof f.events.customKey, 'function');
  let prevented = 0;
  const event = { type: 'keydown', key: 'c', keyCode: 229, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false, isComposing: false, preventDefault() { prevented++; } };
  assert.equal(f.events.customKey(event), false);
  assert.equal(prevented, 1);
  assert.deepEqual(f.sent, ['\x03']);
  f.term.modes.applicationCursorKeysMode = true;
  f.events.customKey({ ...event, key: 'ArrowUp', ctrlKey: false });
  assert.deepEqual(f.sent, ['\x03', '\x1bOA']);
  assert.equal(f.events.customKey({ ...event, key: 'a', ctrlKey: false }), true, 'plain typing goes to xterm');
  assert.equal(f.sent.length, 2);
});
test('on a desktop xterm keeps its own key handling', () => {
  const f = paneFixture({ hardwareKeys: false });
  assert.equal(f.events.customKey, undefined);
});

// H5 hardening. Review 157 K2: on an iPhone or iPad keyboard, Shift+Page Up and
// Shift+Page Down scroll the scrollback; they never reach the shell.
test('a hardware Shift+Page Up or Page Down scrolls the scrollback instead of reaching the shell', () => {
  const f = paneFixture({ hardwareKeys: true });
  let prevented = 0;
  const event = { type: 'keydown', key: 'PageUp', keyCode: 229, ctrlKey: false, altKey: false, shiftKey: true, metaKey: false,
    isComposing: false, preventDefault() { prevented++; } };
  assert.equal(f.events.customKey(event), false);
  assert.equal(f.events.customKey({ ...event, key: 'PageDown' }), false);
  assert.deepEqual(f.term.paged, [-1, 1]);
  assert.equal(prevented, 2);
  assert.deepEqual(f.sent, []);
  // Without Shift, Page Up still goes to the shell.
  f.events.customKey({ ...event, shiftKey: false });
  assert.deepEqual(f.sent, ['\x1b[5~']);
  assert.deepEqual(f.term.paged, [-1, 1]);
});

// Review 129 F5: a key-bar press jumps to the bottom from scrolled-up scrollback.
test('a key-bar press from scrolled-up scrollback jumps to the newest line', () => {
  const f = paneFixture();
  f.term.buffer.active.baseY = 40; f.term.buffer.active.viewportY = 3;
  f.pane.key('esc');
  assert.equal(f.term.buffer.active.viewportY, 40);
  assert.equal(f.latest.at(-1), false);
  assert.deepEqual(f.sent, ['\x1b']);
  f.term.buffer.active.viewportY = 3;
  f.pane.key('ctrl');
  assert.equal(f.term.buffer.active.viewportY, 40, 'a modifier press also jumps');
});

// Review 129 F5: output that completes after the pane is disposed touches nothing.
test('output that finishes after dispose neither scrolls nor reports the latest button', () => {
  const f = paneFixture();
  let finish;
  f.term.write = (data, done) => { finish = done; };
  f.pane.output(new Uint8Array([1]));
  const scrolled = f.term.scrolled, latest = f.latest.length;
  f.pane.dispose();
  finish();
  assert.equal(f.term.scrolled, scrolled);
  assert.equal(f.latest.length, latest);
});

// Reviews 146 F3 and 153 F4: saved tabs are validated, deduplicated and capped at six.
// FT2 (deliberate change): each is { machine, id, name }; machine/shell keys and plain old names
// (which named no shell id) are dropped like anything else that does not fit.
test('saved tabs keep machine, id and name entries, and drop anything else', () => {
  let saved;
  const storage = { getItem: () => saved, setItem: (key, value) => { assert.equal(key, 'terminal-tabs'); saved = value; } };
  const entry = (machine, name, n = 1) => ({ machine, id: `fake-shell-id-${String(n).padStart(4, '0')}`, name });
  saveTabs(storage, [entry('alpha', 'lab-term-1'), entry('beta-2', 'lab-term-3', 2), 'alpha/lab-term-1', 'lab-term-4',
    entry('al pha', 'lab-term-1', 3), entry('alpha', 'other', 4), entry('alpha', 'lab-term-1'), entry('a/b', 'lab-term-1', 5),
    { ...entry('alpha', 'lab-term-5', 6), extra: true }, 7, null]);
  assert.deepEqual(JSON.parse(saved), [entry('alpha', 'lab-term-1'), entry('beta-2', 'lab-term-3', 2), entry('alpha', 'lab-term-5', 6)],
    'one entry per shell id; extra fields are not kept');
  const seven = ['gamma', 'alpha', 'alpha', 'beta', 'beta', 'alpha', 'delta'].map((machine, i) => entry(machine, `lab-term-${i + 1}`, i + 1));
  saved = JSON.stringify([...seven, 'gamma/lab-term-1', 'lab-term-9']);
  assert.deepEqual(readTabs(storage), seven.slice(0, 6));
});
