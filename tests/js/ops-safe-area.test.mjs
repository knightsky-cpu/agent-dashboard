// SA1: header controls stay clear of the phone's floating status pill.
// With safe areas on, the pill covers the corner zone: the top 64 px of the layout viewport, on its right-hand 40%.
// No interactive control may sit there. Node has no layout engine, so this file reads the shipped sheets through
// a small cascade (exact selectors, ordered by specificity, media queries evaluated per size) and lays out
// the two headers from those values. Estimates are lower bounds, so a pass here is conservative.
// The lead checks the rendered pages in the Duo simulator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mount as mountDockModule } from '../../skill/assets/ops/js/dock.js';
import { mount as mountMachines } from '../../skill/assets/ops/js/machines-view.js';
import { mountAccountsPanel } from '../../skill/assets/ops/js/accounts-panel.js';
import { dom } from './ops-fix-dom.mjs';

const sheet = name => readFileSync(new URL('../../skill/assets/ops/' + name + '.css', import.meta.url), 'utf8');
const REM = 16;
const ZONE = Object.freeze({ top: 64, right: 0.4 });
// Inner portrait, outer, inner landscape (the iPhone Duo) and a desktop window.
const SIZES = Object.freeze([
  { w: 382, h: 562, coarse: true }, { w: 669, h: 951, coarse: true },
  { w: 786, h: 669, coarse: true }, { w: 1440, h: 900, coarse: false },
]);

