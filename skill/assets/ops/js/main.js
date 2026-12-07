// Page wiring (contract §5): feed -> store -> one rAF loop with dirty flags -> mounted regions.
// Imports status.js, which ops_routes generates at request time, so Node tests never import this file;
// the testable parts live in views.js, header.js, legend.js, inspector.js and accounts-slot.js.
import { liveStatus, liveBasis, badgeParts } from './status.js';
import { initial, reduce } from './store.js';
import { createFeed } from './feed.js';
import { esc, hex, withKey } from './fmt.js';
import { load, save, keyAction, step, parseHash } from './ui-state.js';
import { autoMode, widthTier } from './tiers.js';
import { planFor, dirtyOf, createLoop, mountRegions, sheetHref, dprOf, DIRTY, bindVisibility, paint, PAINT_ATTRS, graphFrame } from './views.js';
import * as header from './header.js';
import * as legend from './legend.js';
import * as inspector from './inspector.js';
import { mountChip, mountPanel } from './accounts-slot.js';

const deps = { liveStatus, liveBasis, badgeParts };
const doc = document, root = doc.documentElement, search = location.search;
const app = doc.getElementById('app');
const plan = planFor(doc.body.dataset.view);
const PULSE_MS = 5000;

// ---------- stylesheets: chrome.css now; each region's sheet only once its module has loaded ----------
// Sheets the boot script already linked are not linked again.
const sheets = new Set();
for (const l of doc.querySelectorAll('link[rel="stylesheet"]')) {
  const m = /\/ops\/assets\/([a-z0-9-]+)\.css(?:\?|$)/.exec(l.getAttribute('href') || '');
  if (m) sheets.add(m[1]);
}
function addSheet(name) {
  if (sheets.has(name)) return;
  sheets.add(name);
  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = sheetHref(name, search);
  doc.head.append(link);
}
addSheet('chrome');

// ---------- state ----------
let state = initial();
const dirty = new Set(DIRTY);
const subs = new Set();
// User-driven layout changes keep their existing scroll behavior, even if data arrives before the frame.
let userRender = false;
function dispatch(action) {
  const next = reduce(state, action, deps);
  if (next === state) return;
  for (const k of dirtyOf(state, next)) dirty.add(k);
  state = next;
  keepPlace(() => {
    for (const fn of subs) { try { fn(state); } catch (e) { /* a subscriber never stops the page */ } }
  });
  loop.request();
}
const subscribe = fn => { subs.add(fn); return () => subs.delete(fn); };
const fetchJSON = path => fetch(withKey(path, search), { cache: 'no-store' })
  .then(r => { if (!r.ok) throw Object.assign(new Error(path), { status: r.status }); return r.json(); });

// ---------- UI state (dock, legend), saved in localStorage; the hash overrides ----------
let store = null;
try { store = window.localStorage; } catch (e) { store = null; }
let ui = load(store, { hash: location.hash, w: innerWidth, h: innerHeight });
// Only /ops and graph have a maximisable dock. A hidden max would consume Escape before role focus.
function pageUi(value) {
  return plan.view !== 'ops' && plan.view !== 'graph' && value.state === 'max' ? { ...value, state: value.prev } : value;
}
// Expansion is user-chosen for this visit, even when a reopened URL still has a max hash.
if (plan.view === 'graph' && ui.state === 'max') ui = { ...ui, state: ui.prev };
ui = pageUi(ui);
// Width tier (contract §7) on <html data-tier>, for the sheets that switch layout by tier (panels.css).
const applyTier = () => { const t = widthTier(innerWidth); if (root.dataset.tier !== t) root.dataset.tier = t; };
applyTier();
function applyUi() {
  root.classList.toggle('lg-off', ui.legend === false);
  root.dataset.dock = ui.state;
  root.dataset.mode = ui.mode;
}
function setUi(patch) {
  const next = pageUi({ ...ui, ...patch });
  if (JSON.stringify(next) === JSON.stringify(ui)) return;
  userRender = true;
  ui = next;
  if (store) save(store, ui);
  applyUi();
  dirty.add('ui');
  loop.request();
}
applyUi();

