import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { layoutHolo } from '../../skill/assets/ops/js/holo-layout.js';
import { camera, project } from '../../skill/assets/ops/js/holo-math.js';
import { mount as mountDock, graphModel } from '../../skill/assets/ops/js/dock.js';
import { defaults } from '../../skill/assets/ops/js/ui-state.js';
import { reduce } from '../../skill/assets/ops/js/store.js';
import { mount as mountPipeline } from '../../skill/assets/ops/js/pipeline.js';
import { mount as mountLegend } from '../../skill/assets/ops/js/legend.js';
import { mount as mountInspector } from '../../skill/assets/ops/js/inspector.js';
const holo = await import('../../skill/assets/ops/js/holo-view.js').catch(e => {
  if (e.code === 'ERR_MODULE_NOT_FOUND' && /holo-view/.test(e.message)) return {};
  throw e;
});
class Element {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase(); this.ownerDocument = doc; this.children = []; this.attrs = {}; this.dataset = {};
    this.handlers = {}; this.captureHandlers = {}; this.hidden = false; this.inert = false; this.clientWidth = 0; this.clientHeight = 0; this._text = '';
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; }, getPropertyValue(k) { return this[k] || ''; } };
    this.classList = { contains: c => this.className.split(/\s+/).includes(c),
      add: c => { if (!this.classList.contains(c)) this.className += ' ' + c; },
      remove: c => { this.className = this.className.split(/\s+/).filter(x => x !== c).join(' '); },
      toggle: (c, yes) => { if (yes) this.classList.add(c); else this.classList.remove(c); } };
  }
  set className(v) { this.attrs.class = v; } get className() { return this.attrs.class || ''; }
  setAttribute(k, v) {
    v = String(v).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    this.attrs[k] = String(v);
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    if (k === 'hidden') this.hidden = true;
  }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  get parentElement() { return this.parentNode; }
  get offsetWidth() { return this.clientWidth; }
  get offsetHeight() { return this.clientHeight; }
  append(...xs) { for (const x of xs) { x.remove(); x.parentNode = this; this.children.push(x); } }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(x => x !== this); this.parentNode = null; }
  contains(x) { return this === x || this.children.some(c => c.contains(x)); }
  matches(sel) {
    if (sel.includes(',')) return sel.split(',').some(s => this.matches(s.trim()));
    const attrs = [...sel.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)];
    if (!attrs.every(([, k, v]) => this.getAttribute(k) !== null && (v === undefined || this.getAttribute(k) === v))) return false;
    const plain = sel.replace(/\[[^\]]+\]/g, '');
    const id = plain.match(/#([\w-]+)/);
    if (id && this.getAttribute('id') !== id[1]) return false;
    const tag = plain.match(/^[\w-]+/);
    if (tag && tag[0].toUpperCase() !== this.tagName) return false;
    return [...plain.matchAll(/\.([\w-]+)/g)].every(([, c]) => this.classList.contains(c));
  }
  closest(sel) { return this.matches(sel) ? this : this.parentNode?.closest(sel) || null; }
  querySelectorAll(sel) {
    const parts = sel.trim().split(/\s+/), end = parts.pop(), out = [];
    const visit = n => { for (const c of n.children) {
      if (c.matches(end) && (!parts.length || c.parentNode?.closest(parts.join(' ')))) out.push(c);
      visit(c);
    } };
    visit(this); return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  set innerHTML(html) {
    for (const c of this.children) c.parentNode = null;
    this.children = []; this._html = html; this._text = '';
    const stack = [this];
    for (const m of html.matchAll(/<\/?[^>]+>|[^<]+/g)) {
      const token = m[0];
      if (token.startsWith('</')) { if (stack.length > 1) stack.pop(); }
      else if (token.startsWith('<')) {
        const tag = token.match(/^<([\w-]+)/)?.[1]; if (!tag) continue;
        const el = new Element(tag, this.ownerDocument);
        for (const a of token.matchAll(/\s([\w-]+)(?:="([^"]*)")?/g)) el.setAttribute(a[1], a[2] ?? '');
        stack.at(-1).append(el);
        if (!/\/>$/.test(token) && !['input', 'br', 'hr'].includes(tag)) stack.push(el);
      } else stack.at(-1)._text += token;
    }
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
  setPointerCapture() {}
  releasePointerCapture() {}
  get innerHTML() { return this._html || ''; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  addEventListener(k, fn, options = false) {
    const capture = typeof options === 'boolean' ? options : !!options.capture;
    ((capture ? this.captureHandlers : this.handlers)[k] ||= new Set()).add(fn);
  }
  removeEventListener(k, fn, options = false) {
    const capture = typeof options === 'boolean' ? options : !!options.capture;
    (capture ? this.captureHandlers : this.handlers)[k]?.delete(fn);
  }
  focus() {
    if (this.ownerDocument.activeElement === this) return;
    this.ownerDocument.activeElement = this;
    fire(this, 'focusin');
  }
}
function dom() {
  const doc = new Element('document', null); doc.ownerDocument = doc;
  doc.createElement = tag => new Element(tag, doc);
  doc.documentElement = doc.createElement('html'); doc.append(doc.documentElement);
  doc.body = doc.createElement('body'); doc.documentElement.append(doc.body);
  const win = new Element('window', doc); win.append(doc);
  doc.defaultView = Object.assign(win, { scrollX: 0, scrollY: 375, scrollTo(o) { this.scrollX = o.left; this.scrollY = o.top; }, innerWidth: 669, setTimeout, clearTimeout, getComputedStyle: () => ({ fontSize: '16px', getPropertyValue: () => '' }) });
  const el = doc.createElement('div'); doc.body.append(el);
  return { doc, el };
}
function fire(target, type, extra = {}) {
  const e = { target, type, detail: 0, key: '', preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; },
    stopImmediatePropagation() { this.stopped = true; this.immediate = true; }, ...extra };
  const path = [];
  for (let n = target; n; n = n.parentNode) path.push(n);
  for (const n of path.slice().reverse()) {
    for (const fn of n.captureHandlers[type] || []) { fn(e); if (e.immediate) break; }
    if (e.stopped) return e;
  }
  for (const n of path) {
    for (const fn of n.handlers[type] || []) { fn(e); if (e.immediate) break; }
    if (e.stopped) break;
  }
  return e;
}
const NOW = 2000000;

test('LH3c DOM dispatch uses window before document, registration order and immediate stopping', () => {
  const { doc, el } = dom(), win = doc.defaultView, calls = [];
  doc.addEventListener('keydown', () => calls.push('document capture'), true);
  win.addEventListener('keydown', () => calls.push('window first'), { capture: true });
  const stop = e => { calls.push('window second'); e.stopImmediatePropagation(); };
  win.addEventListener('keydown', stop, true);
  win.addEventListener('keydown', () => calls.push('window third'), true);
  el.addEventListener('keydown', () => calls.push('target'));
  fire(el, 'keydown');
  assert.deepEqual(calls, ['window first', 'window second']);
  calls.length = 0;
  win.removeEventListener('keydown', stop, { capture: true });
  fire(el, 'keydown');
  assert.deepEqual(calls, ['window first', 'window third', 'document capture', 'target']);
});

// Run the whole entry module and its real region imports. Only browser IO and
// the server-generated status module are supplied here; no page wiring is cut
// out or reconstructed. In particular, main owns the shared context and keys.
let pageSequence = 0;
async function mountedPage(t, { view = 'ops', width = 704, height = 786, liveData = null } = {}) {
  const { doc } = dom(), win = doc.defaultView;
  doc.head = doc.createElement('head'); doc.documentElement.append(doc.head);
  doc.body.dataset.view = view;
  const index = readFileSync(new URL('../../skill/assets/ops/index.html', import.meta.url), 'utf8');
  doc.body.innerHTML = index.slice(index.indexOf('<main '), index.indexOf('</main>') + 7);
  doc.getElementById = id => doc.querySelector('#' + id);
  doc.activeElement = doc.body;
  const frames = new Map(), timers = new Map(), saved = [];
  let serial = 0;
  Object.assign(win, {
    innerWidth: width, innerHeight: height, scrollY: 0, devicePixelRatio: 1,
    performance: { now: () => 0 },
    localStorage: { getItem: () => null, setItem: (key, value) => saved.push(JSON.parse(value)) },
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    requestAnimationFrame: fn => { frames.set(++serial, fn); return serial; },
    cancelAnimationFrame: id => frames.delete(id),
    setTimeout: fn => { timers.set(++serial, fn); return serial; },
    clearTimeout: id => timers.delete(id), setInterval: () => ++serial,
  });
  const paint = new Proxy({ measureText: text => ({ width: String(text).length * 7 }),
    createLinearGradient: () => ({ axisBeam: true, addColorStop() {} }), createRadialGradient: () => ({ addColorStop() {} }) }, {
    get: (object, key) => key in object ? object[key] : () => {},
  });
  const oldContext = Element.prototype.getContext;
  Element.prototype.getContext = () => paint;
  t.after(() => { Element.prototype.getContext = oldContext; });
  const live = liveData || { machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff',
    agents: [{ name: 'lane-1', kind: 'build', status: 'busy' }] }] };
  const globals = {
    window: win, document: doc, location: { search: '', hash: '#graph=holo&state=expanded' },
    innerWidth: width, innerHeight: height,
    addEventListener: win.addEventListener.bind(win),
    requestAnimationFrame: win.requestAnimationFrame,
    setTimeout: win.setTimeout, clearTimeout: win.clearTimeout, setInterval: win.setInterval,
    getComputedStyle: win.getComputedStyle,
    fetch: async path => ({ ok: true, json: async () => path.startsWith('/live.json') ? live
      : path.startsWith('/snapshot') ? { hosts: {}, last_id: 0 } : { events: [] } }),
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  t.after(() => { for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  } });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './status.js') return { url: 'synthetic:lh3c-status', shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url === 'synthetic:lh3c-status') return { format: 'module', shortCircuit: true, source:
        "export const liveStatus = a => a.status; export const liveBasis = () => ({basis:'reported'}); export const badgeParts = text => ({text});" };
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  await import('../../skill/assets/ops/js/main.js?hp1-' + ++pageSequence);
  // Dynamic imports and feed promises settle before rendering; no real timers,
  // server, EventSource or network are involved.
  for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  const flush = () => {
    for (const scene of doc.querySelectorAll('.hv-scene')) { scene.clientWidth = width; scene.clientHeight = width * 10 / 16; }
    for (let i = 0; i < 4 && frames.size; i++) {
      const pending = [...frames.values()]; frames.clear(); pending.forEach(fn => fn(0));
    }
  };
  flush();
  assert.equal(doc.querySelectorAll('.mod-missing').length, 0, 'every real region mounts');
  return { doc, win, saved, flush };
}

test('LH3c real page Escape closes the Holo card before clearing its remembered role', async t => {
  const { doc, win, saved, flush } = await mountedPage(t);
  const role = doc.querySelector('[data-role-focus="plan"]');
  assert.ok(role, 'real pipeline role control is mounted');
  fire(role, 'click', { detail: 1 }); flush();
  assert.equal(saved.at(-1).role, 'plan');
  const row = doc.querySelector('.hv-node');
  assert.ok(row, 'feed and real dock render the Holo agent list');
  pointerClick(row);
  const pop = doc.querySelector('.hv-pop');
  assert.equal(pop.hidden, false);
  assert.equal(doc.activeElement.getAttribute('data-close'), '');
  const later = [];
  win.addEventListener('keydown', () => later.push('window'), true);
  doc.addEventListener('keydown', () => later.push('document'), true);
  const first = fire(doc.activeElement, 'keydown', { key: 'Escape' });
  assert.equal(pop.hidden, true, 'first Escape closes the card');
  assert.equal(first.defaultPrevented, true);
  assert.equal(saved.at(-1).role, 'plan', 'first Escape must preserve role focus');
  assert.deepEqual(later, [], 'Holo consumes Escape before later window and document listeners');
  assert.equal(doc.activeElement, row);
  fire(row, 'keydown', { key: 'Escape' }); flush();
  assert.equal(saved.at(-1).role, null, 'second Escape clears the remembered role');
});

const state = () => ({ machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff',
  agents: [{ id: 'one', name: 'lane-001', kind: 'build', status: 'busy', provenance: 'reported', procs: [] },
    { id: 'two', name: 'lane-002', kind: 'review', status: 'off', provenance: 'reported', procs: [] }],
  unrecorded: [{ name: 'scratch', tool: 'codex', proc: { cpu: 4 } }] }], hosts: {}, hostMap: {}, log: [], pulses: [], lastId: 0 });
function setup({ view = 'graph', width = 382, reduced = false, initialRender = true, perfAhead = 0, docked = false, dockMount = mountDock } = {}) {
  assert.equal(typeof holo.mount, 'function', 'Holo renderer mount is available');
  const x = dom(), { doc, el } = x, win = doc.defaultView;
  let now = NOW, shown = true, rm = reduced, next = 0, perf = 0;
  const queue = new Map(), draws = [], observers = [], timers = new Map();
  win.setTimeout = (fn, delay) => { timers.set(++next, { fn, at: now + delay }); return next; };
  win.clearTimeout = id => timers.delete(id);
  win.innerWidth = width; win.devicePixelRatio = 3;
  win.requestAnimationFrame = fn => { queue.set(++next, fn); return next; };
  win.cancelAnimationFrame = id => queue.delete(id);
  win.performance = { now: () => perf + (typeof perfAhead === 'function' ? perfAhead(perf) : perfAhead) };
  win.ResizeObserver = class { constructor(fn) { this.fn = fn; observers.push(this); } observe() {} disconnect() { this.disconnected = true; } };
  win.IntersectionObserver = class { constructor(fn) { this.fn = fn; observers.push(this); } observe() {} disconnect() { this.disconnected = true; } };
  const paint = new Proxy({ measureText: text => ({ width: String(text).length * 7 }), createLinearGradient: () => ({ axisBeam: true, addColorStop() {} }), createRadialGradient: () => ({ addColorStop() {} }) }, { get(o, k) { return k in o ? o[k] : (...args) => draws.push({ op: k, args, fill: o.fillStyle, stroke: o.strokeStyle, alpha: o.globalAlpha, width: o.lineWidth, blur: o.shadowBlur, font: o.font, align: o.textAlign }); } });
  const create = doc.createElement;
  doc.createElement = tag => { const e = create(tag); if (tag === 'canvas') e.getContext = () => paint; return e; };
  // innerHTML in the synthetic DOM constructs directly, so expose canvas context on its prototype too.
  Element.prototype.getContext = () => paint;
  const picked = [];
  const ctx = { view, active: () => shown, reducedMotion: () => rm, now: () => now,
    openInspector: ref => picked.push(ref), selected: () => null, dockState: () => 'expanded' };
  ctx.graph = () => graphModel(s);
  ctx.ui = { ...defaults(), mode: 'holo' };
  ctx.setUi = patch => { ctx.ui = { ...ctx.ui, ...patch }; };
  const mount = () => docked ? dockMount(el, ctx) : holo.mount(el, ctx);
  let handle = mount(), s = state();
  const size = () => { const scene = el.querySelector('.hv-scene'); if (scene) { scene.clientWidth = width; scene.clientHeight = width < 520 ? width : width * 10 / 16; } };
  size();
  const render = () => handle.render(s, new Set(['machines', 'agents', 'hosts', 'log', 'pulses', 'ui']));
  const tick = (dt = 20) => { now += dt; perf += dt; const fns = [...queue.values()]; queue.clear(); for (const fn of fns) fn(perf);
    for (const [id, timer] of [...timers]) if (timer.at <= now && timers.has(id)) { timers.delete(id); timer.fn(); }
  };
  const remount = () => { handle.destroy(); handle = mount(); size(); render(); };
  if (initialRender) render();
  return { ...x, win, ctx, draws, queue, observers, timers, picked, render, tick, remount,
    get handle() { return handle; }, get s() { return s; }, set s(v) { s = v; },
    set shown(v) { shown = v; }, set rm(v) { rm = v; }, set now(v) { now = v; },
    q: sel => el.querySelector(sel) || doc.querySelector(sel) };
}
// LG1 exercises the real dock and both renderers, including their own clock.
test('LG1 mounted Graph lists only drawn nodes in both modes and clears a removed focus', () => {
  const x = setup({ docked: true });
  assert.equal(x.el.querySelectorAll('.hv-node').length, 1, 'off and inactive inferred nodes are absent on load');
  assert.match(x.q('.hv-machines').textContent, /1 agent(?!s)/);
  const row = x.q('.hv-node');
  row.focus();
  x.s.machines[0].agents[0].status = 'idle'; x.render();
  x.tick(59000);
  assert.equal(x.el.querySelectorAll('.hv-node').length, 1);
  x.tick(1000);
  assert.equal(x.el.querySelectorAll('.hv-node').length, 1, 'node stays through its fade');
  x.tick(1000);
  assert.equal(x.el.querySelectorAll('.hv-node').length, 0);
  assert.match(x.q('.hv-machines').textContent, /0 agents/);
  assert.equal(x.doc.activeElement, x.q('.hv-scene'), 'focus returns to the graph');
  assert.equal(x.q('.hv-info').querySelectorAll('[data-go]').length, 0);
  x.ctx.ui.mode = 'ring'; x.render();
  assert.equal(x.el.querySelectorAll('.rg-n').length, 0);
  assert.match(x.q('[data-s="arcs"]').textContent, /0 agents/);
  x.handle.destroy();
});

test('LG1 Ring and Holo use the same live ids and writer pulse attribution', () => {
  const x = setup({ docked: true, initialRender: false });
  const p = { label: 'lab-term-story-1', tool: 'codex', act: 'busy', pids: [42] };
  x.s = { ...x.s, machines: [{ ...x.s.machines[0], agents: [{ name: 'lab', kind: 'codex', status: 'busy' }], unrecorded: [] }],
    hostMap: { 'source-1': 'alpha' }, hosts: { alpha: { sample: { procs: [p] } } },
    log: [{ id: 1, host: 'alpha', kind: 'session.update', provenance: 'observed', ts: NOW / 1000, ts_ingest: NOW / 1000,
      joinKey: { hostId: 'source-1', harness: 'claude', pid: 42 } }],
    pulses: [{ id: 1, host: 'alpha', kind: 'session.update', agent: 'lab', at: NOW }], lastId: 1 };
  x.render();
  const ids = x.el.querySelectorAll('.hv-node').map(b => b.dataset.node).sort();
  assert.equal(ids.length, 1, 'measured absence hides the busy prefix record in both views');
  assert.match(x.q('.hv-info').textContent, /lab-term-story-1/);
  assert.match(x.q('.hv-machines').textContent, /1 agent(?!s)/);
  x.ctx.ui.mode = 'ring'; x.render();
  assert.deepEqual(x.el.querySelectorAll('.rg-n').map(b => b.dataset.id).sort(), ids);
  assert.match(x.q('[data-s="busy"]').textContent, /lab-term-story-1/);
  assert.match(x.q('.rg-core').textContent, /1/);
  x.handle.destroy();
});

test('LG1 still Graph schedules a fade without data and stops repainting after it settles', () => {
  const x = setup({ docked: true, reduced: true });
  x.s.machines[0].agents[0].status = 'idle'; x.render();
  x.tick(60000); x.tick(500);
  assert.equal(x.el.querySelectorAll('.hv-node').length, 1);
  x.tick(500);
  assert.equal(x.el.querySelectorAll('.hv-node').length, 0);
  x.draws.length = 0; x.tick(1000);
  assert.equal(x.draws.length, 0, 'no continuing redraw after removal');
  x.handle.destroy();
  assert.equal(x.timers.size, 0);
  assert.equal(x.queue.size, 0);
});

test('LG1 a separately grouped writer opens its own graph card with its tool metadata', () => {
  const x = setup({ docked: true, initialRender: false, reduced: true });
  const p = { label: 'lab-term-story-1', tool: 'codex', act: 'busy', pids: [42] };
  x.s = { ...x.s, machines: [{ ...x.s.machines[0], agents: [{ name: 'lab', kind: 'codex', status: 'busy' }], unrecorded: [] }],
    hosts: { alpha: { sample: { procs: [p] } } } };
  x.render();
  const writer = x.el.querySelectorAll('.hv-node').find(b => b.textContent.includes('lab-term-story-1'));
  assert.ok(writer);
  fire(writer, 'click', { detail: 0 });
  assert.equal(x.q('.hv-pop').hidden, false);
  assert.match(x.q('.hv-details').textContent, /lab-term-story-1/);
  assert.match(x.q('.hv-details').textContent, /codex/);
  x.handle.destroy();
});

test('LG1 real Graph page Ring writer opens its own inspector', async t => {
  const liveData = { machines: [{ id: 'alpha', name: 'Alpha', agents: [{ name: 'lab', status: 'busy', kind: 'codex' }] }],
    metrics: { alpha: { procs: [{ label: 'lab-term-story-1', pids: [42], tool: 'codex', act: 'busy' }] } } };
  const x = await mountedPage(t, { view: 'graph', liveData });
  fire(x.doc.querySelector('[data-mode="ring"]'), 'click', { detail: 0 }); x.flush();
  const writer = x.doc.querySelectorAll('.rg-n').find(b => b.getAttribute('aria-label')?.includes('lab-term-story-1'));
  assert.ok(writer);
  fire(writer, 'click', { detail: 0 }); x.flush();
  assert.match(x.doc.querySelector('#insp').textContent, /lab-term-story-1/);
});

test('LG1 Ring clears a disappearing selection and keyboard target without data', () => {
  const x = setup({ docked: true, initialRender: false, reduced: true });
  x.ctx.ui.mode = 'ring';
  let selected = { type: 'agent', machine: 'alpha', name: 'lane-001' };
  x.ctx.selected = () => selected;
  x.ctx.select = ref => { selected = ref; };
  x.render();
  x.q('.rg-n').focus();
  x.s.machines[0].agents[0].status = 'idle'; x.render();
  x.tick(60000); x.tick(1000);
  assert.equal(x.el.querySelectorAll('.rg-n').length, 0);
  assert.equal(selected, null);
  assert.equal(x.doc.activeElement, x.q('.rg-nodes'));
  x.handle.destroy();
});

const pointerClick = target => {
  const point = { pointerId: 91, pointerType: 'mouse', isPrimary: true, button: 0, clientX: 40, clientY: 40 };
  fire(target, 'pointerdown', point); fire(target, 'pointerup', point); fire(target, 'click', { detail: 1 });
};
const click = (x, selector) => { const b = x.q(selector); assert.ok(b, selector); pointerClick(b); };
const readout = x => x.q('.hv-camera').textContent;
const seenEvent = (s, id = 1, pid = 42, at = NOW) => {
  const a = s.machines[0].agents[0];
  a.procs = [{ label: a.name, tool: 'claude', pids: [pid], cpu: 4 }];
  s.hosts.alpha = { sample: { procs: a.procs } }; s.hostMap = { 'source-1': 'alpha' };
  s.log.push({ id, host: 'alpha', kind: 'session.update', ts: at / 1000, ts_ingest: at / 1000,
    provenance: 'observed', joinKey: { harness: 'claude', hostId: 'source-1', pid } });
  s.pulses.push({ id, host: 'alpha', agent: a.name, kind: 'session.update', at }); s.lastId = id;
};

test('Holo mount exposes width-derived canvas, real machine controls and all accessible agent names', () => {
  const x = setup();
  assert.equal(x.q('canvas').width, 573, 'DPR capped at 1.5');
  assert.equal(x.q('canvas').height, 573);
  assert.equal(x.el.querySelectorAll('[data-machine]').length, 1);
  assert.equal(x.el.querySelectorAll('[data-node]').length, 3);
  assert.match(x.q('.hv-agent-keys').textContent, /lane-001/);
  assert.match(x.q('.hv-agent-keys').textContent, /≈.*scratch/);
  assert.match(x.q('.hv-agent-keys').textContent, /no sample/);
  assert.match(x.q('.hv-agent-keys').textContent, /no observed activity/);
  assert.match(x.q('.hv-key').textContent, /role.*not a live stage/);
  assert.equal(x.el.querySelectorAll('[data-links]').length, 0);
  x.handle.destroy();
});

test('camera buttons and keyboard orbit, zoom, reset and fly to a machine without changing the page UI', () => {
  const x = setup({ reduced: true }), stage = x.q('.hv-scene'), before = readout(x);
  fire(stage, 'keydown', { key: 'ArrowRight' }); assert.notEqual(readout(x), before);
  fire(stage, 'keydown', { key: '+' }); assert.ok(Math.abs(Number(readout(x).match(/R (\d+)/)[1]) - Math.max(150, Number(before.match(/R (\d+)/)[1]) * .8)) <= 1);
  fire(stage, 'keydown', { key: '1' }); assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'), 'true');
  assert.match(x.q('.hv-agent-keys').getAttribute('aria-label'), /Alpha/);
  fire(stage, 'keydown', { key: '0' }); assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'), 'false');
  click(x, '[data-action="reset"]'); assert.equal(readout(x), before);
  for (const key of ['ArrowLeft', 'ArrowUp', 'ArrowDown', '-', '=']) fire(stage, 'keydown', { key });
  const keep = readout(x); fire(stage, 'keydown', { key: '+', ctrlKey: true }); assert.equal(readout(x), keep);
  x.handle.destroy();
});

test('mouse orbit has inertia, right drag pans, wheel is engaged and pointer cancellation never opens a card', () => {
  const x = setup(), cv = x.q('canvas'), before = readout(x);
  const point = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 90, clientY: 90 };
  fire(cv, 'pointerdown', point); fire(cv, 'pointermove', { ...point, clientX: 120, clientY: 110 });
  fire(cv, 'pointerup', { ...point, clientX: 120, clientY: 110 });
  const moved = readout(x); assert.notEqual(moved, before); x.tick(); assert.notEqual(readout(x), moved);
  fire(cv, 'pointerdown', { ...point, button: 2 }); fire(cv, 'pointermove', { ...point, clientX: 150 });
  fire(cv, 'pointercancel', point); assert.equal(x.picked.length, 0);
  const panned = x.draws.filter(d => d.op === 'arc').at(-1)?.args;
  assert.ok(panned);
  x.doc.activeElement = x.doc.body;
  assert.equal(fire(x.q('.hv-scene'), 'wheel', { deltaY: 100 }).defaultPrevented, undefined);
  cv.focus(); const beforeWheel = readout(x);
  assert.equal(fire(x.q('.hv-scene'), 'wheel', { deltaY: 100, deltaMode: 0 }).defaultPrevented, true);
  assert.notEqual(readout(x), beforeWheel);
  x.handle.destroy();
});

test('two-finger gestures zoom and pan without generating a node tap', () => {
  const x = setup({ reduced: true }), cv = x.q('canvas'), before = readout(x);
  const p = { pointerType: 'touch', button: 0, clientY: 100 };
  fire(cv, 'pointerdown', { ...p, pointerId: 1, clientX: 90 });
  fire(cv, 'pointerdown', { ...p, pointerId: 2, clientX: 190 });
  fire(cv, 'pointermove', { ...p, pointerId: 2, clientX: 260, clientY: 130 });
  assert.notEqual(readout(x), before);
  fire(cv, 'pointerup', { ...p, pointerId: 2, clientX: 260 });
  fire(cv, 'pointerup', { ...p, pointerId: 1, clientX: 90 });
  assert.equal(x.q('.hv-pop').hidden, true);
  x.handle.destroy();
});

test('previous scene and historical evidence survive remount, hidden page, inactive view and expansion', () => {
  const x = setup({ reduced: true }); seenEvent(x.s); x.render();
  const expected = layoutHolo(x.s, NOW), first = expected.byId.one.slot;
  x.s.log = []; x.s.pulses = [];
  x.s.machines[0].agents.push({ id: 'three', name: 'lane-003', kind: 'build', provenance: 'reported' });
  x.remount();
  assert.doesNotMatch(x.q('[data-node="one"]').textContent, /no observed activity/);
  const position = x.draws.filter(d => d.op === 'arc').at(-1);
  assert.ok(position); assert.equal(layoutHolo(x.s, NOW, expected).byId.one.slot, first);
  x.doc.hidden = true; fire(x.doc, 'visibilitychange'); assert.equal(x.queue.size, 0);
  x.shown = false; x.render(); assert.equal(x.queue.size, 0);
  x.doc.hidden = false; x.shown = true; x.ctx.dockState = () => 'max'; x.render();
  assert.doesNotMatch(x.q('[data-node="one"]').textContent, /no observed activity/);
  x.handle.destroy();
});