// ---------- a small cascade over the shipped sheets ----------
function splitTop(text, ch) {
  const out = []; let depth = 0, from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(' || text[i] === '[') depth++;
    else if (text[i] === ')' || text[i] === ']') depth--;
    else if (text[i] === ch && !depth) { out.push(text.slice(from, i)); from = i + 1; }
  }
  out.push(text.slice(from));
  return out.map(s => s.trim()).filter(Boolean);
}
function parse(css) {
  const rules = [];
  const walk = (text, media) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('{', i);
      if (open < 0) break;
      const head = text.slice(i, open).trim();
      let depth = 1, j = open + 1;
      for (; j < text.length && depth; j++) { if (text[j] === '{') depth++; else if (text[j] === '}') depth--; }
      const body = text.slice(open + 1, j - 1);
      if (head.startsWith('@media')) walk(body, head.slice(6).trim());
      else if (!head.startsWith('@')) {
        const decls = [];
        for (const d of splitTop(body, ';')) {
          const c = d.indexOf(':');
          if (c > 0) decls.push([d.slice(0, c).trim(), d.slice(c + 1).replace(/!important/, '').trim()]);
        }
        rules.push({ media, selectors: splitTop(head, ','), decls });
      }
      i = j;
    }
  };
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ''), null);
  return rules;
}
function applies(media, size) {
  if (!media) return true;
  return splitTop(media, ',').some(part => part.split(/\s+and\s+/).every(f => {
    const m = /^\(([a-z-]+):([^)]+)\)$/.exec(f.trim());
    assert.ok(m, 'media feature understood: ' + f);
    const [, k, v] = m, n = parseFloat(v);
    if (k === 'max-width') return size.w <= n;
    if (k === 'min-width') return size.w >= n;
    if (k === 'max-height') return size.h <= n;
    if (k === 'min-height') return size.h >= n;
    if (k === 'pointer') return v.trim() === 'coarse' ? size.coarse : !size.coarse;
    if (k === 'prefers-reduced-motion') return false;
    assert.fail('media feature understood: ' + f);
  }));
}
// Longhand reads also see their shorthand, in source order.
const SHORT = {
  'padding-top': ['padding', v => v[0]],
  'padding-bottom': ['padding', v => (v.length > 2 ? v[2] : v[0])],
  'padding-left': ['padding', v => (v.length > 3 ? v[3] : v.length > 1 ? v[1] : v[0])],
  'padding-right': ['padding', v => (v.length > 1 ? v[1] : v[0])],
  'column-gap': ['gap', v => v[1] ?? v[0]],
  top: ['inset', v => v[0]],
  right: ['inset', v => v[1] ?? v[0]],
  bottom: ['inset', v => v[2] ?? v[0]],
  left: ['inset', v => v[3] ?? v[1] ?? v[0]],
  'row-gap': ['gap', v => v[0]],
  'flex-basis': ['flex', v => v[2] ?? (v.length === 1 && /^[\d.]+$/.test(v[0]) ? '0%' : 'auto')],
  'flex-grow': ['flex', v => (/^[\d.]+$/.test(v[0]) ? v[0] : v[0] === 'none' ? '0' : '1')],
};
const RULES = parse(['theme', 'chrome', 'dock', 'panels', 'pipeline', 'holo', 'network', 'machines', 'accounts'].map(sheet).join('\n'));
// selectors: least specific first; the most specific one with a value wins, and within it the last in source.
function value(selectors, prop, size, fallback) {
  const short = SHORT[prop];
  for (const sel of [...selectors].reverse()) {
    let out;
    for (const r of RULES) {
      if (!r.selectors.includes(sel) || !applies(r.media, size)) continue;
      for (const [p, v] of r.decls) {
        if (p === prop) out = v;
        else if (short && p === short[0]) out = short[1](splitTop(v.replace(/\s+/g, ' '), ' '));
      }
    }
    if (out !== undefined) return out;
  }
  return fallback;
}
// px for the forms these sheets use: px, rem, env() (no inset, as in a desktop browser), max(), min() and calc().
function px(v) {
  let s = String(v).replace(/env\([^,()]+(?:,([^()]+))?\)/g, (_, fb) => fb ? fb.trim() : '0px');
  s = s.replace(/(-?[\d.]+)rem\b/g, (_, n) => String(n * REM)).replace(/(-?[\d.]+)px\b/g, '$1');
  s = s.replace(/\bcalc\(/g, '(').replace(/\bmax\(/g, 'Math.max(').replace(/\bmin\(/g, 'Math.min(');
  assert.match(s, /^(?:[\d.\s+\-*/(),]|Math\.max|Math\.min)*$/, 'a length this test can read: ' + v);
  return Function('return (' + s + ')')();
}
const zoneHit = (r, w) => r.top < ZONE.top && r.bottom > 0 && r.right > w * (1 - ZONE.right) && r.left < w;
// A control taken out of flow (position absolute or fixed) is placed by its own offsets: fixed against the
// viewport, absolute against `cb`, its containing block's box in the viewport. Otherwise its flow box stands.
function placed(selectors, size, flow, cb) {
  const pos = value(selectors, 'position', size, 'static');
  if (pos !== 'absolute' && pos !== 'fixed') return flow;
  const box = pos === 'fixed' ? { top: 0, left: 0, right: size.w, bottom: size.h } : cb;
  const w = flow.right - flow.left, h = flow.bottom - flow.top;
  const off = k => { const v = value(selectors, k, size, 'auto'); return v === 'auto' ? null : px(v); };
  const top = off('top'), left = off('left'), right = off('right'), bottom = off('bottom');
  const t = top !== null ? box.top + top : bottom !== null ? box.bottom - bottom - h : flow.top;
  const l = left !== null ? box.left + left : right !== null ? box.right - right - w : flow.left;
  return { ...flow, top: t, bottom: t + h, left: l, right: l + w };
}
const headerMinHeight = size => {
  const height = value(['.hdr-strip'], 'height', size);
  return px(height === 'auto' ? value(['.hdr-strip'], 'min-height', size) : height);
};
const viewport = size => ({ top: 0, left: 0, right: size.w, bottom: size.h });

test('MA1 every scrolling focused page leaves tab-bar room, including a nonzero bottom safe area', () => {
  for (const size of SIZES) {
    const padding = value(['.app', '.app.view', '.app.view.scroll-view'], 'padding-bottom', size);
    assert.match(padding, /env\(safe-area-inset-bottom\s*,\s*0px\)/);
    assert.equal(px(padding), 4.5 * REM, size.w + 'x' + size.h + ': tab-bar space');
    assert.equal(px(padding.replace(/env\(safe-area-inset-bottom\s*,\s*0px\)/, '34px')), 4.5 * REM + 34);
  }
});

test('MA1 Machines Accounts Refresh clears the corner zone at all four sizes and keeps its touch target', async () => {
  const { el, doc } = dom(); doc.defaultView.location = { hash: '#accounts' };
  const h = mountMachines(el, { view: 'machines', importer: async () => ({
    mountAccountsPanel: (node, ctx) => mountAccountsPanel(node, { ...ctx,
      model: { cards: () => [], contexts: () => [] }, setInterval: () => 1, clearInterval() {},
      setTimeout: () => 1, clearTimeout() {},
    }),
  }), fetchJSON: async () => ({}), getState: () => ({}), subscribe: () => () => {} });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(el.querySelector('[data-machines-panel="accounts"] .acc-refresh'), 'the existing panel supplies Refresh');
    assert.ok(el.querySelector('.pg-view-switch'), 'the existing Machines switch precedes the panel');
    for (const size of SIZES) {
      const app = ['.app', '.app.view', '.app.view.scroll-view'];
      const top = px(value(app, 'padding-top', size)) + headerMinHeight(size)
        + px(value(app, 'row-gap', size)) + px(value(['.pg-switch button'], 'min-height', size))
        + px(value(['.pg-view-switch'], 'margin-bottom', size));
      const pad = px(value(app, 'padding-right', size));
      const height = px(value(['.acc-refresh'], 'min-height', size));
      const box = placed(['.acc-refresh'], size, { top, bottom: top + height, left: size.w - pad - 100, right: size.w - pad }, viewport(size));
      assert.ok(!zoneHit(box, size.w), size.w + 'x' + size.h + ': Refresh ' + JSON.stringify(box));
      assert.ok(box.top >= ZONE.top, 'Refresh is below the corner zone');
      if (size.coarse) assert.ok(height >= 44, '44px touch target');
    }
  } finally { h.destroy(); }
});

// ---------- the Pipeline header (/view/pipeline) ----------
const P = '.app.view[data-fit="pipeline"]';
const NAV = ['.pw-views', P + ' .pw-views'];
const LINK_MIN = 44; // a lower bound for each of the four links' widths
function pipelineHeader(size) {
  const padTop = px(value(['.app.view', P], 'padding-top', size));
  const padSide = px(value(['.app.view', P], 'padding-left', size, '12px'));
  const hdr = ['.hdr-strip', '.app[data-area="pipeline"] .hdr-strip', P + ' #hdr', 'html .app.view #hdr.hdr-strip'];
  const wrap = value(hdr, 'flex-wrap', size, 'nowrap') === 'wrap';
  const own = wrap && value(NAV, 'flex-basis', size, 'auto') === '100%';
  const gap = px(value(NAV, 'gap', size, '0px'));
  const width = 4 * LINK_MIN + 3 * gap;
  let top = padTop, left, right;
  if (own) top += px(value(['.hdr-strip .strip-t', P + ' #hdr .strip-t'], 'min-height', size, '0px')) + px(value(hdr, 'row-gap', size, '0px'));
  if (value(NAV, 'margin-left', size, '0px') === 'auto') { right = size.w - padSide; left = right - width; }
  else if (value(NAV, 'justify-content', size, 'normal') === 'center' && own) { left = size.w / 2 - width / 2; right = left + width; }
  else { left = padSide; right = left + width; }
  return placed(NAV, size, { top, bottom: top + 36, left, right, own, centred: own && value(NAV, 'justify-content', size) === 'center' }, viewport(size));
}

test('SA1 Pipeline: the view switch and Run Log sit centred on their own line in the header', () => {
  for (const size of SIZES) {
    const g = pipelineHeader(size);
    assert.ok(g.own, size.w + 'x' + size.h + ': the switch takes its own header line');
    assert.ok(g.centred, size.w + 'x' + size.h + ': the switch is centred');
    assert.notEqual(value(NAV, 'margin-left', size, '0px'), 'auto', 'nothing pushes the switch right');
    assert.equal(Math.round((g.left + g.right) / 2), Math.round(size.w / 2));
  }
});

test('SA1 Pipeline: no header control lies in the corner zone at the four sizes', () => {
  for (const size of SIZES) {
    const g = pipelineHeader(size);
    assert.ok(!zoneHit(g, size.w), size.w + 'x' + size.h + ': switch at ' + JSON.stringify(g));
    assert.ok(g.top >= ZONE.top, size.w + 'x' + size.h + ': the switch starts below the zone (' + g.top + ')');
  }
});

test('TR1 Pipeline: wide headers grow with wrapping; folded headers keep the fixed track', () => {
  for (const size of SIZES) {
    const rows = value(['.app.view', P, 'html.is-view ' + P], 'grid-template-rows', size);
    if (size.w >= 560) {
      const hdr = ['.hdr-strip', P + ' #hdr', 'html .app.view #hdr.hdr-strip'];
      assert.equal(rows, 'auto minmax(0,1fr)');
      assert.equal(value(hdr, 'height', size), 'auto');
      assert.equal(value(hdr, 'overflow', size), 'visible');
      assert.equal(value(hdr, 'padding-inline-end', size), 'var(--island-clear)');
      continue;
    }
    const track = /^(\d+)px minmax\(0,1fr\)$/.exec(rows);
    assert.ok(track, 'a fixed header track: ' + rows);
    const hdr = ['.hdr-strip', '.app[data-area="pipeline"] .hdr-strip', P + ' #hdr', 'html .app.view #hdr.hdr-strip'];
    assert.equal(px(value(hdr, 'height', size)), +track[1], 'the header fills its track');
    const line = px(value(['.hdr-strip .strip-t', P + ' #hdr .strip-t'], 'min-height', size, '0px'));
    assert.equal(line + px(value(hdr, 'row-gap', size)) + 44, +track[1], 'status line, gap and a 44px control line');
    assert.equal(value(hdr, 'overflow', size), 'hidden');
  }
});

// ---------- the Run Log strip (/view/runlog): its one "Pipeline" link (brief item 5) ----------
const RL = '.app.view[data-fit="runlog"]', RS = '.app[data-area="runlog"] .hdr-strip';
const RL_STRIP = ['.hdr-strip', RS], RL_LINK = ['.hdr-strip .view-peer', RS + ' .view-peer'], RL_BREAK = [RS + '::after'];
function runlogHeader(size) {
  const padTop = px(value(['.app.view', RL], 'padding-top', size));
  const padRight = px(value(['.app.view', RL], 'padding-right', size));
  const wrap = value(RL_STRIP, 'flex-wrap', size, 'nowrap') === 'wrap';
  const brkOrder = +value(RL_BREAK, 'order', size, '0'), linkOrder = +value(RL_LINK, 'order', size, '0');
  const own = wrap && value(RL_BREAK, 'flex-basis', size, 'auto') === '100%' && brkOrder > 0 && linkOrder > brkOrder;
  const centred = own && value(RL_STRIP, 'justify-content', size, 'normal') === 'center'
    && value(RL_LINK, 'margin-left', size, '0px') !== 'auto';
  const width = LINK_MIN, gap = px(value(RL_STRIP, 'row-gap', size, '0px'));
  // On one line the link is the strip's last item, pushed right by the clock's auto margin.
  const top = own ? padTop + px(value(['.hdr-strip .strip-t', RS + ' .strip-t'], 'min-height', size, '0px')) + 2 * gap : padTop;
  const left = centred ? size.w / 2 - width / 2 : size.w - padRight - width;
  return placed(RL_LINK, size, { top, bottom: top + 44, left, right: left + width, own, centred }, viewport(size));
}

test('SA1 Run Log: the Pipeline link sits centred on its own line in the strip', () => {
  for (const size of SIZES) {
    const g = runlogHeader(size);
    assert.ok(g.own, size.w + 'x' + size.h + ': the link takes its own strip line');
    assert.ok(g.centred, size.w + 'x' + size.h + ': the link is centred');
    assert.notEqual(value(['.hdr-strip .clock', RS + ' .clock'], 'margin-left', size, '0px'), 'auto', 'the clock no longer pushes the line right');
    assert.equal(Math.round((g.left + g.right) / 2), Math.round(size.w / 2));
  }
});

test('SA1 Run Log: no strip control lies in the corner zone at the four sizes; the link keeps 44px', () => {
  for (const size of SIZES) {
    const g = runlogHeader(size);
    assert.ok(!zoneHit(g, size.w), size.w + 'x' + size.h + ': link at ' + JSON.stringify(g));
    assert.ok(g.top >= ZONE.top, size.w + 'x' + size.h + ': the link starts below the zone (' + g.top + ')');
    assert.equal(px(value(RL_LINK, 'min-height', size)), 44, 'tap target');
  }
});

// Review 172 B1: a feed update must never wrap the Run Log status line. The items' widths are estimates from
// their fonts (caps display text with tracking, monospace digits); an item whose flex-basis is zero adds no width
// to the line-breaking sum, it only takes the room left over (and ellipsises).
const RL_ITEMS = [
  ['strip-t', 'runlog', t => t.length * (0.72 * 13 + 1.3)],
  ['pill', null, t => t.length * (0.72 * 11 + 0.88) + 16],
  ['strip-n', '14 agents', t => t.length * 0.6 * 12],
  ['clock', '12:00:00', t => t.length * 0.6 * 12],
  ['age', 'updated 2 d 6 h ago', t => t.length * 0.6 * 12],
  ['stl', null, t => t.length * 0.6 * 12],
];
const STATUS = Object.freeze({ short: { pill: 'Live', stl: '' }, long: { pill: 'Collector off', stl: '2 hosts stale' } });
function runlogStrip(size, status) {
  const padSide = px(value(['.app.view', RL], 'padding-left', size)) + px(value(['.app.view', RL], 'padding-right', size));
  const colGap = px(value(RL_STRIP, 'column-gap', size, '0px')), rowGap = px(value(RL_STRIP, 'row-gap', size, '0px'));
  let sum = 0, n = 0;
  for (const [cls, text, est] of RL_ITEMS) {
    const t = text ?? status[cls];
    if (cls === 'stl' && !t) continue; // .stl:empty is display:none
    const sel = ['.hdr-strip .' + cls, RS + ' .' + cls];
    if (cls === 'pill') sel.unshift('.pill');
    if (value(sel, 'display', size, 'inline') === 'none') continue;
    n++;
    if (!/^0(?:px|%)?$/.test(value(sel, 'flex-basis', size, 'auto'))) sum += est(t);
  }
  const lines = sum + colGap * (n - 1) > size.w - padSide ? 2 : 1;
  const line = px(value(['.hdr-strip .strip-t', RS + ' .strip-t'], 'min-height', size, '0px'));
  const linkTop = px(value(['.app.view', RL], 'padding-top', size)) + lines * line + (lines - 1) * rowGap + 2 * rowGap;
  const strip = lines * line + (lines + 1) * rowGap + 44 + px(value(RL_STRIP, 'padding-bottom', size, '0px')) + 1;
  const panelTop = px(value(['.app.view', RL], 'padding-top', size)) + strip + px(value(['.app.view', RL], 'row-gap', size));
  return { lines, linkTop, strip, panelTop };
}

test('SA1 Run Log (review 172 B1): folded status text retains its clipped layout', () => {
  for (const size of SIZES.filter(s => s.w < 560)) {
    const short = runlogStrip(size, STATUS.short), long = runlogStrip(size, STATUS.long);
    const at = size.w + 'x' + size.h;
    assert.equal(long.lines, 1, at + ': "Collector off" and a stale count stay on one line');
    assert.equal(short.lines, 1, at + ': the short status is one line');
    assert.equal(long.strip, short.strip, at + ': strip height');
    assert.equal(long.linkTop, short.linkTop, at + ': link top');
    assert.equal(long.panelTop, short.panelTop, at + ': panel top');
    // What still shows stays on its line: no wrap, clipped with an ellipsis.
    for (const cls of ['strip-n', 'clock', 'age', 'stl']) {
      const sel = ['.hdr-strip .' + cls, RS + ' .' + cls];
      if (value(sel, 'display', size, 'inline') === 'none') continue;
      assert.equal(value(sel, 'min-width', size, 'auto'), '0', at + ' ' + cls + ' may shrink');
      assert.equal(value(sel, 'overflow', size), 'hidden', at + ' ' + cls);
      assert.equal(value(sel, 'text-overflow', size), 'ellipsis', at + ' ' + cls);
    }
    assert.equal(value(RL_STRIP, 'white-space', size), 'nowrap');
    assert.equal(value(RL_STRIP, 'overflow', size), 'hidden');
  }
});

// ---------- the Graph header (/view/graph, normal and expanded; /ops expanded) ----------
const D = '.dock.fill:not([data-state="max"])', X = '.dock[data-state="max"]';
const CTS_LINE = 15; // the counts' line: their numbers are .9375rem at line-height 1, a lower bound
const BTN_MIN = 44, SW_MIN = 88; // lower bounds: the expand button and the two-button switch
// `dock`: the dock's top edge in the viewport. `state`: the selector prefix of that state's rules.
function graphHeader(size, dockTop, state) {
  const hd = ['.dk-hd', state + ' .dk-hd'];
  const padTop = px(value(hd, 'padding-top', size));
  const gap = px(value(hd, 'row-gap', size));
  const centred = value(hd, 'justify-content', size, 'normal') === 'center'
    && value(['.dk-bts', state + ' .dk-bts'], 'margin-left', size, '0px') !== 'auto'
    && value(['.dk-last', state + ' .dk-last'], 'flex-grow', size, '0') === '0';
  const order = name => +value(['.dk-' + name, state + ' .dk-' + name], 'order', size, '0');
  const ctsFirst = value(['.dk-cts', state + ' .dk-cts'], 'width', size, 'auto') === '100%' && order('cts') < order('sw') && order('cts') < order('bts');
  const brk = value([state + ' .dk-hd::before'], 'flex-basis', size, 'auto') === '100%'
    && order('cts') < +value([state + ' .dk-hd::before'], 'order', size, '0') && +value([state + ' .dk-hd::before'], 'order', size, '0') < Math.min(order('sw'), order('bts'));
  let top = dockTop + padTop;
  if (brk) top += Math.max(CTS_LINE, px(value(['.dk-cts', state + ' .dk-cts'], 'min-height', size, '0px'))) + 2 * gap;
  else if (ctsFirst) top += CTS_LINE + gap;
  const width = SW_MIN + BTN_MIN + gap;
  const left = centred ? size.w / 2 - width / 2 : size.w - width;
  // .dk-hd is position:relative, so it is the containing block of a positioned switch or button group.
  const cb = { top: dockTop, left: 0, right: size.w, bottom: dockTop + 120 };
  const sw = placed(['.dk-sw', state + ' .dk-sw'], size, { top, bottom: top + BTN_MIN, left, right: left + SW_MIN }, cb);
  const bts = placed(['.dk-bts', state + ' .dk-bts'], size, { top, bottom: top + BTN_MIN, left: left + SW_MIN + gap, right: left + width }, cb);
  return { top: Math.min(sw.top, bts.top), bottom: Math.max(sw.bottom, bts.bottom), left: Math.min(sw.left, bts.left),
    right: Math.max(sw.right, bts.right), parts: [sw, bts], centred, twoLines: brk || ctsFirst };
}
// The focused graph's page: the app's top padding, the status strip, the grid gap, then the dock's 1px border.
function graphPageDockTop(size) {
  const app = ['.app.view', '.app.view.scroll-view'];
  return px(value(app, 'padding-top', size)) + headerMinHeight(size) + px(value(app, 'row-gap', size)) + 1;
}

test('SA1 Graph: the mode switch, counts and expand button are centred in the header, normal and expanded', () => {
  for (const size of SIZES) {
    for (const [state, top] of [[D, graphPageDockTop(size)], [X, 0]]) {
      const g = graphHeader(size, top, state);
      assert.ok(g.centred, size.w + 'x' + size.h + ' ' + state + ': centred');
      assert.equal(Math.round((g.left + g.right) / 2), Math.round(size.w / 2));
      assert.equal(value(['.dk-cts', state + ' .dk-cts'], 'justify-content', size, 'normal'), 'center', 'the counts are centred');
    }
  }
});

test('SA1 Graph: no header control lies in the corner zone at the four sizes, normal and expanded', () => {
  for (const size of SIZES) {
    const normal = graphHeader(size, graphPageDockTop(size), D);
    for (const part of normal.parts) assert.ok(!zoneHit(part, size.w), size.w + 'x' + size.h + ' normal: ' + JSON.stringify(part));
    assert.ok(normal.top >= ZONE.top, size.w + 'x' + size.h + ' normal starts below the zone (' + normal.top + ')');
    const max = graphHeader(size, 0, X);
    assert.ok(max.twoLines, size.w + 'x' + size.h + ' expanded: the counts line sits above the controls');
    for (const part of max.parts) assert.ok(!zoneHit(part, size.w), size.w + 'x' + size.h + ' expanded: ' + JSON.stringify(part));
    assert.ok(max.top >= ZONE.top, size.w + 'x' + size.h + ' expanded starts below the zone (' + max.top + ')');
  }
});

test('SA1 Graph: Holo and Ring share the header layout, so the expanded view holds in both modes', () => {
  const layout = /^(?:display|order|flex(?:-[a-z]+)?|width|min-height|height|margin(?:-[a-z]+)?|padding(?:-[a-z]+)?|gap|row-gap|justify-[a-z]+|align-[a-z]+|position|inset|top|left|right)$/;
  const header = /\.dk-(?:hd|live|tt|sw|cts|last|bts|btn|max|col)\b/;
  for (const r of RULES) {
    for (const sel of r.selectors) {
      if (!/data-mode|data-v=|hv-|rg-/.test(sel) || !header.test(sel)) continue;
      // The switch's thumb slides by mode; that is drawing, not layout.
      if (/\.thumb$/.test(sel)) continue;
      for (const [p] of r.decls) assert.doesNotMatch(p, layout, 'a mode-only header layout rule: ' + sel + ' { ' + p + ' }');
    }
  }
  // The header is built once; switching Holo and Ring changes only data-mode on the dock, so the expanded
  // header is the same set of rules in both modes. The rules above need its parts to be the header's own flex items.
  const kids = headerMarkup();
  for (const part of ['dk-live', 'dk-tt', 'dk-sw', 'dk-cts', 'dk-last', 'dk-bts']) assert.ok(kids.includes(part), part + ' is a direct child of .dk-hd');
  for (const view of ['graph', 'ops']) {
    for (const mode of ['holo', 'ring']) {
      const el = mountDock(view, { state: 'max', mode });
      assert.equal(el.dataset.state, 'max', view + ' ' + mode);
      assert.equal(el.dataset.mode, mode, view + ' ' + mode);
      for (const size of SIZES) {
        const g = graphHeader(size, 0, '.dock[data-state="' + el.dataset.state + '"]');
        assert.ok(g.top >= ZONE.top && g.centred && !g.parts.some(p => zoneHit(p, size.w)), view + ' ' + mode + ' ' + size.w + 'x' + size.h);
      }
    }
  }
});

// The classes of .dk-hd's direct children, read from the markup dock.mount() writes.
function headerMarkup() {
  let html = '';
  const el = mountDock('graph', { state: 'expanded', mode: 'holo' }, h => { if (!html) html = h; });
  assert.ok(el && html.includes('dk-hd'));
  const kids = [];
  let depth = 0, at = -1;
  for (const m of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*?)(\/?)>/gi)) {
    const [, close, , attrs, self] = m;
    if (close) { depth--; if (depth === at) at = -1; continue; }
    const cls = /class="([^"]*)"/.exec(attrs)?.[1] || '';
    if (at < 0 && /(^|\s)dk-hd(\s|$)/.test(cls)) at = depth;
    else if (at >= 0 && depth === at + 1) kids.push(...cls.split(/\s+/));
    if (!self) depth++;
  }
  return kids;
}
// A minimal stand-in document, as in ops-dom-dock.test.mjs; onHTML sees the markup the dock writes.
function mountDock(view, ui, onHTML) {
  const doc = { hidden: true, addEventListener() {}, removeEventListener() {} };
  const node = () => {
    const children = new Map();
    let inner = '';
    return { ownerDocument: doc, dataset: {}, hidden: false, inert: false, style: { setProperty() {} },
      getContext() { return null; }, getBoundingClientRect() { return { width: 0, height: 0 }; },
      get innerHTML() { return inner; }, set innerHTML(v) { inner = v; if (onHTML) onHTML(v); },
      textContent: '', clientWidth: 0, clientHeight: 0, offsetHeight: 0,
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {}, remove() {},
      contains(other) { return other === this || [...children.values()].some(n => n.contains(other)); },
      querySelector(s) { if (!children.has(s)) children.set(s, node()); return children.get(s); },
      querySelectorAll: () => [], focus() { doc.activeElement = this; } };
  };
  const el = node(), header = node(), insp = node();
  insp.id = 'insp';
  el.parentElement = { children: [header, el, insp] };
  doc.body = { append() {} };
  doc.documentElement = node(); doc.activeElement = header;
  doc.documentElement.style.removeProperty = () => {};
  doc.defaultView = { innerWidth: 669, innerHeight: 786, setTimeout: () => 1, clearTimeout() {},
    scrollTo() {}, addEventListener() {}, removeEventListener() {}, getComputedStyle: () => ({ fontSize: '16px' }) };
  const handle = mountDockModule(el, { view, ui });
  handle.render({}, new Set(['ui']));
  handle.destroy();
  return el;
}

