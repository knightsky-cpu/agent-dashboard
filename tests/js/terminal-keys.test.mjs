import test from 'node:test';
import assert from 'node:assert/strict';
import { KeyMap, SYMBOLS, hardwareKey, touchKeyboard, scrollKey } from '../../terminal/web/keys.mjs';

test('ctrl and alt latch for one key, including terminal input', () => {
  const keys = new KeyMap();
  keys.toggle('ctrl');
  assert.equal(keys.encode('c'), '\x03');
  assert.equal(keys.ctrl, false);
  assert.equal(keys.encode('c'), 'c');
  keys.toggle('ctrl'); keys.toggle('alt');
  assert.equal(keys.encode('D'), '\x1b\x04');
  assert.equal(keys.alt, false);
  keys.toggle('alt');
  assert.equal(keys.encode('x'), '\x1bx');
  keys.toggle('ctrl'); keys.toggle('ctrl');
  assert.equal(keys.encode('a'), 'a');
});

test('key bar sends escape, tab, all arrows in both modes and all eight symbols', () => {
  const keys = new KeyMap();
  assert.equal(keys.encode('esc'), '\x1b');
  assert.equal(keys.encode('tab'), '\t');
  for (const [key, code] of Object.entries({ up: 'A', down: 'B', right: 'C', left: 'D' })) {
    assert.equal(keys.encode(key), `\x1b[${code}`);
    assert.equal(keys.encode(key, true), `\x1bO${code}`);
  }
  assert.deepEqual(SYMBOLS, ['|', '~', '/', '-', '_', '`', '\\', '$']);
  for (const symbol of SYMBOLS) assert.equal(keys.encode(symbol), symbol);
});