test('observed comets fade, deduplicate and stop for stale or inferred evidence; reduced motion uses still highlights', () => {
  const x = setup({ reduced: true }); seenEvent(x.s); x.render();
  assert.ok(x.draws.some(d => d.op === 'arc' && d.stroke === '#e8ecff'), 'static observed highlight');
  assert.equal(x.queue.size, 0, 'reduced motion never loops');
  const n = x.draws.length; x.tick(2000); assert.equal(x.draws.length, n);
  x.s.log[0].provenance = 'inferred'; x.s.pulses[0].id = 2; x.render();
  x.s.hosts.alpha.stale = true; x.s.hosts.alpha.staleSinceMs = NOW;
  x.render(); assert.match(x.q('.hv-machines').textContent, /stale since \d\d:\d\d/);
  assert.equal(x.queue.size, 0);
  x.handle.destroy();
});

for (const how of ['button', 'backdrop', 'escape', 'roster', 'destroy']) test(`pop-out closes on ${how}, restores scroll and focus`, () => {
  const x = setup({ reduced: true }), row = x.q('[data-node="one"]'), y = x.win.scrollY;
  row.focus(); fire(row, 'click', { detail: 0 });
  const pop = x.q('.hv-pop'), dialog = x.q('.hv-dialog');
  assert.equal(pop.hidden, false); assert.equal(dialog.getAttribute('aria-modal'), 'true');
  assert.equal(x.doc.documentElement.classList.contains('card-open'), true);
  dialog.scrollTop = 200;
  click(x, '[data-close]'); fire(row, 'click'); assert.equal(dialog.scrollTop, 0);
  assert.equal(fire(dialog, 'keydown', { key: 'f' }).stopped, true, 'no page shortcuts behind modal');
  if (how === 'button') click(x, '[data-close]');
  if (how === 'backdrop') click(x, '.hv-backdrop');
  if (how === 'escape') fire(dialog, 'keydown', { key: 'Escape' });
  if (how === 'roster') { x.s.machines[0].agents = []; x.render(); }
  if (how === 'destroy') x.handle.destroy();
  assert.equal(x.doc.documentElement.classList.contains('card-open'), false);
  assert.equal(x.win.scrollY, y);
  if (how !== 'roster' && how !== 'destroy') assert.equal(x.doc.activeElement, row);
  if (how !== 'destroy') x.handle.destroy();
});

test('wide ops delegates recorded and inferred selections to the existing inspector', () => {
  const x = setup({ view: 'ops', width: 1440, reduced: true });
  click(x, '[data-node="one"]');
  assert.deepEqual(x.picked[0], { type: 'agent', machine: 'alpha', name: 'lane-001' });
  const inferred = x.el.querySelectorAll('[data-node]').at(-1); fire(inferred, 'click', { detail: 0 });
  assert.equal(x.picked[1].type, 'unrecorded'); assert.equal(x.picked[1].kbd, true);
  assert.equal(x.q('.hv-pop').hidden, true); x.handle.destroy();
});

test('animation stops offscreen, hidden, inactive, reduced-motion and destroyed; stationary view schedules no frames', () => {
  const x = setup(); assert.equal(x.queue.size, 1);
  const io = x.observers.find(o => o instanceof x.win.IntersectionObserver);
  io.fn([{ isIntersecting: false }]); assert.equal(x.queue.size, 0);
  io.fn([{ isIntersecting: true }]); assert.equal(x.queue.size, 1);
  x.doc.hidden = true; fire(x.doc, 'visibilitychange'); assert.equal(x.queue.size, 0);
  x.doc.hidden = false; fire(x.doc, 'visibilitychange'); assert.equal(x.queue.size, 1);
  x.shown = false; x.tick(); assert.equal(x.queue.size, 0);
  x.shown = true; x.render(); x.rm = true; x.render(); assert.equal(x.queue.size, 0);
  x.rm = false; x.s.machines[0].agents.forEach(a => a.status = 'off'); x.render();
  click(x, '[data-action="orbit"]');
  for (let i = 0; i < 8; i++) x.tick(20);
  assert.equal(x.queue.size, 0, 'stationary view stops after label settling');
  x.handle.destroy(); assert.equal(x.queue.size, 0); assert.ok(x.observers.every(o => o.disconnected));
});

test('hostile names, ids and colours are escaped; private fields are never read and optional event order is honest', () => {
  const x = setup({ reduced: true });
  x.s.machines[0].name = '<img src=x>'; x.s.machines[0].color = 'url(x)';
  x.s.machines[0].agents[0].name = '<script>x</script>'; x.s.machines[0].agents[0].id = '__proto__';
  Object.defineProperty(x.s.machines[0], 'host', { get() { throw Error('private field'); } });
  Object.defineProperty(x.s, 'collector', { get() { throw Error('private field'); } });
  x.render(); assert.match(x.q('.hv-agent-keys').innerHTML, /&lt;script&gt;/);
  assert.equal(x.el.querySelectorAll('img').length, 0); assert.equal(x.el.querySelectorAll('script').length, 0);
  assert.doesNotMatch(x.el.innerHTML, /style=/);
  click(x, '[data-action="order"]'); assert.match(x.q('.hv-caption').textContent, /static highlight/);
  x.handle.destroy();
});

test('CSS keeps the width-derived scrolling layout, targets and safe-area-aware modal within scope', () => {
  let css = ''; try { css = readFileSync(new URL('../../skill/assets/ops/holo.css', import.meta.url), 'utf8'); } catch {}
  assert.match(css, /aspect-ratio:\s*1\s*\/\s*1/);
  assert.match(css, /aspect-ratio:\s*16\s*\/\s*10/);
  assert.match(css, /min-height:\s*44px/); assert.match(css, /min-width:\s*44px/);
  assert.match(css, /overscroll-behavior:\s*contain/); assert.match(css, /safe-area-inset-bottom/);
  assert.doesNotMatch(css, /(?:^|\})\s*(?:html|body)[^{]*\{/);
  const shell = readFileSync(new URL('../../skill/assets/ops/index.html', import.meta.url), 'utf8');
  assert.match(shell, /data-modules="[^"]*\bholo-view\b/); assert.match(shell, /data-css="[^"]*\bholo\b/);
});

test('pointer bursts cannot render more than sixty animation frames per second', () => {
  const x = setup(), cv = x.q('canvas');
  const count = () => x.draws.filter(d => d.op === 'clearRect').length;
  const before = count();
  fire(cv, 'pointerdown', { pointerId: 1, button: 0, clientX: 30, clientY: 30 });
  for (let i = 1; i <= 20; i++) fire(cv, 'pointermove', { pointerId: 1, clientX: 30 + i, clientY: 30 });
  assert.equal(count(), before, 'same-time input only dirties the drawing');
  x.tick(17); assert.equal(count(), before + 1);
  x.tick(1); assert.equal(count(), before + 1, 'sub-frame callbacks do not redraw');
  x.handle.destroy();
});

test('fifty near-core nodes keep disjoint projected solid footprints at phone and desktop widths', () => {
  assert.equal(typeof holo.projectNodes, 'function');
  const s = state();
  s.machines[0].unrecorded = [];
  s.machines[0].agents = Array.from({ length: 50 }, (_, i) => ({ id: `crowd-${i}`, name: `lane-${String(i).padStart(3, '0')}`,
    kind: 'build', provenance: 'reported', status: 'busy', procs: [{ cpu: 400 }] }));
  const previous = layoutHolo(s, NOW);
  for (const n of previous.nodes) { n.lastObserved = NOW; n.observed = true; }
  const scene = layoutHolo(s, NOW, previous);
  for (const width of [382, 704, 786, 1440]) {
    const points = holo.projectNodes(scene, camera({ radius: 430, pan: scene.clusters[0].centre }), { width, height: width * 10 / 16 });
    assert.equal(points.length, 50);
    for (let i = 0; i < points.length; i++) for (let j = i + 1; j < points.length; j++) {
      const a = points[i], b = points[j];
      assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > a.radius + b.radius);
    }
  }
});

test('actual canvas positions retain resident slots after a colliding arrival and remount', () => {
  const x = setup({ reduced: true });
  x.s.machines[0].unrecorded = [];
  x.s.machines[0].agents[0].status = 'wait';
  const first = layoutHolo(x.s, NOW), resident = first.byId.one;
  let newcomer;
  for (let i = 0; i < 10000 && !newcomer; i++) {
    const id = `!arrival-${i}`, probe = layoutHolo({ ...x.s, machines: [{ ...x.s.machines[0], agents: [{ ...x.s.machines[0].agents[0], id, name: 'lane-new' }] }] }, NOW);
    if (probe.nodes[0].slot === resident.slot) newcomer = probe.nodes[0];
  }
  assert.ok(newcomer, 'synthetic collision was found');
  x.render();
  x.s.machines[0].agents.push({ id: newcomer.id, name: newcomer.name, kind: 'build', provenance: 'reported' });
  const chained = layoutHolo(x.s, NOW, first);
  const cam = holo.fitOverview(chained, camera(), { width: 382, height: 382 });
  const expected = project(resident.position, cam, { width: 382, height: 382 });
  const unchained = project(layoutHolo(x.s, NOW).byId.one.position, cam, { width: 382, height: 382 });
  assert.notEqual(expected.x, unchained.x, 'this roster actually detects a missing previous scene');
  x.draws.length = 0; x.remount();
  assert.ok(x.draws.some(d => d.op === 'arc' && d.stroke === '#ff9a5c' && Math.abs(d.args[0] - expected.x) < 1e-9 && Math.abs(d.args[1] - expected.y) < 1e-9), 'resident is drawn at its retained slot');
  x.handle.destroy();
});

test('real drawing emits one fading comet per observed event, with no history replay, inferred comet or stale trail', () => {
  const x = setup();
  const trails = () => x.draws.filter(d => d.op === 'lineTo' && d.width === 1.5);
  seenEvent(x.s); x.render(); x.draws.length = 0; x.tick(20);
  assert.equal(trails().length, 14);
  x.draws.length = 0; x.render(); x.tick(20); assert.equal(trails().length, 14, 'same pulse does not duplicate a comet');
  x.draws.length = 0; x.tick(2400); assert.equal(trails().length, 0, 'trail expires against the original event time');
  x.s.pulses = []; x.render(); x.draws.length = 0; x.tick(20); assert.equal(trails().length, 0, 'history alone is not animated');
  seenEvent(x.s, 2, 42, NOW + 2460); x.s.log.at(-1).provenance = 'inferred'; x.render();
  x.draws.length = 0; x.tick(20); assert.equal(trails().length, 0);
  seenEvent(x.s, 3, 42, NOW + 2480); x.render(); x.draws.length = 0; x.tick(20); assert.equal(trails().length, 14);
  x.s.hosts.alpha.stale = true; x.render(); x.draws.length = 0; x.tick(20); assert.equal(trails().length, 0, 'becoming stale cancels an in-flight comet');
  x.handle.destroy();
});

test('event-order mode draws only between two observed live agents, with its explicit non-message caption', () => {
  const x = setup(); click(x, '[data-action="order"]');
  seenEvent(x.s); x.render(); x.draws.length = 0; x.tick(20);
  assert.equal(x.draws.filter(d => d.op === 'lineTo' && d.width === 1.5).length, 14, 'first event falls back to a core comet');
  const p = { label: 'lane-002', tool: 'claude', pids: [43], cpu: 4 };
  x.s.machines[0].agents[1].procs = [p]; x.s.hosts.alpha.sample.procs.push(p);
  x.s.log.push({ id: 2, host: 'alpha', kind: 'session.update', ts: NOW / 1000, ts_ingest: NOW / 1000,
    provenance: 'observed', joinKey: { harness: 'claude', hostId: 'source-1', pid: 43 } });
  x.s.pulses.push({ id: 2, host: 'alpha', agent: 'lane-002', kind: 'session.update', at: NOW + 20 });
  x.s.lastId = 2; x.render(); x.draws.length = 0; x.tick(20);
  assert.equal(x.draws.filter(d => d.op === 'lineTo' && d.width === 1.5).length, 28);
  assert.match(x.q('.hv-caption').textContent, /event order, not a message between agents/);
  x.handle.destroy();
});

test('canvas tap and Enter open an agent; a double-tapped empty cluster core flies in', () => {
  const x = setup({ reduced: true }), cv = x.q('canvas');
  const scene = layoutHolo(x.s, NOW), cam = holo.fitOverview ? holo.fitOverview(scene, camera(), { width: 382, height: 382 }) : camera();
  const point = project(scene.byId.one.position, cam, { width: 382, height: 382 });
  const tap = (p, id = 1) => {
    const e = { pointerId: id, pointerType: 'touch', button: 0, clientX: p.x, clientY: p.y };
    fire(cv, 'pointerdown', e); fire(cv, 'pointerup', e);
  };
  tap(point); assert.equal(x.q('.hv-pop').hidden, true); x.tick(331); assert.equal(x.q('.hv-pop').hidden, false); click(x, '[data-close]');
  fire(x.q('.hv-scene'), 'keydown', { key: 'Enter' }); assert.equal(x.q('.hv-pop').hidden, false); click(x, '[data-close]');
  x.tick(400);
  const core = project(scene.clusters[0].centre, cam, { width: 382, height: 382 });
  tap(core); tap(core); assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'), 'true');
  assert.match(readout(x), /R 430/); x.handle.destroy();
});

test('a store reset discards historical scene evidence and allows new event ids', () => {
  const x = setup({ reduced: true }); seenEvent(x.s, 10); x.s.storeId = 'synthetic-store-a'; x.render();
  x.s = state(); x.s.storeId = 'synthetic-store-b'; x.render();
  assert.match(x.q('[data-node="one"]').textContent, /no observed activity/);
  seenEvent(x.s, 1); x.render();
  assert.doesNotMatch(x.q('[data-node="one"]').textContent, /no observed activity/);
  x.handle.destroy();
});

test('mount owns a scrolling host; focused page stays natural height and expanded view scrolls internally', () => {
  const x = setup({ reduced: true });
  assert.equal(x.el.classList.contains('hv-host'), true);
  const css = readFileSync(new URL('../../skill/assets/ops/holo.css', import.meta.url), 'utf8');
  assert.match(css, /\.app\.scroll-view \.dk-view\[data-v="holo"\]\.hv-host\{[^}]*height:auto[^}]*overflow:visible/);
  assert.match(css, /\[data-state="max"\] \.dk-view\.hv-host\{[^}]*overflow-y:auto/);
  x.handle.destroy(); assert.equal(x.el.classList.contains('hv-host'), false);
});

test('shared inspector event markup gets readable wrapping rules inside the Holo card', () => {
  const x = setup({ reduced: true }); click(x, '[data-node="one"]');
  assert.ok(x.q('.hv-details').querySelector('.evl'), 'use the actual shared event-list class');
  const css = readFileSync(new URL('../../skill/assets/ops/holo.css', import.meta.url), 'utf8');
  assert.match(css, /\.hv-details \.evl\{[^}]*font-size:13px/);
  assert.match(css, /\.hv-details \.evl li\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
  x.handle.destroy();
});


test('camera readout does not announce every animation frame', () => {
  const x = setup({ reduced: true });
  assert.equal(x.q('.hv-camera').getAttribute('aria-live'), 'off');
  x.handle.destroy();
});

test('not-running nodes are dark wireframes and stale inferred nodes retain a cold orange dash', () => {
  const x = setup({ reduced: true });
  assert.ok(x.draws.some(d => d.op === 'stroke' && d.stroke === '#5d678f'), 'off wireframe is dark rather than a bright machine colour');
  x.draws.length = 0; x.s.hosts.alpha = { stale: true }; x.render();
  assert.ok(x.draws.some(d => d.op === 'stroke' && d.stroke === '#aa795d'), 'stale inferred outline remains orange');
  assert.ok(x.draws.some(d => d.op === 'setLineDash' && d.args[0].join() === '3,3'));
  x.handle.destroy();
});

for (const reduced of [false, true]) test(`inactive view releases its modal scroll lock (reduced motion ${reduced})`, () => {
  const x = setup({ reduced }); click(x, '[data-node="one"]');
  x.shown = false;
  if (reduced) x.render(); else x.tick(20);
  assert.equal(x.q('.hv-pop').hidden, true, 'a hidden view cannot keep a modal open');
  assert.equal(x.doc.documentElement.classList.contains('card-open'), false);
  assert.equal(x.queue.size, 0); x.handle.destroy();
});

const tapAt = (x, p, type = 'touch') => {
  const cv = x.q('canvas'), e = { pointerId: 1, pointerType: type, button: 0, clientX: p.x, clientY: p.y };
  fire(cv, 'pointerdown', e); fire(cv, 'pointerup', e);
};
const overviewCam = x => holo.fitOverview ? holo.fitOverview(layoutHolo(x.s, NOW), camera(), { width: x.q('.hv-scene').clientWidth, height: x.q('.hv-scene').clientHeight }) : camera();
const trailsOf = x => x.draws.filter(d => d.op === 'lineTo' && d.width === 1.5);

for (const reduced of [false, true]) for (const latency of [200, 1000, 3000, 5000, 10000, 20000]) {
  test(`LH2c real reducer delivery ${latency}ms, reduced motion ${reduced}`, t => {
    const x = setup({ reduced }); t.after(() => x.handle.destroy());
    seenEvent(x.s); x.s.log = []; x.s.pulses = []; x.s.lastId = 0;
    const env = { host_id: 'source-1', kind: 'session.update', ts: (NOW - latency) / 1000,
      ts_ingest: NOW / 1000, provenance: 'observed', data: { harness: 'claude', pid: 42 } };
    x.s = reduce(x.s, { type: 'event', id: 1, kind: env.kind, env, now: NOW });
    assert.equal(x.s.pulses.length, 1, 'real attribution supplies a live pulse');
    x.draws.length = 0; x.render();
    assert.equal(layoutHolo(x.s, NOW).nodes[0].lastObserved, NOW - latency);
    if (reduced) {
      assert.equal(x.draws.some(d => d.op === 'stroke' && d.stroke === '#e8ecff'), latency <= 15000);
      x.draws.length = 0; x.tick(4999); x.render();
      assert.equal(x.draws.some(d => d.op === 'stroke' && d.stroke === '#e8ecff'), latency <= 15000);
      x.draws.length = 0; x.tick(1);
      assert.equal(x.draws.some(d => d.op === 'stroke' && d.stroke === '#e8ecff'), false);
    } else {
      x.draws.length = 0; x.tick(20);
      assert.equal(trailsOf(x).length, latency <= 15000 ? 14 : 0);
      if (latency <= 15000) assert.ok(Math.max(...trailsOf(x).map(d => d.alpha)) > .98, 'comet starts at full brightness');
      x.draws.length = 0; x.tick(2300);
      assert.equal(trailsOf(x).length, latency <= 15000 ? 14 : 0, 'full lifetime is independent of delivery lag');
      x.draws.length = 0; x.tick(100); assert.equal(trailsOf(x).length, 0);
    }
  });
}

test('modal Tab wraps both boundaries and treats container/outside focus as outside in both directions', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy()); click(x, '[data-node="one"]');
  const dialog = x.q('.hv-dialog'), first = dialog.querySelector('button'), extra = x.doc.createElement('button');
  dialog.append(extra);
  for (const [origin, shift, expected] of [[first, true, extra], [extra, false, first], [dialog, true, extra], [dialog, false, first], [x.doc.body, true, extra], [x.doc.body, false, first]]) {
    origin.focus(); const e = fire(dialog, 'keydown', { key: 'Tab', shiftKey: shift });
    assert.equal(e.defaultPrevented, true); assert.equal(x.doc.activeElement, expected);
  }
  first.focus(); assert.equal(fire(first, 'keydown', { key: 'Tab' }).defaultPrevented, undefined, 'interior native Tab remains native');
  extra.focus(); assert.equal(fire(extra, 'keydown', { key: 'Tab', shiftKey: true }).defaultPrevented, undefined);
});

test('all gestures, keys and buttons before initial render are harmless', t => {
  const x = setup({ initialRender: false, reduced: true }); t.after(() => x.handle.destroy());
  assert.doesNotThrow(() => {
    tapAt(x, { x: 100, y: 100 }); tapAt(x, { x: 100, y: 100 });
    for (const key of ['0', '1', '9', 'Enter', 'ArrowLeft', '+', '-']) fire(x.q('.hv-scene'), 'keydown', { key });
    for (const b of x.el.querySelectorAll('[data-action]')) fire(b, 'click');
    x.handle.resize(); x.render();
  });
});

for (const gap of [16.66, 16.67, 1000 / 120]) test(`rAF draws the expected cadence at ${gap} ms using a single clock`, t => {
  const x = setup(); t.after(() => x.handle.destroy()); x.draws.length = 0;
  for (let i = 0; i < 60; i++) x.tick(gap);
  const frames = x.draws.filter(d => d.op === 'clearRect').length;
  assert.equal(frames, gap < 10 ? 30 : 60);
});

test('same-size render never writes bitmap dimensions; actual resize writes only changed dimensions', t => {
  const x = setup(); t.after(() => x.handle.destroy()); const cv = x.q('canvas'), writes = [];
  for (const key of ['width', 'height']) {
    let value = cv[key]; Object.defineProperty(cv, key, { get: () => value, set: v => { value = v; writes.push(key); } });
  }
  x.render(); x.handle.resize(); assert.deepEqual(writes, []);
  x.q('.hv-scene').clientWidth += 10; x.handle.resize(); assert.deepEqual(writes, ['width']);
});

test('canvas taps wait for double tap and cancel card opening on fly-in, movement, cancel and destroy', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  const p = project(layoutHolo(x.s, NOW).byId.one.position, overviewCam(x), { width: 382, height: 382 });
  tapAt(x, p); assert.equal(x.q('.hv-pop').hidden, true); x.tick(100); tapAt(x, p);
  assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'), 'true'); x.tick(400); assert.equal(x.q('.hv-pop').hidden, true);
  click(x, '[data-action="reset"]');
  tapAt(x, p); x.tick(331); assert.equal(x.q('.hv-pop').hidden, false); click(x, '[data-close]');
  tapAt(x, p, 'mouse'); assert.equal(x.q('.hv-pop').hidden, true); x.tick(331);
  assert.equal(x.q('.hv-pop').hidden, false); click(x, '[data-close]');
  x.tick(400); tapAt(x, p);
  const e = { pointerId: 2, pointerType: 'touch', button: 0, clientX: p.x, clientY: p.y };
  fire(x.q('canvas'), 'pointerdown', e); fire(x.q('canvas'), 'pointermove', { ...e, clientX: p.x + 50 }); fire(x.q('canvas'), 'pointercancel', e);
  x.tick(400); assert.equal(x.q('.hv-pop').hidden, true, 'drag/cancel clears pending open');
  tapAt(x, p); x.handle.destroy(); assert.equal(x.timers.size, 0);
});

test('canvas picking includes drawn discs, prioritises the front and retains mouse/touch minima', () => {
  assert.equal(typeof holo.pickNode, 'function');
  const nodes = [{ id: 'front', x: 0, y: 0, radius: 50, depth: 10 }, { id: 'back', x: 40, y: 0, radius: 10, depth: 20 }];
  assert.equal(holo.pickNode(nodes, { x: 40, y: 0 }, 14)?.id, 'front');
  assert.equal(holo.pickNode(nodes.slice(1), { x: 54, y: 0 }, 14)?.id, 'back');
  assert.equal(holo.pickNode(nodes.slice(1), { x: 62, y: 0 }, 22)?.id, 'back');
  assert.equal(holo.pickNode(nodes.slice(1), { x: 62.1, y: 0 }, 22), null);
});

test('enlarged visible node opens from its rim at fly-in zoom', t => {
  const x = setup({ reduced: true, width: 1440 }); t.after(() => x.handle.destroy());
  x.s.machines[0].unrecorded = []; x.s.machines[0].agents = [x.s.machines[0].agents[0]];
  x.s.machines[0].agents[0].procs = [{ cpu: 400 }]; x.render(); click(x, '[data-machine]');
  const scene = layoutHolo(x.s, NOW), p = holo.projectNodes(scene, camera({ radius: 430, pan: scene.clusters[0].centre }), { width: 1440, height: 900 })[0];
  assert.ok(p.radius > 14); tapAt(x, { x: p.x + p.radius * .95, y: p.y }, 'mouse');
  x.tick(331);
  assert.equal(x.q('.hv-pop').hidden, false);
});

test('band CPU radius divided by perspective scale stays constant throughout orbit', () => {
  const s = state(); s.machines[0].unrecorded = [];
  s.machines[0].agents = Array.from({ length: 6 }, (_, i) => ({ id: `n${i}`, name: `lane-${i}`, kind: 'build', procs: [{ cpu: i * 50 }] }));
  const scene = layoutHolo(s, NOW);
  for (let i = 0; i < 80; i++) for (const p of holo.projectNodes(scene, camera({ radius: 430, azimuth: i * Math.PI / 40, pan: scene.clusters[0].centre }), { width: 704, height: 440 })) {
    assert.ok(Math.abs(p.radius / p.scale - p.node.radius) < 1e-9, 'no screen-gap fit changes the CPU footprint');
  }
});

for (const count of [1, 5, 12]) for (const width of [382, 704, 786, 1440]) test(`LH2c actual overview bounds: ${count} machines at ${width}px`, () => {
  const s = state();
  s.machines = Array.from({ length: count }, (_, i) => ({ ...s.machines[0], id: `machine-${i}`,
    unrecorded: [], agents: Array.from({ length: 10 }, (_, j) => ({ id: `m${i}n${j}`, name: `lane-${j}`, kind: ['plan','build','review','merge','human'][j % 5] })) }));
  const scene = layoutHolo(s, NOW), view = { width, height: width < 520 ? width : width * 10 / 16 };
  // A measured near-core scene proves the fit does not reserve empty outer shells.
  for (const n of scene.nodes) { n.position = n.position.map((v,k) => k === 1 ? v : scene.byMachine[n.machine].centre[k] + (v - scene.byMachine[n.machine].centre[k]) * .2); }
  const cam = holo.fitOverview(scene, camera(), view), points = holo.projectNodes(scene, cam, view);
  assert.equal(points.length, scene.nodes.length);
  for (const p of points) assert.ok(p.x - p.radius >= 8 && p.x + p.radius <= width - 8 && p.y - p.radius >= 20 && p.y + p.radius <= view.height - 20);
  const core = project(scene.core.position, cam, view);
  assert.ok(core && core.x >= 8 && core.x <= width - 8, 'overview includes the new central anchor');
  assert.ok(cam.radius < 2600, 'orbital fit stays inside camera limits');
});

test('prototype glow breathes independently of CPU footprint and stops on stale/reduced motion', t => {
  const x = setup(); t.after(() => x.handle.destroy());
  const glows = () => x.draws.filter(d => d.op === 'createRadialGradient' && d.args[2] === 0);
  // The gradient itself is recorded by the harness below through a wrapper.
  const paint = x.q('canvas').getContext('2d');
  paint.createRadialGradient = (...args) => { x.draws.push({ op: 'createRadialGradient', args }); return { addColorStop() {} }; };
  x.draws.length = 0; x.tick(20); const first = glows().map(d => d.args[5]);
  assert.ok(first.length > 0, 'soft radial glow is drawn');
  x.draws.length = 0; x.tick(500); assert.notDeepEqual(glows().map(d => d.args[5]), first, 'busy glow breathes');
  x.rm = true; x.render(); assert.equal(x.queue.size, 0);
  x.s.hosts.alpha = { stale: true }; x.draws.length = 0; x.render(); assert.equal(glows().length, 0, 'stale cloud has no moving or bright halo');
});

test('label rectangles never overlap, priority is selected then busy, waiting, idle, off; all names stay in DOM', t => {
  assert.equal(typeof holo.placeLabels, 'function');
  const p = status => ({ id: status, x: 90, y: 150, radius: 5, depth: 400, node: { machine: 'alpha', status, name: status } });
  const points = ['off', 'idle', 'wait', 'busy'].map(p);
  const labels = holo.placeLabels(points, { width: 382, height: 382 }, { focus: 'alpha', node: 'off' }, text => text.length * 7, []);
  assert.equal(labels[0].id, 'off');
  assert.deepEqual(labels.slice(1).map(l => l.id), ['busy', 'wait', 'idle']);
  for (let i = 0; i < labels.length; i++) for (const b of labels.slice(i + 1)) {
    const a = labels[i]; assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y);
  }
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy()); click(x, '[data-machine]');
  assert.equal(x.el.querySelectorAll('[data-node]').length, 3);
});

