// CSP guard (align-dom): the page's CSP is style-src 'self' with no 'unsafe-inline', so a style="..."
// attribute in markup is dropped by the browser. Every width, colour and position is set through the CSSOM
// (element.style / style.setProperty) after render. This test scans every ops module's string and template
// literals for style= and fails on any hit; it also checks index.html has no style attribute or <style> element.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const JS_DIR = new URL('../../skill/assets/ops/js/', import.meta.url);
const INDEX = new URL('../../skill/assets/ops/index.html', import.meta.url);

// A small JS lexer: returns the text of every string literal and every template literal chunk
// (outside ${...}), skipping comments and regex literals. Good enough for our own sources.
export function literals(src) {
  const out = [];
  const REGEX_PREV = /[(,=:[!&|?{};+\-*%<>~^]$/;
  let i = 0, prev = '';
  const stack = []; // template nesting: each entry counts open braces inside ${ }
  const readString = q => {
    let s = '';
    i++;
    while (i < src.length && src[i] !== q) {
      if (src[i] === '\\') { s += src[i + 1]; i += 2; continue; }
      s += src[i++];
    }
    i++;
    out.push(s);
  };
  const readTemplate = () => { // at the char after ` or after the } closing ${
    let s = '';
    while (i < src.length) {
      const c = src[i];
      if (c === '\\') { s += src[i + 1]; i += 2; continue; }
      if (c === '`') { i++; out.push(s); return; }
      if (c === '$' && src[i + 1] === '{') { i += 2; out.push(s); stack.push(0); return; }
      s += c; i++;
    }
    out.push(s);
  };
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; continue; }
    if (c === "'" || c === '"') { readString(c); prev = 'x'; continue; }
    if (c === '`') { i++; readTemplate(); prev = 'x'; continue; }
    if (c === '/' && (prev === '' || REGEX_PREV.test(prev) || /\b(return|typeof|in|of)$/.test(src.slice(Math.max(0, i - 8), i).trimEnd()))) {
      i++;
      let cls = false;
      while (i < src.length) {
        const d = src[i];
        if (d === '\\') { i += 2; continue; }
        if (d === '[') cls = true; else if (d === ']') cls = false;
        else if (d === '/' && !cls) { i++; break; } else if (d === '\n') break;
        i++;
      }
      while (/[a-z]/i.test(src[i] || '')) i++;
      prev = 'x';
      continue;
    }
    if (stack.length && c === '{') { stack[stack.length - 1]++; }
    if (stack.length && c === '}') {
      if (stack[stack.length - 1] === 0) { stack.pop(); i++; readTemplate(); prev = 'x'; continue; }
      stack[stack.length - 1]--;
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out;
}

const STYLE_ATTR = /style\s*=/i;
const SET_STYLE_ATTR = /setAttribute\(\s*['"`]style['"`]/;

test('lexer: finds style= in single, double and template literals, ignores code, comments and regexes', () => {
  const src = [
    "const a = '<i style=\"width:1%\">';",
    'const b = "<b style=x>";',
    'const c = `<u style="--c:${x}">${`<s style=1>`}</u>`;',
    '// a comment with style="x"',
    '/* block style="y" */',
    'el.style = 0; el.style.width = "10%"; const r = /style="/; const d = 4 / 2 / 1;',
  ].join('\n');
  const hits = literals(src).filter(s => STYLE_ATTR.test(s));
  assert.equal(hits.length, 4, JSON.stringify(hits));
  assert.ok(literals('el.style.width = "10%"').every(s => !STYLE_ATTR.test(s)));
});

const files = readdirSync(JS_DIR).filter(f => f.endsWith('.js')).sort();

test('no ops module puts a style= attribute into a string or template literal (CSP: no unsafe-inline)', () => {
  assert.ok(files.length >= 10, 'modules found');
  const bad = [];
  for (const f of files) {
    const src = readFileSync(new URL(f, JS_DIR), 'utf8');
    for (const s of literals(src)) if (STYLE_ATTR.test(s)) bad.push(f + ': ' + s.slice(0, 80));
    if (SET_STYLE_ATTR.test(src)) bad.push(f + ': setAttribute("style", ...)');
  }
  assert.deepEqual(bad, []);
});

test('index.html has no style attribute and no <style> element', () => {
  const html = readFileSync(INDEX, 'utf8');
  assert.doesNotMatch(html, /<style[\s>]/i);
  assert.doesNotMatch(html.replace(/<script[\s\S]*?<\/script>/gi, ''), /\sstyle\s*=/i);
});
