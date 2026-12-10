import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { headerHTML, stripHTML } from '../../skill/assets/ops/js/header.js';
import { dom } from './ops-fix-dom.mjs';

const NOW = 1800000000000;
const css = readFileSync(new URL('../../skill/assets/ops/chrome.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
// Resolve named rules and viewport queries in source order. This tests source
// layout contracts; the lead checks the rendered pixels at the Duo sizes.
function style(selectors, width, height) {
  const result = {};
  function visit(text) {
    for (let pos = 0; pos < text.length;) {
      const open = text.indexOf('{', pos); if (open < 0) break;
      const head = text.slice(pos, open).trim(); let depth = 1, end = open + 1;
      while (depth && end < text.length) { if (text[end] === '{') depth++; if (text[end] === '}') depth--; end++; }
      assert.equal(depth, 0);
      const body = text.slice(open + 1, end - 1); pos = end;
      if (head.startsWith('@media')) {
        if ([...head.matchAll(/(min|max)-(width|height):\s*([\d.]+)px/g)].every(([, bound, axis, n]) =>
          bound === 'min' ? ({ width, height }[axis] >= +n) : ({ width, height }[axis] <= +n))) visit(body);
      } else if (head.split(',').some(s => selectors.includes(s.trim()))) {
        for (const entry of body.split(';')) {
          const colon = entry.indexOf(':'); if (colon < 0) continue;
          const key = entry.slice(0, colon).trim(), value = entry.slice(colon + 1).trim();
          result[key] = value;
          if (key === 'padding') {
            // Header shorthands use zero horizontal padding; record resets to
            // catch a later shorthand accidentally clearing the island padding.
            const horizontal = value.trim().split(/\s+/).at(-1);
            result['padding-inline-end'] = horizontal;
          }
        }
      }
    }
  }
  visit(css); return result;
}

for (const [variant, html] of [
  ['Ops', headerHTML(null, NOW)],
  ['strip', stripHTML(null, NOW, { view: 'graph' })],
  ['feed-less', stripHTML(null, NOW, { view: 'terminal', feed: false })],
]) test(`TR1 ${variant}: Inbox is the immediate sibling after Token Meter at the left`, () => {
  const { el } = dom(); el.innerHTML = html;
  const token = el.querySelector('.token-meter-slot'), inbox = el.querySelector('.inbox-slot');
  assert.equal(el.querySelectorAll('.inbox-slot').length, 1);
  assert.ok(inbox.parentNode === token.parentNode, 'slots share the same parent');
  const siblings = token.parentNode.children.filter(n => n.nodeType === 1);
  assert.equal(siblings.indexOf(token), 0);
  assert.ok(siblings[siblings.indexOf(token) + 1] === inbox, 'Inbox immediately follows Token Meter');
});

for (const [width, height] of [[560, 700], [669, 786], [786, 669], [951, 669], [1440, 900]]) {
  test(`TR1 ${width}x${height}: both headers reserve 240px and can grow instead of clipping`, () => {
    for (const selector of ['.hdr', '.hdr-strip']) {
      const s = style([selector], width, height);
      assert.equal(s['--island-clear'], '240px');
      assert.equal(s['padding-inline-end'], 'var(--island-clear)');
      assert.equal(s['flex-wrap'], 'wrap');
    }
    const strip = style(['.hdr-strip'], width, height);
    assert.equal(strip.height, 'auto');
    assert.equal(strip.overflow, 'visible');
    assert.equal(strip['white-space'], 'normal');
    const title = style(['.ttlblk', '.hdr .ttlblk'], width, height);
    assert.equal(title.display, 'flex');
    assert.equal(title['flex-direction'], 'row');
    assert.equal(title['flex-wrap'], 'wrap');
    assert.equal(style(['.hdr h1'], width, height)['white-space'], 'normal');
  });
  test(`TR1 ${width}x${height}: no header child is pushed or aligned right`, () => {
    for (const selectors of [
      ['.tot'], ['.opt'], ['.opt .oh'], ['.opt .lk'], ['.clock', '.hdr-strip .clock'],
      ['.inbox-slot', '.hdr-strip .inbox-slot'],
    ]) {
      const s = style(selectors, width, height);
      assert.notEqual(s['margin-left'], 'auto', selectors.join());
      assert.notEqual(s['margin-inline-start'], 'auto', selectors.join());
      for (const key of ['justify-content', 'align-items', 'text-align', 'float'])
        assert.ok(!['right', 'end', 'flex-end'].includes(s[key]), `${selectors}: ${key}`);
    }
  });
}

for (const width of [382, 519, 540, 559, 559.99]) test(`TR1 ${width}px: folded layout has no island clear zone`, () => {
  for (const selector of ['.hdr', '.hdr-strip']) {
    const s = style([selector], width, 562);
    assert.equal(s['--island-clear'], undefined);
    assert.notEqual(s['padding-inline-end'], 'var(--island-clear)');
  }
  const strip = style(['.hdr-strip'], width, 562);
  assert.equal(strip.height, 'calc(44px + .2rem + 1px)');
  assert.equal(strip.overflow, 'hidden');
  assert.equal(style(['.clock', '.hdr-strip .clock'], width, 562)['margin-left'], 'auto');
  assert.notEqual(style(['.inbox-slot', '.hdr-strip .inbox-slot'], width, 562)['margin-left'], 'auto', 'Inbox stays beside Token Meter on folded phones too');
});