test('HUD axis key and focused band labels remain without cluster counts', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  assert.match(x.q('.hv-axis')?.textContent || '', /↕ STAGE.*↔ IDLE TIME/);
  assert.equal(x.draws.some(d => d.op === 'fillText' && d.args[0] === '1 busy · 3 agents'), false);
  click(x, '[data-machine]');
  for (const name of ['PLAN', 'BUILD', 'REVIEW', 'MERGE', 'PERSON']) assert.ok(x.draws.some(d => d.op === 'fillText' && d.args[0] === name), name);
});

test('reduced-motion mark expiry re-arms until the last mark expires, captions describe still highlights', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  assert.match(x.q('.hv-caption').textContent, /static highlight/); click(x, '[data-action="order"]'); assert.match(x.q('.hv-caption').textContent, /static highlight/);
  seenEvent(x.s); x.render(); x.tick(2000);
  x.s.machines[0].agents.reverse(); seenEvent(x.s, 2, 43, NOW + 2000); x.render();
  x.tick(3000); assert.equal(x.timers.size, 1, 'later mark keeps an expiry timer');
  x.draws.length = 0; x.tick(2000);
  assert.equal(x.timers.size, 0); assert.equal(x.draws.filter(d => d.op === 'stroke' && d.stroke === '#e8ecff').length, 0);
});

test('LG4 drag leaves Orbit running and toggling does not restart camera inertia', t => {
  const x = setup(); t.after(() => x.handle.destroy());
  fire(x.q('canvas'), 'pointerdown', { pointerId: 1, clientX: 30, clientY: 30, button: 0 });
  fire(x.q('canvas'), 'pointermove', { pointerId: 1, clientX: 80, clientY: 30 });
  fire(x.q('canvas'), 'pointercancel', { pointerId: 1, clientX: 80, clientY: 30 });
  assert.equal(x.q('[data-action="orbit"]').getAttribute('aria-pressed'), 'true');
  const before = readout(x);
  click(x, '[data-action="orbit"]'); click(x, '[data-action="orbit"]');
  x.tick(1000); assert.equal(readout(x), before);
});

test('All machines retains focus after rebuilding; a stage-only change refreshes rows', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy()); click(x, '[data-machine]');
  x.q('[data-action="all"]').focus(); click(x, '[data-action="all"]');
  assert.equal(x.doc.activeElement.dataset.action, 'all');
  x.s.machines[0].agents[0].kind = 'plan'; x.render(); assert.match(x.q('[data-node="one"]').textContent, /plan/);
});

for (const reset of ['storeId', 'lastId']) test(`reset ${reset} retains distinct resident placement while clearing evidence`, t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  x.s.machines[0].unrecorded = []; x.s.machines[0].agents = [{ id: 'one', name: 'lane-1', kind: 'build', status: 'wait', provenance: 'reported', procs: [] }];
  x.s.storeId = 'store-a'; x.s.lastId = 10; x.render();
  const first = layoutHolo(x.s, NOW); let arrival;
  for (let i = 0; i < 10000 && !arrival; i++) {
    const a = { id: `!arrival-${i}`, name: 'lane-2', kind: 'build', status: 'busy', provenance: 'reported', procs: [] };
    if (layoutHolo({ ...x.s, machines: [{ ...x.s.machines[0], agents: [a] }] }, NOW).nodes[0].slot === first.byId.one.slot) arrival = a;
  }
  assert.ok(arrival); x.s.machines[0].agents.push(arrival); x.draws.length = 0; x.render();
  const point = x.draws.find(d => d.op === 'arc' && d.stroke === '#ff9a5c').args.slice(0, 2);
  const chained = layoutHolo(x.s, NOW, first);
  const expected = project(chained.byId.one.position, holo.fitOverview(chained, camera(), {width:382,height:382}), { width: 382, height: 382 });
  assert.deepEqual(point, [expected.x, expected.y], 'pre-reset resident has the chained slot');
  if (reset === 'storeId') x.s.storeId = 'store-b'; else x.s.lastId = 0;
  x.draws.length = 0; x.render();
  assert.deepEqual(x.draws.find(d => d.op === 'arc' && d.stroke === '#ff9a5c').args.slice(0, 2), point);
});

test('event-order repeated-agent and expired-predecessor events fall back to core comets', t => {
  const x = setup(); t.after(() => x.handle.destroy()); click(x, '[data-action="order"]');
  seenEvent(x.s); x.render(); x.draws.length = 0; x.tick(400);
  assert.equal(trailsOf(x).length, 14);
  const firstStart = x.draws.filter(d => d.op === 'moveTo' && d.width === 1.5)[0].args;
  seenEvent(x.s, 2, 42, NOW + 400); x.render(); x.draws.length = 0; x.tick(20);
  const starts = x.draws.filter(d => d.op === 'moveTo' && d.width === 1.5);
  assert.equal(starts.length, 28); assert.ok(Math.hypot(starts.at(-14).args[0] - firstStart[0], starts.at(-14).args[1] - firstStart[1]) < 2, 'same-agent successor starts at core');
  x.tick(5100); seenEvent(x.s, 3, 42, NOW + 5520); x.render(); x.draws.length = 0; x.tick(20); assert.equal(trailsOf(x).length, 14);
});

test('prototype key names are ignored, outlines stroke once with stale dimming, latest visibility wins, destroyed resize is inert', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  for (const key of ['constructor', '__proto__', 'toString']) assert.equal(fire(x.q('.hv-scene'), 'keydown', { key }).defaultPrevented, undefined);
  x.s.hosts.alpha = { stale: true }; x.draws.length = 0; x.render();
  const outlines = x.draws.filter(d => d.op === 'stroke' && d.stroke === '#aa795d'); assert.equal(outlines.length, 1); assert.ok(outlines[0].alpha <= .55);
  x.rm = false; x.s.hosts.alpha.stale = false; x.render();
  const io = x.observers.find(o => o instanceof x.win.IntersectionObserver); io.fn([{ isIntersecting: true }, { isIntersecting: false }]); assert.equal(x.queue.size, 0);
  io.fn([{ isIntersecting: false }, { isIntersecting: true }]); assert.equal(x.queue.size, 1);
  x.handle.destroy(); const n = x.draws.length; assert.doesNotThrow(() => x.handle.resize()); assert.equal(x.draws.length, n);
});

test('agent and machine names are isolated from trusted row and pop-out header text', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  x.s.machines[0].name = 'Alpha\u202e'; x.s.machines[0].agents[0].name = '<lane>\u202e'; x.render();
  const row = x.q('[data-node="one"]');
  assert.match(x.q('.hv-agent-keys').innerHTML, /<bdi>&lt;lane&gt;\u202e<\/bdi>/); assert.match(x.q('.hv-agent-keys').innerHTML, /<bdi>Alpha\u202e<\/bdi>/);
  click(x, '[data-node="one"]'); assert.ok(x.q('.hv-details h2').querySelector('bdi'));
});

test('crowded solid footprints keep prototype-sized soft light without enlarging the solid cores', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  x.s.machines[0].unrecorded = [];
  x.s.machines[0].agents = Array.from({ length: 50 }, (_, i) => ({ id: `crowd-${i}`, name: `lane-${i}`, kind: 'build', status: 'busy', provenance: 'reported', procs: [{ cpu: 400 }] }));
  const radii = [], paint = x.q('canvas').getContext('2d');
  paint.createRadialGradient = (...args) => { if (args[2] === 0) radii.push(args[5]); return { addColorStop() {} }; };
  x.render(); assert.equal(radii.length, 50);
  const scene = layoutHolo(x.s, NOW), points = holo.projectNodes(scene, overviewCam(x), { width: 382, height: 382 });
  assert.ok(points.some(p => p.radius < p.node.size * p.scale / 2), 'solid footprints really are fitted');
  assert.deepEqual(radii, points.map(p => Math.max(2.5, p.node.size * p.scale) * 6.2), 'glow uses unfitted CPU size, including in a crowded band');
});

test('short hex colours produce valid radial gradient stops', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy()); x.s.machines[0].color = '#0cf';
  const stops = [], paint = x.q('canvas').getContext('2d');
  paint.createRadialGradient = () => ({ addColorStop(at, color) { stops.push(color); assert.match(color, /^#[0-9a-f]{8}$/i); } });
  assert.doesNotThrow(() => x.render()); assert.ok(stops.length > 0);
});

test('an inferred record without a matching process card closes safely', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy()); x.s.machines[0].agents[0].provenance = 'inferred'; x.render();
  assert.doesNotThrow(() => click(x, '[data-node="one"]')); assert.equal(x.q('.hv-pop').hidden, true);
});

for (const hz of [60, 75, 90, 100, 120, 144, 165]) test(`LH2c budget carries forward at ${hz}Hz`, t => {
  const x = setup(); t.after(() => x.handle.destroy()); x.draws.length = 0;
  for (let i = 0; i < hz * 2; i++) x.tick(1000 / hz);
  const count = x.draws.filter(d => d.op === 'clearRect').length;
  assert.ok(count >= 119 && count <= 121, `near 60fps: ${count} frames in two seconds`);
});

for (const perfAhead of [3, at => Math.floor(at / (1000 / 60) + .01) % 2 ? 1 : 5]) {
  test(`LH2c rAF timestamp gates draws with ${typeof perfAhead === 'function' ? 'jittered' : 'constant'} performance clock lead`, t => {
    const x = setup({ perfAhead }); t.after(() => x.handle.destroy()); x.draws.length = 0;
    for (let i = 0; i < 60; i++) x.tick(1000 / 60);
    assert.equal(x.draws.filter(d => d.op === 'clearRect').length, 60);
  });
}

test('LH2d 120Hz frame pre-check uses rAF time before updating the camera', t => {
  const reference = setup(), ahead = setup({ perfAhead: 7 });
  t.after(() => { reference.handle.destroy(); ahead.handle.destroy(); });
  for (const x of [reference, ahead]) {
    x.draws.length = 0;
    x.tick(1000 / 120);
    assert.equal(x.draws.length, 0, 'the half-budget tick does not draw');
    x.tick(1000 / 120);
    assert.equal(x.draws.filter(d => d.op === 'clearRect').length, 1);
  }
  // A premature camera update can survive draw()'s own gate. The next drawn
  // floor point must be independent of performance.now() running ahead.
  assert.deepEqual(ahead.draws.find(d => d.op === 'moveTo').args,
    reference.draws.find(d => d.op === 'moveTo').args,
    'the skipped tick must not advance the camera before the accepted frame');
});

test('LH2c a changed bitmap is redrawn immediately before another rAF', t => {
  const x = setup(); t.after(() => x.handle.destroy());
  for (let i = 0; i < 5; i++) x.tick(1000 / 60);
  for (const dim of ['clientWidth', 'clientHeight']) {
    x.draws.length = 0; x.q('.hv-scene')[dim] += 10; x.handle.resize();
    assert.equal(x.draws.filter(d => d.op === 'clearRect').length, 1, dim);
  }
});

const intersects = (a,b) => a.x < b.x+b.width && a.x+a.width > b.x && a.y < b.y+b.height && a.y+a.height > b.y;
const labelPoint = (id, x = 100, y = 150, status = 'busy') => ({ id, x, y, radius: 5, depth: 400, node: { machine: 'alpha', status, name: id } });
test('LH2c agent label placement respects HUD and plate reservations and overview focus', () => {
  const view = { width: 382, height: 382 }, pts = [labelPoint('lane-1')];
  const reserved = [{ x: 0, y: 110, width: 382, height: 80 }];
  const labels = holo.placeLabels(pts, view, { focus: 'alpha', node: null }, s => s.length * 7, reserved);
  assert.ok(labels.every(a => reserved.every(b => !intersects(a,b))));
  assert.deepEqual(holo.placeLabels(pts, view, { focus: null, node: null }, s => s.length * 7), []);
  assert.deepEqual(holo.placeLabels(pts, view, { focus: null, node: 'lane-1' }, s => s.length * 7).map(l => l.id), ['lane-1']);
});

for (const status of ['constructor', 'toString', '__proto__']) test(`LH2d hostile status ${status} ranks like unknown status`, () => {
  // Alphabetical order puts the hostile ID before busy, opposite to status priority.
  const pts = [labelPoint('off',100,150,'off'), labelPoint('aaa-hostile',100,150,status), labelPoint('busy')];
  assert.deepEqual(holo.placeLabels(pts, { width:382,height:382 }, {focus:'alpha'}, s => s.length * 7).map(l => l.id), ['busy','aaa-hostile','off']);
});

test('LH2d labels retain a still-free slot after the three-draw residence hold', () => {
  const memory = new Map(), view = {width:382,height:382}, focus = {focus:'alpha'};
  const p = labelPoint('lane-1'), reserved = [{x:110,y:138,width:100,height:24}];
  const first = holo.placeLabels([p], view, focus, s=>s.length*7, reserved, memory);
  assert.equal(first.length,1);
  assert.equal(first[0].slot, '-11:-1', 'the reservation forces the left slot');
  assert.equal(holo.placeLabels([p], view, focus, s=>s.length*7)[0].slot, '-11:1', 'the right slot is preferred without an incumbent');
  for (let draw = 2; draw <= 6; draw++) {
    const next = holo.placeLabels([p], view, focus, s=>s.length*7, [], memory);
    assert.deepEqual(next, first, `previous free slot wins on draw ${draw}`);
  }
});

for (const width of [382,1440]) test(`LH2c slow orbit has no one-frame name blinks at ${width}px`, t => {
  const x = setup({width}); t.after(()=>x.handle.destroy());
  x.s.machines[0].unrecorded=[];
  x.s.machines[0].agents=Array.from({length:50},(_,i)=>({id:`orbit-${i}`,name:`lane-${i}`,kind:'build',provenance:'reported',status:['busy','idle','wait','off'][i%4]}));
  x.render(); click(x,'[data-machine]');
  for(let i=0;i<80;i++) x.tick(1000/60);
  const e={pointerId:7,pointerType:'mouse',button:0,clientX:100,clientY:150};
  fire(x.q('canvas'),'pointerdown',e);
  const frames=[];
  for(let i=0;i<400;i++) {
    fire(x.q('canvas'),'pointermove',{...e,clientX:100+(i+1)*.5}); x.draws.length=0; x.tick(1000/60);
    if (x.draws.some(d=>d.op==='clearRect')) frames.push(new Set(x.draws.filter(d=>d.op==='fillText' && /^lane-/.test(d.args[0])).map(d=>d.args[0])));
  }
  assert.ok(frames.length > 350 && frames.every(f=>f.size>5), `labels shown across ${frames.length} draws, min ${Math.min(...frames.map(f=>f.size))}, max ${Math.max(...frames.map(f=>f.size))}`);
  const blinks=[];
  for(let i=1;i<frames.length-1;i++) for(let j=0;j<50;j++) {
    const name=`lane-${j}`;
    if(frames[i-1].has(name)===frames[i+1].has(name) && frames[i].has(name)!==frames[i-1].has(name)) blinks.push({frame:i,name,shown:frames[i].has(name)});
  }
  assert.deepEqual(blinks,[]);
});

for(const name of ['elsewhere','outside canvas','wheel','fly','overview','control','other card']) test(`LH2c pending tap cancels on ${name}`,t=>{
  const x=setup({reduced:true}); t.after(()=>x.handle.destroy());
  const p=project(layoutHolo(x.s,NOW).byId.one.position,overviewCam(x),{width:382,height:382});
  tapAt(x,p); x.tick(20);
  if(name==='elsewhere') fire(x.q('canvas'),'pointerdown',{pointerId:9,pointerType:'touch',button:0,clientX:p.x+180,clientY:p.y});
  if(name==='outside canvas') fire(x.q('[data-action="right"]'),'pointerdown',{pointerId:9,pointerType:'touch'});
  if(name==='wheel') fire(x.q('.hv-scene'),'wheel',{deltaY:10,ctrlKey:true});
  if(name==='fly') click(x,'[data-machine]');
  if(name==='overview') fire(x.q('.hv-scene'),'keydown',{key:'0'});
  if(name==='control') click(x,'[data-action="right"]');
  if(name==='other card') { click(x,'[data-node="two"]'); click(x,'[data-close]'); }
  x.tick(400); assert.equal(x.q('.hv-pop').hidden,true);
});

test('LH2c mouse double-click flies into an empty cluster core',t=>{
  const x=setup({reduced:true}); t.after(()=>x.handle.destroy());
  const p=project(layoutHolo(x.s,NOW).clusters[0].centre,overviewCam(x),{width:382,height:382});
  tapAt(x,p,'mouse'); x.tick(100); tapAt(x,p,'mouse');
  assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'),'true');
});

for(const how of ['movement','pointercancel']) test(`LH2c pending tap cancels on ${how} independently`,t=>{
  const x=setup({reduced:true}); t.after(()=>x.handle.destroy());
  const p=project(layoutHolo(x.s,NOW).byId.one.position,overviewCam(x),{width:382,height:382});
  tapAt(x,p);
  const e={pointerId:2,pointerType:'touch',button:0,clientX:p.x,clientY:p.y};
  fire(x.q('canvas'),'pointerdown',e);
  if(how==='movement') fire(x.q('canvas'),'pointermove',{...e,clientX:p.x+10});
  else fire(x.q('canvas'),'pointercancel',e);
  x.tick(400); assert.equal(x.q('.hv-pop').hidden,true);
});

test('LH2c focus output retains DOM identity while camera animates',t=>{
  const x=setup(); t.after(()=>x.handle.destroy()); click(x,'[data-machine]');
  const child=x.q('.hv-focus bdi'); assert.ok(child); x.tick(20);
  assert.ok(x.q('.hv-focus bdi') === child, 'unchanged focus must retain its child node');
});

test('LH2c machine-only reassignment refreshes an identical agent row',t=>{
  const x=setup({reduced:true}); t.after(()=>x.handle.destroy());
  const a=x.s.machines[0]; a.unrecorded=[]; a.agents=[a.agents[0]];
  x.s.machines.push({...a,id:'bravo',name:'Bravo',agents:[]}); x.render();
  // Swap identical statuses within unchanged cluster records: only n.machine changes.
  x.s.machines[1].agents=a.agents; a.agents=[]; x.render();
  assert.match(x.q('[data-node="one"]').textContent,/Bravo/);
});

for (const width of [382,704,786,1440]) test(`HP1 agent plates stay disjoint without machine plates at ${width}px`,t=>{
  const x=setup({width,reduced:true}); t.after(()=>x.handle.destroy());
  const base=x.s.machines[0];
  x.s.machines=Array.from({length:5},(_,i)=>({...base,id:`m${i}`,name:`Cloud-${i}`,unrecorded:[],agents:base.agents.map(a=>({...a,id:`${i}-${a.id}`}))}));
  for(const focused of [false,true]) {
    x.draws.length=0; x.render();
    if(focused) click(x,'[data-machine="m2"]');
    x.draws.length=0; x.render();
    const plates=x.draws.filter(d=>d.op==='fillRect' && d.fill==='#05070f').map(d=>({x:d.args[0],y:d.args[1],width:d.args[2],height:d.args[3]}));
    const hud=[{x:0,y:0,width:Math.min(width,330),height:74},{x:0,y:(width<520?width:width*10/16)-66,width:158,height:66}];
    for(let i=0;i<plates.length;i++) for(const b of [...hud,...plates.slice(i+1)]) assert.equal(intersects(plates[i],b),false);
    const names=x.draws.filter(d=>d.op==='fillText' && /^Cloud-/.test(d.args[0]));
    const counts=x.draws.filter(d=>d.op==='fillText' && /busy · \d+ agents/.test(d.args[0]));
    assert.equal(names.length, 5, 'LG5 planet names replace the absent machine names'); assert.equal(counts.length, 0);
  }
});

test('LH2c hidden labels wait for three stable draws before reappearing',()=>{
  const view={width:382,height:382}, focus={focus:'alpha'}, memory=new Map(), pts=[labelPoint('lane-1')];
  const place=reserved=>holo.placeLabels(pts,view,focus,s=>s.length*7,reserved,memory);
  assert.equal(place([]).length,1);
  // End the short residence before making the entire scene unavailable.
  place([]); place([]);
  assert.equal(place([{x:0,y:0,width:382,height:382}]).length,0);
  assert.equal(place([]).length,0); assert.equal(place([]).length,0);
  assert.equal(place([]).length,1);
});

for (const count of [1, 2, 3, 5, 12]) for (const [width, height] of [[382,382], [786,491], [1440,900]]) {
  test(`LH2e rotating overview keeps ${count} occupied clouds inside ${width}x${height}`, t => {
    const x = setup({ width, initialRender: false }); t.after(() => x.handle.destroy());
    x.s.machines = Array.from({ length: count }, (_, i) => ({ id: `cloud-${i}`, name: `Cloud-${i}`, color: '#00e5ff',
      unrecorded: [], agents: Array.from({ length: 5 }, (_, j) => ({ id: `n${i}-${j}`, name: `lane-${j}`,
        kind: ['plan','build','review','merge','human'][j], status: 'idle' })) }));
    x.q('.hv-scene').clientHeight = height; x.render();
    // Orbit stays enabled. A five-degree orbital step exercises every machine angle
    // through the mounted frame loop, including layout and canvas projection.
    const inside = degree => {
      const discs = x.draws.filter(d => d.op === 'arc');
      assert.ok(discs.length >= count * 5, 'every occupied node is projected');
      for (const d of discs) {
        const [px, py, r] = d.args;
        assert.ok(px-r >= 0 && px+r <= width && py-r >= 0 && py+r <= height,
          `${degree} degrees: disc ${px},${py},${r} stays inside`);
      }
    };
    inside(0);
    x.tick(1000 / 60); // Establish the rAF baseline before the full 360° sweep.
    for (let degree = 5; degree <= 360; degree += 5) {
      x.draws.length = 0; x.tick(90000 / 72); inside(degree);
    }
  });
}

for (const stale of [false, true]) test(`LH2e labels settle after one focus input on a still scene, stale=${stale}`, t => {
  const x = setup({ width: 786, initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].unrecorded = []; x.s.machines[0].agents.forEach(a => a.status = 'idle');
  if (stale) x.s.hosts.alpha = { stale: true, staleSinceMs: NOW };
  x.render(); click(x, '[data-action="orbit"]');
  const focus = id => { const row = x.q(`[data-node="${id}"]`); row.focus(); fire(row, 'focusin'); };
  focus('one'); for (let i = 0; i < 10; i++) x.tick(20);
  x.draws.length = 0; focus('two');
  for (let i = 0; i < 10; i++) x.tick(20);
  assert.ok(x.draws.some(d => d.op === 'fillText' && d.args[0] === 'lane-002'), 'new focus name appears without more input');
  assert.equal(x.queue.size, 0, 'settled idle labels stop requesting frames');
  const count = x.draws.filter(d => d.op === 'clearRect').length;
  // LG5's reserved planet name may require one additional label relocation.
  assert.ok(count <= 9, `settling is bounded: ${count} draws`);
});

test('LG4 Orbit after a manual drag preserves its zoom and angle', t => {
  const x = setup(); t.after(() => x.handle.destroy());
  click(x, '[data-action="orbit"]');
  const e = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 90, clientY: 90 };
  fire(x.q('canvas'), 'pointerdown', e);
  fire(x.q('canvas'), 'pointermove', { ...e, clientX: 130 });
  fire(x.q('canvas'), 'pointercancel', e);
  click(x, '[data-action="in"]'); const before = readout(x);
  click(x, '[data-action="orbit"]');
  for (let i = 0; i < 60; i++) { x.tick(20); assert.equal(readout(x), before); }
});

