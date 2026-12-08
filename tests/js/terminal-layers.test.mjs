import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = name => readFileSync(new URL(`../../terminal/web/${name}`, import.meta.url), 'utf8');

// The lead's visual check found xterm's link layer over the "latest" button, so
// a tap on it reached the terminal. The button must sit above every xterm layer.
test('the latest button sits above every xterm layer', () => {
  const xtermMax = Math.max(...[...css('vendor/xterm/xterm.css').matchAll(/z-index:\s*(\d+)/g)].map(m => Number(m[1])));
  const rule = css('app.css').match(/#latest\s*\{([^}]*)\}/);
  assert.ok(rule, '#latest rule exists');
  const z = rule[1].match(/z-index:\s*(\d+)/);
  assert.ok(z && Number(z[1]) > xtermMax, `#latest z-index must exceed ${xtermMax}`);
});

// Review 129 F2: xterm's scrollbar (z-index 11) painted over the shell picker
// and devices panel. The terminal frame keeps xterm's layers to itself.
test('xterm layers stay inside the terminal frame', () => {
  const rule = css('app.css').match(/\.terminal-frame\s*\{([^}]*)\}/);
  assert.ok(rule, '.terminal-frame rule exists');
  assert.match(rule[1], /isolation:\s*isolate/);
});

// Owner's first session: the space below the last whole row showed as a black
// strip, from xterm.css's black viewport. It must match the terminal background.
test('the space below the last terminal row matches the terminal background', () => {
  const theme = readFileSync(new URL('../../terminal/web/terminal.mjs', import.meta.url), 'utf8').match(/background:\s*'(#[0-9a-f]{6})'/i)[1];
  const rule = css('app.css').match(/\.terminal-pane \.xterm-viewport\s*\{([^}]*)\}/);
  assert.ok(rule, '.terminal-pane .xterm-viewport rule exists');
  assert.match(rule[1], new RegExp(`background-color:\\s*${theme}`, 'i'));
});
