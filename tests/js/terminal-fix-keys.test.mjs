import test from 'node:test';
import assert from 'node:assert/strict';
import { KeyMap } from '../../terminal/web/keys.mjs';
import { TerminalPane } from '../../terminal/web/terminal.mjs';

// A pane over a fake xterm whose focus() sends a focus-in report when the
// program turned focus reporting on (mode 1004), as the real xterm does.
function pane({ focusReports = true } = {}) {
  const events = {}, sent = [];
  const term = {
    buffer: { active: { viewportY: 0, baseY: 0 } }, rows: 24, cols: 80,
    modes: { applicationCursorKeysMode: false },
    loadAddon() {}, open() {},
    onData(fn) { events.data = fn; }, onBinary(fn) { events.binary = fn; }, onScroll(fn) { events.scroll = fn; },
    onKey() {}, element: { addEventListener() {} },
    write(data, done) { done(); },
    scrollToBottom() { this.buffer.active.viewportY = this.buffer.active.baseY; this.scrolled = (this.scrolled ?? 0) + 1; },
    focus() { if (focusReports && !this.hasFocus) { this.hasFocus = true; events.data('\x1b[I'); } },
    blur() { if (focusReports && this.hasFocus) { this.hasFocus = false; events.data('\x1b[O'); } },
    dispose() {}, attachCustomKeyEventHandler() {}, input(data) { events.data(data); }, scrollPages() {},
  };
  class Terminal { constructor() { return term; } }
  class Fit { fit() {} }
  class GL { onContextLoss() {} dispose() {} }
  class Observer { observe() {} disconnect() {} }
  const p = new TerminalPane({ host: { hidden: false }, Terminal, FitAddon: Fit, WebglAddon: GL, ResizeObserver: Observer,
    viewport: null, hardwareKeys: false, connection: { send: v => { sent.push(v); return true; }, resize() {}, stop() {} } });
  return { pane: p, term, events, sent };
}

// terminal-web-4: Ctrl from the key bar reaches the symbols xterm maps, not only letters.
test('ctrl from the key bar sends the control character for backslash, underscore and the other mapped symbols', () => {
  const keys = new KeyMap();
  const cases = { '\\': '\x1c', '_': '\x1f', ' ': '\x00', '[': '\x1b', ']': '\x1d', '^': '\x1e', '@': '\x00', '?': '\x7f', '/': '\x1f' };
  for (const [symbol, control] of Object.entries(cases)) {
    keys.toggle('ctrl');
    assert.equal(keys.encode(symbol), control, JSON.stringify(symbol));
    assert.equal(keys.ctrl, false, 'used up');
  }
  keys.toggle('ctrl'); keys.toggle('alt');
  assert.equal(keys.encode('\\'), '\x1b\x1c', 'ctrl and alt together');
  // A symbol with no control form still goes out plain and uses the modifier up.
  keys.toggle('ctrl');
  assert.equal(keys.encode('|'), '|');
  assert.equal(keys.ctrl, false);
  // Text that only shares a name with an object property is sent as typed.
  for (const text of ['__proto__', 'constructor', 'toString']) {
    keys.toggle('ctrl');
    assert.equal(keys.input(text), text);
  }
});

// terminal-web-3: xterm's own replies (focus, mouse, status reports) never use up a sticky modifier.
test('a focus report from tapping ctrl leaves ctrl pending, so the next letter goes out as a control character', () => {
  const f = pane();
  f.pane.key('ctrl');
  assert.deepEqual(f.sent, ['\x1b[I'], 'the focus report goes out unchanged');
  f.events.data('c');
  assert.deepEqual(f.sent, ['\x1b[I', '\x03']);
  assert.equal(f.pane.keys.ctrl, false);
});

test('alt never prefixes a focus or mouse report, and stays pending for the next key', () => {
  const f = pane();
  f.pane.key('alt');
  assert.deepEqual(f.sent, ['\x1b[I'], 'no ESC prefix on the focus report');
  f.events.data('\x1b[<0;10;5M'); f.events.data('\x1b[<0;10;5m');
  assert.deepEqual(f.sent.slice(1), ['\x1b[<0;10;5M', '\x1b[<0;10;5m'], 'mouse reports go out unchanged');
  f.events.data('\x9bI'); // an 8-bit CSI report
  assert.equal(f.sent.at(-1), '\x9bI');
  assert.equal(f.pane.keys.alt, true);
  f.events.data('b');
  assert.equal(f.sent.at(-1), '\x1bb');
  assert.equal(f.pane.keys.alt, false);
});

test('xterm\'s automatic replies do not jump the view to the newest line; typing still does', () => {
  const f = pane({ focusReports: false });
  f.term.buffer.active.baseY = 10; f.term.buffer.active.viewportY = 2;
  for (const reply of ['\x1b[I', '\x1b[O', '\x1b[<0;1;1M', '\x1b[12;40R', '\x1b[?1;2c']) f.events.data(reply);
  assert.equal(f.term.buffer.active.viewportY, 2, 'still scrolled up');
  assert.equal(f.sent.length, 5);
  f.events.data('x');
  assert.equal(f.term.buffer.active.viewportY, 10);
});
