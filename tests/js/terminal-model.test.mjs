import test from 'node:test';
import assert from 'node:assert/strict';
import { Tabs, scrollDecision, shortTabLabel, defaultFontSize, clampFontSize, tabKey, parseTab, machineColour } from '../../terminal/web/model.mjs';

test('tabs open, switch, detach, reuse and stop at six', () => {
  const tabs = new Tabs();
  for (let i = 1; i <= 6; i++) assert.equal(tabs.open(`alpha/lab-term-${i}`), true);
  assert.equal(tabs.current, 'alpha/lab-term-6');
  assert.equal(tabs.open('alpha/lab-term-7'), false);
  assert.equal(tabs.open('alpha/lab-term-1'), true);
  assert.equal(tabs.current, 'alpha/lab-term-1');
  assert.equal(tabs.names.length, 6);
  tabs.select('alpha/lab-term-3');
  assert.equal(tabs.current, 'alpha/lab-term-3');
  tabs.select('missing');
  assert.equal(tabs.current, 'alpha/lab-term-3');
  tabs.close('alpha/lab-term-3');
  assert.equal(tabs.current, 'alpha/lab-term-4');
  assert.equal(tabs.open('alpha/lab-term-7'), true);
  for (const name of [...tabs.names]) tabs.close(name);
  assert.equal(tabs.current, null);
  assert.equal(tabs.open('not-a-shell'), false);
  assert.equal(tabs.open('lab-term-1'), false);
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

// T4: a tab is one machine's shell; its key is "<machine>/<shell>".
test('tab keys carry the machine and the shell, and only valid ones parse', () => {
  assert.equal(tabKey('alpha', 'lab-term-1'), 'alpha/lab-term-1');
  assert.deepEqual(parseTab('beta-2/lab-term-3'), { machine: 'beta-2', shell: 'lab-term-3' });
  for (const bad of ['lab-term-1', 'alpha/other', 'al pha/lab-term-1', 'a/b/lab-term-1', `${'a'.repeat(25)}/lab-term-1`, '/lab-term-1'])
    assert.equal(parseTab(bad), null, bad);
  const tabs = new Tabs();
  assert.equal(tabs.open('alpha/lab-term-1'), true);
  assert.equal(tabs.open('beta/lab-term-1'), true);
  assert.equal(tabs.open('lab-term-2'), false);
  assert.deepEqual(tabs.names, ['alpha/lab-term-1', 'beta/lab-term-1']);
});

test('each machine keeps one of six colours', () => {
  assert.equal(machineColour('alpha'), machineColour('alpha'));
  for (const name of ['alpha', 'beta', 'gamma', 'delta']) assert.ok(machineColour(name) >= 0 && machineColour(name) < 6);
});

// H5 hardening. Reviews 129 F5 and 153 F4: the colour is a fixed function of the name.
test('a machine colour is the sum of its character codes modulo six', () => {
  assert.equal(machineColour('alpha'), 2);
  assert.equal(machineColour('beta'), 4);
  assert.equal(machineColour('gamma'), 5);
  assert.equal(machineColour('a'), 1);
  assert.equal(machineColour(''), 0);
  assert.deepEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(machineColour), [1, 2, 3, 4, 5, 0, 1]);
});

// Review 143 F3: a blank stored size means the default, not the smallest size.
test('a blank or whitespace text size means the default', () => {
  for (const blank of ['', ' ', '   ', '\t', '\n']) assert.equal(clampFontSize(blank), null, JSON.stringify(blank));
  assert.equal(clampFontSize(' 13 '), 13);
  assert.equal(clampFontSize(null), null);
  assert.equal(clampFontSize(8), 8);
  assert.equal(clampFontSize(22), 22);
  assert.equal(clampFontSize(12.4), 12);
});