test('SA1: tap targets stay at least 44px and the focused graph keeps its header height in normal view', () => {
  for (const size of SIZES.filter(s => s.coarse)) {
    // The expand button on the focused graph keeps its 44px box.
    assert.equal(px(value(['.dk-btn', '.dock.fill .dk-max'], 'min-height', size)), 44);
    // The normal view moves nothing taller: the header's vertical padding is unchanged in total.
    const base = ['.dk-hd'], fill = ['.dk-hd', D + ' .dk-hd'];
    const sum = sel => px(value(sel, 'padding-top', size)) + px(value(sel, 'padding-bottom', size));
    assert.equal(sum(fill), sum(base), size.w + 'x' + size.h + ': header padding total unchanged');
  }
});

// SA1-M2: every dock control a finger can reach is at least 44px each way on a coarse pointer, in every dock state,
// and the desktop (fine pointer) layout keeps its compact controls.
const TOUCH = [['Restore/Max', '.dk-btn'], ['Collapse/Hide', '.dk-btn'], ['Holo and Ring switch', '.dk-sw button'], ['Ring chips', '.dock .chip']];
for (const [w, h] of [[382, 562], [669, 951], [786, 669], [1440, 900]])
  for (const [name, sel] of TOUCH)
    test(`SA1-M2 ${name} is a 44px target on a coarse pointer at ${w}x${h}`, () => {
      for (const state of ['collapsed', 'expanded', 'max']) {
        const sels = [sel, `.dock[data-state="${state}"] ${sel}`];
        for (const prop of ['min-height', 'min-width'])
          assert.ok(px(value(sels, prop, { w, h, coarse: true }, '0px')) >= 44, `${state}: ${prop}`);
        assert.equal(value(sels, 'box-sizing', { w, h, coarse: true }), 'border-box', 'the 44px box includes padding');
      }
      assert.equal(value([sel], 'min-height', { w, h, coarse: false }), undefined, 'a fine pointer keeps compact controls');
    });

