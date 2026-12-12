// Compute card overlay bounds from the actual CSS cascade at synthetic viewports.
// This small layout model checks the sizing arithmetic; the lead checks browser rendering.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const sheet = name => readFileSync(new URL('../../skill/assets/ops/' + name + '.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
function rules(source, width, selector, maximised = false) {
  const style = {}, priority = {};
  // A target is an ancestor chain, so the relative Pipeline card also receives
  // .insp rules. Matching just a selector string missed PW1's double centring.
  const chain = Array.isArray(selector) ? selector : ['html' + (maximised ? '.dk-max' : ''), selector === '.insp' ? 'aside#insp.insp' : selector];
  const matchesPart = (part, node) => {
    if (!/^(?:[a-z][\w-]*)?(?:[.#][\w-]+)*$/i.test(part)) return false;
    const tokens = s => s.match(/^[a-z][\w-]*|[.#][\w-]+/gi) || [];
    return tokens(part).every(t => tokens(node).includes(t));
  };
  const matches = s => {
    const parts = s.split(/\s+/); let i = chain.length - 1;
    if (!matchesPart(parts.pop(), chain[i--])) return false;
    while (parts.length) {
      const part = parts.pop();
      while (i >= 0 && !matchesPart(part, chain[i])) i--;
      if (i-- < 0) return false;
    }
    return true;
  };
  const visit = text => {
    for (let i = 0; i < text.length;) {
      const open = text.indexOf('{', i); if (open < 0) break;
      const head = text.slice(i, open).trim(); let depth = 1, end = open + 1;
      while (depth && end < text.length) { if (text[end] === '{') depth++; if (text[end] === '}') depth--; end++; }
      const body = text.slice(open + 1, end - 1); i = end;
      if (head.startsWith('@media')) {
        if ([...head.matchAll(/(min|max)-width:\s*([\d.]+)px/g)].every(([, kind, value]) => kind === 'max' ? width <= +value : width >= +value)) visit(body);
      } else {
        const matching = head.split(',').map(s => s.trim()).filter(matches);
        if (!matching.length) continue;
        const rank = Math.max(...matching.map(s => (s.match(/#/g) || []).length * 100 + (s.match(/\./g) || []).length * 10 + (s.match(/(?:^|\s)[a-z][\w-]*/gi) || []).length));
        for (const entry of body.split(';')) {
          const colon = entry.indexOf(':'); if (colon < 0) continue;
          const key = entry.slice(0, colon).trim();
          const val = entry.slice(colon + 1).trim();
          const entries = key === 'inset' ? ['top','right','bottom','left'].map((k, i) => [k, shorthand(val)[i]])
            : key === 'padding' ? ['padding-top','padding-right','padding-bottom','padding-left'].map((k, i) => [k, shorthand(val)[i]]) : [[key, val]];
          for (const [property, v] of entries) if ((priority[property] ?? -1) <= rank) { style[property] = v; priority[property] = rank; }
          if (key === 'padding') style.padding = val;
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
  return entries.length === 1 ? Array(4).fill(entries[0]) : entries.length === 2 ? [entries[0], entries[1], entries[0], entries[1]]
    : entries.length === 3 ? [entries[0], entries[1], entries[2], entries[1]] : entries;
}

const cardCSS = ['chrome', 'dock', 'pipeline', 'holo'].map(sheet).join('\n');
function overlayBox(kind, width, height, safe, maximised = false, header = 44) {
  const env = { width, height, '--card-vw': width + 'px', '--card-vh': height + 'px', '--card-vx': '0px', '--card-vy': '0px',
    '--card-header-height': header + 'px', '--dock-h': '0px', 'safe-area-inset-top': safe + 'px', 'safe-area-inset-bottom': safe + 'px',
    'safe-area-inset-left': safe + 'px', 'safe-area-inset-right': safe + 'px' };
  const n = (s, property, percent, fallback = 0) => !s[property] || s[property] === 'auto' ? fallback : value(s[property], env, percent);
  const html = 'html.is-scroll-view.card-open' + (maximised ? '.dk-max' : '');
  const app = [html, 'body', 'main.app.view.scroll-view'];
  const chain = kind === 'Pipeline' ? [...app, 'section.region', 'div.pl.fit', 'div.pl-popover', 'section.insp.pl-pop-card']
    : kind === 'Holo' ? [html, 'body', 'div.hv-pop', 'section.hv-dialog']
    : kind === 'Board/Spectrum' ? [...app, 'section.pv-card']
    : kind === 'Inbox' ? [html, 'body', 'section.inbox-card'] : [...app, 'aside#insp.insp'];
  const card = rules(cardCSS, width, chain);
  let x = 0, y = 0, contentWidth = width, contentHeight = height;
  if (kind === 'Pipeline' || kind === 'Holo') {
    const pop = rules(cardCSS, width, chain.slice(0, -1));
    assert.equal(pop.position, 'fixed');
    assert.equal(pop[kind === 'Pipeline' ? 'justify-items' : 'justify-content'], 'center');
    assert.equal(pop['align-items'], kind === 'Pipeline' ? 'start' : 'flex-start');
    x = n(pop, 'left', width); y = n(pop, 'top', height);
    const popWidth = n(pop, 'width', width, width - x - n(pop, 'right', width));
    const popHeight = n(pop, 'height', height, height - y - n(pop, 'bottom', height));
    contentWidth = popWidth - n(pop, 'padding-left', popWidth) - n(pop, 'padding-right', popWidth);
    contentHeight = popHeight - n(pop, 'padding-top', popWidth) - n(pop, 'padding-bottom', popWidth);
    x += n(pop, 'padding-left', popWidth); y += n(pop, 'padding-top', popWidth);
    assert.equal(card.position, 'relative');
  } else assert.equal(card.position, 'fixed');
  const w = n(card, 'width', contentWidth), h = n(card, 'max-height', contentHeight);
  // Long card content reaches max-height and must scroll inside its own box.
  assert.equal(card['overflow-y'] || card.overflow, 'auto');
  if (card.position === 'relative') {
    x += (contentWidth - w) / 2 + n(card, 'left', contentWidth);
    y += n(card, 'top', contentHeight);
  } else { x = n(card, 'left', contentWidth); y = n(card, 'top', contentHeight); }
  if (card.transform && card.transform !== 'none') {
    const translate = /^translateX\(([^)]+)\)$/.exec(card.transform);
    assert.ok(translate, 'model must account for the actual card transform');
    x += value(translate[1], env, w);
  }
  return { left: x, top: y, right: x + w, bottom: y + h, width: w, height: h };
}
for (const [width, height] of [[382,562],[669,951],[786,669]]) for (const safe of [0, 24]) {
  for (const [kind, maximised] of [['Graph/Ring', false], ['Graph/Ring', true], ['Machines', false], ['Run Log', false], ['Pipeline', false], ['Holo', false]])
    test(`PW1b ${kind}${maximised ? ' maximised' : ''} overlay stays in viewport ${width}x${height}, safe ${safe}`, () => {
      const box = overlayBox(kind, width, height, safe, maximised);
      assert.ok(box.width > 0 && box.height > 0, 'nonempty card box');
      assert.ok(box.left >= 0, `left edge ${box.left} must stay on screen`);
      assert.ok(box.right <= width, `right edge ${box.right} must stay on screen`);
      assert.ok(box.top >= 0 && box.bottom <= height, `vertical bounds ${box.top}..${box.bottom} must stay on screen`);
      assert.equal((box.left + box.right) / 2, width / 2, 'centred exactly once');
      assert.ok(box.top >= 52, 'below the header with an eight pixel gap');
      assert.ok(box.bottom <= height - 72 - safe, 'above tabs and bottom safe area');
    });
  test(`PW1b Pipeline popover clears header and tabs ${width}x${height}, safe ${safe}`, () => {
    const box = overlayBox('Pipeline', width, height, safe);
    assert.ok(box.top >= 52, `top ${box.top} must clear the header`);
    assert.ok(box.bottom <= height - 72 - safe, 'long content ends above the tabs');
  });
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
      assert.equal(insp.right, '1rem'); assert.equal(n(insp, 'top', height), 120 + safe); assert.equal(insp.width, '24rem');
    } else {
      assert.notEqual(insp.top, 'auto', 'phone cards start below the header, not at the bottom');
      const cardWidth = n(insp, 'width', width), cardTop = n(insp, 'top', height), centre = n(insp, 'left', width);
      assert.equal(insp.transform, 'translateX(-50%)'); assert.equal(insp.bottom, 'auto');
      assert.equal(centre, width / 2); assert.equal(cardTop, width >= 560 ? 120 + safe : 52, 'below the header and unfolded band');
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
for (const width of [900, 951, 1180, 1181, 1440]) for (const height of [400, 669, 900])
  for (const safe of [0, 24]) for (const maximised of [false, true])
    test(`TR1b inspector preserves bottom edge ${width}x${height}, safe ${safe}, maximised ${maximised}`, () => {
      const env = { width, height, '--dock-h': '192px', 'safe-area-inset-top': safe + 'px', 'safe-area-inset-bottom': safe + 'px' };
      const style = rules(sheet('chrome') + '\n' + sheet('dock'), width, '.insp', maximised);
      const top = value(style.top, env), maxHeight = value(style['max-height'], env);
      const oldHeight = maximised ? width <= 1180 ? Math.min(.72 * height, height - 5.5 * 16 - 2 * safe)
        : height - 8 * 16 : height - 9 * 16 - 192;
      assert.equal(top, 120 + safe, 'top clears the reserved band and safe area');
      assert.ok(Math.abs(top + maxHeight - (5.4 * 16 + oldHeight)) < 1e-9, 'height shrinks by exactly the top displacement');
      assert.equal(style.right, '1rem'); assert.equal(style.width, '24rem');
      assert.equal(style.overflow, 'auto');
    });

for (const [width, height] of [[382,562],[669,951],[786,669]]) test(`PW1 Holo top respects header ${width}x${height}`, () => {
  const pop = rules(sheet('holo'), width, '.hv-pop');
  const env = { width, height, '--card-header-height': '44px' };
  const top = value(pop['padding-top'] || shorthand(pop.padding)[0], env, height);
  assert.equal(top, width >= 560 ? 120 : 52);
});

for (const width of [382,669,786]) test(`PW1 maximised dock cannot move inspector to the bottom at ${width}`, () => {
  const style = rules(sheet('chrome') + '\n' + sheet('dock'), width, '.insp', true);
  assert.notEqual(style.top, 'auto', 'maximised dock keeps PW1 top placement');
  assert.equal(style.bottom, 'auto');
  assert.match(style['max-height'], /--card-vh/);
});

for (const [width, height] of [[382,562],[669,951],[786,669],[1440,900]])
  test(`PH2 presence track and wrapping text fit the Machines grid ${width}x${height}`, async () => {
    const css = sheet('machines');
    const chain = ['div.mcol.mgrid', 'div.mc-column'];
    const column = rules(css, width, chain);
    const labColumn = rules(css, width, ['div.mcol.mgrid', 'div.mc-column']);
    const card = rules(css, width, [...chain, 'section.mc.presence']);
    const header = rules(css, width, [...chain, 'section.mc.presence', 'header']);
    const name = rules(css, width, [...chain, 'section.mc.presence', 'header', 'h3']);
    const os = rules(css, width, [...chain, 'section.mc.presence', 'header', 'span.os']);
    const status = rules(css, width, [...chain, 'section.mc.presence', 'p.presence-status']);
    for (const [property, initial] of [['grid-column', 'auto'], ['grid-column-start', 'auto'],
      ['grid-column-end', 'auto'], ['width', 'auto'], ['max-width', 'none']]) {
      assert.equal(column[property] ?? initial, labColumn[property] ?? initial, `${property} matches a lab track`);
      assert.equal(column[property] ?? initial, initial, 'ordinary track has no span or width cap');
    }
    const { dom } = await import('./board-dom.mjs');
    const { mount } = await import('../../skill/assets/ops/js/machines.js');
    const { el, doc } = dom();
    // The synthetic classList only accepts one token per add.
    el.className = 'mcol mgrid';
    doc.defaultView.innerWidth = width;
    doc.defaultView.innerHeight = height;
    const tracks = width === 382 ? 1 : width === 1440 ? 4 : 2;
    doc.defaultView.getComputedStyle = () => ({ gridTemplateColumns: Array(tracks).fill('300px').join(' ') });
    const api = mount(el, { view: 'machines' });
    try {
      api.render({ machines: ['alpha', 'bravo', 'charlie', 'delta'].map(id => ({ id, agents: [] })),
        presenceMachines: [{ id: 'phone', name: 'Pocket', presence: { state: 'online', os: 'iOS' } }] });
      const phoneColumn = el.querySelector('[data-m="phone"]').parentElement;
      assert.equal(el.classList.contains('mgrid'), true);
      assert.equal(phoneColumn.parentElement, el, 'phone column is a direct grid child');
      assert.equal(phoneColumn.className, 'mc-column');
      assert.equal(el.children.length, tracks, 'no extra presence track');
      assert.equal(el.children[4 % tracks], phoneColumn, 'phone uses the next first-seen ordinal');
      assert.equal(phoneColumn.children.at(-1).dataset.m, 'phone');
      for (const id of ['alpha', 'bravo', 'charlie', 'delta']) {
        const lab = el.querySelector(`[data-m="${id}"]`).parentElement;
        assert.equal(lab.parentElement, el, 'lab column is a direct grid child');
      }
    } finally {
      api.destroy();
    }
    assert.equal(card['min-width'], '0');
    assert.equal(card.cursor, 'default');
    assert.equal(card.transition, 'none');
    assert.equal(header['flex-wrap'], 'wrap');
    for (const text of [name, os, status]) assert.equal(text['overflow-wrap'], 'anywhere', 'long text stays within the natural-height card');
    assert.equal(name['white-space'], 'normal');
    assert.equal(os['white-space'], 'normal');
    assert.equal(os.display, 'block', 'OS remains visible at all tiers');
    assert.equal(card.height, undefined, 'content grows in the scrolling grid');
    assert.equal(card.position, 'relative', 'no overlay can leave the viewport');
  });

// TR1c: check every top-anchored card, the breakpoint boundary, safe areas,
// maximised inspector callers, and a header taller than the reserved band.
for (const [width, height] of [[382,562],[559.99,669],[560,669],[669,786],[786,669],[899.98,669],[900,669],[951,669],[1440,900]])
  for (const kind of ['Board/Spectrum', 'Inspector', 'Holo', 'Pipeline', 'Inbox'])
    test(`TR1c ${kind} clears band and preserves bottom ${width}x${height}`, () => {
      for (const safe of [0, 24]) for (const maximised of [false, true]) {
        const box = overlayBox(kind, width, height, safe, maximised);
        const foldedTop = kind === 'Board/Spectrum' ? safe + 10 : Math.max(44, safe) + 8;
        if (width < 560) assert.equal(box.top, foldedTop, 'folded top unchanged');
        else assert.ok(box.top >= 120 + safe, `top ${box.top} clears safe area plus 120px`);
        let bottom;
        if (kind === 'Board/Spectrum') bottom = height - 86 - safe;
        else if (kind === 'Inbox') bottom = height - 88 - safe;
        else if (kind === 'Inspector' && width >= 900) {
          bottom = maximised ? width <= 1180 ? 86.4 + Math.min(.72 * height, height - 88 - 2 * safe) : height - 41.6 : height - 57.6;
        } else bottom = height - 72 - safe;
        assert.ok(Math.abs(box.bottom - bottom) < 1e-8, `bottom ${box.bottom} stays at ${bottom}`);
        assert.ok(box.height > 0, 'long content retains a scrollable height');
        assert.ok(box.left >= 0 && box.right <= width, 'card remains horizontally on screen');
      }
    });
for (const kind of ['Inspector', 'Pipeline', 'Holo', 'Inbox'])
  test(`TR1c ${kind} still clears a tall measured header`, () => {
    const box = overlayBox(kind, 669, 786, 24, false, 180);
    assert.ok(box.top >= 188, 'card still starts below the measured header');
    assert.equal(box.bottom, 786 - (kind === 'Inbox' ? 88 : 72) - 24, 'bottom edge unchanged');
  });

// TR1c-F3: the inspector's 560px lower bound is pinned at 559, 560 and 561, not by one width.
test('TR1c Inspector top and bottom change exactly at 560px, checked at 559, 560 and 561', () => {
  for (const safe of [0, 24]) for (const maximised of [false, true]) {
    const folded = overlayBox('Inspector', 559, 669, safe, maximised);
    assert.equal(folded.top, Math.max(44, safe) + 8, `559px keeps the folded top (safe ${safe})`);
    assert.equal(folded.bottom, 669 - 72 - safe, '559px keeps its bottom edge');
    for (const width of [560, 561]) {
      const box = overlayBox('Inspector', width, 669, safe, maximised);
      assert.equal(box.top, 120 + safe, `${width}px clears the unfolded band (safe ${safe})`);
      assert.equal(box.bottom, 669 - 72 - safe, `${width}px keeps its bottom edge`);
      assert.equal(box.height, folded.height - (120 + safe - folded.top), `${width}px max-height gives back exactly the displacement`);
    }
  }
});
