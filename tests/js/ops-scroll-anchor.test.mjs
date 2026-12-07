import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { createLoop, planFor, dirtyOf } from '../../skill/assets/ops/js/views.js';
import { mountPanel as mountAccountsSlot } from '../../skill/assets/ops/js/accounts-slot.js';
import { mountAccountsPanel } from '../../skill/assets/ops/js/accounts-panel.js';

const source = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
const roles = ['plan', 'build', 'review', 'merge', 'approval'];
const keyed = [['ag', 'id'], ['mc', 'm'], ['dr', 'm'], ['', 'port'], ['', 'ev']];

// Document-ordered flow boxes. Inserting h at y grows every spanning box and shifts
// every box below y. Scroll reads force the document-end clamp, including on shrink.
function page(view = 'pipeline', { width = 382, height = 562, header = 36, rubber = false } = {}) {
  const nodes = [], frames = [], calls = [], classes = new Set();
  let extent = 4000, y = 0, onRender = () => {}, headerRenders = 0, measures = 0, styles = 0, queries = 0, comparisons = 0;
  const clamp = () => { if (rubber) return; y = Math.max(0, Math.min(y, extent - height)); };
  const win = { scrollX: 7, innerHeight: height,
    get scrollY() { clamp(); return y; }, set scrollY(v) { y = v; clamp(); },
    scrollTo(x, top) {
      const mode = typeof x;
      if (mode === 'object') { top = x.top; x = x.left || 0; }
      calls.push({ x, top, mode }); this.scrollX = x; y = top; clamp();
    },
    scrollBy(x, dy) {
      if (typeof x === 'object') { const o = x; calls.push({ mode: 'object', ...o }); y += o.top; clamp(); }
      else this.scrollTo(this.scrollX + x, this.scrollY + dy);
    },
  };
  const matches = (el, sel) => sel.split(',').some(s => {
    s = s.trim();
    const m = /^(?:\.([\w-]+))?(?:\[data-([\w-]+)(?:="(.*)")?\])?$/.exec(s);
    if (m) return (!m[1] || el.classes.has(m[1])) && (!m[2] || el.hasAttribute('data-' + m[2]))
      && (m[3] === undefined || el.getAttribute('data-' + m[2]) === m[3].replace(/\\(["\\])/g, '$1'));
    return s[0] === '#' && el.id === s.slice(1);
  });
  const ordered = () => {
    const list = [];
    const walk = parent => { for (const n of nodes.filter(n => n.parentElement === parent)) { list.push(n); walk(n); } };
    walk(null); return list;
  };
  function node(id, top, h, cls = '', parent = null, data = {}) {
    const el = { id, top, height: h, classes: new Set(cls.split(' ').filter(Boolean)),
      parentElement: parent, dataset: { ...data }, isConnected: true, position: 'static', overflowY: 'visible', overflowX: 'visible', clientWidth: width, left: 0,
      get clientHeight() { return this.height; },
      get scrollHeight() { return this.contentHeight ?? this.height; },
      hasAttribute(a) { return a.startsWith('data-') && Object.hasOwn(this.dataset, a.slice(5)); },
      getAttribute(a) { return this.hasAttribute(a) ? this.dataset[a.slice(5)] : null; },
      matches(s) { return matches(this, s); },
      contains(other) { for (let p = other; p; p = p.parentElement) if (p === this) return true; return false; },
      querySelectorAll(s) { return ordered().filter(n => n !== this && n.isConnected && this.contains(n) && matches(n, s)); },
      querySelector(s) { return this.querySelectorAll(s)[0] || null; },
      compareDocumentPosition(other) { comparisons++; const list = ordered(); return list.indexOf(this) < list.indexOf(other) ? 4 : 2; },
      getBoundingClientRect() { measures++; const t = this.top - win.scrollY;
        return { top: t, bottom: t + this.height, height: this.height, width: this.clientWidth, left: this.left, right: this.left + this.clientWidth }; },
    };
    nodes.push(el); return el;
  }
  const app = { querySelectorAll(s) { queries++; return ordered().filter(n => n.isConnected && matches(n, s)); },
    querySelector(s) { return this.querySelectorAll(s)[0] || null; } };
  const root = { classList: { contains: c => classes.has(c) }, get scrollHeight() { clamp(); return extent; } };
  const sandbox = { window: win, innerWidth: width, innerHeight: height, root, app,
    doc: { hidden: false, documentElement: root, querySelector: s => app.querySelector(s) },
    hdrEl: header === null ? null : { getBoundingClientRect: () => { measures++; return { bottom: header }; } }, lgEl: null,
    initial: () => ({ pulses: [] }), reduce: (s, a) => a.next || s, deps: {}, dirtyOf,
    DIRTY: ['machines', 'agents', 'ui'], plan: planFor(view), ui: { state: 'expanded' },
    chrome: [], hdr: { render() { headerRenders++; } }, insp: null, inspectedEvent: null, rm: true, PULSE_MS: 5000,
    createLoop, requestAnimationFrame: f => (frames.push(f), frames.length),
    getComputedStyle: el => { styles++; return { position: el.position, overflowY: el.overflowY, overflowX: el.overflowX }; }, fitGraph: () => false,
  };
  sandbox.chrome.push(sandbox.hdr);
  const stateStart = source.indexOf('// ---------- state ----------'), stateEnd = source.indexOf('const fetchJSON', stateStart);
  const loopStart = source.indexOf('// ---------- the single rAF loop ----------'), loopEnd = source.indexOf('// ---------- sizes ----------', loopStart);
  const api = vm.runInNewContext(source.slice(stateStart, stateEnd) + source.slice(loopStart, loopEnd) + `
    ({ dispatch, subscribe, keep: fn => typeof keepPlace === 'function' ? keepPlace(fn) : fn(),
      anchor: () => readerAnchor(), regions(list) { regions = list; }, user(v) { userRender = v; },
      frame(keys) { dirty.clear(); keys.forEach(k => dirty.add(k)); loop.request(); }, errors: () => loop.errors() })`, sandbox);
  const regionNodes = [];
  return { win, calls, nodes, classes, sandbox, node, api,
    get measures() { return measures; }, get styles() { return styles; }, get queries() { return queries; }, get comparisons() { return comparisons; }, get headerRenders() { return headerRenders; },
    get extent() { return extent; }, set extent(v) { extent = v; clamp(); },
    region(id, top, h) {
      const el = node(id, top, h, 'region'); regionNodes.push(el);
      api.regions(regionNodes.map((el, i) => ({ el, region: { id: el.id },
        render() { if (i === 0) onRender(); }, resize() {} })));
      return el;
    },
    insert(at, delta) {
      for (const n of nodes) if (n.isConnected) {
        if (n.top >= at) n.top += delta;
        else if (n.top + n.height > at) n.height += delta;
      }
      extent += delta; clamp();
    },
    bottom() { win.scrollY = extent; },
    run(fn = () => {}, keys = ['agents']) {
      onRender = fn; api.frame(keys); frames.shift()();
      assert.equal(api.errors(), 0, 'the real loop must not swallow a harness or implementation error');
    },
    ctx() {
      Object.assign(sandbox, { esc: v => v, hex: v => v, setUi() {}, select() {}, selected() {}, openInspector() {}, fetchJSON() {}, addSheet() {} });
      const a = source.indexOf('const shared = {'), b = source.indexOf('// ---------- the page frame', a);
      return vm.runInNewContext(source.slice(a, b) + '\nctxFor(null)', sandbox);
    },
    subscribe: api.subscribe,
    dispatch(next) { api.dispatch({ next: { pulses: [], ...next } }); },
    poll(fn) { return api.keep(fn); },
    user(action) {
      const start = source.indexOf('function setUi(patch)'), end = source.indexOf('\napplyUi();', start);
      const selStart = source.indexOf('function openInspector('), selEnd = source.indexOf('\nconst selected', selStart);
      Object.assign(sandbox, { pageUi: v => v, store: null, applyUi() {}, open: null, inspectedEvent: null,
        inspector: { sameRef: (a, b) => a === b }, loop: { request() {} } });
      vm.runInNewContext(source.slice(start, end) + '\n' + source.slice(selStart, selEnd) + '\n' + action, sandbox);
    },
  };
}

// Synthetic role counts, heading/card/trace heights; the topology matches the CSS:
// a stack, equal 1fr rows with plan/build then review/merge/approval, or five columns.
function pipeline(width, height) {
  const p = page('pipeline', { width, height });
  const columns = width >= 1180, band = width > 520 && !columns;
  const r = p.region('pipeline', 44, 2400); p.node('bus', 44, 180, 'pl-bus', r);
  const counts = [1, 6, 2, 0, 0], boxes = roles.map(role => p.node(role, 0, 0, 'sg', r));
  const panels = p.region('panels', 0, 260), log = p.node('log', 0, 260, 'pn pn-log', panels);
  const natural = (n, i) => {
    const perRow = columns || (band && i !== 1) ? 1 : 2;
    const rows = Math.ceil(n / perRow);
    return 30 + (rows ? rows * 64 + (rows - 1) * 9 : 20) + (band ? 63 : 83);
  };
  function layout() {
    const hs = counts.map(natural), row = Math.max(...hs); let end = 260;
    boxes.forEach((box, i) => {
      box.top = columns ? 260 : band ? 260 + (i > 1 ? row + 10 : 0) : end;
      box.height = columns || band ? row : hs[i];
      if (!columns && !band) end += hs[i] + 12;
    });
    if (columns) end = 260 + row;
    else if (band) end = 260 + row * 2 + 10;
    else end -= 12;
    r.height = end - r.top; panels.top = log.top = end + 12; p.extent = end + 286;
  }
  layout();
  return { p, boxes, log, grow(i, count) { counts[i] += count; layout(); } };
}
for (const [w, h] of [[382, 562], [704, 786], [1440, 900]]) {
  for (const role of roles) for (const count of [8, -8]) test(`LP10b bottom ${w}x${h} ${role} count ${count}`, () => {
    const { p, log, grow } = pipeline(w, h);
    if (count < 0) grow(roles.indexOf(role), 8);
    p.bottom(); const before = log.getBoundingClientRect().top;
    const y = p.win.scrollY, extent = p.extent;
    p.run(() => grow(roles.indexOf(role), count));
    assert.equal(log.getBoundingClientRect().top, before);
    assert.equal(p.win.scrollY, y + p.extent - extent);
    assert.equal(p.calls.length, p.extent > extent ? 1 : 0, 'shrink already clamps to the new bottom');
  });
  for (const delta of [120, -80]) for (const where of ['above', 'below']) test(`LP10b X23-1d mid-role ${w}x${h} ${where} ${delta}`, () => {
    const p = page('pipeline', { width: w, height: h }); const r = p.region('pipeline', 44, 3000);
    const sg = p.node('build', 500, 1500, 'sg', r), read = p.node('read', 1440, 100, 'ag', sg, { id: 'lane-1' });
    p.node('review', 2012, 400, 'sg', r); p.win.scrollY = 1400;
    p.run(() => p.insert(where === 'above' ? 1200 : 1900, delta));
    assert.equal(read.getBoundingClientRect().top, 40); assert.equal(p.win.scrollY, 1400 + (where === 'above' ? delta : 0));
  });
}
for (const next of ['pn-log', 'sg', 'pipeline']) for (const delta of [120, -80]) for (const where of ['above', 'below']) {
  test(`LP10b straddle ${next} ${where} ${delta}`, () => {
    const p = page(next === 'pipeline' ? 'ops' : 'pipeline'); const r = p.region(next === 'pipeline' ? 'machines' : 'pipeline', 100, 2100);
    const span = next === 'pipeline' ? r : p.node('build', 100, 2100, 'sg', r);
    const read = p.node('read', 1940, 90, next === 'pipeline' ? 'mc' : 'ag', span, next === 'pipeline' ? { m: 'alpha' } : { id: 'lane-1' });
    const after = p.region('after', 2212, 900); p.node('next', 2212, 900, next === 'pipeline' ? 'pl-bus' : next === 'sg' ? 'sg' : 'pn pn-log', after);
    p.win.scrollY = 1900; p.run(() => p.insert(where === 'above' ? 1500 : 2150, delta));
    assert.equal(read.getBoundingClientRect().top, 40); assert.equal(p.win.scrollY, 1900 + (where === 'above' ? delta : 0));
  });
}
for (const [cls, attr] of keyed) test(`LP10b rebuilt keyed candidate ${cls || attr}`, () => {
  const p = page(); const r = p.region('pipeline', 100, 3000), span = p.node('span', 200, 2200, 'sg', r), key = 'lane-"\\one';
  const old = p.node('old', 1040, 80, cls, span, { [attr]: key }); p.win.scrollY = 1000; let fresh;
  p.run(() => { p.insert(900, 75); old.isConnected = false; fresh = p.node('new', old.top, 80, cls, span, { [attr]: key }); });
  assert.equal(fresh.getBoundingClientRect().top, 40); assert.equal(p.win.scrollY, 1075);
});
test('LP10b missing key uses stable fallback; missing both skips', () => {
  for (const remove of [false, true]) {
    const p = page(); const r = p.region('pipeline', 100, 3000), sg = p.node('sg', 800, 2000, 'sg', r);
    const card = p.node('card', 1040, 80, 'ag', sg, { id: 'lane-1' }); p.win.scrollY = 1000;
    p.run(() => { p.insert(700, 80); card.isConnected = false; if (remove) sg.isConnected = false; });
    assert.equal(p.win.scrollY, remove ? 1000 : 1080); assert.equal(p.calls.length, remove ? 0 : 1);
  }
});
test('LP10b document order wins; fixed hidden and header-covered boxes are skipped', () => {
  const p = page(); const r = p.region('pipeline', 100, 3000); p.node('covered', 1000, 30, 'ag', r, { id: 'covered' });
  const fixed = p.node('fixed', 1037, 90, 'pn', r); fixed.position = 'fixed'; p.node('hidden', 1038, 0, 'sg', r);
  const first = p.node('first', 1120, 100, 'ag', r, { id: 'first' }); p.node('nearer', 1040, 100, 'ag', r, { id: 'second' });
  p.win.scrollY = 1000; p.run(() => { first.top += 80; });
  assert.equal(first.getBoundingClientRect().top, 120); assert.equal(p.win.scrollY, 1080);
});
test('LP10b tall section with only a straddling card falls back to itself', () => {
  const p = page(); const r = p.region('pipeline', 100, 3000), sg = p.node('sg', 300, 1000, 'sg', r);
  p.node('straddling-card', 990, 200, 'ag', sg, { id: 'lane-1' }); p.node('next', 1312, 500, 'sg', r); p.win.scrollY = 1000;
  p.run(() => p.insert(1250, 120)); assert.equal(p.win.scrollY, 1000); assert.equal(p.calls.length, 0);
});
test('LP10b gap anchors the first visible section after the gap', () => {
  const p = page(); p.region('above', 100, 700); const read = p.region('panels', 1200, 900); p.win.scrollY = 1000;
  p.run(() => p.insert(600, 100)); assert.equal(read.getBoundingClientRect().top, 200); assert.equal(p.win.scrollY, 1100);
});
for (const header of [36, null]) test(`LP10b reader line with header ${header}`, () => {
  const p = page('pipeline', { header }); const r = p.region('pipeline', 100, 3000);
  const read = p.node('read', header === null ? 1010 : 1040, 80, 'ag', r, { id: 'lane-1' }); p.win.scrollY = 1000;
  const before = read.getBoundingClientRect().top; p.run(() => p.insert(800, 80)); assert.equal(read.getBoundingClientRect().top, before);
});
for (const delta of [-80, 70]) test(`LP10b real machines nine-card column above-reader ${delta}`, () => {
  const p = page('machines'); const r = p.region('machines', 36, 1790);
  const cards = Array.from({ length: 9 }, (_, i) => p.node('m' + i, 36 + i * 200, 190, 'mc', r, { m: 'machine-' + i }));
  p.extent = 1840; p.win.scrollY = cards[4].top - 40; p.run(() => p.insert(cards[0].top + 80, delta), ['machines']);
  assert.equal(cards[4].getBoundingClientRect().top, 40);
});
test('LP10b machines bottom growth keeps the last card in place', () => {
  const p = page('machines'); const r = p.region('machines', 36, 1790);
  const cards = Array.from({ length: 9 }, (_, i) => p.node('m' + i, 36 + i * 200, 190, 'mc', r, { m: 'machine-' + i }));
  p.extent = 1840; p.bottom(); const before = cards[8].getBoundingClientRect().top;
  p.run(() => p.insert(100, 70)); assert.equal(cards[8].getBoundingClientRect().top, before);
});
test('LP10b graph geometry: strip, one dock, ring drawing then natural-flow side lists', () => {
  const p = page('graph'); const dock = p.region('dock', 36, 1536);
  p.node('dock-header', 36, 64, 'dk-hd', dock);
  const ring = p.node('ring', 100, 1472, 'rg', dock);
  p.node('drawing', 100, 600, 'rg-stage', ring);
  const side = p.node('side', 700, 872, 'rg-side', ring);
  p.node('busy', 700, 300, 'chips', side);
  const read = p.node('reading-ring', 1000, 250, 'key', side);
  p.node('arcs', 1250, 322, 'sgr', side);
  p.extent = 1586; p.win.scrollY = 960; p.run(() => p.insert(850, 80));
  assert.equal(p.win.scrollY, 960, 'no keyed descendant: the dock is the mid-page fallback');
  assert.equal(read.getBoundingClientRect().top, 120);
  p.bottom(); const before = read.getBoundingClientRect().top;
  p.run(() => p.insert(850, 80)); assert.equal(read.getBoundingClientRect().top, before);
});
test('LP10b accounts geometry: strip, one area, account cards then context rows', () => {
  const p = page('accounts'); const area = p.region('area', 36, 1800);
  const panel = p.node('panel', 36, 1800, 'acc-panel', area);
  p.node('panel-header', 36, 64, 'acc-head', panel);
  p.node('provider-1', 100, 300, 'acc-card', panel);
  p.node('provider-2', 420, 300, 'acc-card', panel);
  const contexts = p.node('contexts', 740, 1096, 'acc-ctxs', panel);
  const read = p.node('context-row', 1040, 40, 'acc-ctx', contexts);
  p.extent = 1850; p.win.scrollY = 1000; p.run(() => p.insert(600, 80));
  assert.equal(p.win.scrollY, 1000, 'no keyed descendant: the area is the mid-page fallback');
  assert.equal(read.getBoundingClientRect().top, 120);
  p.bottom(); const before = read.getBoundingClientRect().top;
  p.run(() => p.insert(600, 80)); assert.equal(read.getBoundingClientRect().top, before);
});
function opsPage() {
  const p = page('ops', { width: 704, height: 786 }); p.region('machines', 80, 600);
  const pl = p.region('pipeline', 700, 800); p.node('bus', 700, 180, 'pl-bus', pl);
  const panels = p.region('panels', 1520, 1000), acct = p.node('acct', 2300, 220, 'pn pn-acct', panels);
  const lg = p.node('legend', 2540, 600); p.sandbox.lgEl = lg; p.extent = 3340; p.win.scrollY = 2500;
  return { p, acct, lg };
}
test('LP10b dispatch corrects synchronous subscriber accounts growth at legend', () => {
  const { p, acct, lg } = opsPage(); p.subscribe(() => p.insert(acct.top + 100, 140)); p.dispatch({ sessions: [] });
  assert.equal(lg.getBoundingClientRect().top, 40); assert.equal(p.calls.length, 1);
});
test('LP10b subscriber and frame correct each change exactly once', () => {
  const { p, acct, lg } = opsPage(); p.subscribe(() => p.insert(acct.top + 100, 40));
  p.dispatch({ sessions: [] }); p.run(() => p.insert(1000, 295));
  assert.equal(lg.getBoundingClientRect().top, 40); assert.equal(p.win.scrollY, 2835); assert.equal(p.calls.length, 2);
});
for (const fail of [false, true]) test(`LP10b accounts poll ${fail ? 'failure' : 'success'} uses shared correction`, async () => {
  const { p, acct, lg } = opsPage(); let poll, pending = [], delta = 0;
  const el = { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [],
    set innerHTML(v) { if (delta) { p.insert(acct.top + 100, delta); delta = 0; } } };
  const h = mountAccountsSlot(el, Object.assign(p.ctx(), { importer: async () => ({ mountAccountsPanel: (el, c) => mountAccountsPanel(el, { ...c, setInterval: fn => { poll = fn; return 1; }, clearInterval() {} }) }), fetchJSON: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    getState: () => ({}), subscribe: p.subscribe, setInterval: fn => { poll = fn; return 1; }, clearInterval() {} }));
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  await h.ready; await flush(); pending.shift().resolve({ enabled: false }); await flush(); poll(); await flush(); delta = 140;
  const req = pending.shift(); if (fail) req.reject(new Error('synthetic')); else req.resolve({ enabled: false }); await flush();
  assert.equal(lg.getBoundingClientRect().top, 40); assert.equal(p.calls.length, 1); h.destroy();
});
for (const guard of ['top', 'lock', 'max', 'user']) for (const path of ['frame', 'subscriber', 'poll']) test(`LP10b ${guard} guard on ${path}`, () => {
  const p = page(); p.region('pipeline', guard === 'top' ? 100 : 1040, 1000); p.win.scrollY = guard === 'top' ? 0 : 1000;
  if (guard === 'lock') p.classes.add('card-open'); if (guard === 'max') p.sandbox.ui.state = 'max'; if (guard === 'user') p.api.user(true);
  const before = p.win.scrollY, grow = () => p.insert(guard === 'top' ? 50 : 800, 100);
  if (path === 'frame') p.run(grow); if (path === 'subscriber') { p.subscribe(grow); p.dispatch({ sessions: [] }); } if (path === 'poll') p.poll(grow);
  assert.equal(p.calls.length, 0); assert.equal(p.win.scrollY, before);
});
for (const action of ['setUi({ activityCollapsed: true })', 'setUi({ logCollapsed: true })', "setUi({ role: 'build' })", "openInspector({ id: 'lane-1' })", "select({ id: 'alpha' })"]) test(`LP10b user entry point ${action} skips once then resumes`, () => {
  const p = page(); const r = p.region('pipeline', 1040, 1000); p.win.scrollY = 1000;
  p.user(action); p.run(() => p.insert(800, 100)); assert.equal(p.calls.length, 0);
  const before = r.getBoundingClientRect().top; p.run(() => p.insert(800, 100)); assert.equal(r.getBoundingClientRect().top, before);
});
for (const delta of [0, .49, -.49, .5, -.5]) test(`LP10b correction threshold ${delta}`, () => {
  const p = page(); const r = p.region('pipeline', 1040, 1000); p.win.scrollY = 1000;
  p.run(() => { r.top += delta; }); assert.equal(p.calls.length, Math.abs(delta) >= .5 ? 1 : 0);
});
test('LP10b header-only frame measures nothing and still ticks', () => {
  const p = page(); p.region('pipeline', 1040, 1000); p.win.scrollY = 1000;
  p.run(() => { throw new Error('region rendered'); }, []); assert.equal(p.measures, 0); assert.equal(p.headerRenders, 1); assert.equal(p.calls.length, 0);
});
test('LP10b lock acquired during render prevents correction', () => {
  const p = page(); p.region('pipeline', 1040, 1000); p.win.scrollY = 1000;
  p.run(() => { p.insert(800, 100); p.classes.add('card-open'); }); assert.equal(p.calls.length, 0);
});
test('LP10b bottom shrink shorter than viewport accepts browser clamp', () => {
  const p = page(); p.region('pipeline', 36, 900); p.extent = 950; p.bottom();
  p.run(() => p.insert(100, -600)); assert.equal(p.win.scrollY, 0); assert.equal(p.calls.length, 0);
});
test('LP10b terminal static region does not spuriously scroll', () => {
  const p = page('terminal'); p.region('area', 36, 500); p.extent = 562; p.run(); assert.equal(p.calls.length, 0);
});
test('LP10b CSS disables native anchoring without root smooth scrolling', () => {
  const dir = new URL('../../skill/assets/ops/', import.meta.url);
  const css = readdirSync(dir).filter(f => f.endsWith('.css')).map(f => readFileSync(new URL(f, dir), 'utf8')).join('\n');
  assert.match(css, /(?:^|\n)(?::root|html)\{[^}]*overflow-anchor:\s*none\s*[;}]/);
  for (const [, selectors, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) if (/(?:^|[\s,])(?:html|:root)(?:[\s,.#:[>+~]|$)/.test(selectors)) assert.doesNotMatch(declarations, /scroll-behavior:\s*smooth/);
});

test('LP10b correction uses two-number scroll calls and preserves horizontal position', () => {
  const p = page(); p.region('pipeline', 1040, 1000); p.win.scrollY = 1000;
  p.run(() => p.insert(800, 80)); assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].mode, 'number'); assert.equal(p.win.scrollX, 7);
});

// Preserve LP10's after-all-regions boundary: a correction before sizing misses later changes.
test('LP10b measures once around chrome, every region and graph sizing', () => {
  const p = page('graph'); const first = p.region('dock', 1040, 1000), second = p.region('tail', 2200, 900);
  p.win.scrollY = 1000;
  p.sandbox.chrome.push({ render() { first.top += 11; } });
  p.sandbox.fitGraph = r => { first.top += 17; return true; };
  p.api.regions([
    { el: first, region: { id: 'dock' }, render() { first.top += 100; }, resize() { first.top += 23; } },
    { el: second, region: { id: 'tail' }, render() { first.top += 29; }, resize() { first.top += 31; } },
  ]);
  p.run(); assert.equal(p.win.scrollY, 1228); assert.equal(first.getBoundingClientRect().top, 40); assert.equal(p.calls.length, 1);
});
test('LP10b no visible candidate or unchanged geometry makes no correction', () => {
  const p = page(); const r = p.region('pipeline', 1040, 1000); p.win.scrollY = 1000;
  p.run(); assert.equal(p.calls.length, 0);
  r.height = 0; p.run(() => { r.top += 100; }); assert.equal(p.calls.length, 0);
});
test('LP10b bottom tolerance includes two pixels and excludes three', () => {
  for (const offset of [2, 3]) {
    const p = page(); p.region('pipeline', 36, 3900); p.win.scrollY = p.extent - 562 - offset;
    p.run(() => p.insert(3800, 100));
    assert.equal(p.calls.length, offset === 2 ? 1 : 0);
    if (offset === 2) assert.equal(p.win.scrollY + 562, p.extent);
  }
});

// LP10c: the grid tracks stretch to their row height; card content does not.
for (const width of [704, 1440]) for (const delta of [146, -73]) test(`LP10c stretched pl-cols ${width} ${delta}`, () => {
  const p = page('pipeline', { width, height: width === 704 ? 786 : 900 });
  const region = p.region('pipeline', 44, 3300), grid = p.node('cols', 260, 3000, 'pl-cols', region);
  const plan = p.node('plan', 260, 1700, 'sg', grid), build = p.node('build', 260, 1700, 'sg', grid);
  p.node('short-plan', 290, 64, 'ag', plan, { id: 'plan-1' });
  const cards = Array.from({ length: 18 }, (_, i) => p.node('build-' + i, 290 + i * 90, 80, 'ag', build, { id: 'build-' + i }));
  if (width === 704) { p.node('review', 1970, 1700, 'sg', grid); p.node('merge', 1970, 1700, 'sg', grid); p.node('approval', 1970, 1700, 'sg', grid); }
  else for (const role of ['review', 'merge', 'approval']) p.node(role, 260, 1700, 'sg', grid);
  p.win.scrollY = 870; const read = cards[7], before = read.getBoundingClientRect().top;
  p.run(() => { cards.slice(4).forEach(c => { c.top += delta; }); build.height += delta; plan.height += delta; p.extent += delta; });
  assert.equal(read.getBoundingClientRect().top, before); assert.equal(p.calls.length, 1);
});
for (const width of [1180, 1440]) test(`LP10c stretched board ${width}`, () => {
  const p = page('ops', { width, height: 900, header: 0 });
  const board = p.node('board', 80, 2500, 'board');
  const machines = p.region('machines', 80, 2500), pipeline = p.region('pipeline', 80, 2500);
  machines.parentElement = pipeline.parentElement = board;
  p.node('short-machine', 120, 180, 'mc', machines, { m: 'alpha' });
  const role = p.node('build', 300, 2200, 'sg', pipeline);
  const read = p.node('read', 1040, 100, 'ag', role, { id: 'build-1' }); p.win.scrollY = 1000;
  p.run(() => { read.top += 132; role.height += 132; machines.height += 132; pipeline.height += 132; });
  assert.equal(read.getBoundingClientRect().top, 40);
});
function scrollingOps() {
  const p = page('ops', { width: 704, height: 786, header: 0 });
  const machines = p.region('machines', 80, 1000), machine = p.node('machine', 80, 420, 'mc', machines, { m: 'alpha' });
  p.node('last-event', 420, 20, 'ev', machine, { ev: 'event-4' });
  p.region('pipeline', 1092, 1308);
  const panels = p.region('panels', 2412, 684), log = p.node('log-panel', 2412, 260, 'pn pn-log', panels);
  const box = p.node('log-box', 2452, 216, 'log', log); box.overflowY = 'auto'; box.contentHeight = 3400;
  const rows = Array.from({ length: 200 }, (_, i) => p.node('row-' + i, 2456 + i * 17, 17, 'lr', box, { ev: 'event-' + i }));
  const dispatch = p.node('dispatch', 2684, 200, 'pn pn-disp', panels), tokens = p.node('tokens', 2684, 200, 'pn pn-tok', panels);
  const acct = p.node('acct', 2896, 200, 'pn pn-acct', panels), legend = p.node('legend', 3108, 600);
  p.sandbox.lgEl = legend; p.extent = 4100;
  return { p, log, box, rows, dispatch, tokens, acct, legend };
}
for (const path of ['frame', 'subscriber', 'poll']) test(`LP10c duplicate machine/log event and prepend ${path}`, () => {
  const { p, log, rows } = scrollingOps(); p.win.scrollY = 2484;
  const before = log.getBoundingClientRect().top;
  const change = () => rows.forEach(r => { r.top += 17; });
  if (path === 'frame') p.run(change, ['log']);
  if (path === 'subscriber') { p.subscribe(change); p.dispatch({ sessions: [] }); }
  if (path === 'poll') p.poll(change);
  assert.equal(log.getBoundingClientRect().top, before); assert.equal(p.calls.length, 0);
});
for (const overflow of ['hidden', 'clip', 'auto', 'scroll']) test(`LP10c ancestor ${overflow} clips hidden event candidates`, () => {
  const { p, box, tokens, acct } = scrollingOps(); box.classes.delete('log'); box.overflowY = overflow;
  p.win.scrollY = 2890;
  p.run(() => { tokens.height += 60; acct.top += 60; });
  assert.equal(acct.getBoundingClientRect().top, 6);
});
test('LP10c nested horizontal clip rejects an event outside the clip', () => {
  const p = page(); const r = p.region('pipeline', 100, 3000), clip = p.node('clip', 100, 3000, '', r);
  clip.overflowX = 'hidden'; clip.clientWidth = 50;
  const hidden = p.node('hidden-event', 1040, 80, 'ev', clip, { ev: 'hidden' }); hidden.left = 100;
  const read = p.node('read', 1080, 100, 'ag', r, { id: 'read' }); p.win.scrollY = 1000;
  p.run(() => { read.top += 80; }); assert.equal(read.getBoundingClientRect().top, 80);
});
for (const overflow of ['auto', 'scroll']) test(`LP10c custom inner ${overflow} never anchors its visible row`, () => {
  const { p, log, box, rows } = scrollingOps(); box.classes.delete('log'); box.overflowY = overflow; p.win.scrollY = 2484;
  p.run(() => rows.forEach(r => { r.top += 17; })); assert.equal(log.getBoundingClientRect().top, -72); assert.equal(p.calls.length, 0);
});
test('LP10c subscriber accounts growth ignores clipped log rows above the legend', () => {
  const { p, acct, legend } = scrollingOps(); p.win.scrollY = 3100;
  p.subscribe(() => { acct.height += 140; legend.top += 140; }); p.dispatch({ sessions: [] });
  assert.equal(legend.getBoundingClientRect().top, 8);
});
for (const removed of [1, 2, 3, 4, 5]) test(`LP10c removal hands over through visible chain ${removed}`, () => {
  const p = page(); const r = p.region('pipeline', 100, 3000), sg = p.node('build', 300, 2300, 'sg', r);
  const cards = Array.from({ length: 7 }, (_, i) => p.node('c' + i, 1040 + i * 73, 64, 'ag', sg, { id: 'lane-' + i }));
  p.win.scrollY = 1000; const before = cards[removed].getBoundingClientRect().top;
  p.run(() => { cards.slice(0, removed).forEach(c => { c.isConnected = false; }); cards.slice(removed).forEach(c => { c.top -= 73 * removed; }); });
  if (removed <= 4) assert.equal(cards[removed].getBoundingClientRect().top, before);
  else assert.equal(p.calls.length, 0, 'only four successors are retained before the stable fallback');
});
test('LP10c moving the anchor to another role uses its next card', () => {
  const p = page(); const r = p.region('pipeline', 100, 3000), build = p.node('build', 300, 1800, 'sg', r), review = p.node('review', 2200, 700, 'sg', r);
  const first = p.node('first', 1040, 64, 'ag', build, { id: 'lane-1' }), next = p.node('next', 1113, 64, 'ag', build, { id: 'lane-2' }); p.win.scrollY = 1000;
  p.run(() => { first.parentElement = review; first.top = 2240; next.top -= 73; }); assert.equal(next.getBoundingClientRect().top, 113);
});
test('LP10c raw key re-find stays inside its nearest stable container', () => {
  const p = page('ops'); const m = p.region('machines', 100, 600); p.node('duplicate', 420, 20, 'ev', m, { ev: 'shared' });
  const r = p.region('pipeline', 800, 2500), sg = p.node('build', 800, 1800, 'sg', r);
  const old = p.node('read', 1040, 80, 'ev', sg, { ev: 'shared' }); p.win.scrollY = 1000; let fresh;
  p.run(() => { old.isConnected = false; fresh = p.node('fresh', 1120, 80, 'ev', sg, { ev: 'shared' }); });
  assert.equal(fresh.getBoundingClientRect().top, 40); assert.equal(p.calls.length, 1);
});
for (const offset of [-40, 1, 2]) test(`LP10c no-height bottom frame leaves momentum alone offset ${offset}`, () => {
  const p = page('pipeline', { rubber: true }); p.region('pipeline', 36, 3900);
  p.win.scrollY = p.extent - 562 - offset; const before = p.win.scrollY;
  p.run(); assert.equal(p.calls.length, 0); assert.equal(p.win.scrollY, before);
});
test('LP10c bottom shrink only uses the browser clamp, even two pixels short', () => {
  const p = page(); p.region('pipeline', 36, 3900); p.win.scrollY = p.extent - 562 - 2;
  p.run(() => p.insert(3800, -1)); assert.equal(p.calls.length, 0); assert.equal(p.win.scrollY, p.extent - 562 - 1);
});
test('LP10c dispatch with no subscribers does no measurement', () => {
  const p = page(); p.region('pipeline', 100, 3000); p.win.scrollY = 1000;
  p.dispatch({ sessions: [] }); assert.equal(p.measures, 0); assert.equal(p.styles, 0);
});
for (const keys of [['pulses'], ['pulses', 'agents']]) test(`LP10c pulse frame measurement ${keys}`, () => {
  const p = page(); p.region('pipeline', 1040, 2000); p.win.scrollY = 1000;
  p.run(() => {}, keys); assert.equal(p.measures > 0, keys.includes('agents')); assert.equal(p.headerRenders, 1);
});
test('LP10c readerAnchor cost: fifty agents, two hundred log rows and ports', t => {
  const { p } = scrollingOps(); const r = p.nodes.find(n => n.id === 'pipeline'), sg = p.node('build', 1300, 1000, 'sg', r);
  for (let i = 0; i < 50; i++) p.node('agent-' + i, 1340 + i * 20, 18, 'ag', sg, { id: 'lane-' + i });
  const bus = p.node('bus', 1092, 180, 'pl-bus', r);
  for (let i = 0; i < 50; i++) p.node('port-' + i, 1100 + i * 3, 2, '', bus, { port: 'port-' + i });
  p.win.scrollY = 1800; p.api.anchor();
  t.diagnostic(`readerAnchor rect=${p.measures} style=${p.styles} query=${p.queries} orderComparisons=${p.comparisons}`);
  assert.equal(p.queries, 1); assert.equal(p.comparisons, 0); assert.ok(p.styles < 60, 'rect visibility filters style reads'); assert.ok(p.measures < 340);
});
test('LP10c keyed card straddling the reader line grows: next card stays put', () => {
  const p = page(); const r = p.region('pipeline', 100, 3000), sg = p.node('build', 300, 1800, 'sg', r);
  p.node('span', 990, 100, 'ag', sg, { id: 'span' }); const next = p.node('next', 1100, 80, 'ag', sg, { id: 'next' }); p.win.scrollY = 1000;
  p.run(() => p.insert(1060, 90)); assert.equal(next.getBoundingClientRect().top, 100);
});
for (const key of ['1leading', 'line\nbreak', 'quote"', 'back\\slash', 'end]']) test(`LP10c raw hostile key ${JSON.stringify(key)}`, () => {
  const p = page(); p.win.CSS = { escape: value => Array.from(value, c => /[a-z]/i.test(c) ? c : '\\' + c.codePointAt(0).toString(16) + ' ').join('') };
  // Selector-free lookup deliberately does not require a fake CSS parser to decode CSS.escape.
  for (const target of [p.sandbox.app]) {
    const original = target.querySelectorAll.bind(target);
    target.querySelectorAll = selector => { assert.doesNotMatch(selector, /\[data-[^\]]*=/, 'identity values must be compared as raw attributes'); return original(selector); };
  }
  const r = p.region('pipeline', 100, 3000), sg = p.node('build', 300, 1800, 'sg', r);
  const old = p.node('read', 1040, 80, 'ag', sg, { id: key }); p.win.scrollY = 1000; let fresh;
  const original = sg.querySelectorAll.bind(sg); sg.querySelectorAll = selector => { assert.doesNotMatch(selector, /\[data-[^\]]*=/); return original(selector); };
  p.run(() => { old.isConnected = false; fresh = p.node('fresh', 1110, 80, 'ag', sg, { id: key }); });
  assert.equal(fresh.getBoundingClientRect().top, 40);
});
for (const path of ['frame', 'subscriber', 'poll']) test(`LP10c failed lookup falls through chain on ${path}`, () => {
  const p = page(); const r = p.region('pipeline', 100, 3000), sg = p.node('build', 300, 1800, 'sg', r);
  p.node('read', 1040, 80, 'ag', sg, { id: 'lane-1' }); p.win.scrollY = 1000;
  const change = () => { sg.querySelectorAll = () => { throw new SyntaxError('synthetic lookup failure'); }; p.sandbox.app.querySelector = () => { throw new SyntaxError('synthetic lookup failure'); }; p.sandbox.app.querySelectorAll = () => { throw new SyntaxError('synthetic lookup failure'); }; sg.top += 70; };
  if (path === 'frame') p.run(change);
  if (path === 'subscriber') { p.subscribe(change); p.dispatch({ sessions: [] }); }
  if (path === 'poll') assert.doesNotThrow(() => p.poll(change));
  assert.equal(p.win.scrollY, 1070, 'stable fallback survives a failed key lookup');
});
const flushAccounts = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
for (const view of ['ops', 'accounts']) for (const stage of ['initial', 'load', 'poll', 'poll-failure', 'cooldown']) test(`LP10c slot ${view} wraps ${stage}`, async () => {
  const p = page(view); p.region(view === 'ops' ? 'panels' : 'area', 36, 1800); p.extent = 1850; p.bottom();
  let wrapped = false, delta = 0, poll, cooldown, click, pending = [], paints = [];
  const el = { addEventListener(_, fn) { click = fn; }, removeEventListener() {}, querySelectorAll: () => [],
    set innerHTML(value) { paints.push(wrapped); if (delta) { p.extent += delta; delta = 0; } } };
  const ctx = Object.assign(p.ctx(), { fetchJSON: () => new Promise((resolve, reject) => pending.push({ resolve, reject })), getState: () => ({}),
    keepPlace: fn => p.api.keep(() => { wrapped = true; try { return fn(); } finally { wrapped = false; } }),
    importer: async () => ({ mountAccountsPanel: (el, sub) => mountAccountsPanel(el, { ...sub,
      setInterval: fn => { poll = fn; return 1; }, clearInterval() {}, setTimeout: fn => { cooldown = fn; return 2; }, clearTimeout() {} }) }) });
  if (stage === 'initial') delta = 140;
  const handle = mountAccountsSlot(el, ctx);
  try {
    await handle.ready; await flushAccounts();
    if (stage === 'initial') assert.equal(paints[0], true, 'first async mount paint is inside keepPlace');
    else {
      if (stage !== 'load') { pending.shift().resolve({ enabled: false }); await flushAccounts(); }
      paints = []; const before = p.win.scrollY; delta = 140;
      if (stage === 'load') pending.shift().resolve({ enabled: false });
      else if (stage === 'cooldown') { delta = 0; click({ target: { closest: () => ({ getAttribute: () => 'refresh' }) } }); delta = 140; paints = []; cooldown(); }
      else { poll(); await flushAccounts(); const req = pending.shift(); if (stage === 'poll-failure') req.reject(new Error('synthetic')); else req.resolve({ enabled: false }); }
      await flushAccounts(); assert.deepEqual(paints, [true]); assert.equal(p.win.scrollY, before + 140);
    }
  } finally { handle.destroy(); }
});