// TR1c: the full-width rows reserve the same physical corner as the header.
function dockSelectors(state, fill = false, part = '') {
  const child = part ? ' .dk-' + part : '';
  return [part ? '.dk-' + part : '.dock', `.dock[data-state="${state}"]` + child,
    ...(fill ? ['.dock.fill' + child] : []), ...(fill && state !== 'max' ? [D + child] : [])];
}

for (const w of [560, 669, 786, 951, 1440]) for (const coarse of [false, true])
  test(`TR1c Network row clears the 240px band at ${w}px, coarse ${coarse}`, () => {
    const size = { w, h: 669, coarse };
    const network = ['.pg-toolbar', '.tn-content>.pg-toolbar'];
    assert.equal(value(network, 'padding-inline-end', size), 'var(--island-clear,240px)');
    assert.equal(value(network, 'flex-wrap', size), 'wrap', 'Network buttons can use another line');
  });
for (const w of [560, 669, 786, 951, 1440]) for (const coarse of [false, true])
  test(`TR1c dock rows clear the 240px band at ${w}px, coarse ${coarse}`, () => {
    const size = { w, h: 669, coarse };
    for (const state of ['collapsed', 'expanded', 'max']) for (const fill of [false, true]) {
      if (!fill && state !== 'max') continue; // TR1d: bottom docks never enter the island band.
      const head = dockSelectors(state, fill, 'hd');
      assert.equal(value(head, 'padding-inline-end', size), 'var(--island-clear,240px)', `${state}, fill ${fill}: Hide and Max/Restore stay inside the row`);
      assert.equal(value(head, 'flex-wrap', size), 'wrap', `${state}: controls stay whole on another line`);
      assert.equal(value(dockSelectors(state, fill, 'cts'), 'flex-wrap', size), 'wrap', 'each busy/waiting/hand-off count stays whole');
      assert.equal(value(dockSelectors(state, fill, 'bts'), 'flex-shrink', size), '0', 'button group cannot be crushed');
    }
  });
