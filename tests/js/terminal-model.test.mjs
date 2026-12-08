import test from 'node:test';
import assert from 'node:assert/strict';
import { Tabs, scrollDecision, shortTabLabel, defaultFontSize, clampFontSize } from '../../terminal/web/model.mjs';

test('tabs open, switch, detach, reuse and stop at six', () => {
  const tabs = new Tabs();
  for (let i = 1; i <= 6; i++) assert.equal(tabs.open(`lab-term-${i}`), true);
  assert.equal(tabs.current, 'lab-term-6');
  assert.equal(tabs.open('lab-term-7'), false);
  assert.equal(tabs.open('lab-term-1'), true);
  assert.equal(tabs.current, 'lab-term-1');
  assert.equal(tabs.names.length, 6);
  tabs.select('lab-term-3');
  assert.equal(tabs.current, 'lab-term-3');
  tabs.select('missing');
  assert.equal(tabs.current, 'lab-term-3');
  tabs.close('lab-term-3');
  assert.equal(tabs.current, 'lab-term-4');
  assert.equal(tabs.open('lab-term-7'), true);
  for (const name of [...tabs.names]) tabs.close(name);
  assert.equal(tabs.current, null);
  assert.equal(tabs.open('not-a-shell'), false);
});

test('tabs fold only below 600 CSS pixels', () => {
  const tabs = new Tabs();
  assert.equal(tabs.folded(599), true);
  assert.equal(tabs.folded(600), false);
});

test('output follows the bottom, preserves scrollback and exposes latest until returning', () => {
  assert.deepEqual(scrollDecision(true, 'output'), { scroll: true, latest: false });
  assert.deepEqual(scrollDecision(false, 'output'), { scroll: false, latest: true });
  assert.deepEqual(scrollDecision(false, 'input'), { scroll: true, latest: false });
  assert.deepEqual(scrollDecision(false, 'latest'), { scroll: true, latest: false });
  assert.deepEqual(scrollDecision(false, 'scroll'), { scroll: false, latest: true });
  assert.deepEqual(scrollDecision(true, 'scroll'), { scroll: false, latest: false });
});

// Lead visual check: with six tabs on a narrow screen, "alpha · lab-term-N"
// shortened to "alp…" on every tab. The short label keeps the part that differs.
test('tab labels keep the shell number visible', () => {
  assert.equal(shortTabLabel('alpha', 'lab-term-6'), 'alpha 6');
  assert.equal(shortTabLabel('alpha', 'lab-term-build'), 'alpha build');
  assert.equal(shortTabLabel('beta', 'lab-term-12'), 'beta 12');
});

test('text size defaults by screen width and stays within bounds', () => {
  assert.equal(defaultFontSize(382), 11);
  assert.equal(defaultFontSize(703), 12);
  assert.equal(defaultFontSize(1440), 14);
  assert.equal(clampFontSize(5), 8);
  assert.equal(clampFontSize(40), 22);
  assert.equal(clampFontSize('12'), 12);
  assert.equal(clampFontSize('x'), null);
});