for (const input of ['key', 'control', 'fly']) test(`LH2e labels settle after one ${input} on an idle scene`, t => {
  const x = setup({ width: 1440, initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].unrecorded = [];
  x.s.machines[0].agents = Array.from({length:12}, (_,i) => ({id:`idle-${i}`, name:`lane-${i}`, kind:'build', status:'idle', provenance:'reported'}));
  x.render(); click(x, '[data-action="orbit"]');
  click(x, '[data-machine]'); for (let i=0; i<80; i++) x.tick(20);
  if (input === 'key') fire(x.q('.hv-scene'), 'keydown', {key:'ArrowRight'});
  if (input === 'control') click(x, '[data-action="up"]');
  if (input === 'fly') { fire(x.q('.hv-scene'), 'keydown', {key:'0'}); for(let i=0;i<80;i++) x.tick(20); click(x,'[data-machine]'); }
  let latest = [];
  const capture = () => x.draws.slice(x.draws.findLastIndex(d => d.op === 'clearRect')).filter(d => d.op === 'fillText' && /^lane-/.test(d.args[0])).map(d => d.args);
  latest = capture();
  for(let i=0;i<80;i++) { x.draws.length=0; x.tick(20); if(x.draws.some(d=>d.op==='clearRect')) latest=capture(); }
  assert.equal(x.queue.size,0, 'idle flight/input and label settling finish');
  assert.ok(latest.length > 0);
  // Extra store renders must not be needed to complete label placement.
  for(let i=0;i<4;i++) { x.draws.length=0; x.render(); for(let j=0;j<5;j++) x.tick(20); }
  assert.deepEqual(capture(),latest, 'labels had already reached their final rectangles');
});

for (const [view,width] of [['graph',382], ['ops',704], ['ops',1440]]) {
  test(`LH2e mouse node double-click reaches the cloud before an overlay in ${view} ${width}`, t => {
    const x=setup({view,width,reduced:true}); t.after(()=>x.handle.destroy());
    const scene=layoutHolo(x.s,NOW), viewport={width,height:width<520?width:width*10/16};
    const p=project(scene.byId.one.position,overviewCam(x),viewport);
    tapAt(x,p,'mouse');
    x.tick(100);
    // Route through the overlay if the first click exposed it, just as a
    // browser would. The synthetic DOM itself cannot perform hit testing.
    if (!x.q('.hv-pop').hidden) {
      fire(x.q('.hv-backdrop'),'pointerdown',{pointerType:'mouse'});
      fire(x.q('.hv-backdrop'),'click',{detail:2});
    } else tapAt(x,p,'mouse');
    assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'),'true');
    assert.equal(x.q('.hv-pop').hidden,true); x.tick(400);
    assert.equal(x.q('.hv-pop').hidden,true); assert.equal(x.picked.length,0);
  });
  test(`LH2e mouse single-click waits but Enter and list open immediately in ${view} ${width}`,t=>{
    const x=setup({view,width,reduced:true}); t.after(()=>x.handle.destroy());
    const p=project(layoutHolo(x.s,NOW).byId.one.position,overviewCam(x),{width,height:width<520?width:width*10/16});
    const opened=()=>!x.q('.hv-pop').hidden || x.picked.length>0;
    tapAt(x,p,'mouse'); assert.equal(opened(),false); x.tick(329); assert.equal(opened(),false);
    x.tick(2); assert.equal(opened(),true);
    if(!x.q('.hv-pop').hidden) click(x,'[data-close]'); x.picked.length=0;
    fire(x.q('.hv-scene'),'keydown',{key:'Enter'}); assert.equal(opened(),true);
    if(!x.q('.hv-pop').hidden) click(x,'[data-close]'); x.picked.length=0;
    click(x,'[data-node="two"]'); assert.equal(opened(),true);
  });
}

test('LH2e reduced-motion paints do not consume future animation frame budgets',t=>{
  const x=setup({reduced:true}); t.after(()=>x.handle.destroy());
  for(let i=0;i<40;i++) x.render();
  x.rm=false; x.render(); x.draws.length=0;
  for(let i=0;i<60;i++) x.tick(1000/60);
  assert.equal(x.draws.filter(d=>d.op==='clearRect').length,60);
});

// LH2f drives the mounted view so guard removal changes observable camera/plates.
const radiusOf = x => Number(readout(x).match(/R (\d+)/)[1]);
function idleClouds(x, count) {
  x.s.machines = Array.from({ length: count }, (_, i) => ({ id: `cloud-${i}`, name: `Cloud-${i}`, color: '#00e5ff',
    unrecorded: [], agents: ['plan', 'build', 'review', 'merge', 'human'].map((kind, j) =>
      ({ id: `n${i}-${j}`, name: `lane-${i}-${j}`, kind, status: 'idle' })) }));
}
const settle = x => { for (let i = 0; i < 70; i++) x.tick(20); };
const lastPlates = x => x.draws.slice(x.draws.findLastIndex(d => d.op === 'clearRect'))
  .filter(d => d.op === 'fillText' && /^Cloud-/.test(d.args[0])).map(d => d.args);

test('LH2f Reset flight eases from a focused cloud without per-draw refit', t => {
  const x = setup({ initialRender: false }); t.after(() => x.handle.destroy());
  idleClouds(x, 5); x.render(); click(x, '[data-machine="cloud-0"]'); settle(x);
  assert.equal(radiusOf(x), 430);
  click(x, '[data-action="reset"]');
  const samples = [radiusOf(x)];
  for (const dt of [100, 350, 450]) { x.tick(dt); samples.push(radiusOf(x)); }
  const [start, early, middle, end] = samples;
  assert.equal(start, 430); assert.ok(end > start + 100);
  assert.ok(early > start && early < start + (end - start) * .1, JSON.stringify(samples));
  assert.ok(middle > early && middle < end, JSON.stringify(samples));
});

test('LG4 focused Orbit keeps the machine camera instead of fitting overview', t => {
  const x = setup({ initialRender: false }); t.after(() => x.handle.destroy());
  idleClouds(x, 5); x.render(); click(x, '[data-machine="cloud-0"]'); settle(x);
  click(x, '[data-action="orbit"]');
  for (let i = 0; i < 60; i++) { x.tick(20); assert.equal(radiusOf(x), 430); }
  assert.equal(x.q('[data-machine="cloud-0"]').getAttribute('aria-pressed'), 'true');
});

test('HP1 still overview settles without machine plates', t => {
  const x = setup({ initialRender: false }); t.after(() => x.handle.destroy());
  idleClouds(x, 12); x.render(); click(x, '[data-action="orbit"]'); settle(x);
  fire(x.q('.hv-scene'), 'keydown', { key: 'ArrowRight' }); settle(x);
  assert.equal(x.queue.size, 0);
  const settled = lastPlates(x); assert.equal(settled.length, 12, 'LG5 planet names settle with the frozen geometry');
  // Force four more real draws; settled rectangles must already be final.
  for (let i = 0; i < 4; i++) { x.draws.length = 0; x.render(); x.tick(20); }
  assert.deepEqual(lastPlates(x), settled);
});

test('LG4 Orbit after four zooms never starts a Reset flight', t => {
  const x = setup({ initialRender: false }); t.after(() => x.handle.destroy());
  idleClouds(x, 2); x.render(); x.tick(20);
  click(x, '[data-action="orbit"]');
  const fitted = radiusOf(x);
  for (let i = 0; i < 4; i++) click(x, '[data-action="in"]');
  x.tick(20); const before = readout(x); assert.ok(radiusOf(x) < fitted * .5);
  click(x, '[data-action="orbit"]');
  for (let i = 0; i < 60; i++) { x.tick(20); assert.equal(readout(x), before); }
  assert.equal(x.q('[data-action="orbit"]').getAttribute('aria-pressed'), 'true');
});

test('LH2f zero-area still stage stops pending focus settling and resumes on resize', t => {
  const x = setup({ width: 786, initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].unrecorded = []; x.s.machines[0].agents.forEach(a => a.status = 'idle');
  x.render(); click(x, '[data-action="orbit"]'); settle(x);
  const row = x.q('[data-node="two"]'); row.focus(); fire(row, 'focusin'); x.tick(20);
  const stage = x.q('.hv-scene'); stage.clientWidth = 0; stage.clientHeight = 0; x.handle.resize();
  assert.equal(x.queue.size, 0, 'no queued frame when there is no drawable area');
  for (let i = 0; i < 30; i++) x.tick(20);
  assert.equal(x.queue.size, 0);
  stage.clientWidth = 786; stage.clientHeight = 786 * 10 / 16;
  x.draws.length = 0; x.handle.resize(); settle(x);
  assert.ok(x.draws.some(d => d.op === 'fillText' && d.args[0] === 'lane-002'));
  assert.equal(x.queue.size, 0);
});

for (const [view, width] of [['graph', 382], ['ops', 704], ['ops', 1440]]) {
  for (const ending of ['click', 'drag']) test(`LH2f second mouse press holds open through 400ms then ${ending}, ${view} ${width}`, t => {
    const x = setup({ view, width, reduced: true }); t.after(() => x.handle.destroy());
    const p = project(layoutHolo(x.s, NOW).byId.one.position, overviewCam(x),
      { width, height: x.q('.hv-scene').clientHeight });
    const e = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: p.x, clientY: p.y }, cv = x.q('canvas');
    tapAt(x, p, 'mouse'); x.tick(300); fire(cv, 'pointerdown', e); x.tick(100);
    assert.equal(x.q('.hv-pop').hidden, true); assert.equal(x.picked.length, 0, 'timer cannot open during second press');
    if (ending === 'drag') fire(cv, 'pointermove', { ...e, clientX: p.x + 12 });
    fire(cv, 'pointerup', ending === 'drag' ? { ...e, clientX: p.x + 12 } : e); x.tick(500);
    assert.equal(x.q('.hv-pop').hidden, true); assert.equal(x.picked.length, 0);
    assert.equal(x.timers.size, 0);
    assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'), String(ending === 'click'));
  });
  for (const cancel of ['Escape', 'right', 'middle']) test(`LH2f pending mouse open cancels on ${cancel}, ${view} ${width}`, t => {
    const x = setup({ view, width, reduced: true }); t.after(() => x.handle.destroy());
    const p = project(layoutHolo(x.s, NOW).byId.one.position, overviewCam(x), { width, height: x.q('.hv-scene').clientHeight });
    tapAt(x, p, 'mouse'); x.tick(100);
    if (cancel === 'Escape') fire(x.q('.hv-scene'), 'keydown', { key: 'Escape' });
    else {
      const e = { pointerId: 2, pointerType: 'mouse', button: cancel === 'right' ? 2 : 1, clientX: p.x, clientY: p.y };
      fire(x.q('canvas'), 'pointerdown', e); fire(x.q('canvas'), 'pointerup', e);
    }
    x.tick(500); assert.equal(x.q('.hv-pop').hidden, true); assert.equal(x.picked.length, 0); assert.equal(x.timers.size, 0);
    assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'), 'false', 'cancellation cannot fly in');
  });
}

test('HP1 phone overview reserves HUD space without machine plates throughout a full turn', t => {
  const x = setup({ initialRender: false }); t.after(() => x.handle.destroy());
  idleClouds(x, 2); x.q('.hv-scene').clientHeight = 562; x.render();
  const visible = new Map([['Cloud-0', 0], ['Cloud-1', 0]]);
  const frames = Math.ceil(2 * Math.PI / (.000035 * 1000 / 60));
  for (let i = 0; i < frames; i++) {
    x.draws.length = 0; x.tick(1000 / 60);
    assert.ok(x.draws.some(d => d.op === 'clearRect'));
    for (const name of new Set(lastPlates(x).map(args => args[0]))) visible.set(name, visible.get(name) + 1);
    for (const disc of x.draws.filter(d => d.op === 'arc')) {
      const [px, py, r] = disc.args;
      assert.ok(px - r >= 0 && px + r <= 382 && py - r >= 74 && py + r <= 562, 'occupied discs clear the reserved HUD top margin');
    }
  }
  for (const count of visible.values()) assert.equal(count, frames, 'LG5 keeps each planet name visible');
});

// Removing animating()'s area check must fail each case independently.
for (const cause of ['deferred draw', 'busy agent', 'Auto rotate']) test(`LH2g zero-area suspends ${cause} and sized resize resumes drawing`, t => {
  const x = setup({ width: 786, initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].unrecorded = [];
  x.s.machines[0].agents.forEach(a => a.status = cause === 'busy agent' ? 'busy' : 'idle');
  x.render();
  if (cause !== 'Auto rotate') click(x, '[data-action="orbit"]');
  settle(x);
  if (cause === 'deferred draw') {
    assert.equal(x.queue.size, 0, 'idle scene has settled');
    x.render(); x.render();
    assert.equal(x.queue.size, 1, 'data updates leave a deferred draw before resize');
  }
  const stage = x.q('.hv-scene'); stage.clientWidth = 0; stage.clientHeight = 0; x.handle.resize();
  assert.equal(x.queue.size, 0, 'zero-area resize cancels the frame queue');
  x.draws.length = 0;
  for (let i = 0; i < 200; i++) x.tick(20);
  assert.equal(x.queue.size, 0, 'no frame loop after four seconds');
  assert.equal(x.draws.length, 0, 'no zero-area drawing');
  stage.clientWidth = 786; stage.clientHeight = 491.25;
  x.handle.resize();
  assert.ok(x.draws.some(d => d.op === 'clearRect'), 'resize restores drawing');
  x.draws.length = 0; settle(x);
  if (cause === 'deferred draw') assert.equal(x.queue.size, 0, 'idle scene settles again');
  else {
    assert.equal(x.queue.size, 1, 'motion resumes at a drawable size');
    assert.ok(x.draws.some(d => d.op === 'clearRect'), 'resumed frames draw');
  }
});

const elevationOf = x => readout(x).match(/φ ([+−]\d+)/)[1];
for (const reset of ['reset', 'all', '0']) for (const delay of [100, 300, 600])
  test(`LG4 Orbit during ${reset} at ${delay}ms preserves the existing flight`, t => {
    const make = () => {
      const x = setup({ initialRender: false }); t.after(() => x.handle.destroy());
      idleClouds(x, 3); x.render(); x.tick(20);
      for (let i = 0; i < 6; i++) fire(x.q('.hv-scene'), 'keydown', { key: 'ArrowDown' });
      if (reset === '0') fire(x.q('.hv-scene'), 'keydown', { key: '0' });
      else click(x, `[data-action="${reset}"]`);
      for (let ms = 0; ms < delay; ms += 20) x.tick(20);
      return x;
    };
    const x = make(), control = make();
    click(x, '[data-action="orbit"]');
    // The pre-existing ease keeps both its target and its original clock.
    for (let ms = delay; ms < 880; ms += 20) {
      x.tick(20); control.tick(20);
      assert.equal(elevationOf(x), elevationOf(control), 'Reset elevation trajectory is preserved');
      assert.equal(radiusOf(x), radiusOf(control), 'Auto never restarts the radial ease');
    }
    settle(x);
    assert.equal(elevationOf(x), '+25');
    assert.equal(x.q('[data-action="orbit"]').getAttribute('aria-pressed'), 'false');
    const before = readout(x); x.tick(600); assert.equal(readout(x), before, 'camera stays still after the flight');
  });

test('LG4 Orbit off then on resumes geometry with the camera still', t => {
  const x = setup({ initialRender: false }); t.after(() => x.handle.destroy());
  idleClouds(x, 3); x.render(); settle(x);
  click(x, '[data-action="orbit"]'); settle(x);
  const before = readout(x);
  click(x, '[data-action="orbit"]');
  for (let i = 0; i < 20; i++) x.tick(20);
  assert.equal(readout(x), before, 'resuming orbits never turns the camera');
});

for (const [view, width] of [['graph', 382], ['ops', 704], ['ops', 1440]])
  for (const pointerType of ['mouse', 'touch', 'pen']) test(`LH2g Escape cancels held second ${pointerType} release in ${view} ${width}`, t => {
    const x = setup({ view, width, reduced: true }); t.after(() => x.handle.destroy());
    const p = project(layoutHolo(x.s, NOW).byId.one.position, overviewCam(x), { width, height: x.q('.hv-scene').clientHeight });
    const e = { pointerId: 1, pointerType, button: 0, clientX: p.x, clientY: p.y }, cv = x.q('canvas');
    tapAt(x, p, pointerType); x.tick(200); fire(cv, 'pointerdown', e); x.tick(50);
    fire(x.q('.hv-scene'), 'keydown', { key: 'Escape' }); x.tick(50);
    fire(cv, 'pointerup', e); x.tick(500);
    assert.equal(x.q('.hv-pop').hidden, true); assert.equal(x.picked.length, 0);
    assert.equal(x.timers.size, 0, 'release cannot create another pending open');
    assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'), 'false', 'release cannot fly in');
    tapAt(x, p, pointerType); x.tick(340);
    if (view === 'ops' && width > 1180) assert.equal(x.picked.length, 1, 'later fresh tap still opens inspector');
    else assert.equal(x.q('.hv-pop').hidden, false, 'later fresh tap still opens card');
  });

for (const pointerType of ['mouse','touch','pen']) for (const delay of [60,250])
  test(`LH3 third ${pointerType} tap at ${delay}ms preserves double-tap fly-in`, t => {
    const x = setup(); t.after(() => x.handle.destroy()); settle(x);
    const p = project(layoutHolo(x.s, NOW).byId.one.position, overviewCam(x), {width:382,height:382});
    tapAt(x,p,pointerType); x.tick(100); tapAt(x,p,pointerType); x.tick(delay); tapAt(x,p,pointerType);
    settle(x);
    assert.equal(radiusOf(x),430); assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'),'true');
    assert.equal(x.q('.hv-pop').hidden,true); assert.equal(x.picked.length,0);
  });

test('LG4 Orbit leaves an orphaned machine flight smooth', t => {
  const x = setup({width:786,initialRender:false}); t.after(() => x.handle.destroy());
  idleClouds(x,3); x.render(); settle(x); click(x,'[data-machine="cloud-1"]');
  for (let i=0;i<10;i++) x.tick(20);
  x.s.machines = x.s.machines.filter(m => m.id !== 'cloud-1'); x.render();
  click(x,'[data-action="orbit"]');
  let prior = radiusOf(x);
  for (let i=0;i<80;i++) { x.tick(20); const r=radiusOf(x); assert.ok(Math.abs(r-prior)<25, `${prior} -> ${r}`); prior=r; }
});

for (const which of ['width','height']) test(`LH3 zero ${which} stops busy Auto frames independently`, t => {
  const x=setup(); t.after(() => x.handle.destroy()); settle(x);
  x.q('.hv-scene')[which === 'width' ? 'clientWidth' : 'clientHeight']=0; x.handle.resize();
  for(let i=0;i<200;i++) x.tick(20);
  assert.equal(x.queue.size,0);
  x.q('.hv-scene').clientWidth=382; x.q('.hv-scene').clientHeight=382; x.draws.length=0; x.handle.resize();
  assert.ok(x.draws.some(d=>d.op==='clearRect'));
});

for (const pointerType of ['mouse','touch','pen']) for (const press of [1,2])
  for (const cancel of ['Escape','0','ArrowRight','wheel','chord']) test(`LH3 ${cancel} cancels held press ${press} ${pointerType}`, t => {
    const x=setup({reduced:true}); t.after(() => x.handle.destroy());
    const p=project(layoutHolo(x.s,NOW).byId.one.position,overviewCam(x),{width:382,height:382});
    const e={pointerId:1,pointerType,button:0,buttons:1,clientX:p.x,clientY:p.y}, cv=x.q('canvas');
    if(press===2){tapAt(x,p,pointerType); x.tick(100);}
    fire(cv,'pointerdown',e); x.tick(30);
    if(cancel==='wheel') fire(x.q('.hv-scene'),'wheel',{deltaY:1});
    else if(cancel==='chord'){fire(cv,'pointermove',{...e,button:2,buttons:3}); fire(cv,'contextmenu');}
    else fire(x.q('.hv-scene'),'keydown',{key:cancel});
    fire(cv,'pointerup',e); x.tick(500);
    assert.equal(x.q('.hv-pop').hidden,true); assert.equal(x.picked.length,0); assert.equal(x.timers.size,0);
    assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'),'false');
  });


for (const [view,width] of [['graph',382],['graph',704],['graph',786],['graph',1440],['ops',382],['ops',704],['ops',786],['ops',1440]])
  test(`LH3 mounted Holo dock lifecycle and cards in ${view} ${width}`, t => {
    const x=setup({view,width,docked:true}); t.after(()=>x.handle.destroy());
    const mode=m=>{x.ctx.ui.mode=m; x.render();};
    const setState=s=>{x.ctx.ui.state=s; x.render();};
    assert.equal(x.el.dataset.mode,'holo'); assert.equal(x.q('[data-v="holo"]').hidden,false);
    assert.ok(x.q('.hv-scene')); assert.equal(x.queue.size,1,'Holo animates while expanded');
    if(view==='ops') {
      setState('collapsed'); assert.equal(x.queue.size,0,'collapse stops immediately');
      for(let i=0;i<20;i++)x.tick(); assert.equal(x.queue.size,0);
      setState('expanded'); x.tick(); assert.equal(x.queue.size,1,'expansion resumes');
    } else {setState('collapsed'); assert.equal(x.el.dataset.state,'expanded','focused page never collapses');}
    setState('max'); assert.equal(x.el.dataset.state,'max');
    if(view==='graph') assert.equal(x.doc.documentElement.classList.contains('card-open'),true);
    for(const key of ['ArrowRight','Home','End','ArrowLeft']) {
      const e=fire(x.q('.dk-sw'),'keydown',{key}); assert.equal(e.defaultPrevented,true); x.render();
      const want=key==='ArrowRight'||key==='End'?'ring':'holo'; assert.equal(x.el.dataset.mode,want);
    }
    mode('ring'); assert.equal(x.queue.size,0,'switching stops Holo immediately');
    mode('holo'); x.tick(); assert.equal(x.queue.size,1);
    const row=x.q('[data-node="one"]'); fire(row,'click',{detail:0});
    if(view==='ops'&&width>1180) assert.deepEqual(x.picked[0],{type:'agent',machine:'alpha',name:'lane-001',kbd:true});
    else {
      assert.equal(x.q('.hv-pop').hidden,false); assert.equal(x.doc.documentElement.classList.contains('card-open'),true);
      fire(x.doc,'keydown',{key:'Escape'}); assert.equal(x.q('.hv-pop').hidden,true);
      assert.equal(x.doc.activeElement,row);
      if(view==='graph') assert.equal(x.doc.documentElement.classList.contains('card-open'),true,'expanded graph retains its lock');
    }
    setState('expanded'); assert.equal(x.doc.documentElement.classList.contains('card-open'),false);
    x.doc.hidden=true; fire(x.doc,'visibilitychange'); assert.equal(x.queue.size,0);
    x.doc.hidden=false; fire(x.doc,'visibilitychange'); x.tick(); assert.equal(x.queue.size,1);
    x.handle.destroy(); assert.equal(x.queue.size,0);
  });


test('LH3 a drag on the third press still takes camera control', t => {
  const x=setup(); t.after(()=>x.handle.destroy()); settle(x);
  const p=project(layoutHolo(x.s,NOW).byId.one.position,overviewCam(x),{width:382,height:382});
  tapAt(x,p,'mouse'); x.tick(100); tapAt(x,p,'mouse'); x.tick(60);
  const e={pointerId:1,pointerType:'mouse',button:0,buttons:1,clientX:p.x,clientY:p.y};
  const cv=x.q('canvas'); fire(cv,'pointerdown',e);
  const before=readout(x); fire(cv,'pointermove',{...e,clientX:p.x+2});
  assert.equal(readout(x),before,'small movement stays absorbed');
  fire(cv,'pointermove',{...e,clientX:p.x+30});
  fire(cv,'pointerup',{...e,clientX:p.x+30}); settle(x);
  assert.notEqual(radiusOf(x),430,'deliberate drag interrupted the flight');
  assert.equal(x.q('.hv-pop').hidden,true);
});

for (const order of ['pipeline first', 'Holo first'])
  test(`LH3b Escape closes only the narrow ops Holo card with ${order}`, t => {
    const x = setup({ view: 'ops', width: 704, docked: true, reduced: true });
    const region = x.doc.createElement('section'); x.doc.body.append(region);
    const pipeline = mountPipeline(region, x.ctx);
    t.after(() => { x.handle.destroy(); pipeline.destroy(); });
    if (order === 'pipeline first') x.remount();
    x.ctx.setUi({ role: 'build' }); x.render(); pipeline.render(x.s);
    assert.equal(region.querySelector('[data-role-focus="build"]').getAttribute('aria-pressed'), 'true');
    const row = x.q('[data-node="one"]'); fire(row, 'click', { detail: 0 });
    assert.equal(x.q('.hv-pop').hidden, false);
    fire(x.doc.activeElement, 'keydown', { key: 'Escape' });
    assert.equal(x.q('.hv-pop').hidden, true, 'first Escape closes the Holo card');
    assert.equal(x.ctx.ui.role, 'build', 'first Escape preserves the role');
    assert.equal(x.doc.activeElement, row, 'card returns focus to its opener');
    fire(row, 'keydown', { key: 'Escape' });
    assert.equal(x.ctx.ui.role, null, 'second Escape reaches the pipeline');
    assert.equal(x.doc.activeElement, region.querySelector('[data-role-focus="build"]'));
  });

for (const path of ['render', 'resize', 'observer', 'mark timer'])
  test(`LH3d inactive Holo skips geometry and measurements through ${path}`, t => {
    const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
    seenEvent(x.s); x.render();
    let reads = 0, rects = 0;
    const agent = x.s.machines[0].agents[0];
    Object.defineProperty(agent.procs[0], 'cpu', { get() { reads++; return 4; } });
    const stage = x.q('.hv-scene'), rect = stage.getBoundingClientRect.bind(stage);
    stage.getBoundingClientRect = () => { rects++; return rect(); };
    x.shown = false; x.draws.length = 0;
    if (path === 'render') x.render();
    else if (path === 'resize') x.handle.resize();
    else if (path === 'observer') x.observers[0].fn();
    else x.tick(5100);
    assert.equal(reads, 0, 'inactive evidence folding must not size scene nodes');
    assert.equal(rects, 0, 'inactive Holo must not measure its canvas');
    assert.equal(x.draws.length, 0);
    assert.equal(x.queue.size, 0);
    x.shown = true; x.render();
    assert.ok(reads > 0 && rects > 0, 'resuming lays out the latest state');
    assert.ok(x.draws.some(d => d.op === 'clearRect'));
  });

// Use real reducer eviction rather than trimming a fabricated Holo log. A
// hidden render must retain this evidence before its only log entry disappears.
for (const hiddenBy of ['ring', 'collapsed', 'page', 'offscreen'])
  test(`LH3d real dock retains observed age through hidden ${hiddenBy} log rollover`, t => {
    const x = setup({ view: 'ops', width: 704, docked: true, reduced: true });
    const control = setup({ view: 'ops', width: 704, docked: true, reduced: true });
    t.after(() => { x.handle.destroy(); control.handle.destroy(); });
    for (const target of [x, control]) {
      seenEvent(target.s); target.s.log = []; target.s.pulses = []; target.s.lastId = 0;
    }
    const hide = yes => {
      if (hiddenBy === 'ring') x.ctx.setUi({ mode: yes ? 'ring' : 'holo' });
      else if (hiddenBy === 'collapsed') x.ctx.setUi({ state: yes ? 'collapsed' : 'expanded' });
      else if (hiddenBy === 'page') { x.doc.hidden = yes; fire(x.doc, 'visibilitychange'); }
      else x.observers[1].fn([{ isIntersecting: !yes }]);
      x.render();
    };
    hide(true);
    const before = x.q('.hv-agent-keys').innerHTML;
    const send = (id, kind, data) => {
      const env = { host_id: 'source-1', kind, data, provenance: 'observed',
        ts: (NOW - 8000) / 1000, ts_ingest: NOW / 1000 };
      for (const target of [x, control]) {
        target.s = reduce(target.s, { type: 'event', id, env, now: NOW }); target.render();
      }
    };
    send(1, 'session.update', { harness: 'claude', pid: 42 });
    for (let id = 2; id <= 401; id++) send(id, 'proc.start', {});
    assert.equal(x.s.log.length, 400);
    assert.equal(x.s.log.some(e => e.id === 1), false, 'real store evicts the observation');
    if (hiddenBy !== 'offscreen') assert.equal(x.q('.hv-agent-keys').innerHTML, before, 'hidden evidence changes no Holo DOM');
    else assert.match(x.q('[data-node="one"]').textContent, /CPU · observed activity/, 'off-screen canvas keeps the visible roster live');
    x.tick(6000); control.tick(6000); control.render(); hide(false);
    assert.match(x.q('[data-node="one"]').textContent, / · observed activity/);
    assert.doesNotMatch(x.q('[data-node="two"]').textContent, /CPU · observed activity/);
    assert.equal(x.queue.size, 0, 'reduced motion stays still after resumption');
    const discs = target => target.draws.slice(target.draws.findLastIndex(d => d.op === 'clearRect'))
      .filter(d => d.op === 'arc').map(d => d.args);
    assert.deepEqual(discs(x), discs(control), 'resumed measured-age geometry matches continuously visible Holo');
  });

for (const hiddenBy of ['page', 'offscreen'])
  test(`LH3d reduced-motion highlight timer expires without rearming ${hiddenBy}`, t => {
    const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
    seenEvent(x.s); x.render(); assert.equal(x.timers.size, 1);
    if (hiddenBy === 'page') { x.doc.hidden = true; fire(x.doc, 'visibilitychange'); }
    else x.observers[1].fn([{ isIntersecting: false }]);
    x.draws.length = 0;
    x.tick(5001);
    for (let i = 0; i < 6; i++) { x.tick(2); assert.equal(x.timers.size, 0); }
    assert.equal(x.draws.length, 0);
    if (hiddenBy === 'page') { x.doc.hidden = false; fire(x.doc, 'visibilitychange'); }
    else x.observers[1].fn([{ isIntersecting: true }]);
    assert.equal(x.timers.size, 0, 'resuming prunes expired marks');
    assert.equal(x.draws.some(d => d.stroke === '#e8ecff'), false, 'no expired highlight returns');
  });

for (const path of ['resize', 'observer'])
  test(`LH3d inactive ${path} writes no DOM and defers reduced-motion caption until resume`, t => {
    const x = setup(); t.after(() => x.handle.destroy());
    const output = x.q('.hv-camera');
    let writes = 0;
    const text = Object.getOwnPropertyDescriptor(Element.prototype, 'textContent');
    Object.defineProperty(output, 'textContent', { get() { return text.get.call(this); },
      set(value) { writes++; text.set.call(this, value); } });
    const caption = x.q('.hv-caption').textContent;
    x.shown = false; x.render(); x.rm = true;
    if (path === 'resize') x.handle.resize(); else x.observers[0].fn();
    assert.equal(writes, 0, 'even unconditional camera output writes are forbidden while inactive');
    assert.equal(x.q('.hv-caption').textContent, caption);
    x.shown = true; x.render();
    assert.ok(writes > 0);
    assert.match(x.q('.hv-caption').textContent, /static highlight/);
  });

for (const docked of [false, true])
  test(`LH3d destroy unregisters window capture and Escape reaches later listeners, docked ${docked}`, () => {
    const x = setup({ view: 'ops', width: 704, docked, reduced: true });
    const bound = new Set(x.win.captureHandlers.keydown);
    assert.ok(bound.size > 0, 'Holo bound a window capture listener');
    const calls = [];
    x.win.addEventListener('keydown', () => calls.push('later'), true);
    x.handle.destroy();
    assert.ok([...bound].every(fn => !x.win.captureHandlers.keydown.has(fn)), 'no Holo closure survives destroy');
    fire(x.doc.body, 'keydown', { key: 'Escape' });
    assert.deepEqual(calls, ['later']);
  });

test('LH3d keyboard mode switch cancels the deferred tap before Holo returns', t => {
  const x = setup({ view: 'ops', width: 704, docked: true, reduced: true }); t.after(() => x.handle.destroy());
  const p = project(layoutHolo(x.s, NOW).byId.one.position, overviewCam(x), { width: 704, height: 440 });
  tapAt(x, p); assert.equal(x.timers.size, 1);
  fire(x.q('.dk-sw'), 'keydown', { key: 'End' }); x.render(); x.tick(100);
  fire(x.q('.dk-sw'), 'keydown', { key: 'Home' }); x.render(); x.tick(240);
  assert.equal(x.q('.hv-pop').hidden, true, 'the old tap cannot open a card after a keyboard switch');
  assert.equal(x.timers.size, 0);
});

for (const resetBy of ['store identity', 'event id rewind'])
  for (const observeAgain of [false, true])
    test(`LH3d hidden ${resetBy} drops old evidence and keeps new evidence ${observeAgain}`, t => {
      const x = setup({ view: 'ops', width: 704, docked: true, reduced: true });
      t.after(() => x.handle.destroy());
      x.s.storeId = 'epoch-a'; seenEvent(x.s, 10); x.render();
      x.ctx.setUi({ mode: 'ring' }); x.render();
      x.s.log = []; x.s.pulses = [];
      if (resetBy === 'store identity') x.s.storeId = 'epoch-b'; else x.s.lastId = 0;
      x.render();
      if (observeAgain) { seenEvent(x.s, 1, 42, NOW - 3000); x.render(); x.s.log = []; x.s.pulses = []; }
      x.remount(); x.ctx.setUi({ mode: 'holo' }); x.render();
      assert.equal(/CPU · observed activity/.test(x.q('[data-node="one"]').textContent), observeAgain);
      assert.equal(x.queue.size, 0);
    });

test('LH3d initially inactive dock retains evidence without an earlier scene', t => {
  const x = setup({ view: 'ops', width: 704, docked: true, reduced: true, initialRender: false });
  t.after(() => x.handle.destroy());
  x.ctx.setUi({ mode: 'ring' }); seenEvent(x.s); x.render();
  x.s.log = []; x.s.pulses = []; x.remount();
  x.ctx.setUi({ mode: 'holo' }); x.render();
  assert.match(x.q('[data-node="one"]').textContent, /CPU · observed activity/);
});

test('LH3d an absent hidden render input is harmless and does not erase retained evidence', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  seenEvent(x.s); x.render(); x.shown = false;
  const state = x.s; x.s = null;
  assert.doesNotThrow(() => x.render());
  state.log = []; state.pulses = []; x.s = state; x.shown = true; x.render();
  assert.match(x.q('[data-node="one"]').textContent, /CPU · observed activity/);
});

for (const change of ['removed', 'inferred', 'stale boundary'])
  test(`LH3d hidden evidence is invalidated by ${change} before resuming`, t => {
    const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
    seenEvent(x.s); x.render(); x.shown = false;
    const agent = x.s.machines[0].agents[0];
    x.s.log = []; x.s.pulses = [];
    if (change === 'removed') x.s.machines[0].agents.shift();
    else if (change === 'inferred') agent.provenance = 'inferred';
    else Object.assign(x.s.hosts.alpha, { stale: true, staleSinceMs: NOW - 1 });
    x.render();
    if (change === 'removed') x.s.machines[0].agents.unshift(agent);
    else if (change === 'inferred') agent.provenance = 'reported';
    else x.s.hosts.alpha.stale = false;
    x.shown = true; x.render();
    assert.match(x.q('[data-node="one"]').textContent, /no observed activity/);
  });

test('LH3d a throwing Holo renderer cannot prevent the real Ring from rendering', async t => {
  // Inject only the failing renderer boundary; keep the dock and Ring real.
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './holo-view.js' && context.parentURL.endsWith('dock.js?lh3d-isolation'))
        return { url: 'synthetic:lh3d-throwing-holo', shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url === 'synthetic:lh3d-throwing-holo') return { format: 'module', shortCircuit: true, source:
        "export function mount() { return { render() { throw Error('synthetic renderer failure'); }, resize() {}, destroy() {} }; }" };
      return next(url, context);
    },
  });
  let dock;
  try { dock = await import('../../skill/assets/ops/js/dock.js?lh3d-isolation'); }
  finally { hooks.deregister(); }
  const x = setup({ view: 'ops', width: 704, docked: true, reduced: true, initialRender: false, dockMount: dock.mount });
  t.after(() => x.handle.destroy());
  x.ctx.setUi({ mode: 'ring' });
  assert.doesNotThrow(() => x.render());
  assert.match(x.q('[data-v="ring"]').textContent, /lane-001/);
});