// ---------- reduced motion, live ----------
const mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
let rm = !!(mq && mq.matches);
root.classList.toggle('rm', rm);
if (mq) {
  const onRm = e => { rm = !!e.matches; root.classList.toggle('rm', rm); dirty.add('ui'); dirty.add('pulses'); loop.request(); };
  if (mq.addEventListener) mq.addEventListener('change', onRm); else if (mq.addListener) mq.addListener(onRm);
}

// ---------- selection and the inspector ----------
let open = null;
function openInspector(ref) {
  userRender = true;
  open = !ref || inspector.sameRef(open, ref) ? null : ref;
  dirty.add('ui');
  loop.request();
}
const select = ref => { userRender = true; open = ref || null; dirty.add('ui'); loop.request(); };
const selected = () => open;

// ---------- the shared ctx (contract §5) ----------
const shared = {
  esc, hex, setUi, select, selected, openInspector, view: plan.view,
  now: () => Date.now(),
  reducedMotion: () => rm,
  dpr: () => dprOf(window.devicePixelRatio),
  invalidate: key => { if (DIRTY.includes(key)) dirty.add(key); loop.request(); },
  getState: () => state, subscribe, fetchJSON, addSheet, keepPlace,
  withKey: path => withKey(path, search),
  openPanel() {
    const here = doc.querySelector('[data-acct-panel]');
    if (here && here.scrollIntoView) here.scrollIntoView({ block: 'nearest' });
    else if (plan.view !== 'accounts') location.assign(withKey('/view/accounts', search));
  },
  accounts: { mountChip: (el, c) => mountChip(el, c || ctxFor(null)), mountPanel: (el, c) => mountPanel(el, c || ctxFor(null)) },
};
Object.defineProperty(shared, 'ui', { get: () => ui, enumerable: true });
function ctxFor(region) {
  return Object.create(shared, { opts: { value: (region && region.opts) || {}, enumerable: true },
    region: { value: region ? region.id : null, enumerable: true } });
}

// ---------- the page frame for this view ----------
const keep = new Set(['hdr', ...plan.regions.map(r => r.id)]);
if (plan.legend) keep.add('legend');
if (plan.inspector) keep.add('insp');
if (keep.has('machines') || keep.has('pipeline')) keep.add('board');
for (const el of [...app.children]) if (el.id && !keep.has(el.id)) el.remove();
const board = doc.getElementById('board');
if (board) for (const el of [...board.children]) if (el.id && !keep.has(el.id)) el.remove();
if (plan.fit) { app.dataset.fit = plan.fit; app.classList.add('view'); root.classList.add('is-view'); }
root.classList.toggle('is-scroll-view', plan.scroll);
app.classList.toggle('scroll-view', plan.scroll);
app.dataset.area = plan.view;

const chrome = [];
let hdr = null;
const hdrEl = doc.getElementById('hdr');
if (hdrEl) {
  chrome.push(hdr = header.mount(hdrEl, Object.create(shared, {
    strip: { value: plan.header === 'strip' }, search: { value: search }, feed: { value: plan.feed },
    onSlot: { value: el => { if (el) chrome.push(mountChip(el, ctxFor(null))); } },
  })));
}
const lgEl = doc.getElementById('legend');
if (lgEl && plan.legend) chrome.push(legend.mount(lgEl, ctxFor(null)));
const inspEl = doc.getElementById('insp');
if (inspEl && plan.inspector) chrome.push(inspector.mount(inspEl, ctxFor(null)));

