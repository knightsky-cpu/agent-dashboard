// Compute fixed-card bounds from the actual CSS cascade at synthetic viewports.
// This small layout model checks the sizing arithmetic; the lead checks browser rendering.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const sheet = name => readFileSync(new URL('../../skill/assets/ops/' + name + '.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
function rules(source, width, selector, maximised = false) {
  const style = {}, priority = {};
  const visit = text => {
    for (let i = 0; i < text.length;) {
      const open = text.indexOf('{', i); if (open < 0) break;
      const head = text.slice(i, open).trim(); let depth = 1, end = open + 1;
      while (depth && end < text.length) { if (text[end] === '{') depth++; if (text[end] === '}') depth--; end++; }
      const body = text.slice(open + 1, end - 1); i = end;
      if (head.startsWith('@media')) {
        if ([...head.matchAll(/(min|max)-width:\s*([\d.]+)px/g)].every(([, kind, value]) => kind === 'max' ? width <= +value : width >= +value)) visit(body);
      } else {
        const matching = head.split(',').map(s => s.trim()).filter(s => s === selector || (maximised && selector === '.insp' && ['html.dk-max .insp', 'html.dk-max #insp'].includes(s)));
        if (!matching.length) continue;
        const rank = Math.max(...matching.map(s => (s.match(/#/g) || []).length * 100 + (s.match(/\./g) || []).length * 10));
        for (const entry of body.split(';')) {
          const colon = entry.indexOf(':'); if (colon < 0) continue;
          const key = entry.slice(0, colon).trim();
          if ((priority[key] ?? -1) <= rank) { style[key] = entry.slice(colon + 1).trim(); priority[key] = rank; }
        }
      }
    }
  };
  visit(source); return style;
}
function value(source, env, percent = 0) {
  const split = text => {
    const parts = []; let depth = 0, start = 0;
    for (let i = 0; i < text.length; i++) { if (text[i] === '(') depth++; if (text[i] === ')') depth--; if (!depth && text[i] === ',') { parts.push(text.slice(start, i)); start = i + 1; } }
    return [...parts, text.slice(start)];
  };
  let text = source;
  while (/[a-z]+\(/i.test(text)) {
    const match = /([a-z]+)\(/i.exec(text), start = match.index; let depth = 1, end = start + match[0].length;
    const begin = end;
    while (depth) { assert.ok(end < text.length); if (text[end] === '(') depth++; if (text[end] === ')') depth--; end++; }
    const args = split(text.slice(begin, end - 1)), fn = match[1];
    const computed = fn === 'var' || fn === 'env' ? value(env[args[0].trim()] ?? args[1] ?? '0px', env, percent)
      : fn === 'calc' ? value(args[0], env, percent)
      : Math[fn](...args.map(a => value(a, env, percent)));
    text = text.slice(0, start) + computed + text.slice(end);
  }
  text = text.replace(/([\d.]+)(rem|dvh|vh|dvw|vw|px|%)/g, (_, n, unit) => +n * ({ rem: 16, dvh: env.height / 100, vh: env.height / 100, dvw: env.width / 100, vw: env.width / 100, px: 1, '%': percent / 100 }[unit]));
  assert.match(text, /^[\d\s.+*/()\-]+$/); return Function('return (' + text + ')')();
}
function shorthand(text) {
  const entries = []; let depth = 0, start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++; if (text[i] === ')') depth--;
    if (!depth && /\s/.test(text[i])) { if (i > start) entries.push(text.slice(start, i)); start = i + 1; }
  }
  if (start < text.length) entries.push(text.slice(start));
  return entries.length === 1 ? Array(4).fill(entries[0]) : entries.length === 2 ? [entries[0], entries[1], entries[0], entries[1]] : entries;
}
for (const [width, height] of [[382,562],[669,951],[786,669],[1440,900]]) for (const safe of [0, 24])
  test(`PW1 CSS computed card geometry ${width}x${height}, safe ${safe}`, () => {
    const env = { width, height, '--card-vw': width + 'px', '--card-vh': height + 'px', '--card-vx': '0px', '--card-vy': '0px',
      '--card-header-height': '44px', '--dock-h': '0px', 'safe-area-inset-top': safe + 'px', 'safe-area-inset-bottom': safe + 'px',
      'safe-area-inset-left': safe + 'px', 'safe-area-inset-right': safe + 'px' };
    const insp = rules(sheet('chrome'), width, '.insp'), pop = rules(sheet('holo'), width, '.hv-pop'), dialog = rules(sheet('holo'), width, '.hv-dialog');
    const n = (s, property, pct = 0) => value(s[property], env, pct);
    assert.equal(insp.position, 'fixed'); assert.equal(pop.position, 'fixed');
    const side = width >= 900;
    if (side) {
      assert.equal(insp.right, '1rem'); assert.equal(insp.top, '5.4rem'); assert.equal(insp.width, '24rem');
    } else {
      assert.notEqual(insp.top, 'auto', 'phone cards start below the header, not at the bottom');
      const cardWidth = n(insp, 'width', width), cardTop = n(insp, 'top', height), centre = n(insp, 'left', width);
      assert.equal(insp.transform, 'translateX(-50%)'); assert.equal(insp.bottom, 'auto');
      assert.equal(centre, width / 2); assert.equal(cardTop, 52, 'below the measured header and top safe area');
      assert.ok(cardWidth <= width - 2 * Math.max(8, safe));
      assert.ok(cardTop + n(insp, 'max-height', height) <= height - 72 - safe, 'internal scroll ends above tabs and safe area');
      assert.equal(insp.overflow, 'auto');
      assert.equal(pop.display, 'flex'); assert.equal(pop['justify-content'], 'center');
      assert.equal(pop['align-items'], 'flex-start');
      const pads = shorthand(pop.padding).map((v, i) => value(v, env, i % 2 ? width : height));
      for (const [i, property] of ['padding-top','padding-right','padding-bottom','padding-left'].entries()) if (pop[property]) pads[i] = n(pop, property, i % 2 ? width : height);
      const contentWidth = n(pop, 'width', width) - pads[1] - pads[3], contentHeight = n(pop, 'height', height) - pads[0] - pads[2];
      assert.equal(pads[0], cardTop, 'Holo and inspector share the top line');
      assert.equal(pads[1], pads[3], 'Holo is centred in the visible screen');
      assert.ok(n(dialog, 'width', contentWidth) <= width - 2 * Math.max(8, safe));
      assert.ok(pads[0] + n(dialog, 'max-height', contentHeight) <= height - 72 - safe);
      assert.equal(dialog.overflow, 'auto');
    }
  });
for (const [width, height] of [[382,562],[669,951],[786,669]]) test(`PW1 Holo top respects header ${width}x${height}`, () => {
  const pop = rules(sheet('holo'), width, '.hv-pop');
  const env = { width, height, '--card-header-height': '44px' };
  const top = value(pop['padding-top'] || shorthand(pop.padding)[0], env, height);
  assert.equal(top, 52);
});

for (const width of [382,669,786]) test(`PW1 maximised dock cannot move inspector to the bottom at ${width}`, () => {
  const style = rules(sheet('chrome') + '\n' + sheet('dock'), width, '.insp', true);
  assert.notEqual(style.top, 'auto', 'maximised dock keeps PW1 top placement');
  assert.equal(style.bottom, 'auto');
  assert.match(style['max-height'], /--card-vh/);
});