for (const [w, h] of [[560, 786], [669, 786], [786, 669], [1180, 786], [1440, 900]])
  for (const coarse of [false, true])
    test(`TR1d bottom headers keep their original row layout at ${w}x${h}, coarse ${coarse}`, () => {
      const size = { w, h, coarse };
      for (const state of ['collapsed', 'expanded']) {
        const head = dockSelectors(state, false, 'hd');
        assert.equal(value(head, 'padding-inline-end', size), undefined, state + ': no island end padding');
        const compact = w <= 1180 && state === 'collapsed';
        assert.equal(value(head, 'flex-wrap', size), compact ? 'nowrap' : 'wrap', state + ': pre-TR1c flex layout');
        assert.equal(value(dockSelectors(state, false, 'cts'), 'flex-wrap', size, 'nowrap'), 'nowrap', state + ': counts stay on one line');
        assert.equal(value(dockSelectors(state, false, 'bts'), 'flex-shrink', size, '1'), '1', state + ': original flex shrink');
        assert.equal(value(head, 'padding-right', size), w > 1180 ? '.7rem' : compact ? '.5rem' : '.55rem', state + ': ordinary end padding');
      }
    });
for (const w of [560, 669, 786, 951, 1440])
  test(`TR1c maximised Ring roster clears band at ${w}px`, () => {
    const size = { w, h: 669, coarse: true }, max = '.dock[data-state="max"]';
    assert.equal(px(value(['.dk-hd', max + ' .dk-hd'], 'min-height', size)), 120, 'Ring roster starts below the band even beside a short Ring (zero safe area)');
    assert.equal(value(['.rg-side h4', max + ' .rg-side h4'], 'justify-content', size), 'flex-start', 'roster counts and Hide legend stay beside their labels');
  });