for (const hiddenBy of ['ring', 'collapsed'])
  test(`LH3b hidden dock Holo stays dormant behind ${hiddenBy} and resumes latest data`, t => {
    const x = setup({ view: 'ops', width: 704, docked: true }); t.after(() => x.handle.destroy());
    x.ctx.setUi(hiddenBy === 'ring' ? { mode: 'ring' } : { state: 'collapsed' }); x.render();
    const stage = x.q('.hv-scene'), rect = stage.getBoundingClientRect.bind(stage);
    let rects = 0; stage.getBoundingClientRect = () => { rects++; return rect(); };
    const before = x.q('.hv-agent-keys').innerHTML;
    for (let i = 0; i < 5; i++) {
      x.s.machines[0].agents[0].name = 'lane-new-' + i;
      x.render(); x.tick();
    }
    assert.equal(rects, 0, 'hidden Holo never measures');
    assert.equal(x.q('.hv-agent-keys').innerHTML, before, 'hidden Holo never rebuilds its list');
    assert.equal(x.queue.size, 0, 'no hidden Holo frame remains');
    x.ctx.setUi({ mode: 'holo', state: 'expanded' }); x.render(); x.tick();
    assert.ok(rects > 0);
    assert.match(x.q('.hv-agent-keys').textContent, /lane-new-4/);
    assert.equal(x.queue.size, 1, 'visible busy Holo resumes');
  });

for (const [view, width] of [['ops', 704], ['ops', 1440], ['graph', 382]])
  test(`LH3b dock visibility and accessible mode labels follow each switch in ${view} ${width}`, t => {
    const x = setup({ view, width, docked: true, reduced: true }); t.after(() => x.handle.destroy());
    for (const [mode, label, subtitle, grip] of [
      ['holo', 'Holo Space', 'free-floating machine clouds · stage ↕ · observed idle time ↔ · size = CPU · glow = status', 'Holo'],
      ['ring', 'signal ring', 'every agent on a ring of machine arcs · hand-off, subagent and message traces', 'Ring'],
      ['holo', 'Holo Space', 'free-floating machine clouds · stage ↕ · observed idle time ↔ · size = CPU · glow = status', 'Holo'],
    ]) {
      x.ctx.setUi({ mode }); x.render();
      assert.equal(x.q('[data-v="holo"]').hidden, mode !== 'holo');
      assert.equal(x.q('[data-v="ring"]').hidden, mode !== 'ring');
      assert.equal(x.el.getAttribute('aria-label'), `Mission graph, ${label}, expanded`);
      assert.equal(x.q('.dk-sub').textContent, subtitle);
      assert.match(x.q('.dk-grip').getAttribute('aria-valuetext'), new RegExp(`^${grip} panel \\d+ pixels high$`));
    }
  });

for (const [key, start, want] of [
  ['ArrowUp', 'holo', 'ring'], ['ArrowUp', 'ring', 'holo'],
  ['ArrowDown', 'holo', 'ring'], ['ArrowDown', 'ring', 'holo'],
  ['ArrowLeft', 'holo', 'ring'], ['ArrowRight', 'ring', 'holo'],
  ['Home', 'ring', 'holo'], ['End', 'holo', 'ring'],
]) test(`LH3b dock ${key} switches ${start} to ${want}`, t => {
  const x = setup({ docked: true, reduced: true }); t.after(() => x.handle.destroy());
  x.ctx.setUi({ mode: start }); x.render();
  const radio = x.q(`[role="radio"][data-mode="${start}"]`); radio.focus();
  const event = fire(radio, 'keydown', { key }); x.render();
  assert.equal(event.defaultPrevented, true);
  assert.equal(x.ctx.ui.mode, want);
  assert.equal(x.q(`[role="radio"][data-mode="${want}"]`).getAttribute('aria-checked'), 'true');
  assert.equal(x.doc.activeElement, x.q(`[role="radio"][data-mode="${want}"]`));
});

test('LH3b mounted legend follows Holo and Ring with a Holo fallback', t => {
  const { el } = dom(), ctx = { ui: { mode: 'ring', legend: true } };
  const handle = mountLegend(el, ctx); t.after(() => handle.destroy());
  for (const [mode, want] of [['ring', 'ring'], ['holo', 'holo'], ['unknown', 'holo'], ['ring', 'ring']]) {
    ctx.ui.mode = mode; handle.render(null, new Set(['ui']));
    assert.deepEqual(el.querySelectorAll('[data-lg]').filter(g => !g.hidden).map(g => g.dataset.lg), [want]);
    assert.match(el.querySelector(`[data-lg="${want}"]`).textContent, want === 'holo' ? /Holo Space/ : /Ring view/);
  }
});

for (const pointerType of ['mouse', 'touch', 'pen']) {
  for (const [delay, absorbed] of [[329, true], [330, false]])
    test(`LH3b absorption expires at 330ms: ${pointerType} at ${delay}`, t => {
      const x = setup({ reduced: true }); t.after(() => x.handle.destroy()); x.rm = false; click(x, '[data-action="orbit"]');
      const p = project(layoutHolo(x.s, NOW).byId.one.position, overviewCam(x), { width: 382, height: 382 });
      tapAt(x, p, pointerType); x.tick(100); tapAt(x, p, pointerType);
      x.tick(delay); tapAt(x, p, pointerType); settle(x);
      if (absorbed) assert.equal(radiusOf(x), 430, 'the third tap remains part of the double tap');
      else assert.notEqual(radiusOf(x), 430, 'a fresh tap takes control before the flight ends');
    });

  for (const [distance, absorbed] of [[33, true], [34, false]])
    test(`LH3b absorption ends at 34px: ${pointerType} at ${distance}`, t => {
      const x = setup({ reduced: true }); t.after(() => x.handle.destroy()); x.rm = false; click(x, '[data-action="orbit"]');
      const projected = project(layoutHolo(x.s, NOW).byId.one.position, overviewCam(x), { width: 382, height: 382 });
      const p = { x: Math.round(projected.x), y: Math.round(projected.y) };
      tapAt(x, p, pointerType); x.tick(100); tapAt(x, p, pointerType); x.tick(60);
      tapAt(x, { x: p.x + distance, y: p.y }, pointerType); settle(x);
      if (absorbed) assert.equal(radiusOf(x), 430);
      else assert.notEqual(radiusOf(x), 430, 'a tap elsewhere takes camera control');
    });

  test(`LH3b fresh ${pointerType} tap after fly-in opens the nearby agent`, t => {
    const x = setup({ reduced: true }); t.after(() => x.handle.destroy()); x.rm = false; click(x, '[data-action="orbit"]');
    const scene = layoutHolo(x.s, NOW), cam = camera({ ...overviewCam(x), pan: scene.byMachine.alpha.centre, elevation: .44, radius: 430 });
    const p = project(scene.byId.two.position, cam, { width: 382, height: 382 });
    tapAt(x, p, pointerType); x.tick(100); tapAt(x, p, pointerType); settle(x);
    assert.equal(radiusOf(x), 430);
    tapAt(x, p, pointerType); x.tick(340);
    assert.equal(x.q('.hv-pop').hidden, false);
    assert.match(x.q('.hv-pop').textContent, /lane-002/);
  });

  test(`LH3b fresh ${pointerType} tap on another node during fly-in opens that agent`, t => {
    const x = setup({ reduced: true }); t.after(() => x.handle.destroy()); x.rm = false; click(x, '[data-action="orbit"]');
    // Keep the two gesture targets beyond the absorption radius in the new orbital fit.
    x.s.machines[0].agents[0].kind = 'plan'; x.s.machines[0].agents[1].kind = 'human'; x.render();
    const scene = layoutHolo(x.s, NOW), cam = overviewCam(x), view = { width: 382, height: 382 };
    const p = project(scene.byId.one.position, cam, view), other = project(scene.byId.two.position, cam, view);
    assert.ok(Math.hypot(other.x - p.x, other.y - p.y) > 34);
    tapAt(x, p, pointerType); x.tick(100); tapAt(x, p, pointerType); x.tick(60);
    tapAt(x, other, pointerType); x.tick(340);
    assert.equal(x.q('.hv-pop').hidden, false);
    assert.match(x.q('.hv-pop').textContent, /lane-002/);
  });

  for (const cancel of ['Escape', 'order'])
    test(`LH3b ${cancel} clears absorbed ${pointerType} taps`, t => {
      const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
      const scene = layoutHolo(x.s, NOW), cam = camera({ ...overviewCam(x), pan: scene.byMachine.alpha.centre, elevation: .44, radius: 430 });
      const p = project(scene.byId.two.position, cam, { width: 382, height: 382 });
      tapAt(x, p, pointerType); x.tick(100); tapAt(x, p, pointerType); x.tick(60);
      if (cancel === 'Escape') fire(x.q('.hv-scene'), 'keydown', { key: 'Escape' });
      else click(x, '[data-action="order"]');
      tapAt(x, p, pointerType); x.tick(340);
      assert.equal(x.q('.hv-pop').hidden, false, 'cancelled absorption permits the next fresh tap');
      assert.match(x.q('.hv-pop').textContent, /lane-002/);
    });
}

for (const pointerType of ['mouse', 'pen']) for (const press of [1, 2])
  for (const cancel of ['chord move', 'contextmenu'])
    test(`LH3b ${cancel} alone cancels held ${pointerType} press ${press}`, t => {
      const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
      const p = project(layoutHolo(x.s, NOW).byId.one.position, overviewCam(x), { width: 382, height: 382 });
      const cv = x.q('canvas'), e = { pointerId: 1, pointerType, button: 0, buttons: 1, clientX: p.x, clientY: p.y };
      if (press === 2) { tapAt(x, p, pointerType); x.tick(100); }
      fire(cv, 'pointerdown', { ...e, ctrlKey: cancel === 'contextmenu' });
      if (cancel === 'chord move') {
        fire(cv, 'pointermove', { ...e, button: 2, buttons: 3 });
        fire(cv, 'pointermove', { ...e, button: 0, buttons: 2 });
      } else fire(cv, 'contextmenu');
      fire(cv, 'pointerup', { ...e, button: cancel === 'chord move' ? 2 : 0, buttons: 0 }); x.tick(500);
      assert.equal(x.q('.hv-pop').hidden, true, 'no card opens');
      assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'), 'false', 'no fly-in starts');
      assert.equal(x.timers.size, 0, 'no pending open remains');
    });

// LH3e: intersection describes the canvas only; the flow content remains live.
for (const [view, width] of [['graph', 382], ['ops', 704]])
  test(`LH3e off-screen ${view} keeps roster and machines current without canvas work`, t => {
    const x = setup({ view, width, docked: true }); t.after(() => x.handle.destroy());
    x.observers[1].fn([{ isIntersecting: false }]);
    x.draws.length = 0;
    let measures = 0;
    x.q('.hv-scene').getBoundingClientRect = () => { measures++; throw Error('off-screen measurement'); };
    x.s.machines[0].agents[0].status = 'off';
    x.s.machines[0].agents[0].procs = [{ label: 'lane-001', cpu: 23 }];
    x.s.machines[0].agents.splice(1, 1, { id: 'three', name: 'lane-003', kind: 'build', status: 'wait' });
    x.s.machines.push({ id: 'bravo', name: 'Bravo', agents: [] });
    x.s.hosts.alpha = { stale: true, staleSinceMs: NOW };
    x.render();
    assert.match(x.q('[data-node="one"]').textContent, /not running/);
    assert.match(x.q('[data-node="one"]').textContent, /23.0% CPU/);
    assert.match(x.q('[data-node="one"]').textContent, /stale since/);
    assert.equal(x.q('[data-node="two"]'), null, 'removed agent is no longer actionable');
    assert.match(x.q('[data-node="three"]').textContent, /wait/);
    assert.match(x.q('[data-machine="bravo"]').textContent, /Bravo/);
    x.tick(1000); x.handle.resize(); x.observers[0].fn();
    assert.equal(measures, 0); assert.equal(x.draws.length, 0); assert.equal(x.queue.size, 0);
  });

for (const [view, width] of [['graph', 382], ['ops', 704]])
  test(`LH3e off-screen ${view} refreshes an open card and closes it when its agent leaves`, t => {
    const x = setup({ view, width, docked: true }); t.after(() => x.handle.destroy());
    x.observers[1].fn([{ isIntersecting: false }]);
    click(x, '[data-node="one"]'); assert.equal(x.q('.hv-pop').hidden, false);
    const before = x.q('.hv-details').innerHTML;
    x.s.machines[0].agents[0].status = 'off'; x.render();
    assert.notEqual(x.q('.hv-details').innerHTML, before, 'card receives the new store state');
    assert.equal(x.q('.hv-details .st').textContent, 'off');
    x.s.machines[0].agents.shift(); x.render();
    if (view === 'graph') { x.tick(60000); x.tick(1000); }
    assert.equal(x.q('.hv-pop').hidden, true);
    assert.equal(x.q('[data-node="one"]'), null);
    assert.equal(x.queue.size, 0);
  });

const lastDiscs = x => x.draws.slice(x.draws.findLastIndex(d => d.op === 'clearRect'))
  .filter(d => d.op === 'arc').map(d => d.args.slice(0, 3));

test('LH3e reset latch clears so subsequent unknown-boundary stale geometry stays frozen', t => {
  const x = setup({ view: 'ops', width: 704, docked: true, reduced: true }); t.after(() => x.handle.destroy());
  x.s.storeId = 'epoch-a'; seenEvent(x.s, 5); x.render();
  x.s.storeId = 'epoch-b'; x.s.log = []; x.s.pulses = []; seenEvent(x.s, 1); x.render();
  click(x, '[data-machine="alpha"]');
  x.tick(30000); x.render(); x.tick(30000); x.render();
  x.s.hosts.alpha.stale = true; x.s.hosts.alpha.staleSinceMs = null; x.s.liveAt = NOW + 60000;
  x.render(); const before = lastDiscs(x); assert.ok(before.length > 0);
  x.tick(180000); x.s.liveAt = NOW + 240000; x.render();
  assert.deepEqual(lastDiscs(x), before, 'a completed reset cannot disable all future stale freezes');
});

for (const resetBy of ['identity', 'rewind'])
  test(`LH3e hidden ${resetBy} reset latch survives a fold before unknown-clock stale resume`, t => {
    const x = setup({ view: 'ops', width: 704, docked: true, reduced: true }); t.after(() => x.handle.destroy());
    x.s.storeId = 'epoch-a'; seenEvent(x.s, 5); x.render();
    click(x, '[data-machine="alpha"]'); const old = lastDiscs(x);
    x.ctx.setUi({ mode: 'ring' }); x.render();
    if (resetBy === 'identity') x.s.storeId = 'epoch-b'; else x.s.lastId = 0;
    x.s.log = []; x.s.pulses = []; x.render();
    // Same observation time in the new epoch; no usable stale clock. The old
    // epoch's measured distance must not mask the new unknown-age placement.
    seenEvent(x.s, 1); x.s.hosts.alpha.stale = true; x.s.hosts.alpha.staleSinceMs = null;
    x.s.liveAt = null; x.render(); x.s.log = []; x.s.pulses = []; x.render();
    x.ctx.setUi({ mode: 'holo' }); x.render();
    assert.match(x.q('[data-node="one"]').textContent, /CPU · observed activity/);
    assert.notDeepEqual(lastDiscs(x), old, 'new epoch cannot reuse the old freeze');
  });

for (const direction of ['new observation', 'aging'])
  test(`LH3e hidden fold freezes the ${direction} age on a later unknown-boundary stale host`, t => {
    const x = setup({ view: 'ops', width: 704, docked: true, reduced: true });
    const control = setup({ view: 'ops', width: 704, docked: true, reduced: true });
    t.after(() => { x.handle.destroy(); control.handle.destroy(); });
    for (const y of [x, control]) {
      seenEvent(y.s, 1, 42, direction === 'new observation' ? NOW - 540000 : NOW); y.render();
      click(y, '[data-machine="alpha"]');
    }
    x.ctx.setUi({ mode: 'ring' }); x.render();
    for (const y of [x, control]) {
      y.tick(300000);
      if (direction === 'new observation') seenEvent(y.s, 2, 42, NOW + 300000);
      y.render(); y.s.log = []; y.s.pulses = [];
      y.s.hosts.alpha.stale = true; y.s.hosts.alpha.staleSinceMs = null;
      y.s.liveAt = NOW + 310000; y.tick(10000); y.render();
      y.s.liveAt = NOW + 550000; y.tick(240000); y.render();
    }
    x.ctx.setUi({ mode: 'holo' }); x.render();
    assert.deepEqual(lastDiscs(x), lastDiscs(control), 'frozen age matches the continuously visible path');
  });

test('LH3e hidden render eagerly cancels the reduced-motion highlight timer', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  seenEvent(x.s); x.render(); assert.equal(x.timers.size, 1);
  x.shown = false; x.render();
  assert.equal(x.timers.size, 0, 'no timer waits out its deadline after a hidden render');
});

for (const hideBy of ['page', 'stage'])
  test(`LH3e ${hideBy} observer cancels deferred taps before a quick return`, t => {
    const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
    const p = project(layoutHolo(x.s, NOW).byId.one.position, overviewCam(x), { width: 382, height: 382 });
    tapAt(x, p); assert.equal(x.timers.size, 1);
    const hide = yes => {
      if (hideBy === 'page') { x.doc.hidden = yes; fire(x.doc, 'visibilitychange'); }
      else x.observers[1].fn([{ isIntersecting: !yes }]);
    };
    hide(true); assert.equal(x.timers.size, 0, 'observer alone cancels the pending open');
    hide(false); x.tick(340);
    assert.equal(x.q('.hv-pop').hidden, true);
  });

for (const [view, width] of [['graph', 382], ['ops', 704]])
  test(`LH3f off-screen ${view} machine actions refresh the displayed roster`, t => {
    const x = setup({ view, width, docked: true }); t.after(() => x.handle.destroy());
    x.s.machines.push({ id: 'bravo', name: 'Bravo', agents: [{ id: 'three', name: 'lane-003', status: 'busy' }] });
    x.render(); x.observers[1].fn([{ isIntersecting: false }]); x.draws.length = 0;
    x.q('.hv-scene').getBoundingClientRect = () => { throw Error('off-screen measurement'); };
    click(x, '[data-machine="alpha"]');
    assert.equal(x.q('[data-machine="alpha"]').getAttribute('aria-pressed'), 'true');
    assert.equal(x.q('.hv-agent-keys').getAttribute('aria-label'), 'Agents on Alpha');
    assert.equal(x.q('[data-node="three"]'), null, 'machine action filters the roster without a store render');
    click(x, '[data-action="all"]');
    assert.equal(x.q('[data-action="all"]').getAttribute('aria-pressed'), 'true');
    assert.ok(x.q('[data-node="three"]'), 'All machines restores the other roster');
    click(x, '[data-action="order"]');
    assert.equal(x.q('[data-action="order"]').getAttribute('aria-pressed'), 'true');
    assert.match(x.q('.hv-caption').textContent, /Observed event order/);
    assert.equal(x.draws.length, 0); assert.equal(x.queue.size, 0);
  });

test('LH3f newer evidence folded on an already stale host replaces its frozen clock', t => {
  const x = setup({ reduced: true, docked: true, view: 'ops', width: 704 });
  const control = setup({ reduced: true, docked: true, view: 'ops', width: 704 });
  t.after(() => { x.handle.destroy(); control.handle.destroy(); });
  for (const y of [x, control]) {
    seenEvent(y.s, 1, 42, NOW - 600000);
    Object.assign(y.s.hosts.alpha, { stale: true, staleSinceMs: null }); y.s.liveAt = NOW;
    y.render(); click(y, '[data-machine="alpha"]');
  }
  const oldDiscs = lastDiscs(x);
  x.ctx.setUi({ mode: 'ring' }); x.render();
  for (const y of [x, control]) {
    y.tick(400000); seenEvent(y.s, 2, 42, NOW + 100000);
    Object.assign(y.s.hosts.alpha, { stale: true, staleSinceMs: null }); y.s.liveAt = NOW + 400000;
    y.render(); y.s.log = []; y.s.pulses = []; y.render();
  }
  x.ctx.setUi({ mode: 'holo' }); x.render();
  assert.notDeepEqual(lastDiscs(control), oldDiscs, 'new observation is five minutes old rather than ten');
  assert.deepEqual(lastDiscs(x), lastDiscs(control), 'hidden fold must not make the newer observation read as just now');
});

for (const [view, width] of [['graph', 382], ['ops', 704]])
  test(`LH3f page return refreshes off-screen ${view} roster and card immediately`, t => {
    // Standalone view: a page-level or dock render must not mask this listener.
    const x = setup({ view, width }); t.after(() => x.handle.destroy());
    click(x, '[data-node="one"]');
    x.observers[1].fn([{ isIntersecting: false }]);
    x.doc.hidden = true; fire(x.doc, 'visibilitychange');
    const before = x.q('.hv-agent-keys').innerHTML, cardBefore = x.q('.hv-details').innerHTML;
    x.s.machines[0].agents[0].status = 'off';
    x.s.machines[0].agents.splice(1, 1, { id: 'three', name: 'lane-003', status: 'waiting' });
    x.s.machines.push({ id: 'bravo', name: 'Bravo', agents: [] });
    x.render();
    assert.equal(x.q('.hv-agent-keys').innerHTML, before, 'hidden page folds without DOM work');
    assert.equal(x.q('.hv-details').innerHTML, cardBefore);
    x.draws.length = 0;
    x.q('.hv-scene').getBoundingClientRect = () => { throw Error('off-screen measurement'); };
    x.doc.hidden = false; fire(x.doc, 'visibilitychange');
    assert.match(x.q('[data-node="one"]').textContent, /not running/);
    assert.equal(x.q('[data-node="two"]'), null);
    assert.match(x.q('[data-node="three"]').textContent, /waiting/);
    assert.ok(x.q('[data-machine="bravo"]'));
    assert.equal(x.q('.hv-details .st').textContent, 'off');
    assert.equal(x.draws.length, 0); assert.equal(x.queue.size, 0);
  });

for (const hideBy of ['page', 'stage'])
  test(`LH3f ${hideBy} observer cancels the highlight timer immediately`, t => {
    const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
    seenEvent(x.s); x.render(); assert.equal(x.timers.size, 1, 'highlight expiry is pending');
    if (hideBy === 'page') { x.doc.hidden = true; fire(x.doc, 'visibilitychange'); }
    else x.observers[1].fn([{ isIntersecting: false }]);
    assert.equal(x.timers.size, 0, 'observer removes the timer before its deadline');
    assert.equal(x.queue.size, 0);
  });

function p2State(x) {
  let s = { ...x.s, log: [], pulses: [], hostMap: { 'source-1': 'alpha' }, hookAgents: {}, edges: [], awaiting: [], tasks: [] };
  const events = [
    { kind: 'subagent.start', data: { agent_id: 'child-1' } },
    { kind: 'message.send', data: { recipient: 'child-1' } },
  ];
  for (const [i, e] of events.entries()) s = reduce(s, { type: 'event', id: i + 1, kind: e.kind, now: NOW,
    env: { ...e, host_id: 'source-1', ts: NOW / 1000, ts_ingest: NOW / 1000, provenance: 'observed',
      data: { harness: 'claude', session_id: 'session-1', hook_pid: 42, ...e.data } } });
  return s;
}

test('P2 Links appears only with edges, toggles actual trails and updates pressed state', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  assert.equal(!!x.q('[data-links]'), false);
  x.s = p2State(x); x.render();
  assert.ok(x.q('[data-links]'));
  assert.equal(x.q('[data-links]').getAttribute('aria-pressed'), 'true');
  assert.match(x.q('.hv-caption').textContent, /delegate.*message/i);
  assert.ok(x.draws.some(d => d.op === 'lineTo' && d.width === 2.2 && d.stroke === '#00e5ff'), 'delegate trail drawn');
  assert.ok(x.draws.some(d => d.op === 'lineTo' && d.width === 1.2 && d.stroke === '#ffb454'), 'message trail drawn');
  x.draws.length = 0; click(x, '[data-links]');
  assert.equal(x.q('[data-links]').getAttribute('aria-pressed'), 'false');
  assert.equal(x.draws.some(d => d.op === 'lineTo' && [1.2, 2.2].includes(d.width)), false);
  x.draws.length = 0; click(x, '[data-links]');
  assert.equal(x.q('[data-links]').getAttribute('aria-pressed'), 'true');
  assert.ok(x.draws.some(d => d.op === 'lineTo' && d.width === 2.2));
  x.s = { ...x.s, edges: [] }; x.render();
  assert.equal(!!x.q('[data-links]'), false);
});

