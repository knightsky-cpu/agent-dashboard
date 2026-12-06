// LP4 source contracts only; rendered layout is checked by the lead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sheet = name => readFileSync(new URL('../../skill/assets/ops/' + name + '.css', import.meta.url), 'utf8');

// Read a named media block including nested selector rules, without a CSS dependency.
function media(css, query) {
  const start = css.indexOf('@media ' + query + '{');
  assert.ok(start >= 0, 'media block exists: ' + query);
  const open = css.indexOf('{', start);
  let depth = 1, end = open + 1;
  for (; depth && end < css.length; end++) {
    if (css[end] === '{') depth++;
    if (css[end] === '}') depth--;
  }
  assert.equal(depth, 0, 'balanced media block');
  return css.slice(open + 1, end - 1);
}
function rule(css, selector) {
  const hit = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .find(([, selectors]) => selectors.trim() === selector);
  assert.ok(hit, 'selector exists: ' + selector);
  return hit[2];
}

test('LP4: folded machine stack has no horizontal scroller or snap rule', () => {
  const css = sheet('machines');
  const fold = media(css, '(max-width:520px)');
  const stack = rule(fold, '.mcol.mstack');
  assert.match(stack, /flex-direction:column/);
  assert.match(stack, /align-items:stretch/);
  // Check every rule targeting the stack, including its base and other media blocks.
  for (const [, selectors, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.includes('.mcol.mstack')) continue;
    assert.doesNotMatch(declarations, /overflow(?:-x)?:\s*(?:auto|scroll)|scroll-snap-type:/);
  }
  assert.doesNotMatch(fold, /scroll-snap-align:|flex-basis:|flex:0 0 8\.6rem/);
});

test('LP4: folded collapsed metrics share one row in three groups; expanded metrics keep details', () => {
  const fold = media(sheet('machines'), '(max-width:520px)');
  const collapsed = '.mstack .mc:not([aria-expanded="true"])';
  assert.match(rule(fold, collapsed + ' .kv'), /grid-template-columns:repeat\(3,minmax\(0,1fr\) auto\)/);
  assert.match(rule(fold, collapsed + ' .kv .k,' + collapsed + ' .kv .v'), /grid-row:1/);
  for (const [child, span] of [[2, '1/3'], [6, '3/5'], [10, '5/7']]) {
    assert.match(rule(fold, collapsed + ' .kv .bar:nth-child(' + child + ')'), new RegExp('grid-column:' + span));
  }
  assert.match(rule(fold, collapsed + ' .kv .bar'), /grid-row:2/);
  assert.match(rule(fold, '.mstack .mc[aria-expanded="true"] .kv'), /grid-template-columns:1\.8rem minmax\(0,1fr\) 2\.3rem 5\.6rem/);
  assert.match(rule(fold, '.mstack .mc[aria-expanded="true"] .kv .x'), /display:block/);
});

test('LP4: intermediate machine rows auto-fit any count and retain five compact cards at 669px', () => {
  const css = sheet('machines');
  const compact = media(css, '(min-width:521px) and (max-width:1180px)');
  assert.match(rule(compact, '.mcol.mstack'), /grid-template-columns:repeat\(auto-fit,minmax\(min\(7\.5rem,100%\),1fr\)\)/);
  for (const [, selectors, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selectors.includes('.mcol.mstack')) assert.doesNotMatch(declarations, /grid-template-columns:repeat\([35],/);
  }
  assert.match(rule(compact, '.mstack .mc[aria-expanded="true"]'), /grid-column:1\/-1/);
  // Source-level arithmetic at the default 16px root, not a rendered-layout claim.
  const available = 669 - 2 * 0.75 * 16, min = 7.5 * 16, gap = 0.45 * 16;
  assert.equal(Math.floor((available + gap) / (min + gap)), 5);
});

test('LP4: non-focused activity uses content height through 1180px; focused and desktop sizing remain', () => {
  const css = sheet('pipeline');
  const compact = media(css, '(max-width:1180px)');
  assert.match(rule(compact, '.pl:not(.fit)[data-mode="band"],.pl:not(.fit)[data-mode="stack"]'), /grid-template-rows:auto auto/);
  assert.match(rule(compact, '.pl:not(.fit) .pl-bus'), /align-self:start/);
  const rail = rule(compact, '.pl:not(.fit)[data-mode="band"] .pl-rail,.pl:not(.fit)[data-mode="stack"] .pl-rail');
  assert.match(rail, /flex:none/);
  assert.match(rail, /height:2\.75rem/);
  assert.match(rule(css, '.pl[data-mode="band"],.pl[data-mode="stack"]'), /grid-template-rows:var\(--ah,6rem\) minmax\(0,1fr\)/);
  assert.match(rule(css, '.pl.fit'), /height:100%/);
  assert.match(rule(css, '.pl:not(.fit)[data-mode="columns"] .pl-rail'), /min-height:calc\(var\(--np,8\)/);
});