for (const [w, h] of [[560, 786], [669, 786], [786, 669], [1180, 786], [1180.01, 786], [1440, 900]])
  for (const coarse of [false, true])
    test(`TR1d maximised header reserves the top safe area once at ${w}x${h}, coarse ${coarse}`, () => {
      const size = { w, h, coarse };
      for (const layout of ['ops', 'graph', 'scroll-graph']) {
        const fill = layout !== 'ops';
        const dock = dockSelectors('max', fill), head = dockSelectors('max', fill, 'hd');
        if (layout === 'graph') dock.push('.app.view:not(.scroll-view)>#dock.dock.fill[data-state="max"]');
        if (layout === 'scroll-graph') {
          const max = '.app.scroll-view>#dock.dock.fill[data-state="max"]';
          dock.push(max);
          head.push(max + ' .dk-hd');
        }
        for (const safe of [0, 24]) {
          const length = v => px(v.replace(/env\(safe-area-inset-top,0px\)/g, safe + 'px'));
          const padding = length(value(dock, 'padding-top', size, '0px'));
          assert.equal(padding, w <= 1180 || layout === 'scroll-graph' ? safe : 0, layout + ': existing dock padding');
          const minHeight = length(value(head, 'min-height', size, '0px'));
          assert.equal(padding + minHeight, safe + 120, `${layout}, safe ${safe}: header bottom reserves exactly safe + 120, never twice safe + 120`);
        }
      }
    });