test('P2 hidden Holo folds hook evidence; offscreen Holo updates hook roster and Links without drawing', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  x.shown = false; x.s = p2State(x); x.draws.length = 0; x.render();
  assert.equal(x.draws.length, 0);
  assert.equal(!!x.q('[data-links]'), false);
  x.shown = true; x.observers.at(-1).fn([{ isIntersecting: false }]);
  x.render();
  assert.equal(x.draws.length, 0);
  assert.ok(x.q('[data-links]'));
  assert.match(x.q('.hv-agent-keys').textContent, /child-1/);
});

test('P2 Ring draws delegate and message chords and refreshes link notes when edges arrive or leave', t => {
  const x = setup({ reduced: true, docked: true }); t.after(() => x.handle.destroy());
  x.ctx.ui.mode = 'ring'; const ringHost = x.q('.dk-view[data-v="ring"]'); ringHost.clientWidth = 704; ringHost.clientHeight = 440; x.s = p2State(x); x.draws.length = 0; x.render();
  assert.match(x.q('.dk-sub').textContent, /observed links/i);
  assert.doesNotMatch(x.q('.dk-ft').textContent, /until P2/);
  assert.ok(x.draws.some(d => d.op === 'lineTo' && d.width === 2.2 && d.stroke === '#00e5ff'));
  assert.ok(x.draws.some(d => d.op === 'lineTo' && d.width === 1.2 && d.stroke === '#ffb454'));
  x.s = { ...x.s, edges: [] }; x.render();
  assert.match(x.q('.dk-ft').textContent, /hand-off, subagent and message traces/);
});

test('P2 mounted inspector uses the page clock for elapsed approval waits', async t => {
  const { mount } = await import('../../skill/assets/ops/js/inspector.js');
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  x.s = p2State(x);
  x.s = reduce(x.s, { type: 'event', id: 3, kind: 'approval.wait', now: NOW,
    env: { kind: 'approval.wait', host_id: 'source-1', ts: NOW / 1000, ts_ingest: NOW / 1000,
      provenance: 'observed', data: { harness: 'claude', session_id: 'session-1', hook_pid: 42 } } });
  x.now = NOW + 60000;
  const host = x.doc.createElement('aside'); x.doc.body.append(host);
  const inspector = mount(host, { ...x.ctx, selected: () => ({ type: 'agent', machine: 'alpha', name: 'claude hook #1' }) });
  t.after(() => inspector.destroy());
  inspector.render(x.s);
  assert.match(host.textContent, /Waiting for approval.*1 m 00 s/);
});

for (const reduced of [false, true]) test(`P2c Event order keeps its warning with hook links, reduced=${reduced}`, t => {
  const x = setup({ reduced }); t.after(() => x.handle.destroy());
  x.s = p2State(x); x.render();
  click(x, '[data-action="order"]');
  assert.equal(x.q('[data-action="order"]').getAttribute('aria-pressed'), 'true');
  assert.match(x.q('.hv-caption').textContent, /event order, not a message between agents/);
  click(x, '[data-links]');
  assert.match(x.q('.hv-caption').textContent, /event order, not a message between agents/);
  click(x, '[data-action="order"]');
  assert.doesNotMatch(x.q('.hv-caption').textContent, /event order, not a message between agents/);
});

for (const view of ['ops', 'graph']) test(`P2c ${view} dock description keeps complete shortcuts through link changes`, t => {
  const x = setup({ view, docked: true, initialRender: false, reduced: true }); t.after(() => x.handle.destroy());
  const before = x.q('#dkDesc').textContent;
  x.render();
  assert.equal(x.q('#dkDesc').textContent, before);
  for (const linked of [true, false]) {
    x.s = p2State(x); if (!linked) x.s = { ...x.s, edges: [] }; x.render();
    const text = x.q('#dkDesc').textContent;
    assert.match(text, /H Holo \(T alias\), R ring/);
    assert.match(text, /F maximise, L shows or hides the legends, Escape back\./);
    if (view === 'ops') assert.match(text, /G collapse/); else assert.doesNotMatch(text, /G collapse/);
    if (linked) assert.match(text, /Observed delegate links/); else assert.match(text, /hand-off, subagent and message traces/);
  }
});

test('P2c mounted dock legend and dispatch follow mapped edges on arrival and removal', async t => {
  const { mount: mountPanels } = await import('../../skill/assets/ops/js/panels.js');
  const x = setup({ docked: true, reduced: true }); t.after(() => x.handle.destroy());
  const legendEl = x.doc.createElement('div'), panelEl = x.doc.createElement('div');
  x.doc.body.append(legendEl, panelEl);
  const legend = mountLegend(legendEl, x.ctx), panels = mountPanels(panelEl, x.ctx);
  t.after(() => { legend.destroy(); panels.destroy(); });
  const mapped = p2State(x);
  for (const s of [mapped, { ...mapped, hostMap: {} }, mapped, { ...mapped, edges: [] }]) {
    x.s = s; x.render();
    const dirty = new Set(['log']); legend.render(s, dirty); panels.render(s, dirty);
    const drawn = layoutHolo(s, NOW).edges.length > 0;
    assert.equal(/observed links/.test(x.q('.dk-sub').textContent), drawn);
    assert.equal(/Observed delegate and message links/.test(x.q('.dk-sum').textContent), drawn);
    assert.equal(/observed delegate links/.test(legendEl.textContent), drawn);
    assert.equal(/Observed links cover/.test(panelEl.textContent), drawn);
    assert.doesNotMatch(x.q('.dk-ft').textContent, /until P2/);
    assert.equal(/P1 records no hand-off/.test(panelEl.textContent), !drawn);
    assert.match(x.q('.dk-cts').title, /^hand-offs in flight: \d+$/);
  }
});

test('P2c no-link Holo and Ring notes disclose older state outside the history window', t => {
  const x = setup({ docked: true, reduced: true }); t.after(() => x.handle.destroy());
  assert.match(x.q('.hv-caption').textContent, /older.*outside.*history window/i);
  x.ctx.ui.mode = 'ring'; x.render();
  assert.match(x.q('[data-link-note]').textContent, /older.*outside.*history window/i);
});

test('P2c moving Holo handoff starts at the sender and Links off suppresses its comet', t => {
  const x = setup({ initialRender: false }); t.after(() => x.handle.destroy());
  x.s = p2State(x); x.render();
  const scene = layoutHolo(x.s, NOW), cam = holo.fitOverview(scene, camera(), { width: 382, height: 382 });
  const msg = scene.comets.find(c => c.type === 'message'); assert.ok(msg);
  const sender = project(scene.byId[msg.fromNode].position, cam, { width: 382, height: 382 });
  const moves = x.draws.filter(d => d.op === 'moveTo' && d.width === 1.5);
  assert.equal(moves.length, 28);
  assert.ok(Math.abs(moves[14].args[0] - sender.x) < 1e-7 && Math.abs(moves[14].args[1] - sender.y) < 1e-7, 'message trail starts on the sender node');
  x.draws.length = 0; click(x, '[data-links]'); x.tick();
  assert.equal(x.q('[data-links]').getAttribute('aria-pressed'), 'false');
  assert.equal(x.draws.filter(d => d.op === 'lineTo' && d.width === 1.5).length, 14, 'only the non-message core comet remains');
  x.draws.length = 0; click(x, '[data-links]'); x.tick();
  assert.equal(x.draws.filter(d => d.op === 'lineTo' && d.width === 1.5).length, 28);
});

test('P2c Holo dims stale endpoint links to alpha .2', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  x.s = p2State(x); x.s.hosts = { alpha: { stale: true } }; x.draws.length = 0; x.render();
  const lines = x.draws.filter(d => d.op === 'lineTo' && [1.2, 2.2].includes(d.width));
  assert.equal(lines.length, 2); assert.ok(lines.every(d => d.alpha === .2));
});

const ringSetup = t => {
  const x = setup({ reduced: true, docked: true }); t.after(() => x.handle.destroy());
  x.ctx.ui.mode = 'ring';
  const host = x.q('.dk-view[data-v="ring"]'); host.clientWidth = 704; host.clientHeight = 440;
  return x;
};

test('LG1 Graph Ring readout counts drawn approval waits and excludes unmapped ones', t => {
  const x = ringSetup(t); x.s = p2State(x);
  x.s = reduce(x.s, { type: 'event', id: 3, now: NOW, env: { kind: 'approval.wait', host_id: 'unmapped-1', ts: NOW / 1000, provenance: 'observed', data: { harness: 'claude', session_id: 'session-2', hook_pid: 202 } } });
  x.render();
  assert.match(x.q('.rg-core').textContent, /00waiting/);
  x.s = { ...x.s, machines: [{ ...x.s.machines[0], agents: [], unrecorded: [{ name: 'scratch', tool: 'claude', proc: { pids: [42] }, provenance: 'inferred' }] }] };
  x.s = reduce(x.s, { type: 'event', id: 4, now: NOW, env: { kind: 'approval.wait', host_id: 'source-1', ts: NOW / 1000, provenance: 'observed', data: { harness: 'claude', session_id: 'session-1', hook_pid: 42 } } });
  x.render(); assert.match(x.q('.rg-core').textContent, /01waiting/);
});

test('P2c Ring keys link note direction arrows and stale chord alpha follow drawn edges', t => {
  const x = ringSetup(t); x.s = p2State(x); x.draws.length = 0; x.render();
  assert.match(x.q('.rg-side .sgk').textContent, /observed delegate.*message.*chords/);
  assert.doesNotMatch(x.q('.rg-side .sgk').textContent, /until P2/);
  assert.match(x.q('[data-link-note]').textContent, /Observed hand-offs only/);
  assert.doesNotMatch(x.q('[data-link-note]').textContent, /until P2/);
  const lines = x.draws.filter(d => d.op === 'lineTo' && d.width === 2.2 && d.stroke === '#00e5ff');
  assert.ok(lines.length > 2);
  assert.deepEqual(lines.at(-1).args, lines.at(-2).args, 'both arrow wings meet at the recipient');
  assert.deepEqual(lines.at(-1).args, lines.at(-3).args, 'arrow points to the end of the chord');
  x.s = { ...x.s, hosts: { alpha: { stale: true } } }; x.draws.length = 0; x.render();
  const stale = x.draws.filter(d => d.op === 'lineTo' && [1.2, 2.2].includes(d.width));
  assert.ok(stale.length > 0); assert.ok(stale.every(d => d.alpha === .2));
  x.s = { ...x.s, edges: [] }; x.render();
  assert.match(x.q('.rg-side .sgk').textContent, /hand-off, subagent and message traces/);
  assert.match(x.q('[data-link-note]').textContent, /no retained delegate or message links/);
});

test('P2c Ring redraws chords on an edges-only history change and erases them on removal', t => {
  const x = ringSetup(t), linked = { ...p2State(x), pulses: [] };
  x.s = { ...linked, edges: [] }; x.render(); x.draws.length = 0;
  x.s = linked; x.render();
  assert.ok(x.draws.some(d => d.op === 'lineTo' && d.width === 2.2 && d.stroke === '#00e5ff'));
  x.draws.length = 0; x.s = { ...linked, edges: [] }; x.render();
  assert.ok(x.draws.some(d => d.op === 'clearRect'));
  assert.equal(x.draws.some(d => d.op === 'lineTo' && d.width === 2.2 && d.stroke === '#00e5ff'), false);
});

test('P2c mounted ops pipeline passes its render clock to elapsed wait lines', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  x.s = p2State(x);
  x.s = reduce(x.s, { type: 'event', id: 3, now: NOW, env: { kind: 'approval.wait', host_id: 'source-1', ts: NOW / 1000, ts_ingest: NOW / 1000, provenance: 'observed', data: { harness: 'claude', session_id: 'session-1', hook_pid: 42 } } });
  x.now = NOW + 60000;
  const el = x.doc.createElement('div'); x.doc.body.append(el);
  const pipeline = mountPipeline(el, { ...x.ctx, view: 'ops' }); t.after(() => pipeline.destroy());
  pipeline.render(x.s);
  assert.match(el.textContent, /Waiting for approval · 1 m 00 s/);
  assert.doesNotMatch(el.textContent, /Waiting for approval · time unknown/);
});

// Hosts-only updates can change which retained links have drawable endpoints.
test('P2d mounted Ring key link note and dock subtitle follow drawn edges, including unmapped history', t => {
  const x = ringSetup(t), mapped = p2State(x);
  for (const s of [mapped, { ...mapped, hostMap: {} }, mapped, { ...mapped, edges: [] }]) {
    x.s = s; x.render();
    const drawn = layoutHolo(s, NOW).edges.length > 0;
    assert.equal(/observed delegate.*message.*chords/.test(x.q('.rg-side .sgk').textContent), drawn);
    assert.equal(/hand-off, subagent and message traces/.test(x.q('.rg-side .sgk').textContent), !drawn);
    assert.equal(/Observed hand-offs only/.test(x.q('[data-link-note]').textContent), drawn);
    assert.equal(/no retained delegate or message links/.test(x.q('[data-link-note]').textContent), !drawn);
    assert.equal(x.q('.dk-sub').textContent, 'every agent on a ring of machine arcs · ' + (drawn ? 'observed links' : 'hand-off, subagent and message traces'));
  }
});

for (const mode of ['holo', 'ring']) test(`P2d hosts-only legend refresh preserves ${mode} visibility`, t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  x.ctx.ui.mode = mode;
  const host = x.doc.createElement('div'); x.doc.body.append(host);
  const legend = mountLegend(host, x.ctx); t.after(() => legend.destroy());
  const mapped = p2State(x);
  for (const s of [mapped, { ...mapped, hostMap: {} }, mapped]) {
    legend.render(s, new Set(['hosts']));
    assert.equal(/observed delegate links/.test(host.textContent), layoutHolo(s, NOW).edges.length > 0);
    for (const group of host.querySelectorAll('[data-lg]')) assert.equal(group.hidden, group.dataset.lg !== mode);
  }
});

for (const reduced of [false, true]) for (const width of [382, 669, 704, 1440])
  test(`LG5 machine names without count or stale plates at ${width}, reduced=${reduced}`, t => {
    const x = setup({ width, reduced }); t.after(() => x.handle.destroy());
    x.s.machines.push({ id: 'bravo', name: 'Bravo', color: '#ffd21f', agents: [] });
    x.s.hosts.alpha = { stale: true, staleSince: NOW / 1000 };
    for (const focus of [false, true]) {
      if (focus) click(x, '[data-machine="alpha"]');
      x.draws.length = 0; x.render(); x.tick(40);
      const text = x.draws.filter(d => d.op === 'fillText').map(d => d.args[0]);
      assert.equal(text.some(s => /busy · \d+ agents/.test(s) || /^stale since/.test(s)), false);
      assert.match(x.q('.hv-machines').textContent, /Alpha.*Bravo/);
      assert.match(x.q('.hv-camera').textContent, /R /);
      if (focus) {
        const scene = layoutHolo(x.s, NOW), view = { width, height: width < 520 ? width : width * 10 / 16 };
        const points = holo.projectNodes(scene, camera({ radius: 430, elevation: .44, pan: scene.clusters[0].centre }), view);
        // The actual focused labels retain collision handling for HUD/bands;
        // LG5 anchor names reserve their own text bounds; no count plates return.
        assert.ok(points.length > 0);
        assert.ok(text.includes('PLAN'));
      }
    }
  });

for (const [width, height] of [[669,951], [704,786]]) for (const target of ['backdrop', 'padding', 'tab bar', 'safe area'])
  test(`HP1 H-2 outside ${target} closes at ${width}x${height}`, t => {
    const x = setup({ width, reduced: true }); t.after(() => x.handle.destroy());
    x.win.innerHeight = height;
    const row = x.q('[data-node="one"]'); fire(row, 'click');
    const pop = x.q('.hv-pop'), dialog = x.q('.hv-dialog');
    dialog.scrollTop = 600;
    fire(x.q('.hv-details h2'), 'click'); assert.equal(pop.hidden, false, 'card content does not dismiss');
    let under = 0;
    const outside = target === 'backdrop' ? x.q('.hv-backdrop') : target === 'padding' ? pop : x.doc.createElement('nav');
    if (!outside.parentNode) x.doc.body.append(outside);
    outside.addEventListener('click', () => under++);
    fire(outside, 'click', { clientX: 2, clientY: target === 'safe area' ? height - 1 : height - 30 });
    assert.equal(pop.hidden, true, 'all outside targets dismiss');
    assert.equal(under, 0, 'dismissal does not activate the page underneath');
    assert.equal(x.doc.activeElement, row);
    assert.equal(x.doc.documentElement.classList.contains('card-open'), false);
  });

test('HP1 H-2 modal lives above clipping ancestors and removes its viewport layer on destroy', t => {
  const x = setup({ reduced: true });
  const pop = x.q('.hv-pop');
  assert.ok(pop.parentElement === x.doc.body, 'modal is attached to the viewport layer');
  x.handle.destroy(); assert.equal(x.doc.body.contains(pop), false);
});

for (const mode of ['ring', 'holo']) for (const view of ['graph', 'ops']) for (const [width, height] of [[669,951], [704,786]]) for (const chip of [false, true])
  test(`HP1 H-4 ${view} ${mode} ${width}x${height} ${chip ? 'chip' : 'plot'} click preserves max through card close`, t => {
    const x = setup({ view, width, docked: true, reduced: true });
    x.win.innerHeight = height; t.after(() => x.handle.destroy());
    x.ctx.setUi({ mode, state: 'max' }); x.render();
    assert.equal(x.el.dataset.state, 'max');
    if (mode === 'ring') click(x, chip ? '.rg-side [data-go]' : '.rg-n'); else click(x, chip ? '.hv-info [data-go]' : '[data-node="one"]');
    x.render();
    assert.equal(x.ctx.ui.state, 'max', 'process activation is not Restore');
    assert.equal(x.el.dataset.state, 'max');
    if (mode === 'ring') assert.equal(x.picked.at(-1).name, 'lane-001');
    else { assert.equal(x.q('.hv-pop').hidden, false); click(x, '[data-close]'); }
    x.render(); assert.equal(x.el.dataset.state, 'max');
    click(x, '.dk-max'); x.render(); assert.equal(x.el.dataset.state, 'expanded', 'explicit Restore still works');
  });

test('HP1 H-2 close header stays in the scroll viewport with a fixed touch target', () => {
  const css = readFileSync(new URL('../../skill/assets/ops/holo.css', import.meta.url), 'utf8');
  const head = css.match(/\.hv-details \.ih\{([^}]+)\}/)?.[1] || '';
  assert.match(head, /position:sticky/); assert.match(head, /top:0/);
  assert.match(css, /\.hv-details \[data-close\]\{[^}]*min-width:44px[^}]*min-height:44px/);
});

for (const focused of [false, true]) test(`HP1 H-3 shared busy/wait panel filters focus=${focused} and opens the plotted card`, t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents[1].status = 'idle';
  x.s.machines.push({ id: 'bravo', name: 'Bravo', agents: [{ id: 'waiter', name: 'lane-wait', status: 'wait', provenance: 'reported' }] });
  x.render(); if (focused) click(x, '[data-machine="alpha"]');
  assert.ok(!x.q('.hv-agents'), 'verbose roster is removed');
  const panel = x.q('.hv-info'); assert.ok(panel, 'compact activity panel replaces it');
  assert.match(panel.textContent, /Busy.*1 agent.*lane-001.*Waiting/);
  assert.equal(panel.textContent.includes('lane-wait'), !focused);
  assert.doesNotMatch(panel.textContent, /lane-002|scratch/);
  const chip = panel.querySelector('[data-go]'); fire(chip, 'click');
  assert.equal(x.q('.hv-pop').hidden, false); assert.match(x.q('.hv-details').textContent, /lane-001/);
  click(x, '[data-close]');
  // The scene's Tab path still includes idle and inferred agents. Enter on
  // their focused controls opens the same card as the plot.
  const keys = x.q('.hv-scene').querySelectorAll('[data-node]');
  assert.equal(keys.length, focused ? 3 : 4);
  for (const key of keys) {
    key.focus(); fire(key, 'keydown', { key: 'Enter' });
    assert.equal(x.q('.hv-pop').hidden, false);
    assert.match(x.q('.hv-details').textContent, new RegExp(key.querySelector('bdi').textContent));
    click(x, '[data-close]');
  }
});

for (const mode of ['ring', 'holo']) test(`HP1 real page ${mode} card opens and closes over max`, async t => {
  const { doc, saved, flush } = await mountedPage(t);
  const dock = doc.getElementById('dock');
  fire(dock.querySelector('[data-mode="' + mode + '"]'), 'click'); flush();
  fire(dock.querySelector('.dk-max .ic'), 'click'); flush();
  assert.equal(dock.dataset.state, 'max');
  const opener = dock.querySelector(mode === 'ring' ? '.rg-n' : '[data-node]');
  pointerClick(opener); flush();
  assert.equal(dock.dataset.state, 'max');
  assert.equal(doc.documentElement.classList.contains('dk-max'), true);
  const card = mode === 'ring' ? doc.getElementById('insp') : doc.querySelector('.hv-pop');
  assert.equal(card.hidden, false); assert.match(card.textContent, /lane-1/);
  fire(card.querySelector('[data-close]'), 'click'); flush();
  assert.equal(card.hidden, true);
  assert.equal(dock.dataset.state, 'max');
  fire(dock.querySelector('.dk-max .ic'), 'click'); flush();
  assert.equal(dock.dataset.state, 'expanded');
  assert.equal(saved.at(-1).state, 'expanded');
});

test('HP1 shared activity panel keeps Ring and Holo status lists in sync through live changes', t => {
  const x = setup({ docked: true, reduced: true }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents[1].status = 'wait';
  for (const empty of [false, true]) {
    if (empty) x.s.machines[0].agents.forEach(a => a.status = 'idle');
    x.ctx.setUi({ mode: 'holo' }); x.render();
    const text = x.q('.hv-info').textContent;
    x.ctx.setUi({ mode: 'ring' }); x.render();
    const ring = x.q('.rg-side');
    const busy = ring.querySelector('[data-s="busy"]'), wait = ring.querySelector('[data-s="wait"]');
    for (const section of [busy, wait]) assert.ok(text.includes(section.textContent));
    assert.equal(text.includes('lane-002'), !empty);
    if (empty) assert.match(text, /Nobody is busy.*Nobody is waiting/);
  }
});

test('HP1 Holo chip close restores its current control after selection redraw', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  const chip = x.q('.hv-info [data-go]'); assert.ok(chip);
  chip.focus(); fire(chip, 'click');
  assert.equal(x.q('.hv-pop').hidden, false);
  click(x, '[data-close]');
  assert.ok(x.doc.activeElement === x.q('.hv-info [data-go]'), 'focus returns to the current chip');
});

// iOS supplies pointer events on plain elements without a compatibility click.
// Clickable controls can still produce a click; send it even after preventDefault
// so a dismissing release cannot accidentally activate a control underneath.
const touch = { pointerId: 31, pointerType: 'touch', button: 0, clientX: 2, clientY: 750 };
function iosTap(target, point = touch) {
  const events = [fire(target, 'pointerdown', point), fire(target, 'pointerup', point)];
  let clickable = false;
  for (let n = target; n && n !== target.ownerDocument; n = n.parentElement) {
    if (n.matches('button,a,input,select,textarea') || n.handlers.click?.size) clickable = true;
  }
  if (clickable) events.push(fire(target, 'click', { ...point, detail: 1 }));
  return events;
}

test('HP1b iOS tap model emits no click for a plain strip', () => {
  const { doc, el } = dom();
  const clicks = []; doc.addEventListener('click', e => clicks.push(e));
  assert.deepEqual(iosTap(el).map(e => e.type), ['pointerdown', 'pointerup']);
  assert.deepEqual(clicks, []);
});

for (const view of ['graph', 'ops']) for (const mode of ['holo', 'ring'])
  for (const maximised of [false, true]) for (const [width, height] of [[669, 951], [704, 786]])
    test(`HP1b iOS outside taps dismiss ${view} ${mode} max=${maximised} ${width}x${height}`, async t => {
      const { doc, flush } = await mountedPage(t, { view, width, height });
      const dock = doc.getElementById('dock');
      fire(dock.querySelector('[data-mode="' + mode + '"]'), 'click'); flush();
      if (maximised) { fire(dock.querySelector('.dk-max'), 'click'); flush(); }
      const strip = doc.createElement('div'); doc.body.append(strip);
      const tab = doc.createElement('nav'); doc.body.append(tab);
      for (const area of ['strip', 'safe area', 'tab bar', 'padding', 'control']) {
        const opener = dock.querySelector(mode === 'holo' ? '[data-node]' : '.rg-n');
        iosTap(opener); flush();
        const pop = doc.querySelector('.hv-pop'), card = mode === 'holo' ? pop : doc.getElementById('insp');
        assert.equal(card.hidden, false);
        const target = area === 'control' ? dock.querySelector('.dk-max')
          : area === 'padding' && mode === 'holo' ? pop : area === 'tab bar' ? tab : strip;
        let acted = 0;
        const under = () => acted++;
        target.addEventListener('pointerdown', under); target.addEventListener('pointerup', under);
        const point = { ...touch, clientY: height - (area === 'safe area' ? 1 : 30) };
        const events = iosTap(target, point); flush();
        target.removeEventListener('pointerdown', under); target.removeEventListener('pointerup', under);
        assert.equal(card.hidden, true, area + ' pointer-only tap dismisses');
        assert.ok(events.every(e => e.defaultPrevented && e.stopped), area + ' consumes defaults and propagation');
        assert.equal(acted, 0, area + ' does not receive the dismissing pointer events');
        assert.equal(dock.dataset.state, maximised ? 'max' : 'expanded', area + ' preserves dock state');
      }
    });

function inspectorSetup(t, width = 704) {
  const { doc, el } = dom(), win = doc.defaultView;
  win.innerWidth = width;
  const s = state(); let selected = { type: 'agent', machine: 'alpha', name: 'lane-001' }, closes = 0;
  const ctx = { selected: () => selected, openInspector: () => { selected = null; closes++; } };
  const handle = mountInspector(el, ctx); t.after(() => handle.destroy());
  const render = () => handle.render(s);
  const open = () => { selected = { type: 'agent', machine: 'alpha', name: 'lane-001' }; render(); };
  render();
  const outside = doc.createElement('div'); doc.body.append(outside);
  return { doc, win, card: el, outside, handle, render, open, get closes() { return closes; } };
}

for (const kind of ['holo', 'inspector']) for (const gesture of ['drag', 'return drag', 'release movement', 'scroll', 'cancel', 'multi', 'multi primary first', 'inside start', 'inside end'])
  test(`HP1b ${kind} ignores outside ${gesture} and blocks click through`, t => {
    const x = kind === 'holo' ? setup({ width: 704, reduced: true }) : inspectorSetup(t);
    if (kind === 'holo') { t.after(() => x.handle.destroy()); click(x, '[data-node="one"]'); }
    const card = kind === 'holo' ? x.q('.hv-pop') : x.card;
    const content = card.querySelector('h2');
    const outside = kind === 'holo' ? x.doc.createElement('button') : x.outside;
    if (!outside.parentNode) x.doc.body.append(outside);
    let acted = 0; outside.addEventListener('click', () => acted++);
    fire(gesture === 'inside start' ? content : outside, 'pointerdown', touch);
    if (gesture === 'drag' || gesture === 'return drag') fire(outside, 'pointermove', { ...touch, clientY: 800 });
    if (gesture === 'scroll') fire(outside, 'scroll');
    if (gesture === 'multi') {
      fire(outside, 'pointerdown', { ...touch, pointerId: 32 });
      fire(outside, 'pointerup', { ...touch, pointerId: 32 });
    }
    if (gesture === 'multi primary first') fire(outside, 'pointerdown', { ...touch, pointerId: 32 });
    fire(gesture === 'inside end' ? content : outside, gesture === 'cancel' ? 'pointercancel' : 'pointerup', {
      ...touch, clientY: gesture === 'drag' || gesture === 'release movement' ? 800 : touch.clientY,
    });
    fire(outside, 'click', { ...touch, detail: 1 });
    if (gesture === 'multi primary first') {
      fire(outside, 'pointerup', { ...touch, pointerId: 32 });
      fire(outside, 'click', { ...touch, pointerId: 32, detail: 1 });
    }
    x.render();
    assert.equal(card.hidden, false, 'only a stationary outside-to-outside tap dismisses');
    assert.equal(acted, 0, 'a rejected gesture cannot activate the page');
    iosTap(content); x.render(); assert.equal(card.hidden, false, 'content taps remain usable');
    iosTap(outside); x.render(); assert.equal(card.hidden, true, 'a fresh outside tap still dismisses');
    assert.equal(acted, 0);
  });