// Owner report: Ctrl-C from a Bluetooth keyboard on the iPhone does nothing. iOS WebKit
// gives hardware keydowns a keyCode of 229 or 0 in xterm's text field, so xterm's
// keyCode-based mapping drops them; the page maps them by the named key instead.
const key = (k, mods = {}) => ({ type: 'keydown', key: k, keyCode: 229, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, isComposing: false, ...mods });
test('hardware keys map by their name, whatever the keyCode', () => {
  assert.equal(hardwareKey(key('c', { ctrlKey: true })), '\x03');
  assert.equal(hardwareKey(key('C', { ctrlKey: true, shiftKey: true })), '\x03');
  assert.equal(hardwareKey(key('d', { ctrlKey: true })), '\x04');
  assert.equal(hardwareKey(key('z', { ctrlKey: true })), '\x1a');
  assert.equal(hardwareKey(key('[', { ctrlKey: true })), '\x1b');
  assert.equal(hardwareKey(key(' ', { ctrlKey: true })), '\x00');
  assert.equal(hardwareKey(key('\\', { ctrlKey: true })), '\x1c');
  assert.equal(hardwareKey(key('Escape')), '\x1b');
  assert.equal(hardwareKey(key('Tab')), '\t');
  assert.equal(hardwareKey(key('Tab', { shiftKey: true })), '\x1b[Z');
  assert.equal(hardwareKey(key('Enter')), '\r');
  assert.equal(hardwareKey(key('Backspace')), '\x7f');
  assert.equal(hardwareKey(key('Delete')), '\x1b[3~');
  assert.equal(hardwareKey(key('ArrowUp')), '\x1b[A');
  assert.equal(hardwareKey(key('ArrowLeft')), '\x1b[D');
  assert.equal(hardwareKey(key('ArrowUp'), true), '\x1bOA');
  assert.equal(hardwareKey(key('ArrowRight', { ctrlKey: true })), '\x1b[1;5C');
  assert.equal(hardwareKey(key('ArrowDown', { shiftKey: true })), '\x1b[1;2B');
  assert.equal(hardwareKey(key('Home')), '\x1b[H');
  assert.equal(hardwareKey(key('End'), true), '\x1bOF');
  assert.equal(hardwareKey(key('PageUp')), '\x1b[5~');
  assert.equal(hardwareKey(key('PageDown')), '\x1b[6~');
});
test('hardware keys leave typing, command shortcuts, option characters and composition alone', () => {
  for (const event of [key('c'), key('C', { shiftKey: true }), key('c', { metaKey: true }), key('v', { metaKey: true }),
    key('ç', { altKey: true }), key('c', { ctrlKey: true, isComposing: true }), key('Shift', { shiftKey: true }),
    key('Control', { ctrlKey: true }), key('1', { ctrlKey: true }), { ...key('c', { ctrlKey: true }), type: 'keyup' }]) {
    assert.equal(hardwareKey(event), null, JSON.stringify(event));
  }
});
test('only iPhone and iPad take the hardware key path', () => {
  assert.equal(touchKeyboard({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_1 like Mac OS X)', platform: 'iPhone', maxTouchPoints: 5 }), true);
  assert.equal(touchKeyboard({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 }), true);
  assert.equal(touchKeyboard({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 }), false);
  assert.equal(touchKeyboard({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64', maxTouchPoints: 0 }), false);
  assert.equal(touchKeyboard(undefined), false);
});

// H5 hardening. Review 157 K3: hardware keys send the usual xterm sequences.
test('hardware Option, Ctrl and Alt combinations send the usual xterm sequences', () => {
  const table = [
    [key('Backspace', { altKey: true }), '\x1b\x7f'],
    [key('Backspace', { ctrlKey: true }), '\x08'],
    [key('Enter', { altKey: true }), '\x1b\r'],
    [key('Escape', { altKey: true }), '\x1b\x1b'],
    [key('/', { ctrlKey: true }), '\x1f'],
    [key('2', { ctrlKey: true }), '\x00'],
    [key('3', { ctrlKey: true }), '\x1b'],
    [key('4', { ctrlKey: true }), '\x1c'],
    [key('5', { ctrlKey: true }), '\x1d'],
    [key('6', { ctrlKey: true }), '\x1e'],
    [key('7', { ctrlKey: true }), '\x1f'],
    [key('8', { ctrlKey: true }), '\x7f'],
  ];
  for (const [event, sequence] of table) assert.equal(hardwareKey(event), sequence, JSON.stringify(event));
  // Unlisted digits and Option characters stay with xterm.
  for (const event of [key('1', { ctrlKey: true }), key('9', { ctrlKey: true }), key('0', { ctrlKey: true }),
    key('a', { altKey: true }), key('2', { altKey: true }), key('Backspace', { altKey: true, isComposing: true })])
    assert.equal(hardwareKey(event), null, JSON.stringify(event));
});

// Review 157 K2: Shift+Page Up and Shift+Page Down scroll the scrollback; plain ones go to the shell.
test('only Shift+Page Up and Shift+Page Down are scrollback keys', () => {
  assert.equal(scrollKey(key('PageUp', { shiftKey: true })), -1);
  assert.equal(scrollKey(key('PageDown', { shiftKey: true })), 1);
  for (const event of [key('PageUp'), key('PageDown'), key('PageUp', { shiftKey: true, ctrlKey: true }),
    key('PageDown', { shiftKey: true, altKey: true }), key('PageUp', { shiftKey: true, metaKey: true }),
    key('PageUp', { shiftKey: true, isComposing: true }), key('PageDown', { shiftKey: true, isComposing: true }),
    { ...key('PageUp', { shiftKey: true }), type: 'keyup' }, key('ArrowUp', { shiftKey: true }), null])
    assert.equal(scrollKey(event), null, JSON.stringify(event));
});

// Review 161 F3: Ctrl+Alt with Backspace, Enter or Escape stays with xterm.
test('Ctrl+Alt with Backspace, Enter or Escape is left to xterm', () => {
  for (const name of ['Backspace', 'Enter', 'Escape'])
    assert.equal(hardwareKey(key(name, { ctrlKey: true, altKey: true })), null, name);
});