// ---------- the single rAF loop ----------
let regions = [];
const pageLocked = () => root.classList.contains('card-open') || ui.state === 'max';
const cssEsc = s => (window.CSS && window.CSS.escape ? window.CSS.escape(s)
  : String(s).replace(/["\\]/g, '\\$&').replace(/[\x00-\x1f\x7f]/g, c => '\\' + c.charCodeAt(0).toString(16) + ' '));
const anchorKeys = [['.ag', 'data-id'], ['.mc', 'data-m'], ['.dr', 'data-m'], ['', 'data-port'], ['', 'data-ev']];
function readerAnchor() {
  const top = Math.max(0, hdrEl ? hdrEl.getBoundingClientRect().bottom : 0);
  const stable = new Set([...regions.map(r => r.el), ...app.querySelectorAll('.pl-bus, .sg, .pn')]);
  if (lgEl) stable.add(lgEl);
  const candidates = [...new Set([...stable, ...app.querySelectorAll('.ag[data-id], .mc[data-m], .dr[data-m], [data-port], [data-ev]')])]
    .sort((a, b) => a === b ? 0 : a.compareDocumentPosition(b) & 4 ? -1 : 1);
  const visible = candidates.filter(el => {
    if (!el.isConnected || getComputedStyle(el).position === 'fixed') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.bottom > top && rect.top < innerHeight
      && (stable.has(el) || rect.top >= top);
  });
  let el = visible[0];
  if (!el) return null;
  // Stay inside a section spanning the reader line, rather than jumping to the next section.
  while (el.getBoundingClientRect().top < top) {
    const child = visible.find(n => n !== el && el.contains(n));
    if (!child) break;
    el = child;
  }
  let fallback = el;
  while (fallback && !stable.has(fallback)) fallback = fallback.parentElement;
  const key = anchorKeys.find(([cls, attr]) => el.matches(cls + '[' + attr + ']'));
  const selector = key ? key[0] + '[' + key[1] + '="' + cssEsc(el.getAttribute(key[1])) + '"]' : null;
  return { el, selector, fallback, top: el.getBoundingClientRect().top,
    fallbackTop: fallback ? fallback.getBoundingClientRect().top : 0 };
}
// Subscribers and asynchronous modules can repaint outside the frame, so all three paths share this boundary.
function keepPlace(fn) {
  if (userRender || window.scrollY <= 0 || pageLocked()) return fn();
  const bottom = window.scrollY + innerHeight >= root.scrollHeight - 2;
  const anchor = bottom ? null : readerAnchor();
  const result = fn();
  if (userRender || pageLocked()) return result;
  let dy = 0;
  if (bottom) dy = Math.max(0, root.scrollHeight - innerHeight) - window.scrollY;
  else if (anchor) {
    const keyed = anchor.selector ? app.querySelector(anchor.selector) : anchor.el;
    const el = keyed && keyed.isConnected ? keyed : anchor.fallback;
    if (el && el.isConnected) dy = el.getBoundingClientRect().top
      - (keyed && keyed.isConnected ? anchor.top : anchor.fallbackTop);
  }
  if (Math.abs(dy) >= 0.5) window.scrollTo(window.scrollX, window.scrollY + dy);
  return result;
}
const pulsing = () => !rm && state.pulses.some(p => Date.now() - p.at < PULSE_MS);
const loop = createLoop({
  raf: f => requestAnimationFrame(f),
  isHidden: () => doc.hidden,
  frame() {
    if (pulsing()) dirty.add('pulses');
    const d = new Set(dirty);
    dirty.clear();
    const render = () => {
      // The header redraws every frame (clock, data age: cheap text updates); everything else only when something changed.
      for (const c of chrome) {
        if (c !== hdr && !d.size) continue;
        try { c.render(state, d); } catch (e) { /* keep drawing the rest */ }
      }
      if (d.size) for (const r of regions) {
        try {
          r.render(state, d);
          if (fitGraph(r)) r.resize(r.el.clientWidth, r.el.clientHeight);
        } catch (e) { /* one region never stops the others */ }
      }
    };
    if (d.size) keepPlace(render); else render();
    userRender = false;
    if (pulsing()) loop.request();
  },
});

// ---------- sizes ----------
function fitGraph(r) {
  if (plan.view !== 'graph' || r.region.id !== 'dock') return false;
  const rem = parseFloat(getComputedStyle(root).fontSize) || 16;
  const f = r.frame ? r.frame(r.el.clientWidth, rem) : graphFrame(r.el.clientWidth, 0, rem);
  const st = r.el.style;
  const values = { '--graph-height': f.height + 'px', '--tree-width': f.treeWidth + 'px', '--tree-height': f.treeHeight + 'px' };
  let changed = false;
  for (const [k, value] of Object.entries(values)) {
    if (st.getPropertyValue(k) !== value) { st.setProperty(k, value); changed = true; }
  }
  const scale = String(f.scale);
  if (st.getPropertyValue('--tree-scale') !== scale) { st.setProperty('--tree-scale', scale); changed = true; }
  return changed;
}
const sized = new WeakMap();
const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => {
  for (const en of entries) {
    const r = sized.get(en.target);
    if (r) { try { fitGraph(r); r.resize(Math.round(en.contentRect.width), Math.round(en.contentRect.height)); } catch (e) { /* ignore */ } }
  }
  DIRTY.forEach(k => dirty.add(k));
  loop.request();
}) : null;
addEventListener('resize', () => {
  applyTier();
  if (!ui.chosen) setUi({ mode: autoMode(innerWidth, innerHeight, ui) });
  dirty.add('ui');
  loop.request();
});

// ---------- keys, hash, visibility, clock ----------
doc.addEventListener('keydown', e => {
  if (e.defaultPrevented) return;
  const t = e.target || {};
  const a = keyAction({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, repeat: e.repeat,
    targetTag: t.tagName, editable: !!t.isContentEditable });
  if (!a || (plan.view !== 'ops' && plan.view !== 'graph' && a === 'max')) return;
  if (a === 'escape') {
    if (open) { openInspector(null); return; }
    const next = step(ui, 'escape');
    if (next !== ui) setUi(next);
    return;
  }
  // Modal details own the keyboard; page shortcuts must not move or hide their focus.
  const modal = [...doc.querySelectorAll('[aria-modal="true"]')].some(el => {
    for (let node = el; node; node = node.parentElement) if (node.hidden) return false;
    return true;
  });
  if (modal) return;
  e.preventDefault();
  setUi(step(ui, a));
});
addEventListener('hashchange', () => {
  const h = parseHash(location.hash);
  const patch = {};
  if (h.mode) { patch.mode = h.mode; patch.chosen = true; }
  if (h.state) patch.state = h.state;
  // Match load(): a rejected max hash must retain this page's current saved preference.
  if (h.state === 'max' && plan.view !== 'ops' && plan.view !== 'graph' && ui.state !== 'max') patch.prev = ui.state;
  if (h.legend !== undefined) patch.legend = h.legend;
  setUi(patch);
});
setInterval(() => loop.request(), 1000);

// ---------- mount the regions, then start the feed ----------
mountRegions(plan, {
  el: id => doc.getElementById(id),
  importer: name => import('./' + name + '.js'),
  addSheet,
  ctx: ctxFor,
}).then(list => {
  regions = list;
  for (const r of regions) {
    sized.set(r.el, r);
    if (ro) ro.observe(r.el);
    fitGraph(r);
    try { r.resize(r.el.clientWidth, r.el.clientHeight); } catch (e) { /* ignore */ }
  }
  DIRTY.forEach(k => dirty.add(k));
  loop.request();
});

// ---------- CSP: no style="" in markup; data-* hints are painted through the CSSOM as nodes appear or change ----------
paint(app);
if (typeof MutationObserver === 'function') {
  new MutationObserver(records => {
    for (const r of records) {
      if (r.type === 'attributes') paint(r.target);
      else for (const n of r.addedNodes) if (n.nodeType === 1) paint(n);
    }
  }).observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: PAINT_ATTRS.slice() });
}

// ---------- ONE feed per page (F10): /events only where the stream is drawn; /view/terminal loads nothing ----------
const feed = plan.feed ? createFeed({
  fetch: (u, o) => fetch(u, o),
  EventSource: window.EventSource,
  onAction: dispatch,
  now: () => Date.now(),
  withKey, search,
  setTimeout: (f, ms) => setTimeout(f, ms),
  clearTimeout: id => clearTimeout(id),
  events: plan.events,
}) : null;
if (feed) feed.start();
// Hidden -> feed.pause() (stream closed, polling stopped; the hub caps SSE clients); visible -> resume and redraw.
bindVisibility(doc, feed, () => { DIRTY.forEach(k => dirty.add(k)); loop.request(); });
if (feed) {
  // Release everything as soon as the page goes away; a page restored from the back/forward cache starts again.
  addEventListener('pagehide', () => feed.stop());
  addEventListener('pageshow', e => { if (e.persisted) { feed.start(); if (doc.hidden && typeof feed.pause === 'function') feed.pause(); } });
}
loop.request();