// TR1c-247-2: the header's own top padding sits inside its min-height only under border-box sizing; with
// content-box it would add on top of safe + 120, so the equality above would be a lower bound, not exact.
for (const [w, h] of [[560, 786], [669, 786], [1180, 786], [1180.01, 786], [1440, 900]])
  test(`TR1d maximised header padding is inside its min-height (border-box) at ${w}x${h}`, () => {
    const size = { w, h, coarse: true }, head = dockSelectors('max', false, 'hd');
    assert.equal(value(['*', '.dk-hd', ...head], 'box-sizing', size), 'border-box', 'header padding counts inside min-height');
    const pad = ['padding-top', 'padding-bottom'].reduce((n, prop) => n + px(value(head, prop, size, '0px')), 0);
    assert.ok(pad > 0 && pad < 120, 'the header does have its own vertical padding, and it fits inside the 120px band: ' + pad);
  });
for (const w of [382, 519, 540, 559.99])
  test(`TR1c folded rows keep their existing layout at ${w}px`, () => {
    const size = { w, h: 562, coarse: true };
    assert.equal(value(['.pg-toolbar', '.tn-content>.pg-toolbar'], 'padding-inline-end', size), undefined);
    for (const state of ['collapsed', 'expanded', 'max']) {
      const head = ['.dk-hd', `.dock[data-state="${state}"] .dk-hd`];
      assert.equal(value(head, 'padding-inline-end', size), undefined);
      assert.equal(value(head, 'min-height', size, '0'), '0');
    }
    assert.equal(value(['.dk-cts'], 'flex-wrap', size), undefined);
    assert.equal(value(['.dk-bts'], 'flex-shrink', size), undefined);
    assert.equal(value(['.rg-side h4', '.dock[data-state="max"] .rg-side h4'], 'justify-content', size), 'space-between');
  });