test('HP1b inspector only dismisses as an overlay, follows resize and becomes inert on destroy', t => {
  const x = inspectorSetup(t, 1440);
  iosTap(x.outside); x.render(); assert.equal(x.closes, 0, 'desktop side panel stays open');
  x.win.innerWidth = 704; fire(x.win, 'resize');
  iosTap(x.outside); x.render(); assert.equal(x.closes, 1); assert.equal(x.card.hidden, true);
  x.open(); x.win.innerWidth = 1440; fire(x.win, 'resize');
  iosTap(x.outside); x.render(); assert.equal(x.closes, 1);
  x.win.innerWidth = 704; fire(x.win, 'resize');
  x.handle.destroy();
  const events = iosTap(x.outside);
  assert.equal(events.some(e => e.defaultPrevented || e.stopped), false);
  assert.equal(x.closes, 1);
});

// Additional coverage of the shared pointer path and the existing modal stack.
for (const pointerType of ['mouse', 'pen']) for (const kind of ['holo', 'inspector'])
  test(`HP1b ${kind} dismisses once for ${pointerType} and preserves the next keyboard click`, t => {
    const x = kind === 'holo' ? setup({ width: 704, reduced: true }) : inspectorSetup(t);
    if (kind === 'holo') { t.after(() => x.handle.destroy()); click(x, '[data-node="one"]'); }
    const outside = x.doc.createElement('button'); x.doc.body.append(outside);
    let acted = 0; outside.addEventListener('click', () => acted++);
    iosTap(outside, { ...touch, pointerType }); x.render();
    const card = kind === 'holo' ? x.q('.hv-pop') : x.card;
    assert.equal(card.hidden, true); assert.equal(acted, 0);
    fire(outside, 'click', { detail: 0 }); assert.equal(acted, 1);
  });

test('HP1b closing the upper Holo card leaves a lower inspector and its scroll lock intact', t => {
  const x = setup({ width: 704, reduced: true }); t.after(() => x.handle.destroy());
  const el = x.doc.createElement('aside'); x.doc.body.append(el);
  let selected = { type: 'agent', machine: 'alpha', name: 'lane-001' };
  const inspector = mountInspector(el, { selected: () => selected, openInspector: () => { selected = null; } });
  t.after(() => inspector.destroy()); inspector.render(x.s);
  fire(x.q('.hv-scene'), 'keydown', { key: 'Enter' });
  assert.equal(x.q('.hv-pop').hidden, false); assert.equal(el.hidden, false);
  iosTap(x.q('.hv-backdrop')); inspector.render(x.s);
  assert.equal(x.q('.hv-pop').hidden, true); assert.equal(el.hidden, false);
  assert.equal(x.doc.documentElement.classList.contains('card-open'), true);
  iosTap(x.q('.hv-scene')); inspector.render(x.s);
  assert.equal(el.hidden, true);
  assert.equal(x.doc.documentElement.classList.contains('card-open'), false);
});

test('HP1b inspector does not steal a tap from an upper pipeline card', t => {
  const x = setup({ view: 'ops', width: 704, reduced: true }); t.after(() => x.handle.destroy());
  const host = x.doc.createElement('div'); x.doc.body.append(host);
  const pipeline = mountPipeline(host, x.ctx); t.after(() => pipeline.destroy()); pipeline.render(x.s);
  fire(host.querySelector('[data-port]'), 'click');
  const pop = host.querySelector('.pl-popover'); assert.equal(pop.hidden, false);
  const el = x.doc.createElement('aside'); x.doc.body.append(el);
  let selected = { type: 'machine', id: 'alpha' };
  const inspector = mountInspector(el, { selected: () => selected, openInspector: () => { selected = null; } });
  t.after(() => inspector.destroy()); inspector.render(x.s);
  iosTap(pop.querySelector('[data-close]')); inspector.render(x.s);
  assert.equal(pop.hidden, true, 'the upper close button gets the tap');
  assert.equal(el.hidden, false, 'the lower inspector stays open');
  assert.equal(x.doc.documentElement.classList.contains('card-open'), true);
  iosTap(x.q('.hv-scene')); inspector.render(x.s);
  assert.equal(el.hidden, true, 'outside dismissal resumes once the upper card closes');
});

// PW1: real mounted openers receive complete pointer and scroll sequences.
async function pwOpener(t, kind) {
  const x = setup({ reduced: true, docked: kind.startsWith('ring'), width: 786 });
  t.after(() => x.handle.destroy());
  let target, opened, extra;
  if (kind.startsWith('ring')) {
    x.ctx.setUi({ mode: 'ring' }); x.render();
    target = x.q(kind === 'ring node' ? '.rg-n' : '.rg-side [data-go]');
    opened = () => x.picked.length > 0;
  } else if (kind.startsWith('pipeline') || kind === 'machines agent') {
    extra = x.doc.createElement('div'); x.doc.body.append(extra);
    const h = mountPipeline(extra, { ...x.ctx, view: kind === 'machines agent' ? 'machines' : 'ops' });
    t.after(() => h.destroy()); h.render(x.s);
    target = extra.querySelector(kind === 'pipeline port' ? '[data-port]' : '.ag');
    opened = () => !extra.querySelector('.pl-popover').hidden;
  } else if (kind === 'run log' || kind === 'machine event' || kind === 'machine details') {
    extra = x.doc.createElement('div'); x.doc.body.append(extra);
    const module = await import(kind === 'run log' ? '../../skill/assets/ops/js/panels.js' : '../../skill/assets/ops/js/machines.js');
    if (kind !== 'run log') { x.win.location = { search: '' }; x.doc.head = x.doc.createElement('head'); x.doc.documentElement.append(x.doc.head); }
    x.s.log = [{ id: 1, host: 'alpha', kind: 'proc.start', ts: 100, text: 'Synthetic event', provenance: 'observed' }];
    x.s.machines[0].metrics = { ok: true };
    const h = module.mount(extra, { ...x.ctx, ui: { machineDetails: kind === 'machine event' ? ['alpha'] : [] } });
    t.after(() => h.destroy()); h.render(x.s);
    target = extra.querySelector(kind === 'machine details' ? '.mc' : '[data-ev]');
    opened = kind === 'machine details' ? () => target.getAttribute('aria-expanded') === 'true' : () => x.picked.length > 0;
  } else {
    target = x.q(kind === 'holo chip' ? '.hv-info [data-go]' : kind === 'holo plot' ? 'canvas' : '[data-node]');
    opened = () => !x.q('.hv-pop').hidden;
  }
  assert.ok(target, kind + ' has a real opener');
  const p = kind === 'holo plot' ? project(layoutHolo(x.s, NOW).byId.one.position, overviewCam(x),
    { width: 786, height: 786 * 10 / 16 }) : { x: 40, y: 40 };
  return { ...x, target, opened, p, scroll: extra || x.el };
}
const pwKinds = ['machines agent', 'pipeline role', 'pipeline port', 'run log', 'machine event', 'machine details',
  'ring node', 'ring chip', 'holo chip', 'holo key', 'holo plot'];
for (const kind of pwKinds) for (const gesture of ['scroll gesture', 'momentum stop', 'real tap'])
  test(`PW1 ${kind}: ${gesture}`, async t => {
    const x = await pwOpener(t, kind), { target, p } = x;
    const e = { pointerId: 81, pointerType: 'touch', isPrimary: true, button: 0, clientX: p.x, clientY: p.y };
    if (gesture === 'momentum stop') { fire(x.scroll, 'scroll'); fire(x.scroll, 'scrollend'); x.tick(100); }
    fire(target, 'pointerdown', e);
    if (gesture === 'scroll gesture') {
      fire(target, 'pointermove', { ...e, clientY: p.y + 25 }); fire(x.scroll, 'scroll');
    }
    fire(target, 'pointerup', e);
    if (kind !== 'holo plot') fire(target, 'click', { detail: 1 });
    x.tick(340);
    assert.equal(x.opened(), gesture === 'real tap', kind + ' only opens for a real tap');
  });

for (const [width, expected] of [[899, true], [900, false], [1180, false], [1440, false]])
  test(`PW1 inspector modality boundary ${width}`, t => {
    const x = inspectorSetup(t, width);
    assert.equal(x.card.getAttribute('aria-modal'), String(expected));
    assert.equal(x.doc.documentElement.classList.contains('card-open'), expected);
  });
test('PW1 measured visible viewport and header drive both cards and clean up on destroy', async t => {
  const module = await import('../../skill/assets/ops/js/inspector.js');
  assert.equal(typeof module.bindCardViewport, 'function', 'shared viewport measurement exists');
  const { doc } = dom(), win = doc.defaultView;
  win.innerWidth = 786; win.innerHeight = 669;
  const header = doc.createElement('header'); header.setAttribute('id', 'hdr'); header.clientHeight = 44; doc.body.append(header);
  doc.getElementById = id => doc.querySelector('#' + id);
  win.visualViewport = new Element('viewport', doc);
  Object.assign(win.visualViewport, { width: 382, height: 500, offsetLeft: 12, offsetTop: 20 });
  let resizeHeader, disconnected = 0;
  win.ResizeObserver = class { constructor(fn) { resizeHeader = fn; } observe(n) { assert.equal(n, header); } disconnect() { disconnected++; } };
  const first = module.bindCardViewport(doc), second = module.bindCardViewport(doc), style = doc.documentElement.style;
  assert.equal(style.getPropertyValue('--card-vw'), '382px'); assert.equal(style.getPropertyValue('--card-vh'), '500px');
  assert.equal(style.getPropertyValue('--card-vx'), '12px'); assert.equal(style.getPropertyValue('--card-vy'), '20px');
  assert.equal(style.getPropertyValue('--card-header-height'), '44px');
  header.clientHeight = 70; resizeHeader(); assert.equal(style.getPropertyValue('--card-header-height'), '70px');
  win.visualViewport.height = 420; fire(win.visualViewport, 'resize'); assert.equal(style.getPropertyValue('--card-vh'), '420px');
  first(); assert.equal(disconnected, 0, 'other card retains measurement'); second(); assert.equal(disconnected, 1);
});

test('PW1 canvas Space opens the selected card without scrolling', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  const e = fire(x.q('.hv-scene'), 'keydown', { key: ' ' });
  assert.equal(x.q('.hv-pop').hidden, false);
  assert.equal(e.defaultPrevented, true);
});

for (const focused of [true, false]) test(`HP2 names and stage captions use outlined text without plates, focused=${focused}`, t => {
  const x = setup({ width: 951, reduced: true }); t.after(() => x.handle.destroy());
  if (focused) click(x, '[data-machine="alpha"]');
  else fire(x.q('[data-node="one"]'), 'focusin');
  x.draws.length = 0; x.render();
  const expected = focused ? ['lane-001', 'lane-002', '≈ scratch', 'PLAN', 'BUILD', 'REVIEW', 'MERGE', 'PERSON'] : ['lane-001'];
  const texts = x.draws.filter(d => d.op === 'fillText' && !['Lab core', 'Alpha'].includes(d.args[0]));
  assert.deepEqual(texts.map(d => d.args[0]).sort(), [...expected].sort(), 'every intended label is painted');
  // Glows may still use gradient rectangles, but no solid rectangle may
  // obscure points underneath the text or the spaces between its letters.
  assert.equal(x.draws.filter(d => d.op === 'fillRect' && typeof d.fill === 'string').length, 0, 'no solid label background');
  for (const text of texts) {
    const index = x.draws.indexOf(text), outline = x.draws[index - 1];
    assert.equal(outline.op, 'strokeText', 'dark glyph outline precedes each text fill');
    assert.deepEqual(outline.args, text.args, 'outline follows the same glyph geometry');
    assert.equal(outline.stroke, '#05070f');
    assert.ok(outline.width >= 2 && outline.width <= 4, 'outline remains narrow enough to expose the plots');
    assert.equal(text.alpha, 1);
  }
  assert.deepEqual([...x.q('.hv-agent-keys').querySelectorAll('bdi')].filter((_, i) => i % 2 === 0).map(n => n.textContent), ['lane-001', 'lane-002', 'scratch']);
});

