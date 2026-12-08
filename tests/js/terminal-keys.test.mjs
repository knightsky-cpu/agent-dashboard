import test from 'node:test';
import assert from 'node:assert/strict';
import { KeyMap, SYMBOLS } from '../../terminal/web/keys.mjs';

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
  assert.deepEqual(SYMBOLS, ['|', '~', '/', '-', '_', '\\', '`', '$']);
  for (const symbol of SYMBOLS) assert.equal(keys.encode(symbol), symbol);
});