// TR1-m2: the TR1 sheets relax the SA1 rules from 560px up; pin both sides of that boundary and a wide desktop.
const BOUNDARY = Object.freeze([559, 560, 900].flatMap(w => [true, false].map(coarse => ({ w, h: 800, coarse }))));
test('TR1-m2 Pipeline keeps the corner zone clear at 559, 560 and 900px', () => {
  for (const size of BOUNDARY) {
    const g = pipelineHeader(size), at = size.w + 'px, coarse ' + size.coarse;
    assert.ok(!zoneHit(g, size.w), at + ': switch at ' + JSON.stringify(g));
    assert.ok(g.top >= ZONE.top, at + ': the switch starts below the zone (' + g.top + ')');
  }
});
test('TR1-m2 Run Log keeps the corner zone clear at 559, 560 and 900px', () => {
  for (const size of BOUNDARY) {
    const g = runlogHeader(size), at = size.w + 'px, coarse ' + size.coarse;
    assert.ok(!zoneHit(g, size.w), at + ': link at ' + JSON.stringify(g));
    assert.ok(g.top >= ZONE.top, at + ': the link starts below the zone (' + g.top + ')');
    assert.equal(px(value(RL_LINK, 'min-height', size)), 44, at + ': tap target');
  }
});
// The effective end padding: per selector (most specific first) the logical longhand, else the padding shorthand.
function effectiveEnd(selectors, size) {
  for (const sel of [...selectors].reverse()) {
    const v = value([sel], 'padding-inline-end', size) ?? value([sel], 'padding-right', size);
    if (v !== undefined) return v;
  }
  return undefined;
}
test('TR1-m2 Pipeline header track: folded at 559px, growing with wrapping from 560px, and at 900px', () => {
  for (const size of BOUNDARY) {
    const rows = value(['.app.view', P, 'html.is-view ' + P], 'grid-template-rows', size), at = size.w + 'px';
    const hdr = ['.hdr-strip', '.app[data-area="pipeline"] .hdr-strip', P + ' #hdr', 'html .app.view #hdr.hdr-strip'];
    if (size.w >= 560) {
      assert.equal(rows, 'auto minmax(0,1fr)', at);
      assert.equal(value(hdr, 'height', size), 'auto', at);
      assert.equal(value(hdr, 'overflow', size), 'visible', at);
      assert.equal(effectiveEnd(hdr, size), 'var(--island-clear)', at + ': the Pipeline padding:0 shorthand must not win');
      assert.equal(value(hdr, 'flex-wrap', size), 'wrap', at);
    } else {
      assert.match(rows, /^\d+px minmax\(0,1fr\)$/, at + ': a fixed header track');
      assert.equal(value(hdr, 'overflow', size), 'hidden', at);
      assert.notEqual(value(hdr, 'padding-inline-end', size, ''), 'var(--island-clear)', at + ': no island reserve while folded');
    }
  }
});

// SA1-M3: the header layout model. These pin properties that move a control into or out of the corner zone but
// that the position estimates above do not read: line direction, the title's own line, the status items' flex
// and wrapping, and the dock title. Each was a surviving mutant.
const STRIP_SEL = ['.hdr', '.hdr-strip', RS, P + ' #hdr', 'html .app.view #hdr.hdr-strip'];
const TITLE_SEL = ['.hdr-strip .strip-t', RS + ' .strip-t', P + ' #hdr .strip-t', '.app[data-area="runlog"] .hdr-strip .strip-t'];
const ALL_SIZES = Object.freeze([...SIZES, ...BOUNDARY, ...[520, 540, 559.99].map(w => ({ w, h: 800, coarse: true }))]);
test('SA1-M3 the headers run left to right, so the corner zone stays on the pill side', () => {
  for (const size of ALL_SIZES)
    assert.equal(value(STRIP_SEL, 'flex-direction', size, 'row'), 'row', size.w + 'px, coarse ' + size.coarse);
});
test('SA1-M3 the strip title keeps its own width and never claims a whole line', () => {
  for (const size of ALL_SIZES) {
    const at = size.w + 'px';
    assert.equal(value(TITLE_SEL, 'flex-basis', size, 'auto'), 'auto', at);
    assert.equal(value(TITLE_SEL, 'flex-grow', size, '0'), '0', at);
    assert.equal(value(TITLE_SEL, 'width', size, 'auto'), 'auto', at);
  }
});
test('SA1-M3 the dock title does not take its own line, expanded or maximised', () => {
  const sel = ['.dk-tt', '.dock[data-state="expanded"] .dk-tt', D + ' .dk-tt', X + ' .dk-tt'];
  for (const size of ALL_SIZES) {
    const at = size.w + 'px';
    assert.equal(value(sel, 'flex-basis', size, 'auto'), 'auto', at);
    assert.equal(value(sel, 'flex-grow', size, '0'), '0', at);
    assert.equal(value(sel, 'width', size, 'auto'), 'auto', at);
  }
});
test('SA1-M3 folded Run Log status items keep zero flex-basis, and their text never wraps (520 to 559.99px)', () => {
  for (const size of ALL_SIZES.filter(s => s.w < 560)) {
    const at = size.w + 'px';
    const short = runlogStrip(size, STATUS.short), long = runlogStrip(size, STATUS.long);
    assert.equal(long.lines, 1, at + ': a long status stays on one line');
    assert.equal(long.strip, short.strip, at + ': strip height');
    const strip = value(RL_STRIP, 'white-space', size);
    assert.equal(strip, 'nowrap', at);
    for (const cls of ['strip-n', 'clock', 'age', 'stl']) {
      const sel = ['.hdr-strip .' + cls, RS + ' .' + cls];
      if (value(sel, 'display', size, 'inline') === 'none') continue;
      assert.equal(value(sel, 'white-space', size, strip), 'nowrap', at + ' ' + cls + ' never wraps');
      assert.match(value(sel, 'flex-basis', size, 'auto'), /^0(?:px|%)?$/, at + ' ' + cls + ' takes only leftover room');
    }
  }
});