// Small CSS arithmetic model, as in the card geometry tests. Browser/WebKit
// rendering remains the lead's visual check; no server or browser is started.
function hp2SceneStyle(width) {
  const css = readFileSync(new URL('../../skill/assets/ops/holo.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const style = {};
  const visit = source => {
    for (let i = 0; i < source.length;) {
      const open = source.indexOf('{', i); if (open < 0) break;
      const head = source.slice(i, open).trim(); let depth = 1, end = open + 1;
      while (depth && end < source.length) { if (source[end] === '{') depth++; if (source[end] === '}') depth--; end++; }
      const body = source.slice(open + 1, end - 1); i = end;
      if (head.startsWith('@media')) {
        if ([...head.matchAll(/(min|max)-width:\s*([\d.]+)px/g)].every(([, kind, n]) => kind === 'min' ? width >= +n : width <= +n)) visit(body);
      } else if (head.split(',').some(s => s.trim() === '.hv-scene')) {
        for (const declaration of body.split(';')) {
          const colon = declaration.indexOf(':');
          if (colon >= 0) style[declaration.slice(0, colon).trim()] = declaration.slice(colon + 1).trim();
        }
      }
    }
  };
  visit(css); return style;
}
function hp2Length(source, vars) {
  let text = source;
  for (let m; (m = /([\w-]+)\(/.exec(text));) {
    let end = m.index + m[0].length, depth = 1;
    const begin = end;
    while (depth) { assert.ok(end < text.length, 'balanced CSS function'); if (text[end] === '(') depth++; if (text[end] === ')') depth--; end++; }
    const args = []; let start = begin; depth = 0;
    for (let i = begin; i < end - 1; i++) {
      if (text[i] === '(') depth++; if (text[i] === ')') depth--;
      if (!depth && text[i] === ',') { args.push(text.slice(start, i)); start = i + 1; }
    }
    args.push(text.slice(start, end - 1));
    const n = ['var', 'env'].includes(m[1]) ? hp2Length(vars[args[0].trim()] ?? args[1] ?? '0px', vars)
      : m[1] === 'calc' ? hp2Length(args[0], vars) : Math[m[1]](...args.map(a => hp2Length(a, vars)));
    text = text.slice(0, m.index) + n + text.slice(end);
  }
  text = text.replace(/([\d.]+)(px|rem|dvh|vh)/g, (_, n, unit) => +n * ({ px: 1, rem: 16, dvh: vars.visibleHeight / 100, vh: vars.layoutHeight / 100 }[unit]));
  assert.match(text, /^[\d\s.+*/()\-]+$/); return Function('return (' + text + ')')();
}

for (const [width, height] of [[382,562], [669,951], [786,669], [951,669], [1440,900]])
  for (const maximised of [false, true]) for (const safe of [0, 24])
    test(`HP2 scene leaves 96px of uncovered scroll space at ${width}x${height}, max=${maximised}, safe=${safe}`, t => {
      const x = setup({ width, reduced: true }); t.after(() => x.handle.destroy());
      x.ctx.dockState = () => maximised ? 'max' : 'expanded';
      x.win.innerHeight = height + 100; // Layout viewport is taller than the visible viewport.
      x.win.visualViewport = Object.assign(new Element('viewport', x.doc), { height, offsetTop: 0 });
      x.doc.documentElement.style.setProperty('--card-vh', height + 'px');
      const scene = x.q('.hv-scene'), sceneTop = (maximised ? 112 : 156) + safe;
      const style = hp2SceneStyle(width), [rw, rh] = style['aspect-ratio'].split('/').map(Number);
      const naturalHeight = (width - 24) * rh / rw, cap = height - sceneTop - 96 - 72 - safe;
      scene.clientWidth = width - 24;
      const update = (documentScroll, internalScroll) => {
        x.win.scrollY = documentScroll; x.el.scrollTop = internalScroll;
        scene.getBoundingClientRect = () => ({ left: 12, top: sceneTop - (maximised ? internalScroll : documentScroll), width: scene.clientWidth, height: scene.clientHeight });
        x.handle.resize();
        const vars = { visibleHeight: height, layoutHeight: height + 100, '--card-vh': height + 'px',
          '--hv-scene-top': scene.style.getPropertyValue('--hv-scene-top') || '0px', 'safe-area-inset-bottom': safe + 'px' };
        const actualCap = style['max-height'] ? hp2Length(style['max-height'], vars) : Infinity;
        const actualHeight = Math.min(naturalHeight, actualCap);
        assert.ok(height - 72 - safe - sceneTop - actualHeight >= 96 - 1e-8, 'free touch space clears header and tabs');
        assert.equal(actualHeight, Math.min(naturalHeight, cap), 'largest scene permitted by the cap, or original aspect below it');
        scene.clientHeight = actualHeight; x.handle.resize();
        assert.equal(x.q('canvas').height, Math.round(actualHeight * 1.5), 'camera/canvas measurement follows the capped box');
      };
      update(0, 0); update(375, maximised ? 130 : 0);
      // The dvh fallback must also follow the visible rather than layout viewport.
      const vars = { visibleHeight: height, layoutHeight: height + 100, '--hv-scene-top': sceneTop + 'px', 'safe-area-inset-bottom': safe + 'px' };
      assert.equal(style['max-height'] ? hp2Length(style['max-height'], vars) : Infinity, cap);
    });

// LG1b observes canvas-owned values directly: no halo attribute is stored in
// patchHTML markup. Refresh tests gate the next paint, as the PG4c regression does.
function haloPaints(x) {
  const paint = x.q('canvas').getContext('2d');
  paint.createRadialGradient = (...args) => ({ args, addColorStop() {} });
  return () => x.draws.filter(d => d.op === 'fillRect' && d.fill?.args && d.fill.args[2] === 0).map(d => ({
    radius: d.fill.args[5], alpha: d.alpha, x: d.fill.args[0], y: d.fill.args[1],
  }));
}

test('LG1b id-derived halo rhythm is stable, bounded, gentle and independent per node', () => {
  assert.equal(typeof holo.haloFor, 'function');
  const node = { id: 'lane-1', active: true };
  const first = holo.haloFor(node, NOW);
  assert.deepEqual(holo.haloFor({ ...node }, NOW), first);
  const other = holo.haloFor({ ...node, id: 'lane-2' }, NOW);
  assert.notDeepEqual(other, first, 'ids supply independent phase and rhythm');
  let prior = first, peaks = 0, rising = false;
  for (let dt = 20; dt <= 30000; dt += 20) {
    const h = holo.haloFor(node, NOW + dt);
    assert.ok(h.radius >= 1.5 && h.radius <= 2, 'halo stays within twice the solid radius');
    assert.ok(h.alpha >= .4 && h.alpha <= .85, 'light never disappears or flashes');
    assert.ok(Math.abs(h.alpha - prior.alpha) < .025, 'brightness changes softly');
    if (rising && h.alpha < prior.alpha) peaks++;
    rising = h.alpha > prior.alpha; prior = h;
  }
  assert.ok(peaks >= 10 && peaks <= 20, 'roughly 1.5–3 second rhythm');
  for (const active of [false, true]) {
    const n = { ...node, active };
    if (!active) assert.deepEqual(holo.haloFor(n, NOW), holo.haloFor(n, NOW + 700), 'idle halo is steady');
    assert.deepEqual(holo.haloFor(n, NOW, true), holo.haloFor(n, NOW + 700, true), 'reduced-motion halo is steady');
  }
});

for (const status of ['busy', 'wait', 'review', 'event', 'inferred'])
  test(`LG1b mounted live ${status} halo twinkles locally without changing its CPU core`, t => {
    const x = setup({ docked: true, initialRender: false }); t.after(() => x.handle.destroy());
    const a = x.s.machines[0].agents[0]; a.status = status;
    x.s.machines[0].agents = [a]; x.s.machines[0].unrecorded = [];
    if (status === 'event') { a.status = 'idle'; seenEvent(x.s); }
    if (status === 'inferred') {
      x.s.machines[0].agents = [];
      x.s.hosts.alpha = { sample: { procs: [{ label: 'lane-inferred', tool: 'codex', act: 'busy', pids: [42], cpu: 4 }] } };
    }
    x.render(); const halos = haloPaints(x);
    click(x, '[data-action="orbit"]');
    x.tick(1200); x.render(); x.tick(20); x.draws.length = 0; x.tick(20);
    const first = halos(); assert.equal(first.length, 1, 'each active node has a halo, including inferred and event-only nodes');
    const moon = () => x.draws.find(d => d.op === 'arc' && Math.abs(d.args[0] - (halos()[0].x)) < 1e-8 && Math.abs(d.args[1] - (halos()[0].y)) < 1e-8);
    const core = moon().args[2];
    assert.ok(first[0].radius <= core * 2 && first[0].radius > core, 'halo uses the fitted solid radius');
    x.draws.length = 0; x.tick(300);
    assert.notEqual(halos()[0]?.alpha, first[0].alpha, 'the active halo breathes');
    if (status !== 'event') assert.equal(moon().args[2], core, 'CPU footprint stays fixed');
    // Event age still moves its node in depth; that existing perspective change
    // can resize the projected core even with the camera stationary.
  });

test('LG1b idle halo is steady, follows the LG1 fade, and stops requesting frames', t => {
  const x = setup({ docked: true, initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents = [x.s.machines[0].agents[0]]; x.s.machines[0].unrecorded = [];
  x.render(); const halos = haloPaints(x); click(x, '[data-action="orbit"]');
  x.tick(1200); x.render(); x.tick(20);
  x.s.machines[0].agents[0].status = 'idle'; x.render(); x.tick(20);
  assert.equal(x.queue.size, 0, 'idle node does not sustain the painter loop');
  x.draws.length = 0; x.tick(1000);
  assert.equal(x.draws.length, 0, 'no frame repaint while no node twinkles or fades');
  x.render(); x.tick(20); const steady = halos().at(-1);
  x.tick(58960); x.tick(500); x.draws.length = 0; x.render(); x.tick(20);
  const leaving = halos().at(-1);
  assert.ok(leaving && leaving.alpha > 0 && leaving.alpha < steady.alpha * .6, 'halo fades out with the retained node');
  x.tick(500); x.draws.length = 0; x.tick(1000);
  assert.equal(halos().length, 0); assert.equal(x.queue.size, 0);
});

test('LG1b entering halo follows LG1 opacity and reduced motion keeps a steady light', t => {
  const x = setup({ docked: true, initialRender: false, reduced: true }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents = [x.s.machines[0].agents[0]]; x.s.machines[0].unrecorded = [];
  const halos = haloPaints(x); x.render(); const first = halos().at(-1);
  assert.ok(first && first.alpha > 0, 'reduced motion keeps a steady visible halo');
  x.draws.length = 0; x.tick(1700); x.render(); assert.deepEqual(halos().at(-1), first);
  assert.equal(x.queue.size, 0);
  x.rm = false; x.s.machines[0].agents.push({ id: 'new-node', name: 'lane-new', kind: 'build', status: 'busy' });
  x.draws.length = 0; x.render(); x.tick(20);
  assert.ok(halos().some(h => h.alpha < .05), 'new node halo starts at its fade opacity');
});

for (const dirty of ['machines', 'hosts', 'ui']) test(`LG1b ${dirty} refresh between paints preserves twinkle phase and canvas identity`, t => {
  const run = refresh => {
    const x = setup({ docked: true, initialRender: false });
    try {
      x.s.machines[0].agents = [x.s.machines[0].agents[0]]; x.s.machines[0].unrecorded = [];
      x.render(); const halos = haloPaints(x); click(x, '[data-action="orbit"]');
      x.tick(1200); x.render(); x.tick(20); x.draws.length = 0; x.tick(20);
      const canvas = x.q('canvas'), before = halos().at(-1);
      assert.ok(before);
      x.draws.length = 0;
      if (refresh) {
        x.s.machines[0].name = 'Updated';
        x.handle.render(x.s, new Set([dirty]));
        assert.match(x.q('.hv-machines').textContent, /Updated/, 'refresh updates real page content');
        assert.ok(x.q('canvas') === canvas, 'refresh retains the painter canvas');
        assert.equal(x.draws.length, 0, 'gated painter leaves the visible halo untouched between frames');
      }
      x.tick(20);
      return { before: { radius: before.radius, alpha: before.alpha },
        after: halos().map(h => ({ radius: h.radius, alpha: h.alpha })) };
    } finally { x.handle.destroy(); }
  };
  assert.deepEqual(run(true), run(false), 'refresh does not restart or reset id-derived motion');
});

test('LG1c reduced-motion fade schedules only its end without repeated dock renders', t => {
  const x = setup({ docked: true, reduced: true }); t.after(() => x.handle.destroy());
  let renders = 0;
  x.ctx.setGraphSelection = () => { renders++; };
  x.s.machines[0].agents[0].status = 'idle'; x.render();
  x.tick(60000);
  const before = renders;
  for (let i = 0; i < 99; i++) x.tick(10);
  assert.equal(renders, before, 'no dock render before the fade-end deadline');
  assert.equal(x.el.querySelectorAll('.hv-node').length, 1);
  x.tick(10);
  assert.equal(renders, before + 1);
  assert.equal(x.el.querySelectorAll('.hv-node').length, 0);
});

test('LG1c a mounted fade-in advances on the page clock without data or refresh', t => {
  const x = setup({ docked: true, initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents = [x.s.machines[0].agents[0]]; x.s.machines[0].unrecorded = [];
  x.render();
  assert.equal(Number(x.q('.hv-node').style.opacity), 0);
  x.tick(500);
  assert.equal(Number(x.q('.hv-node').style.opacity), .5);
  x.tick(500);
  assert.equal(Number(x.q('.hv-node').style.opacity), 1);
});

test('LG1c reduced-motion list rows stay fully visible during entry and exit fades', t => {
  const x = setup({ docked: true, initialRender: false, reduced: true }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents = [x.s.machines[0].agents[0]]; x.s.machines[0].unrecorded = [];
  x.render();
  assert.equal(Number(x.q('.hv-node').style.opacity), 1, 'entering row is immediately visible');
  x.s.machines[0].agents[0].status = 'idle'; x.render();
  x.tick(60000); x.tick(500); x.render();
  assert.equal(Number(x.q('.hv-node').style.opacity), 1, 'leaving row stays visible until removal');
  x.tick(500);
  assert.equal(x.el.querySelectorAll('.hv-node').length, 0);
});

test('LG1c halo phase varies by id even at clock zero where period has no effect', () => {
  const a = holo.haloFor({ id: 'lane-1', active: true }, 0);
  const b = holo.haloFor({ id: 'lane-2', active: true }, 0);
  assert.notDeepEqual(a, b, 'independent starting phases, not just different periods');
  assert.deepEqual(holo.haloFor({ id: 'lane-1', active: true }, 0), a);
});

test('LG1d halo identity preserves the phase of both breathing waves', () => {
  // Reference samples of the existing visual rhythm pin both waves, including
  // the secondary phase that can otherwise hide a missing primary phase.
  const samples = [
    ['lane-1', 0, 1.6570746843590856, .5436903488141998],
    ['lane-1', 500, 1.6243651622846325, .5150695169990533],
    ['lane-1', 1500, 1.8483500924097658, .7110563308585449],
    ['lane-2', 0, 1.673636910823397, .5581822969704723],
    ['lane-2', 500, 1.8495646677186455, .7121190842538148],
    ['lane-2', 1500, 1.5632258586058971, .46157262628016],
  ];
  for (const [id, at, radius, alpha] of samples) {
    const halo = holo.haloFor({ id, active: true }, at);
    assert.ok(Math.abs(halo.radius - radius) < 1e-12, `${id} at ${at}: radius retains both phases`);
    assert.ok(Math.abs(halo.alpha - alpha) < 1e-12, `${id} at ${at}: brightness retains both phases`);
  }
});

for (const mode of ['holo', 'ring']) for (const reduced of [false, true]) {
  test(`LC1 ops ${mode} counts and clears hand-offs without a feed refresh, reduced=${reduced}`, t => {
    const x = setup({ view: 'ops', docked: true, reduced, initialRender: false });
    t.after(() => x.handle.destroy()); x.ctx.ui.mode = mode;
    x.s = { ...x.s, machines: ['alpha', 'beta'].map(id => ({ id, name: id, agents: [], unrecorded: [] })),
      hosts: { alpha: {}, beta: {} }, hostMap: { 'source-1': 'alpha', 'source-2': 'beta' },
      log: [], pulses: [], hookAgents: {}, edges: [], lastId: 0 };
    x.s = reduce(x.s, { type: 'event', id: 1, now: NOW, env: { kind: 'handoff', host_id: 'source-1',
      ts: NOW / 1000, ts_ingest: NOW / 1000, provenance: 'observed',
      data: { from_pid: 42, from_tool: 'codex', to: 'beta', label: 'lane-1' } } });
    x.render();
    assert.equal(x.q('[data-k="flight"] b')?.textContent, '1');
    x.tick(1500);
    assert.equal(x.q('[data-k="flight"] b')?.textContent, '0');
  });
}

for (const mode of ['holo', 'ring']) for (const reduced of [false, true]) {
  test(`LG3 mounted ${mode} handoff paints once, advances or stays still, and expires without replacing nodes (${reduced})`, t => {
    const x = setup({ docked: true, reduced, initialRender: false });
    t.after(() => x.handle.destroy());
    x.ctx.ui.mode = mode;
    const ringHost = x.q('.dk-view[data-v="ring"]'); ringHost.clientWidth = 704; ringHost.clientHeight = 440;
    x.s = { ...x.s, machines: ['alpha', 'beta'].map(id => ({ id, name: id, agents: [], unrecorded: [] })),
      hosts: { alpha: { sample: { procs: [{ tool: 'codex', label: 'sender', act: 'busy', pids: [42] }] } },
        beta: { sample: { procs: [{ tool: 'codex', label: 'lane-1', act: 'busy', pids: [70] }] } } },
      hostMap: { 'source-1': 'alpha', 'source-2': 'beta' }, log: [], pulses: [], hookAgents: {}, edges: [], lastId: 0 };
    x.s = reduce(x.s, { type: 'event', id: 1, now: NOW, env: { kind: 'handoff', host_id: 'source-1',
      ts: NOW / 1000, ts_ingest: NOW / 1000, provenance: 'observed',
      data: { from_pid: 42, from_tool: 'codex', to: 'beta', label: 'lane-1' } } });
    const selector = mode === 'holo' ? '.hv-node' : '.rg-n';
    const trace = () => x.draws.filter(d => d.op === 'lineTo' && d.stroke === '#ffb454');
    x.render(); x.draws.length = 0; x.tick(100); if (reduced) x.render();
    assert.equal(x.q('[data-k="flight"] b')?.textContent, '1', 'dock counts a travelling hand-off');
    assert.equal(x.q('.dk-cts').title, 'hand-offs in flight: 1');
    const before = trace().at(-1);
    assert.ok(before, 'observed handoff actually reaches the canvas');
    const nodes = x.el.querySelectorAll(selector);
    assert.equal(nodes.length, 2);
    x.draws.length = 0; x.tick(300); if (reduced) x.render();
    const after = trace().at(-1);
    assert.ok(after);
    if (reduced) assert.equal(after.alpha, before.alpha, 'reduced-motion trace is a steady full-endpoint mark');
    else assert.notDeepEqual(after.args, before.args, 'travelling trace advances on the page clock');
    assert.deepEqual(x.el.querySelectorAll(selector), nodes, 'data refresh keeps live node elements');
    x.tick(1000); x.draws.length = 0; x.render();
    assert.equal(x.q('[data-k="flight"] b')?.textContent, '0', 'dock clears completed hand-offs');
    assert.equal(trace().length, 0, 'no persistent handoff edge or replay');
  });
}

// LG4 replaces the old automatic camera-turn contract; all manual input paths stay.
test('LG4 Orbit replaces Auto rotate in place, axis is adjacent and both remember state', t => {
  const x = setup(); t.after(() => x.handle.destroy());
  const buttons = x.q('.hv-controls').querySelectorAll('button');
  assert.equal(buttons[7].textContent, 'Orbit');
  assert.equal(buttons[8].textContent, 'Show axis');
  assert.equal(x.q('[data-action="auto"]'), null);
  assert.equal(buttons[7].getAttribute('aria-pressed'), 'true');
  assert.equal(buttons[8].getAttribute('aria-pressed'), 'true');
  click(x, '[data-action="orbit"]'); click(x, '[data-action="axis"]');
  x.remount();
  assert.equal(x.q('[data-action="orbit"]').getAttribute('aria-pressed'), 'false');
  assert.equal(x.q('[data-action="axis"]').getAttribute('aria-pressed'), 'false');
  x.rm = true; x.render();
  assert.equal(x.q('[data-action="orbit"]').disabled, true);
});

for (const mode of ['manual', 'focused', 'overview']) test(`LG4 Orbit toggle leaves ${mode} camera and focus untouched`, t => {
  const x = setup(); t.after(() => x.handle.destroy());
  click(x, '[data-action="orbit"]');
  if (mode === 'manual') { click(x, '[data-action="left"]'); click(x, '[data-action="in"]'); }
  if (mode === 'focused') { click(x, '[data-machine]'); settle(x); }
  const before = readout(x), focus = x.q('.hv-focus').textContent;
  click(x, '[data-action="orbit"]');
  assert.equal(readout(x), before);
  assert.equal(x.q('.hv-focus').textContent, focus);
  x.tick(1000); assert.equal(readout(x), before, 'no camera turn or fit on the next frame');
  click(x, '[data-action="orbit"]');
  assert.equal(readout(x), before);
});

test('LG4 painter shows an unpickable core and axis beam, never orbital path geometry', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  assert.ok(x.draws.some(d => d.op === 'fillText' && d.args[0] === 'Lab core'));
  const beam = () => x.draws.filter(d => d.op === 'stroke' && d.stroke?.axisBeam);
  assert.ok(beam().length > 0);
  assert.equal(x.el.querySelectorAll('.hv-node').length, 3);
  assert.doesNotMatch(x.q('.hv-agent-keys').textContent, /Lab core/);
  x.draws.length = 0; click(x, '[data-action="axis"]');
  assert.equal(beam().length, 0);
  assert.equal(x.draws.filter(d => d.op === 'ellipse').length, 0);
  const source = readFileSync(new URL('../../skill/assets/ops/js/holo-view.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /paint\.ellipse\(/);
});

test('LG4 orbit moves canvas nodes after camera input, freezes independently and survives refresh without flicker', t => {
  const x = setup(); t.after(() => x.handle.destroy());
  click(x, '[data-action="right"]');
  const discs = () => x.draws.filter(d => d.op === 'arc' && d.stroke === '#00e5ff').map(d => d.args);
  x.draws.length = 0; x.tick(100); const first = discs();
  const row = x.q('[data-node="one"]'), cv = x.q('canvas');
  x.draws.length = 0; x.tick(100); const second = discs();
  assert.notDeepEqual(second, first);
  const cam = readout(x);
  x.draws.length = 0; x.render();
  assert.equal(x.draws.length, 0, 'refresh between paints does not reset pixels');
  assert.equal(x.q('[data-node="one"]'), row); assert.equal(x.q('canvas'), cv);
  click(x, '[data-action="orbit"]'); x.draws.length = 0; x.tick(100); const frozen = discs();
  x.draws.length = 0; x.tick(100);
  assert.deepEqual(discs(), frozen); assert.equal(readout(x), cam);
  x.doc.hidden = true; fire(x.doc, 'visibilitychange'); x.draws.length = 0; x.tick(5000);
  assert.equal(x.draws.length, 0);
  x.doc.hidden = false; fire(x.doc, 'visibilitychange');
  x.draws.length = 0; x.tick(100); assert.deepEqual(discs(), frozen);
});

test('LG4 focused camera follows the moving machine through periodic and data layouts', t => {
  const x = setup(); t.after(() => x.handle.destroy());
  click(x, '[data-machine="alpha"]'); settle(x);
  for (let i = 0; i < 40; i++) {
    x.draws.length = 0; x.tick(100);
    if (i % 5 === 0) x.render();
    const frame = x.draws.slice(x.draws.findLastIndex(d => d.op === 'clearRect'));
    const core = frame.find(d => d.op === 'arc' && d.stroke === '#00e5ff' && Math.abs(d.args[0] - 191) < 1e-8 && Math.abs(d.args[1] - 191) < 1e-8);
    assert.ok(core, 'focused machine stays at the camera target');
    assert.equal(radiusOf(x), 430);
  }
});

test('LG4 reduced motion freezes orbits and leaves Orbit disabled through camera gestures', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  click(x, '[data-action="right"]'); click(x, '[data-action="in"]');
  const button = x.q('[data-action="orbit"]'), before = readout(x);
  const discs = () => x.draws.filter(d => d.op === 'arc').map(d => d.args);
  x.draws.length = 0; x.render(); const first = discs();
  assert.equal(button.disabled, true); assert.equal(button.getAttribute('aria-pressed'), 'false');
  fire(button, 'click', { detail: 0 });
  x.tick(1000); x.draws.length = 0; x.render();
  assert.deepEqual(discs(), first); assert.equal(readout(x), before);
  assert.equal(x.queue.size, 0);
});

test('LG4 Lab core cannot open a card or select a machine', t => {
  const x = setup({ reduced: true, initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents = []; x.s.machines[0].unrecorded = []; x.render();
  const core = x.draws.find(d => d.op === 'arc' && d.stroke === '#ffd27a');
  assert.ok(core);
  tapAt(x, { x: core.args[0], y: core.args[1] }); x.tick(340);
  assert.equal(x.q('.hv-pop').hidden, true);
  assert.equal(x.el.querySelectorAll('.hv-node').length, 0);
  assert.match(x.q('.hv-machines').textContent, /0 agents/);
  assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'), 'false');
});

test('LG4 visible orbit resumes from its held phase after a hidden interval', t => {
  const x = setup(); t.after(() => x.handle.destroy());
  click(x, '[data-action="right"]'); x.tick(20); x.tick(20);
  const disc = () => x.draws.find(d => d.op === 'arc' && d.stroke === '#00e5ff')?.args;
  x.draws.length = 0; x.tick(20); const before = disc();
  x.doc.hidden = true; fire(x.doc, 'visibilitychange'); x.tick(60000);
  x.doc.hidden = false; x.draws.length = 0; fire(x.doc, 'visibilitychange');
  if (disc()) assert.deepEqual(disc(), before, 'hidden wall time never advances the orbit clock');
  x.draws.length = 0; x.tick(20);
  const after = disc(); assert.ok(after); assert.notDeepEqual(after, before);
  assert.ok(Math.hypot(after[0] - before[0], after[1] - before[1]) < 1, 'resume takes one small step');
});

test('LG4 fixed overview contains moons as their observed idle distance grows', () => {
  for (const count of [1, 2, 5, 12]) for (const width of [382, 1440]) {
    const s = state();
    s.machines = Array.from({ length: count }, (_, i) => ({ id: `cloud-${i}`, name: `Cloud-${i}`, agents: [
      { id: `node-${i}`, name: 'lane-1', kind: 'build', status: 'busy', provenance: 'reported', procs: [{ pids: [42], cpu: 400 }] },
    ], unrecorded: [] }));
    s.hostMap = Object.fromEntries(s.machines.map((m, i) => [`source-${i}`, m.id]));
    s.hosts = Object.fromEntries(s.machines.map(m => [m.id, { sample: { procs: [{ label: 'lane-1', pids: [42] }] } }]));
    s.log = s.machines.map((m, i) => ({ id: i + 1, host: m.id, kind: 'session.update', provenance: 'observed',
      ts: NOW / 1000, ts_ingest: NOW / 1000, joinKey: { hostId: `source-${i}`, harness: 'claude', pid: 42 } }));
    const view = { width, height: width < 520 ? width : width * 10 / 16 };
    const initialScene = layoutHolo(s, NOW), cam = holo.fitOverview(initialScene, camera(), view);
    assert.ok(initialScene.nodes.every(n => n.ageDistance === 18 && n.distance >= 18));
    for (let phase = 0; phase < 90000; phase += 1500) {
      const grown = layoutHolo(s, NOW + 600000, initialScene, { orbitTime: phase });
      const points = holo.projectNodes(grown, cam, view);
      assert.equal(points.length, count);
      for (const p of points) assert.ok(p.x - p.radius >= 0 && p.x + p.radius <= width && p.y - p.radius >= 0 && p.y + p.radius <= view.height,
        `fixed camera keeps an ageing moon inside: ${count} clouds, ${width}px, ${phase}ms`);
    }
  }
});

test('LG4 picking resolves the current moving node after a manual camera input', t => {
  const x = setup({ view: 'ops', width: 1440 }); t.after(() => x.handle.destroy());
  click(x, '[data-action="right"]');
  for (let i = 0; i < 60; i++) x.tick(20);
  x.draws.length = 0; x.tick(20);
  const busy = x.draws.filter(d => d.op === 'arc' && d.stroke === '#00e5ff').sort((a, b) => a.args[2] - b.args[2])[0];
  assert.ok(busy);
  tapAt(x, { x: busy.args[0], y: busy.args[1] }); x.tick(340);
  assert.equal(x.picked.at(-1)?.name, 'lane-001');
  assert.equal(x.q('[data-action="orbit"]').getAttribute('aria-pressed'), 'true');
});

// LG5 uses the canvas painter; planets never enter agent DOM or pick geometry.
const lg5Frame = x => x.draws.slice(x.draws.findLastIndex(d => d.op === 'clearRect'));
const lg5Discs = x => lg5Frame(x).filter(d => d.op === 'arc');
for (const empty of [false, true]) test(`LG5 labelled glowing planet is centred and unpickable, empty=${empty}`, t => {
  const x = setup({ reduced: true, initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].color = '#cc77ee';
  x.s.machines[0].agents = empty ? [] : [{ id: 'moon', name: 'lane-1', kind: 'review', status: 'off', procs: [{ cpu: 400 }] }];
  x.s.machines[0].unrecorded = [];
  x.render();
  const scene = layoutHolo(x.s, NOW), view = { width: 382, height: 382 };
  const cam = holo.fitOverview(scene, camera(), view), p = project(scene.clusters[0].centre, cam, view);
  const planet = lg5Discs(x).find(d => d.stroke === '#cc77ee');
  assert.ok(planet, 'machine has a solid planet');
  assert.deepEqual(planet.args.slice(0, 3), [p.x, p.y, scene.clusters[0].planetRadius * p.scale]);
  assert.ok(lg5Frame(x).some(d => d.op === 'fill' && d.fill === '#cc77ee'), 'solid body');
  assert.ok(lg5Frame(x).some(d => d.op === 'fillRect' && typeof d.fill === 'object' && d.args[0] < p.x && d.args[1] < p.y), 'soft glow');
  const name = lg5Frame(x).find(d => d.op === 'fillText' && d.args[0] === 'Alpha');
  assert.ok(name, 'name painted below the planet');
  assert.deepEqual(name.args, ['Alpha', p.x, p.y + planet.args[2] + 18]);
  assert.equal(name.fill, '#cc77ee', 'name uses the machine colour');
  const core = lg5Frame(x).find(d => d.op === 'fillText' && d.args[0] === 'Lab core');
  assert.equal(name.font, core.font, 'name matches the Lab core style');
  assert.equal(name.align, core.align);
  assert.deepEqual(holo.projectNodes(scene, cam, view).map(n => n.id), empty ? [] : ['moon']);
  assert.equal(x.el.querySelectorAll('.hv-node').length, empty ? 0 : 1);
  tapAt(x, p); x.tick(340);
  assert.equal(x.q('.hv-pop').hidden, true);
  assert.equal(x.q('[data-machine]').getAttribute('aria-pressed'), 'false');
});

test('LG5 planets and moons share back-to-front disc ordering', t => {
  const x = setup({ reduced: true, initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents = Array.from({ length: 8 }, (_, i) => ({ id: `moon-${i}`, name: `lane-${i}`, kind: 'review', status: 'busy', provenance: 'reported', procs: [] }));
  x.s.machines[0].unrecorded = []; x.render();
  const scene = layoutHolo(x.s, NOW), view = { width: 382, height: 382 }, cam = holo.fitOverview(scene, camera(), view);
  const m = scene.clusters[0], planet = { ...project(m.centre, cam, view), radius: 1.6 * Math.max(4, ...scene.nodes.map(n => n.radius)) * project(m.centre, cam, view).scale };
  const moons = holo.projectNodes(scene, cam, view);
  assert.ok(moons.some(p => p.depth > planet.depth) && moons.some(p => p.depth < planet.depth), 'moons straddle the planet depth');
  const expected = [planet, ...moons].sort((a, b) => b.depth - a.depth).map(p => [p.x, p.y, p.radius]);
  const actual = lg5Discs(x).filter(d => d.stroke !== '#ffd27a').map(d => d.args.slice(0, 3));
  assert.deepEqual(actual, expected, 'far moons paint before planet; near moons paint after');
});

test('LG5 stale planets stay cold and dim but keep their names and orbit', t => {
  const x = setup({ initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents = []; x.s.machines[0].unrecorded = [];
  x.s.hosts.alpha = { stale: true, staleSinceMs: NOW }; x.render();
  const planet = () => lg5Discs(x).find(d => d.stroke === '#7a83a8');
  const first = planet(); assert.ok(first); assert.equal(first.alpha, .4);
  const name = lg5Frame(x).find(d => d.op === 'fillText' && d.args[0] === 'Alpha');
  assert.ok(name); assert.ok(name.alpha < 1); assert.equal(name.fill, '#00e5ff');
  const row = x.q('[data-machine]'), cv = x.q('canvas');
  x.tick(20); x.tick(200); const second = planet();
  assert.notDeepEqual(second.args.slice(0, 2), first.args.slice(0, 2), 'stale planet keeps orbiting');
  x.draws.length = 0; x.render();
  assert.equal(x.draws.length, 0, 'refresh between frames cannot clear or reset planet pixels');
  assert.equal(x.q('[data-machine]'), row); assert.equal(x.q('canvas'), cv);
});

test('LG5 agent label rectangles reserve planet and Lab core names', t => {
  const x = setup({ width: 704, reduced: true, initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents = Array.from({ length: 20 }, (_, i) => ({ id: `moon-${i}`, name: `lane-${i}`, kind: 'review', status: 'busy', provenance: 'reported', procs: [] }));
  x.s.machines[0].unrecorded = []; x.render(); click(x, '[data-machine="alpha"]');
  let checked = 0;
  for (let turn = 0; turn < 24; turn++) {
    x.draws.length = 0; click(x, '[data-action="right"]');
    const texts = lg5Frame(x).filter(d => d.op === 'fillText');
    const names = texts.filter(d => ['Alpha', 'Lab core'].includes(d.args[0]));
    assert.ok(names.some(d => d.args[0] === 'Alpha'));
    const reserved = names.map(d => ({ x: d.args[1] - d.args[0].length * 7 / 2 - 4, y: d.args[2] - 14, width: d.args[0].length * 7 + 8, height: 20 }));
    for (const label of texts.filter(d => /^lane-/.test(d.args[0]))) {
      checked++;
      const rect = { x: label.args[1] - 7, y: label.args[2] - 15, width: label.args[0].length * 7 + 14, height: 22 };
      assert.ok(reserved.every(r => !intersects(rect, r)), 'agent plate clears anchor names');
    }
  }
  assert.ok(checked > 0, 'agent labels remain available');
});

// HZ-F1 LG5-F1: the painter's own comet and hand-off endpoints are the planet when the moon is missing.
const hzTwoPlanets = (x, handoff) => {
  x.s = { ...x.s, machines: [{ id: 'alpha', name: 'Alpha', color: '#cc77ee', agents: [], unrecorded: [] },
    { id: 'beta', name: 'Beta', color: '#33ddaa', agents: [], unrecorded: [] }],
  hosts: { alpha: {}, beta: {} }, hostMap: { 'source-1': 'alpha', 'source-2': 'beta' }, log: [], pulses: [], hookAgents: {}, edges: [], lastId: 0 };
  x.s = reduce(x.s, { type: 'event', id: 1, now: NOW, env: { kind: 'handoff', host_id: 'source-1',
    ts: NOW / 1000, ts_ingest: NOW / 1000, provenance: 'observed', data: handoff } });
};
for (const reduced of [false, true]) test(`HZ-F1 a hand-off with no moon at either end is drawn between the two planets, reduced=${reduced}`, t => {
  const x = setup({ docked: true, reduced, initialRender: false }); t.after(() => x.handle.destroy());
  hzTwoPlanets(x, { from_pid: 42, from_tool: 'codex', to: 'beta', label: 'lane-1' });
  x.render(); x.draws.length = 0; x.tick(20); if (reduced) x.render();
  const frame = lg5Frame(x);
  const planet = stroke => frame.find(d => d.op === 'arc' && d.stroke === stroke).args.slice(0, 2);
  const dot = frame.filter(d => d.op === 'arc' && d.stroke === '#ffb454').at(-1);
  assert.ok(dot, 'the hand-off dot reaches the canvas');
  const lines = frame.filter(d => d.op === 'lineTo' && d.stroke === '#ffb454');
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1.5;
  if (reduced) {
    assert.ok(near(dot.args, planet('#33ddaa')), 'reduced still mark ends on the receiving planet');
    assert.ok(near(lines.at(-1).args, planet('#33ddaa')));
  } else {
    assert.ok(near(dot.args, planet('#cc77ee')), 'a hand-off with no sender moon starts on the sending planet');
    assert.ok(near(frame.find(d => d.op === 'moveTo' && d.stroke === '#ffb454').args, planet('#cc77ee')));
  }
});
test('HZ-F1 an observed comet with no predecessor starts on the planet, not the Lab core', t => {
  const x = setup({ initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].color = '#cc77ee'; seenEvent(x.s); x.render();
  const frame = lg5Frame(x);
  const planet = frame.find(d => d.op === 'arc' && d.stroke === '#cc77ee').args;
  const start = frame.find(d => d.op === 'moveTo' && d.width === 1.5).args;
  assert.ok(Math.hypot(start[0] - planet[0], start[1] - planet[1]) < 1.5, 'comet leaves the planet');
});

// HZ-F1 LG5-F2: a stale planet's glow is drawn at alpha .4, a live one's at 1.
for (const stale of [false, true]) test(`HZ-F1 planet glow alpha follows staleness, stale=${stale}`, t => {
  const x = setup({ reduced: true, initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents = []; x.s.machines[0].unrecorded = []; x.s.machines[0].color = '#cc77ee';
  if (stale) x.s.hosts.alpha = { stale: true, staleSinceMs: NOW };
  x.render();
  const disc = lg5Discs(x).find(d => d.stroke === (stale ? '#7a83a8' : '#cc77ee'));
  assert.ok(disc, 'planet disc painted');
  const glow = lg5Frame(x).find(d => d.op === 'fillRect' && typeof d.fill === 'object'
    && Math.abs(d.args[0] + d.args[2] / 2 - disc.args[0]) < 1e-6);
  assert.ok(glow, 'glow painted over the planet');
  assert.equal(glow.alpha, stale ? .4 : 1);
});

// HZ-F1 LG-209-F3: the machine chip uses the singular for one agent.
test('HZ-F1 the Holo machine chip reads "1 agent" for one node and "0 agents" for none', t => {
  const x = setup({ docked: true, reduced: true }); t.after(() => x.handle.destroy());
  assert.equal(x.el.querySelectorAll('.hv-node').length, 1);
  assert.match(x.q('.hv-machines').textContent, /1 agent(?!s)/);
  assert.doesNotMatch(x.q('.hv-machines').textContent, /1 agents/);
  const none = setup({ docked: true, reduced: true, initialRender: false }); t.after(() => none.handle.destroy());
  none.s.machines[0].agents = []; none.s.machines[0].unrecorded = []; none.render();
  assert.match(none.q('.hv-machines').textContent, /0 agents/);
});

// HZ-F1 LG4-F1: no orbital ring is drawn as closed line segments either.
// A closed loop is a path that returns to its start, or is closed, after at least eight segments.
const hzClosedLoops = draws => {
  const loops = []; let start = null, last = null, n = 0;
  const end = closed => {
    if (start && n >= 8 && (closed || Math.hypot(last[0] - start[0], last[1] - start[1]) < 1.5)) loops.push(n);
    start = last = null; n = 0;
  };
  for (const d of draws) {
    if (d.op === 'beginPath') end(false);
    else if (d.op === 'moveTo') { end(false); start = last = d.args; }
    else if (d.op === 'lineTo' && start) { last = d.args; n++; }
    else if (d.op === 'closePath') end(true);
  }
  end(false);
  return loops;
};
test('HZ-F1 a painted frame holds no closed loop of line segments, orbiting or not, across four views', t => {
  for (const reduced of [true, false]) for (const view of [{}, { focus: true }]) {
    const x = setup({ reduced }); t.after(() => x.handle.destroy());
    x.s.machines[0].agents = Array.from({ length: 6 }, (_, i) => ({ id: `a${i}`, name: `lane-${i}`, kind: 'build', status: 'busy', provenance: 'reported', procs: [{ cpu: 50 }] }));
    x.render();
    if (view.focus) click(x, '[data-machine="alpha"]');
    x.tick(100); x.tick(100);
    assert.ok(lg5Frame(x).length > 10, 'a frame was painted: ' + lg5Frame(x).length + ' of ' + x.draws.length);
    assert.deepEqual(hzClosedLoops(lg5Frame(x)), [], `reduced=${reduced} focus=${!!view.focus}`);
  }
});
test('HZ-F1 the closed-loop detector sees a circle drawn as line segments, closed or returning to its start', () => {
  const ring = (close, steps = 24) => [{ op: 'beginPath', args: [] }, { op: 'moveTo', args: [10, 0] },
    ...Array.from({ length: steps }, (_, i) => ({ op: 'lineTo', args: [10 * Math.cos((i + 1) / steps * 2 * Math.PI), 10 * Math.sin((i + 1) / steps * 2 * Math.PI)] })),
    ...(close ? [{ op: 'closePath', args: [] }] : []), { op: 'stroke', args: [] }];
  assert.deepEqual(hzClosedLoops(ring(true)), [24]);
  assert.deepEqual(hzClosedLoops(ring(false)), [24]);
  assert.deepEqual(hzClosedLoops(ring(false, 6)), [], 'a short loop is a box or a triangle, not a ring');
  assert.deepEqual(hzClosedLoops(ring(false).slice(0, -8)), [], 'an open arc is not a ring');
});

// HZ-F1 LG4-F2: the orbit clock runs on through a layout or a data refresh (M25, M28).
// The same scenario with and without a refresh in the middle must put every planet and moon in the same place.
const hzOrbitRun = (t, refresh) => {
  const x = setup({ initialRender: false }); t.after(() => x.handle.destroy());
  x.s.machines[0].agents[0].procs = [{ cpu: 30 }]; x.render();
  click(x, '[data-action="right"]');
  for (let i = 0; i < 10; i++) x.tick(100);
  if (refresh) {
    x.s = { ...x.s, machines: [{ ...x.s.machines[0], agents: x.s.machines[0].agents.map(a => ({ ...a, procs: [{ cpu: 31 }] })) }], lastId: 1 };
    x.render();
    x.ctx.setUi({ links: false }); x.render();
  }
  for (let i = 0; i < 10; i++) x.tick(100);
  x.draws.length = 0; x.tick(100);
  return lg5Frame(x).filter(d => d.op === 'arc').map(d => d.args.slice(0, 2).map(v => Math.round(v * 100) / 100));
};
test('HZ-F1 a data and layout refresh in the middle leaves every orbiting disc where an unrefreshed run puts it', t => {
  const control = hzOrbitRun(t, false), refreshed = hzOrbitRun(t, true);
  assert.ok(control.length >= 3, 'planet and moons painted');
  assert.deepEqual(refreshed, control);
});

// HZ-F1 LG4-F5: under reduced motion the Orbit state cannot change, even once motion comes back (M6c).
test('HZ-F1 an Orbit click under reduced motion changes nothing, so Orbit is still on when motion returns', t => {
  const x = setup({ reduced: true }); t.after(() => x.handle.destroy());
  const button = x.q('[data-action="orbit"]');
  assert.equal(button.disabled, true);
  fire(button, 'click', { detail: 0 });
  x.rm = false; x.render();
  assert.equal(x.q('[data-action="orbit"]').getAttribute('aria-pressed'), 'true', 'the ignored clicks never toggled it off');
  assert.equal(x.q('[data-action="orbit"]').disabled, false);
});
