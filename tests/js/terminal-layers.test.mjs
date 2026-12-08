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

// H5 hardening. Review 130 F4 and review 131 M1: the latest button's z-index only
// works if it is positioned, and it must stay inside the terminal frame's own
// stacking context, which sits below the shells and devices panel.
const zIndex = body => { const m = body.match(/z-index:\s*(-?\d+)/); return m ? Number(m[1]) : null; };
const ruleBody = selector => {
  const m = css('app.css').match(new RegExp(`(?:^|\\n)${selector.replace(/[.#]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
  assert.ok(m, `${selector} rule exists`); return m[1];
};
function divBlock(html, marker) {
  const start = html.indexOf(marker);
  assert.ok(start >= 0, `${marker} exists`);
  let depth = 0;
  for (const m of html.slice(start).matchAll(/<div\b|<\/div>/g)) {
    depth += m[0] === '</div>' ? -1 : 1;
    if (depth === 0) return html.slice(start, start + m.index + m[0].length);
  }
  assert.fail(`${marker} never closes`);
}
test('the latest button is positioned inside the terminal frame, and the panel paints above the frame', () => {
  const latest = ruleBody('#latest');
  assert.match(latest, /position:\s*(absolute|relative|fixed|sticky)\b/, '#latest must be positioned for its z-index to apply');
  const panel = ruleBody('#panel');
  assert.match(panel, /position:\s*(absolute|fixed)\b/);
  const panelZ = zIndex(panel);
  assert.ok(panelZ !== null && panelZ > 0, '#panel needs a positive z-index');
  const frame = ruleBody('.terminal-frame');
  assert.match(frame, /isolation:\s*isolate/);
  const frameZ = zIndex(frame);
  assert.ok(frameZ === null || frameZ < panelZ, `.terminal-frame z-index ${frameZ} must stay below #panel's ${panelZ}`);
  const html = readFileSync(new URL('../../terminal/web/index.html', import.meta.url), 'utf8');
  const block = divBlock(html, '<div class="terminal-frame">');
  assert.match(block, /id="latest"/, '#latest sits inside the terminal frame');
  assert.doesNotMatch(block, /id="panel"/, '#panel sits outside the terminal frame');
  assert.ok(html.indexOf('id="panel"') > html.indexOf('id="latest"'));
});
