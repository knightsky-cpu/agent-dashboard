// Small synthetic DOM for actual mount/event tests; no browser or dependencies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { mount as machines, stackColumns } from '../../skill/assets/ops/js/machines.js';
import { mount as pipeline } from '../../skill/assets/ops/js/pipeline.js';
import { mount as panels } from '../../skill/assets/ops/js/panels.js';
import { mount as inspector } from '../../skill/assets/ops/js/inspector.js';
import { defaults, load, save, keyAction, step, parseHash } from '../../skill/assets/ops/js/ui-state.js';
import { mount as dock, graphModel } from '../../skill/assets/ops/js/dock.js';
import { mount as ring } from '../../skill/assets/ops/js/ring-view.js';

class Element {
  getContext() { return null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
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
    this.attrs[k] = String(v);
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    if (k === 'hidden') this.hidden = true;
  }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  get parentElement() { return this.parentNode; }
  get offsetWidth() { return this.clientWidth; }
  get offsetHeight() { return this.clientHeight; }
  append(...xs) { for (const x of xs) { x.parentNode = this; this.children.push(x); } }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(x => x !== this); this.parentNode = null; }
  contains(x) { return this === x || this.children.some(c => c.contains(x)); }
  matches(sel) {
    if (sel.includes(',')) return sel.split(',').some(s => this.matches(s.trim()));
    const attrs = [...sel.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)];
    if (!attrs.every(([, k, v]) => this.getAttribute(k) !== null && (v === undefined || this.getAttribute(k) === v))) return false;
    const plain = sel.replace(/\[[^\]]+\]/g, '');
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
  get innerHTML() { return this._html || ''; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  addEventListener(k, fn, capture = false) { ((capture ? this.captureHandlers : this.handlers)[k] ||= new Set()).add(fn); }
  removeEventListener(k, fn, capture = false) { (capture ? this.captureHandlers : this.handlers)[k]?.delete(fn); }
  focus(options) { this.ownerDocument.activeElement = this; this.focusOptions = options; }
}
function dom() {
  const doc = new Element('document', null); doc.ownerDocument = doc;
  doc.createElement = tag => new Element(tag, doc);
  doc.documentElement = doc.createElement('html'); doc.append(doc.documentElement);
  doc.body = doc.createElement('body'); doc.documentElement.append(doc.body);
  doc.defaultView = { scrollX: 0, scrollY: 375, scrollTo(o) { this.scrollX = o.left; this.scrollY = o.top; }, addEventListener: (...args) => doc.addEventListener(...args), removeEventListener: (...args) => doc.removeEventListener(...args), innerWidth: 669, setTimeout, clearTimeout, getComputedStyle: () => ({ fontSize: '16px', getPropertyValue: () => '' }) };
  const el = doc.createElement('div'); doc.body.append(el);
  return { doc, el };
}
function fire(target, type, extra = {}) {
  const e = { target, key: '', preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...extra };
  const path = [];
  for (let n = target; n; n = n.parentNode) path.push(n);
  for (const n of path.slice().reverse()) {
    for (const fn of n.captureHandlers[type] || []) fn(e);
    if (e.stopped) return e;
  }
  for (const n of path) {
    for (const fn of n.handlers[type] || []) fn(e);
    if (e.stopped) break;
  }
  return e;
}
const state = () => ({ machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff', hasProcs: true,
  agents: [{ name: 'lane-1', kind: 'codex', title: 'Synthetic task', desc: 'Synthetic notes', status: 'off', procs: [] },
    { name: 'planner', kind: 'plan', title: 'Synthetic plan', status: 'idle', procs: [] }],
  unrecorded: [{ name: 'scratch', tool: 'claude', proc: { cpu: 4, rss: 1024, n: 1 } }] }],
  hosts: {}, hostMap: {}, pulses: [], breaks: [], log: [], lastId: 0 });
function setup(view = 'pipeline', geometry = null) {
  const { doc, el } = dom(); let ui = defaults();
  const storage = { getItem() { return this.value || null; }, setItem(k, v) { this.value = v; } };
  const ctx = { view, get ui() { return ui; }, now: () => 1000000,
    setUi(patch) { ui = { ...ui, ...patch }; save(storage, ui); }, openInspector() {} };
  if (geometry) doc.defaultView.ResizeObserver = class {
    constructor(callback) { geometry.observe = callback; }
    observe() {} disconnect() { geometry.disconnected = true; }
  };
  const handle = pipeline(el, ctx), s = state();
  if (geometry) {
    doc.defaultView.innerWidth = geometry.viewport;
    const rail = el.querySelector('.pl-rail');
    rail.clientWidth = geometry.width;
    Object.defineProperty(rail, 'clientHeight', { get: () => parseFloat(rail.style.height) || 44 });
    el.querySelector('canvas').getContext = () => geometry.canvas;
    s.machines = geometry.machines;
  }
  handle.render(s);
  return { doc, el, handle, ctx, storage, s, render: () => handle.render(s, new Set(['ui'])) };
}

for (const view of ['pipeline', 'ops']) for (const [width, height] of [[382, 562], [1440, 900]]) {
  test(`LP9: role-card refresh restores focus without scrolling on ${view} at ${width}x${height}`, () => {
    const x = setup(view);
    x.doc.defaultView.innerWidth = width; x.doc.defaultView.innerHeight = height;
    try {
      for (const card of x.el.querySelectorAll('.ag')) {
        const id = card.dataset.id;
        const opener = x.el.querySelectorAll('.ag').find(c => c.dataset.id === id);
        opener.focus();
        if (view === 'pipeline' || width <= 1180) {
          fire(opener, 'click');
          fire(x.el.querySelector('.pl-pop-card [data-close]'), 'click');
          assert.equal(x.doc.activeElement, opener, 'closing the pop-out returns focus to its opener');
        }
        // A live update changes both recorded and inferred card HTML, replacing the focused node.
        for (const agent of x.s.machines[0].agents) agent.title += ' updated';
        x.s.machines[0].unrecorded[0].proc.cpu++;
        x.handle.render(x.s, new Set(['agents']));
        const replacement = x.el.querySelectorAll('.ag').find(c => c.dataset.id === id);
        assert.notEqual(replacement, opener, 'the refresh must actually replace the focused card');
        assert.equal(x.doc.activeElement, replacement, 'keyboard focus stays on the same agent');
        assert.equal(replacement.focusOptions?.preventScroll, true, 'a data refresh must not scroll to the restored card');
      }
    } finally { x.handle.destroy(); }
  });
}

test('LP6: every role header is a keyboard button; focus shows one full-width role, All roles and Escape restore', () => {
  for (const view of ['pipeline', 'ops']) {
    const x = setup(view);
    const buttons = x.el.querySelectorAll('button[data-role-focus]');
    assert.equal(buttons.length, 5);
    for (const b of buttons) {
      b.focus(); fire(b, 'click'); x.render();
      assert.equal(x.ctx.ui.role, b.dataset.roleFocus);
      assert.equal(load(x.storage).role, b.dataset.roleFocus);
      assert.equal(b.getAttribute('aria-pressed'), 'true');
      assert.equal(b.getAttribute('aria-expanded'), 'true');
      assert.equal(x.el.querySelectorAll('.sg').filter(n => !n.hidden).length, 1);
      assert.match(x.el.querySelector('.pl-rh').textContent, new RegExp(b.querySelector('.role-label').textContent));
      const all = x.el.querySelector('[data-all-roles]');
      assert.equal(all.hidden, false);
      fire(all, 'click'); x.render(); assert.equal(x.ctx.ui.role, null);
    }
    const b = buttons[2]; fire(b, 'click'); x.render();
    fire(x.doc.body, 'keydown', { key: 'Escape' }); x.render();
    assert.equal(x.ctx.ui.role, null);
    assert.equal(x.doc.activeElement, b);
    assert.equal(x.el.querySelectorAll('.sg').filter(n => !n.hidden).length, 5);
    x.handle.destroy();
  }
});

test('LP6: Activity collapse persists and retains ports/rate/machine legend even with L hidden', () => {
  const x = setup();
  const b = x.el.querySelector('[data-activity-toggle]'); assert.ok(b);
  fire(b, 'click'); x.render();
  assert.equal(x.ctx.ui.activityCollapsed, true);
  assert.equal(load(x.storage).activityCollapsed, true);
  assert.equal(b.getAttribute('aria-expanded'), 'false');
  assert.equal(x.el.querySelector('.pl-rail').hidden, true);
  assert.match(x.el.querySelector('.pl-bh').textContent, /3 ports/);
  assert.match(x.el.querySelector('.pl-bh').textContent, /No recent events/);
  x.ctx.setUi({ legend: false }); x.render();
  assert.equal(x.el.querySelector('.pl-ml').hidden, false);
  assert.match(x.el.querySelector('.pl-ml').textContent, /Alpha/);
  fire(b, 'click'); x.render();
  assert.equal(x.el.querySelector('.pl-rail').hidden, false);
  x.handle.destroy();
});

test('LP6: log collapse persists, keeps event count and restores expanded rows', () => {
  for (const opts of [{}, { only: ['log'], compact: true }]) {
    const { el } = dom(); let ui = defaults();
    const storage = { getItem() { return this.value; }, setItem(k, v) { this.value = v; } };
    const h = panels(el, { opts, get ui() { return ui; }, setUi(patch) { ui = { ...ui, ...patch }; save(storage, ui); } });
    const s = { ...state(), log: [{ id: 1, host: 'alpha', ts: 10, kind: 'proc.start', text: 'synthetic', provenance: 'observed' }] };
    h.render(s);
    const b = el.querySelector('[data-log-toggle]'); assert.ok(b);
    fire(b, 'click'); h.render(s, new Set(['ui']));
    assert.equal(load(storage).logCollapsed, true);
    assert.equal(el.querySelector('.log').hidden, true);
    assert.equal(b.getAttribute('aria-expanded'), 'false');
    assert.match(el.querySelector('.ph').textContent, /1 event/);
    fire(b, 'click'); h.render(s, new Set(['ui']));
    assert.equal(el.querySelector('.log').hidden, false);
    assert.equal(b.getAttribute('aria-expanded'), 'true');
    h.destroy();
  }
});

test('LP6: native port buttons open the right full card, including inferred; close paths return focus', () => {
  const x = setup();
  const ports = x.el.querySelectorAll('button[data-port]'); assert.equal(ports.length, 3);
  for (const [i, close] of ['escape', 'outside', 'button'].entries()) {
    const p = ports[i]; p.focus(); fire(p, 'click');
    const pop = x.el.querySelector('.pl-popover'); assert.ok(pop && !pop.hidden);
    const dialog = pop.querySelector('[role="dialog"]'); assert.ok(dialog);
    assert.equal(dialog.getAttribute('aria-modal'), 'true');
    assert.ok(dialog.contains(x.doc.activeElement));
    const name = p.dataset.port.includes('scratch') ? 'scratch' : p.dataset.port.includes('planner') ? 'planner' : 'lane-1';
    assert.match(dialog.textContent, new RegExp(name));
    if (name === 'scratch') assert.match(dialog.textContent, /≈|inferred/);
    if (name === 'lane-1') assert.match(dialog.textContent, /Synthetic notes/);
    fire(dialog, 'click'); assert.equal(pop.hidden, false, 'inside tap stays open');
    if (close === 'escape') fire(x.doc.body, 'keydown', { key: 'Escape' });
    else if (close === 'outside') fire(pop, 'click');
    else fire(dialog.querySelector('[data-close]'), 'click');
    assert.equal(pop.hidden, true);
    assert.equal(x.doc.activeElement, p);
  }
  fire(ports[0], 'click'); fire(ports[1], 'click');
  assert.equal(x.el.querySelectorAll('[role="dialog"]').filter(n => !n.closest('.pl-popover').hidden).length, 1);
  x.handle.destroy();
  assert.equal(x.doc.handlers.keydown?.size || 0, 0);
});

const css = name => readFileSync(new URL('../../skill/assets/ops/' + name + '.css', import.meta.url), 'utf8');
const declarations = block => Object.fromEntries([...block.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)/g)].map(([, k, v]) => [k, v.trim()]));
const lum = hex => {
  const rgb = hex.slice(1).match(/../g).map(x => parseInt(x, 16) / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
};
const contrast = (a, b) => (Math.max(lum(a), lum(b)) + .05) / (Math.min(lum(a), lum(b)) + .05);
test('LP6: actual card text tokens meet AA on every card background without state opacity', () => {
  const p = css('pipeline'), vars = { ...declarations(css('theme')), ...declarations(p) };
  const resolve = v => v.startsWith('var(') ? resolve(vars[v.slice(4, -1)]) : v;
  assert.ok(vars['--card-bg'], 'card palette is explicit and tested');
  for (const fg of ['--card-text', '--card-muted', '--card-status', '--card-inferred']) {
    for (const bg of ['--card-bg', '--card-bg-inferred', '--card-bg-pulse']) {
      assert.ok(contrast(resolve(vars[fg]), resolve(vars[bg])) >= 4.5, fg + ' on ' + bg);
    }
  }
  assert.doesNotMatch(p, /\.ag(?:\.s-(?:off|idle)|\.stale)[^{]*\{[^}]*opacity\s*:\s*0?\./);
  assert.match(p, /\.pl \.ag\.s-off[^}]*opacity:1/);
  assert.match(p, /@media\s*\(max-width:\s*900px\)[\s\S]*font-size:\s*(?:13px|\.8125rem)/);
  assert.match(p, /\.pl \.ag\{[^}]*height:auto/);
  assert.doesNotMatch(p, /\.pl \.(?:nm|kd|tt|r4|pr)[^{]*\{[^}]*text-overflow:ellipsis/);
  assert.doesNotMatch(p, /\.pl \.ag \.kd\{display:none/);
});

test('LP6: role focus and collapse CSS keep natural flow; port hit targets and popovers fit width', () => {
  const p = css('pipeline');
  assert.match(p, /\.pl\.role-focused(?:\[data-mode\])? \.pl-cols\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
  assert.match(p, /\.pl\.role-focused \.cards\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
  assert.match(p, /\.pl-port[^}]*min-height:44px/);
  assert.match(p, /\.pl-pop-card[^}]*width:min\(100%,52rem\)/);
  assert.match(css('panels'), /\.pn-log\.is-collapsed[^}]*align-self:start/);
});

test('LP6: role focus overrides band named areas and focused columns at their actual specificity', () => {
  const p = css('pipeline');
  assert.match(p, /\.pl\.role-focused\[data-mode\] \.pl-cols\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
  assert.match(p, /\.pl\.role-focused\[data-mode\] \.sg\[data-role\]\{[^}]*grid-area:auto/);
});

test('LP6: collapsing an empty or disabled log still shows the event count', () => {
  const { el } = dom(); let ui = { ...defaults(), logCollapsed: true };
  const h = panels(el, { get ui() { return ui; } });
  h.render(state());
  assert.match(el.querySelector('.ph').textContent, /0 events/);
  h.render({ ...state(), collector: false });
  assert.match(el.querySelector('.ph').textContent, /0 events.*feed off/);
  h.destroy();
});

test('LP6: native button labels use valid phrasing content with role heading semantics', () => {
  for (const view of ['pipeline', 'ops']) {
    const x = setup(view), buttons = x.el.querySelectorAll('button[data-role-focus]');
    assert.equal(buttons.length, 5, 'all five native role buttons exist');
    for (const b of buttons) {
      assert.equal(b.parentNode.tagName, 'H3', 'native heading contains the button');
      assert.ok(b.querySelector('h3') === null, 'button content is phrasing');
      assert.ok(b.querySelector('[role="heading"]') === null, 'no heading flattened inside a button');
      assert.equal(b.getAttribute('type'), 'button');
      assert.ok(b.querySelector('.role-label').textContent.length > 0);
    }
    x.handle.destroy();
  }
});

test('LP6c: Agent ports has a named group for populated and empty rosters', () => {
  for (const view of ['pipeline', 'ops']) {
    const x = setup(view), group = x.el.querySelector('.pl-ports');
    assert.equal(group.getAttribute('role'), 'group');
    assert.equal(group.getAttribute('aria-label'), 'Agent ports');
    assert.equal(group.querySelectorAll('button[data-port]').length, 3);
    x.s.machines = []; x.handle.render(x.s, new Set(['machines']));
    assert.equal(group.getAttribute('role'), 'group');
    assert.equal(group.querySelectorAll('button[data-port]').length, 0);
    x.handle.destroy();
  }
});

// Bind the page's actual listener alongside pipeline's actual capture listener.
// status.js is server-generated, so evaluate only the key wiring as ops-responsive does.
function pageKeys(x) {
  const source = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
  const start = source.indexOf("doc.addEventListener('keydown',"), end = source.indexOf("addEventListener('hashchange'", start);
  let open = null;
  x.ctx.selected = () => open;
  x.ctx.openInspector = ref => { open = ref; };
  const inspEl = x.doc.createElement('section'); x.doc.body.append(inspEl);
  vm.runInNewContext(source.slice(start, end), {
    doc: x.doc, plan: { view: x.ctx.view }, keyAction, step, inspEl,
    get ui() { return x.ctx.ui; }, get open() { return open; },
    setUi: patch => x.ctx.setUi(patch), openInspector: x.ctx.openInspector,
  });
  return inspEl;
}

for (const view of ['ops', 'pipeline']) test(`LP8b: page shortcuts leave an open ${view} pop-out and its focus alone`, () => {
  const x = setup(view); pageKeys(x);
  fire(x.el.querySelector('[data-port]'), 'click');
  const before = JSON.stringify(x.ctx.ui), focus = x.doc.activeElement;
  for (const key of ['f', 'h', 't', 'r', 'g', 'l', 'F', 'H', 'T', 'R', 'G', 'L', '0', '1', '9']) {
    fire(focus, 'keydown', { key }); x.render();
    assert.equal(JSON.stringify(x.ctx.ui), before, key + ' must not change page state');
    assert.equal(x.doc.activeElement, focus);
    assert.equal(x.el.querySelector('.pl-popover').hidden, false);
  }
  const tab = fire(focus, 'keydown', { key: 'Tab' });
  assert.equal(tab.defaultPrevented, true, 'existing pop-out Tab loop remains');
  fire(x.doc.activeElement, 'keydown', { key: 'Escape' });
  assert.equal(x.el.querySelector('.pl-popover').hidden, true);
  fire(x.doc.activeElement, 'keydown', { key: 'l' });
  assert.equal(x.ctx.ui.legend, false, 'closed dialog no longer blocks page keys');
  x.handle.destroy();
});

test('LP8b: inspector sheets block page shortcuts while side inspectors and closed sheets allow them', () => {
  const x = setup('ops'), el = pageKeys(x), win = x.doc.defaultView;
  const handle = inspector(el, x.ctx);
  x.ctx.openInspector({ type: 'machine', id: 'alpha', kbd: true }); handle.render(x.s);
  const before = JSON.stringify(x.ctx.ui), focus = x.doc.activeElement;
  for (const key of ['f', 't', 'r', 'g', 'l', '0', '1', '9']) {
    fire(focus, 'keydown', { key });
    assert.equal(JSON.stringify(x.ctx.ui), before, key + ' must not change page state');
    assert.equal(x.doc.activeElement, focus);
  }
  fire(focus, 'keydown', { key: 'Escape' }); handle.render(x.s);
  assert.equal(el.hidden, true, 'Escape still closes the inspector first');
  fire(x.doc.body, 'keydown', { key: 'l' }); assert.equal(x.ctx.ui.legend, false);
  x.ctx.openInspector({ type: 'machine', id: 'alpha' }); handle.render(x.s);
  win.innerWidth = 1181; fire(x.doc, 'resize');
  fire(x.doc.body, 'keydown', { key: 'r' }); assert.equal(x.ctx.ui.mode, 'ring', 'side inspector permits shortcuts');
  win.innerWidth = 1180; fire(x.doc, 'resize');
  fire(x.doc.body, 'keydown', { key: 't' }); assert.equal(x.ctx.ui.mode, 'ring', 'sheet boundary resumes after resize');
  handle.destroy();
  fire(x.doc.body, 'keydown', { key: 't' }); assert.equal(x.ctx.ui.mode, 'holo', 'unmount releases modal boundary');
  x.handle.destroy();
});

test('LP6c: ops Escape restores max before clearing a remembered role', () => {
  for (const prior of ['expanded', 'collapsed']) {
    const x = setup('ops'); pageKeys(x);
    x.ctx.setUi({ role: 'build', state: prior }); x.render();
    assert.equal(load(x.storage).role, 'build');
    fire(x.doc.body, 'keydown', { key: 'f' }); x.render();
    assert.equal(x.ctx.ui.state, 'max');
    x.doc.body.focus();
    const first = fire(x.doc.body, 'keydown', { key: 'Escape' }); x.render();
    assert.equal(first.stopped, undefined, 'capture passes Escape to the dock');
    assert.equal(x.ctx.ui.state, prior, 'first Escape restores the previous dock state');
    assert.equal(x.ctx.ui.role, 'build');
    assert.equal(x.doc.activeElement, x.doc.body, 'role focus does not move behind the dock');
    fire(x.doc.body, 'keydown', { key: 'Escape' }); x.render();
    assert.equal(x.ctx.ui.role, null);
    assert.equal(x.ctx.ui.state, prior);
    assert.equal(x.doc.activeElement, x.el.querySelector('[data-role-focus="build"]'));
    x.handle.destroy();
    assert.equal(x.doc.captureHandlers.keydown.size, 0, 'capture listener is removed');
  }
});

test('LP6c: Escape closes pop-out, inspector, max, then role one at a time regardless of inspector focus', () => {
  for (const inside of [false, true]) {
    const x = setup('ops'), insp = pageKeys(x);
    x.ctx.setUi({ role: 'build' });
    fire(x.doc.body, 'keydown', { key: 'f' });
    x.ctx.openInspector({ type: 'machine', id: 'alpha' });
    fire(x.el.querySelector('[data-port]'), 'click');
    fire(x.doc.body, 'keydown', { key: 'Escape' });
    assert.equal(x.el.querySelector('.pl-popover').hidden, true);
    assert.ok(x.ctx.selected()); assert.equal(x.ctx.ui.state, 'max'); assert.equal(x.ctx.ui.role, 'build');
    (inside ? insp : x.doc.body).focus();
    fire(x.doc.activeElement, 'keydown', { key: 'Escape' });
    assert.equal(x.ctx.selected(), null, 'inspector closes before restoring max');
    assert.equal(x.ctx.ui.state, 'max'); assert.equal(x.ctx.ui.role, 'build');
    fire(x.doc.body, 'keydown', { key: 'Escape' });
    assert.equal(x.ctx.ui.state, 'expanded'); assert.equal(x.ctx.ui.role, 'build');
    fire(x.doc.body, 'keydown', { key: 'Escape' });
    assert.equal(x.ctx.ui.role, null);
    x.handle.destroy();
  }
});

test('LP6: Escape dismisses only the popover before role focus, leaves inspector shortcuts intact', () => {
  const x = setup();
  const role = x.el.querySelector('[data-role-focus="build"]'); fire(role, 'click'); x.render();
  fire(x.el.querySelector('[data-port]'), 'click');
  const event = fire(x.doc.body, 'keydown', { key: 'Escape' });
  assert.equal(event.defaultPrevented, true);
  assert.equal(x.ctx.ui.role, 'build');
  x.ctx.selected = () => ({ type: 'machine', id: 'alpha' });
  const other = fire(x.doc.body, 'keydown', { key: 'Escape' });
  assert.equal(other.defaultPrevented, undefined);
  assert.equal(x.ctx.ui.role, 'build');
  const main = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
  assert.match(main, /doc.addEventListener\('keydown', e => \{\s*if \(e.defaultPrevented\) return;/);
  x.handle.destroy();
});

test('LP6: popovers refresh, keep keyboard focus, close on agent removal and survive port replacement', () => {
  const x = setup();
  const port = x.el.querySelectorAll('[data-port]').find(p => p.dataset.port.includes('lane-1'));
  fire(port, 'click');
  const close = x.el.querySelector('.pl-pop-card [data-close]');
  fire(close, 'keydown', { key: 'Tab' }); assert.equal(x.doc.activeElement, close);
  fire(close, 'keydown', { key: 'Tab', shiftKey: true }); assert.equal(x.doc.activeElement, close);
  x.s.machines[0].agents[0].desc = 'Changed synthetic notes';
  x.handle.render(x.s, new Set(['agents']));
  assert.match(x.el.querySelector('.pl-pop-card').textContent, /Changed synthetic notes/);
  assert.ok(x.el.querySelector('.pl-pop-card').contains(x.doc.activeElement));
  x.s.machines[0].color = '#a6ff00';
  x.handle.render(x.s, new Set(['machines']));
  fire(x.doc.body, 'keydown', { key: 'Escape' });
  assert.equal(x.doc.activeElement.dataset.port, port.dataset.port);
  assert.ok(x.el.contains(x.doc.activeElement));
  fire(x.doc.activeElement, 'click');
  x.s.machines[0].agents = [];
  x.handle.render(x.s, new Set(['agents']));
  assert.equal(x.el.querySelector('.pl-popover').hidden, true);
  assert.equal(x.doc.activeElement, x.el.querySelector('[data-activity-toggle]'));
  x.handle.destroy();
});

test('LP6: role Escape retains modifier, repeat and editable shortcut exclusions', () => {
  const x = setup(); x.ctx.setUi({ role: 'build' }); x.render();
  for (const extra of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { repeat: true }]) {
    fire(x.doc.body, 'keydown', { key: 'Escape', ...extra });
    assert.equal(x.ctx.ui.role, 'build');
  }
  const input = x.doc.createElement('input'); x.el.append(input);
  fire(input, 'keydown', { key: 'Escape' });
  assert.equal(x.ctx.ui.role, 'build');
  x.handle.destroy();
});

test('LP6: L still hides the expanded Activity legend; collapsed summary retains its machine key', () => {
  const x = setup(); x.ctx.setUi({ legend: false }); x.render();
  assert.equal(x.el.querySelector('.pl-ml').hidden, true);
  x.ctx.setUi({ activityCollapsed: true }); x.render();
  assert.equal(x.el.querySelector('.pl-ml').hidden, false);
  x.ctx.setUi({ activityCollapsed: false }); x.render();
  assert.equal(x.el.querySelector('.pl-ml').hidden, true);
  x.handle.destroy();
});


// Record actual draw calls from mount(), rather than duplicating its geometry algorithm.
function geometrySetup(view, width, viewport = width + 24, count = 15) {
  const strokes = [], dots = [];
  let path = [];
  const canvas = { setTransform() {}, clearRect() { strokes.length = 0; dots.length = 0; },
    beginPath() { path = []; }, moveTo(x, y) { path.push([x, y]); }, lineTo(x, y) { path.push([x, y]); },
    stroke() { strokes.push({ points: path.slice(), color: this.strokeStyle }); },
    arc(x, y) { dots.push([x, y]); }, fill() {}, fillText() {}, setLineDash() {} };
  const machines = ['alpha', 'bravo', 'charlie'].map((id, mi) => ({ id, name: id, color: ['#00e5ff', '#a6ff00', '#ff7a2f'][mi],
    agents: Array.from({ length: count }, (_, i) => i).filter(i => i % 3 === mi)
      .map(i => ({ name: 'lane-' + i, kind: 'codex', status: 'idle', procs: [] })) }));
  const geometry = { width, viewport, machines, canvas, strokes, dots };
  const x = setup(view, geometry);
  return { ...x, geometry };
}
function assertJoined(x, minimum = 44) {
  const rail = x.el.querySelector('.pl-rail'), ports = x.el.querySelectorAll('[data-port]');
  const close = (a, b) => Math.abs(a - b) < .001;
  const rects = [];
  for (const port of ports) {
    assert.ok(rail.contains(port), 'port is over the canvas rail, not in a detached list');
    const [left, top, width, height] = ['left', 'top', 'width', 'height'].map(k => parseFloat(port.style[k]));
    assert.ok([left, top, width, height].every(Number.isFinite), 'port has CSSOM geometry');
    assert.ok(width >= minimum && height >= minimum, 'target is at least ' + minimum + ' CSS px');
    assert.ok(left >= 0 && top >= 0 && left + width <= rail.clientWidth + .001 && top + height <= rail.clientHeight + .001, 'port fits rail');
    const onEdge = ([a, b]) => (close(a, left + width / 2) && close(b, top + height))
      || (close(a, left + width) && close(b, top + height / 2));
    const connector = x.geometry.strokes.find(s => s.color === '#6d7bd0' && s.points.length === 2 && s.points.some(onEdge));
    assert.ok(connector, 'trunk connector ends exactly on button edge');
    const junction = connector.points.find(p => !onEdge(p));
    assert.ok(x.geometry.dots.some(p => close(p[0], junction[0]) && close(p[1], junction[1])), 'connector meets drawn trunk junction');
    const member = x.geometry.strokes.find(s => s.color === port.dataset.c && s.points.some(p => close(p[0], junction[0]) && close(p[1], junction[1])));
    assert.ok(member, 'its machine lane meets the same junction');
    assert.equal(port.getAttribute('aria-haspopup'), 'dialog');
    assert.equal(port.getAttribute('style'), null, 'no markup style attribute');
    rects.push({ left, top, width, height });
  }
  for (const [i, a] of rects.entries()) for (const b of rects.slice(i + 1)) {
    assert.ok(a.left + a.width <= b.left || b.left + b.width <= a.left || a.top + a.height <= b.top || b.top + b.height <= a.top, 'targets do not overlap');
  }
  return rects;
}
for (const [width, viewport] of [[296, 320], [358, 382], [538, 562], [645, 669], [762, 786], [927, 951], [1416, 1440]]) {
  test('LP6b: joined full-width ports and minimum targets at ' + viewport + 'px', () => {
    const x = geometrySetup('pipeline', width, viewport);
    const rects = assertJoined(x);
    assert.ok(Math.max(...rects.map(r => r.left + r.width)) >= width - 8, 'drawing reaches the far edge');
    if (width === 358) assert.ok(new Set(rects.map(r => r.top)).size > 1, 'narrow ports wrap with their bus');
    x.handle.destroy();
  });
}
test('LP6b: resize, observer, roster changes and collapse/reopen keep buttons joined on both surfaces', () => {
  for (const view of ['pipeline', 'ops']) {
    const x = geometrySetup(view, 358, 382);
    assertJoined(x);
    const rail = x.el.querySelector('.pl-rail');
    rail.clientWidth = 927; x.doc.defaultView.innerWidth = 951;
    x.handle.resize(951, 669); assertJoined(x);
    rail.clientWidth = 296; x.geometry.observe(); assertJoined(x);
    x.s.machines[0].agents.push({ name: 'lane-extra', kind: 'build', status: 'idle', procs: [] });
    x.handle.render(x.s, new Set(['agents']));
    assert.equal(assertJoined(x).length, 16);
    x.ctx.setUi({ activityCollapsed: true }); x.render();
    assert.equal(rail.hidden, true);
    rail.clientWidth = 538; x.geometry.observe();
    x.ctx.setUi({ activityCollapsed: false }); x.render(); assertJoined(x);
    x.handle.destroy(); assert.equal(x.geometry.disconnected, true);
  }
});
test('LP6b: desktop ops column uses joined vertical targets sized from the roster', () => {
  const x = geometrySetup('ops', 152, 1440);
  x.handle.resize(1416, 900);
  const rects = assertJoined(x);
  assert.ok(new Set(rects.map(r => r.top)).size === 15);
  x.handle.destroy();
});

test('LP6c: ops band row budgets the header, joined rail and key above the old viewport breakpoint', () => {
  for (const viewport of [1181, 1194, 1259]) {
    const x = geometrySetup('ops', 830, viewport, 16);
    x.handle.resize(830, 600);
    assert.equal(x.el.querySelector('.pl').dataset.mode, 'band');
    const rects = assertJoined(x);
    assert.equal(new Set(rects.map(r => r.top)).size, 2, 'sixteen ports wrap over two bus rows');
    const rail = x.el.querySelector('.pl-rail').clientHeight;
    // Synthetic wrapped header/key measurements, with the actual rail from mount().
    // This is a row-budget/source regression, not a browser layout measurement.
    const header = 44 + 2 * 11 * 1.4 + 8, key = 3 * 11 * 1.35 + 4;
    const needed = header + rail + key;
    const p = css('pipeline');
    const rowRule = p.match(/\.pl\[data-mode="band"\],\.pl\[data-mode="stack"\]\{([^}]+)\}/)[1];
    const rowSpec = rowRule.match(/grid-template-rows:([^;]+)/)[1];
    const available = rowSpec === 'auto auto' ? needed : parseFloat(x.el.querySelector('.pl').style['--ah']);
    assert.ok(available >= needed, `bus row ${available}px must contain header + rail + key ${needed}px`);
    x.handle.destroy();
  }
});


test('LP6b: actual wide and narrow button rectangles retain at least 44px targets', () => {
  for (const width of [296, 927]) {
    const x = geometrySetup('pipeline', width);
    for (const port of x.el.querySelectorAll('[data-port]')) {
      assert.ok(parseFloat(port.style.width) >= 44 && parseFloat(port.style.height) >= 44, 'button target geometry is missing or undersized');
    }
    x.handle.destroy();
  }
});


test('LP6b: replacing port markup for a machine label change keeps its geometry', () => {
  const x = geometrySetup('pipeline', 358, 382);
  const old = x.el.querySelector('[data-port]');
  x.s.machines[0].name = 'New synthetic label';
  x.handle.render(x.s, new Set(['machines']));
  assert.notEqual(x.el.querySelector('[data-port]'), old);
  assertJoined(x);
  x.handle.destroy();
});
test('LP6b: CSS keeps the rail at its roster height and overlays native targets without shrinking them', () => {
  const p = css('pipeline');
  assert.match(p, /^\.pl-rail\{[^}]*flex:none/m);
  assert.match(p, /\.pl \.pl-ports\{[^}]*position:absolute;inset:0/);
  assert.match(p, /\.pl-port\{[^}]*position:absolute;box-sizing:border-box/);
  assert.match(p, /\.pl-port\.prov-inferred\{[^}]*border-style:dashed/);
  assert.doesNotMatch(p, /\.pl-port\.stale\{[^}]*border-color:/, 'stale borders must not override inferred orange');
});

// Resolve the small set of port class rules and their palette, including sRGB border mixes.
function portStyle(port) {
  const p = css('pipeline'), vars = { ...declarations(css('theme')), ...declarations(p) };
  const resolve = value => {
    if (value.startsWith('var(')) return resolve(vars[value.slice(4, -1)]);
    const mix = value.match(/^color-mix\(in srgb,(var\(--[\w-]+\)) (\d+)%,(var\(--[\w-]+\))\)$/);
    if (!mix) return value;
    const a = resolve(mix[1]).slice(1).match(/../g).map(v => parseInt(v, 16));
    const b = resolve(mix[3]).slice(1).match(/../g).map(v => parseInt(v, 16));
    return '#' + a.map((v, i) => Math.round(v * Number(mix[2]) / 100 + b[i] * (1 - Number(mix[2]) / 100)).toString(16).padStart(2, '0')).join('');
  };
  const result = {}, priority = {};
  for (const [, selector, body] of (css('theme') + '\n' + p).matchAll(/(?:^|\n)(\.(?:pl-port|prov-inferred)[^{}]*)\{([^{}]*)\}/g)) {
    const excluded = [...selector.matchAll(/:not\(([^)]+)\)/g)].some(([, s]) => port.matches(s));
    if (excluded || !port.matches(selector.replace(/:not\([^)]+\)/g, ''))) continue;
    const specificity = [...selector.matchAll(/\.[\w-]+/g)].length;
    for (const declaration of body.split(';')) {
      const [key, value] = declaration.split(':');
      const rank = specificity + (value?.includes('!important') ? 1000 : 0);
      if (!key || !value || (priority[key] ?? -1) > rank) continue;
      priority[key] = rank; result[key] = resolve(value.replace('!important', '').trim());
    }
  }
  result.background = resolve(vars['--card-bg']);
  return result;
}

test('LP6c: stale reported and inferred ports look stale while keeping AA text and orange inference', () => {
  for (const view of ['pipeline', 'ops']) {
    const x = setup(view), fresh = new Map();
    for (const p of x.el.querySelectorAll('[data-port]')) fresh.set(p.dataset.port, portStyle(p));
    x.s.hostMap = { synthetic: 'alpha' };
    x.s.hosts = { alpha: { hostId: 'synthetic', stale: true, staleSince: 900 } };
    x.handle.render(x.s, new Set(['hosts']));
    const ports = x.el.querySelectorAll('[data-port]');
    assert.ok(ports.some(p => p.classList.contains('prov-inferred')));
    assert.ok(ports.some(p => !p.classList.contains('prov-inferred')));
    for (const p of ports) {
      assert.ok(p.classList.contains('stale'));
      const before = fresh.get(p.dataset.port), after = portStyle(p);
      assert.notEqual(after.color, before.color, 'stale port text differs from fresh text');
      assert.ok(contrast(after.color, after.background) >= 4.5, 'stale port text meets AA');
      assert.match(p.getAttribute('aria-label'), /stale since/);
      assert.notEqual(after['border-color'], before['border-color'], 'stale border is dimmed');
      if (p.classList.contains('prov-inferred')) {
        assert.equal(after['border-style'], 'dashed');
        assert.ok(lum(after['border-color']) < lum(before['border-color']));
        const [r, g, b] = after['border-color'].slice(1).match(/../g).map(v => parseInt(v, 16));
        assert.ok(r > g && g > b, 'dimmed inferred border stays orange');
        assert.match(p.textContent, /≈/);
      }
    }
    x.handle.destroy();
  }
});


// Preservation coverage for the changed highlight geometry; event eligibility remains store-owned.
test('LP6b coverage: observed machine pulses light every wrapped segment, stale pulses light nothing', () => {
  for (const stale of [false, true]) {
    const x = geometrySetup('pipeline', 296, 320);
    const agents = x.s.machines.flatMap(m => m.agents);
    x.s.machines[0].agents = agents;
    x.s.machines[1].agents = []; x.s.machines[2].agents = [];
    x.s.hostMap = { synthetic: 'alpha' }; x.s.hosts = { alpha: { hostId: 'synthetic', stale } };
    x.s.pulses = [{ id: 1, at: 1000000, host: 'alpha' }]; x.s.lastId = 1;
    x.handle.render(x.s, new Set(['agents', 'hosts', 'pulses']));
    assert.equal(x.el.querySelectorAll('.pl-fx .lane').length, stale ? 0 : 3);
    x.handle.destroy();
  }
});
test('LP6b coverage: empty rosters and larger root fonts retain finite, non-overlapping geometry', () => {
  const x = geometrySetup('pipeline', 296, 320);
  x.doc.defaultView.getComputedStyle = () => ({ fontSize: '20px', getPropertyValue: () => '' });
  x.handle.resize(320, 562); assertJoined(x);
  const oldHeight = x.el.querySelector('.pl-rail').clientHeight;
  x.s.machines = []; x.handle.render(x.s, new Set(['machines']));
  assert.equal(x.el.querySelectorAll('[data-port]').length, 0);
  assert.ok(x.el.querySelector('.pl-rail').clientHeight < oldHeight);
  x.handle.destroy();
});


test('LP6b: machine ids matching inherited object names retain joined geometry', () => {
  const x = geometrySetup('pipeline', 358, 382);
  x.s.machines[0].id = '__proto__';
  x.handle.render(x.s, new Set(['machines']));
  assertJoined(x);
  x.handle.destroy();
});


for (const view of ['pipeline', 'ops']) for (const width of [320, 382, 669, 1180, 1181, 1440]) {
  test(`LP7: role activation on ${view} at ${width}px chooses the right details and returns focus`, () => {
    const x = setup(view); x.doc.defaultView.innerWidth = width;
    let selected = null; x.ctx.openInspector = ref => { selected = ref; };
    for (const c of x.el.querySelectorAll('.ag')) for (const key of [null, 'Enter', ' ']) {
      c.focus(); fire(c, key ? 'keydown' : 'click', key ? { key } : {});
      const pop = x.el.querySelector('.pl-popover'), dialog = x.el.querySelector('.pl-pop-card');
      if (view === 'ops' && width > 1180) {
        assert.equal(pop.hidden, true); assert.equal(selected.name, c.dataset.id.split('|').at(-1));
        assert.equal(selected.type, c.classList.contains('prov-inferred') ? 'unrecorded' : 'agent');
      } else {
        assert.equal(pop.hidden, false, 'role card opens port pop-out');
        assert.match(dialog.textContent, new RegExp(c.dataset.id.split('|').at(-1)));
        if (c.classList.contains('prov-inferred')) assert.match(dialog.textContent, /≈.*not in records/);
        assert.equal(x.el.querySelectorAll('.pl-pop-card').length, 1);
        fire(dialog.querySelector('[data-close]'), 'click');
        assert.equal(pop.hidden, true); assert.equal(x.doc.activeElement === c, true, 'focus returns to opening card');
      }
    }
    x.handle.destroy();
  });
}

test('LP7: role focus returns to its replacement card even with Activity collapsed', () => {
  const x = setup(); x.ctx.setUi({ activityCollapsed: true }); x.render();
  const card = x.el.querySelector('.ag'); fire(card, 'click');
  x.s.machines[0].agents[1].title = 'Changed synthetic plan';
  x.handle.render(x.s, new Set(['agents']));
  const replacement = x.el.querySelectorAll('.ag').find(c => c.dataset.id === card.dataset.id);
  assert.equal(replacement !== card, true, 'role markup was replaced');
  fire(x.doc.body, 'keydown', { key: 'Escape' });
  assert.equal(x.doc.activeElement === replacement, true, 'focus returns to current role card');
  x.handle.destroy();
});

for (const opener of ['[data-port]', '.ag']) for (const how of ['button', 'backdrop', 'escape', 'roster', 'unmount']) {
  test(`LP7: ${opener} pop-out scroll lock releases on ${how} and restores the page`, () => {
    const x = setup(), win = x.doc.defaultView, root = x.doc.documentElement;
    win.scrollX = 3; win.scrollY = 487;
    const target = x.el.querySelector(opener); fire(target, 'click');
    assert.equal(root.classList.contains('card-open'), true);
    assert.equal(root.style.getPropertyValue('--card-scroll-top'), '-487px');
    // A second activation must not acquire a second lock.
    fire(target, 'click');
    win.scrollX = 0; win.scrollY = 0;
    if (how === 'button') fire(x.el.querySelector('.pl-pop-card [data-close]'), 'click');
    if (how === 'backdrop') fire(x.el.querySelector('.pl-popover'), 'click');
    if (how === 'escape') fire(x.doc.body, 'keydown', { key: 'Escape' });
    if (how === 'roster') { x.s.machines = []; x.handle.render(x.s, new Set(['machines'])); }
    if (how === 'unmount') x.handle.destroy();
    assert.equal(root.classList.contains('card-open'), false);
    assert.equal(root.style.getPropertyValue('--card-scroll-top'), '');
    assert.equal(win.scrollY, 487); assert.equal(win.scrollX, 3);
    if (how !== 'unmount') x.handle.destroy();
  });
}

function sheetInspector(x) {
  const el = x.doc.createElement('section'); x.doc.body.append(el);
  let ref = { type: 'machine', id: 'alpha' };
  const handle = inspector(el, { selected: () => ref, openInspector(r) { ref = r; } });
  const render = () => {
    // Supply the global used by the base inspector too, so RED fails on behavior rather than setup.
    const previous = globalThis.document;
    globalThis.document = x.doc;
    try { handle.render(x.s); }
    finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
  };
  render();
  return { el, handle, render, select(r) { ref = r; render(); } };
}
for (const how of ['button', 'escape', 'roster', 'unmount', 'resize']) {
  test(`LP7: inspector sheet releases page lock on ${how}`, () => {
    const x = setup(), win = x.doc.defaultView, root = x.doc.documentElement;
    const y = win.scrollY, ins = sheetInspector(x);
    assert.equal(root.classList.contains('card-open'), true);
    win.scrollY = 0;
    if (how === 'button') { fire(ins.el.querySelector('[data-close]'), 'click'); ins.render(); }
    if (how === 'escape') { ins.select(null); } // page Escape calls openInspector(null).
    if (how === 'roster') { x.s.machines = []; ins.render(); }
    if (how === 'unmount') ins.handle.destroy();
    if (how === 'resize') { win.innerWidth = 1181; fire(x.doc, 'resize'); }
    assert.equal(root.classList.contains('card-open'), false);
    assert.equal(win.scrollY, y);
    ins.handle.destroy(); x.handle.destroy();
  });
}

test('LP7: overlapping sheet and pop-out keep one page position until both close', () => {
  const x = setup(), root = x.doc.documentElement, win = x.doc.defaultView;
  const y = win.scrollY;
  // Establish both layers without clicking through an existing modal sheet.
  fire(x.el.querySelector('[data-port]'), 'click');
  const ins = sheetInspector(x);
  win.scrollY = 0;
  fire(x.doc.body, 'keydown', { key: 'Escape' });
  assert.equal(root.classList.contains('card-open'), true);
  ins.select(null);
  assert.equal(root.classList.contains('card-open'), false); assert.equal(win.scrollY, y);
  ins.handle.destroy(); x.handle.destroy();
});

test('LP7: side inspector stays unlocked and becomes a locked sheet on resize', () => {
  const x = setup('ops'), root = x.doc.documentElement, win = x.doc.defaultView;
  win.innerWidth = 1440; const ins = sheetInspector(x);
  assert.equal(root.classList.contains('card-open'), false);
  win.innerWidth = 1180; fire(x.doc, 'resize');
  assert.equal(root.classList.contains('card-open'), true);
  ins.handle.destroy(); assert.equal(root.classList.contains('card-open'), false);
  x.handle.destroy();
});

test('LP7: CSS puts scrolling inside the bounded card with safe-area clearance and wrapped events', () => {
  const p = css('pipeline'), chrome = css('chrome');
  const card = p.match(/\.pl \.pl-pop-card\{([^}]+)\}/)[1];
  assert.match(card, /overflow-y:auto/); assert.match(card, /overscroll-behavior:contain/);
  assert.match(card, /max-height:calc\(100dvh - /); assert.match(card, /safe-area-inset-bottom/);
  assert.match(card, /box-sizing:border-box/);
  assert.doesNotMatch(card, /margin:auto|max-height:none/);
  const overlay = p.match(/\.pl-popover\{([^}]+)\}/)[1];
  assert.match(overlay, /safe-area-inset-bottom/); assert.match(overlay, /box-sizing:border-box/);
  assert.match(chrome, /html\.card-open[^{}]*\{[^}]*overflow:hidden/);
  assert.match(chrome, /html\.card-open body\{[^}]*position:fixed[^}]*top:var\(--card-scroll-top/);
  const insp = chrome.match(/\.insp\{([^}]+)\}/)[1];
  assert.match(insp, /overscroll-behavior:contain/);
  const sheet = [...chrome.matchAll(/\.insp\{([^}]+)\}/g)].at(-1)[1];
  assert.match(sheet, /bottom:calc\([^;]*safe-area-inset-bottom/);
  assert.match(sheet, /box-sizing:border-box/);
  const spans = chrome.match(/\.evl li span\{([^}]+)\}/)[1];
  assert.match(spans, /white-space:normal/); assert.match(spans, /overflow-wrap:anywhere/);
  assert.doesNotMatch(spans, /ellipsis|overflow:hidden/);
  assert.match(chrome, /\.evl li>span:only-child\{grid-column:1\/-1/);
});

test('LP8b: winning expanded inspector sheet height clears both safe areas even on a short phone', () => {
  // Source/cascade arithmetic only. Browser scrolling and WebKit remain lead-owned checks.
  const rules = [...(css('chrome') + '\n' + css('dock')).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => ['.insp', 'html.dk-max .insp'].includes(selector.trim()));
  for (const dynamic of [false, true]) for (const height of [320, 382, 562]) for (const rem of [16, 20]) {
    let winner = '', specificity = -1;
    for (const [, selector, block] of rules) {
      const score = selector.trim() === 'html.dk-max .insp' ? 2 : 1;
      for (const [, value] of block.matchAll(/(?:^|;)\s*max-height:([^;]+)/g)) {
        if (!dynamic && value.includes('dvh')) continue;
        if (score >= specificity) { winner = value; specificity = score; }
      }
    }
    const numeric = winner.replace(/env\(safe-area-inset-top,0px\)/g, '44')
      .replace(/env\(safe-area-inset-bottom,0px\)/g, '34')
      .replace(/([\d.]+)(?:dvh|vh)/g, (_, n) => Number(n) * height / 100)
      .replace(/([\d.]+)rem/g, (_, n) => Number(n) * rem);
    const cap = vm.runInNewContext(numeric, { min: Math.min, calc: n => n });
    const bottom = 4.5 * rem + 34, top = height - bottom - cap;
    assert.ok(top >= 44 + rem, `top ${top}px intrudes into safe area with ${winner}`);
    assert.ok(cap > 0 && cap <= .72 * height);
  }
});

test('LP7: layout never writes the unused --ah property on either surface', () => {
  for (const view of ['pipeline', 'ops']) {
    const x = setup(view); x.handle.resize(830, 600);
    assert.equal(x.el.querySelector('.pl').style.getPropertyValue('--ah'), '');
    x.handle.destroy();
  }
});


test('LP7: dock-less views reject F and incoming max hashes so one Escape clears the role', () => {
  const source = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
  const start = source.indexOf('let ui = load('), end = source.indexOf('// ---------- reduced motion', start);
  const keys = source.indexOf("doc.addEventListener('keydown',"), hashEnd = source.indexOf('setInterval(', keys);
  for (const view of ['pipeline', 'machines', 'accounts']) for (const initialHash of ['', '#state=max']) {
    const x = setup(view), handlers = {};
    const sandbox = {
      load, save, parseHash, keyAction, step, store: x.storage,
      location: { hash: initialHash }, innerWidth: 669, innerHeight: 786, root: x.doc.documentElement,
      plan: { view }, widthTier: () => 'narrow', dirty: new Set(), loop: { request() {} },
      doc: { addEventListener: (k, fn) => { handlers[k] = fn; } },
      addEventListener: (k, fn) => { handlers[k] = fn; }, open: null,
    };
    const api = vm.runInNewContext(source.slice(start, end) + source.slice(keys, hashEnd) + '\n({get:()=>ui,setUi})', sandbox);
    assert.notEqual(api.get().state, 'max', 'initial hash must not hide a max state');
    api.setUi({ role: 'build' });
    handlers.keydown({ key: 'f', preventDefault() {} });
    assert.notEqual(api.get().state, 'max', 'F has no dock to maximise');
    sandbox.location.hash = '#state=max'; handlers.hashchange();
    assert.notEqual(api.get().state, 'max', 'hashchange has no dock to maximise');
    // Use pipeline's actual capture listener with the page state, not its unrelated stored UI.
    x.ctx.setUi(api.get());
    fire(x.doc.body, 'keydown', { key: 'Escape' });
    if (view === 'pipeline') assert.equal(x.ctx.ui.role, null);
    x.handle.destroy();
  }
});

test('LP8: every port and role pop-out open starts at the top, including reopening the same card', () => {
  const x = setup(), dialog = x.el.querySelector('.pl-pop-card');
  for (const selector of ['[data-port]', '.ag']) for (const target of x.el.querySelectorAll(selector)) {
    dialog.scrollTop = 217; dialog.scrollLeft = 9;
    fire(target, 'click');
    assert.equal(dialog.scrollTop, 0, 'new open starts at top');
    assert.equal(dialog.scrollLeft, 0, 'new open starts at left');
    dialog.scrollTop = 93;
    x.handle.render(x.s, new Set(['ui']));
    assert.equal(dialog.scrollTop, 93, 'ordinary live redraw preserves reading position');
    fire(x.el.querySelector('.pl-pop-card [data-close]'), 'click');
    dialog.scrollTop = 171;
    fire(target, 'click');
    assert.equal(dialog.scrollTop, 0, 'reopening same details also resets');
  }
  x.handle.destroy();
});

// Run the actual page state/key/hash functions with the same DOM context as the dock.
function graphSetup(view = 'graph', initialHash = '', stored = null) {
  const { doc, el } = dom(), win = doc.defaultView, root = doc.documentElement;
  doc.hidden = true; win.innerHeight = 786;
  const header = doc.createElement('header'), insp = doc.createElement('aside'); insp.id = 'insp';
  doc.body.append(header, insp); header.focus();
  const storage = { value: stored, getItem() { return this.value; }, setItem(k, v) { this.value = v; } };
  const handlers = {}, source = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
  const start = source.indexOf('let ui = load('), end = source.indexOf('// ---------- reduced motion', start);
  const keys = source.indexOf("doc.addEventListener('keydown',"), hashEnd = source.indexOf('setInterval(', keys);
  const sandbox = { load, save, parseHash, keyAction, step, store: storage, location: { hash: initialHash },
    innerWidth: 669, innerHeight: 786, root, plan: { view }, widthTier: () => 'narrow', dirty: new Set(),
    loop: { request() {} }, doc: { addEventListener: (k, fn) => { handlers[k] = fn; }, querySelectorAll: s => doc.querySelectorAll(s) },
    addEventListener: (k, fn) => { handlers[k] = fn; }, open: null,
    openInspector(ref) { sandbox.open = ref; } };
  const api = vm.runInNewContext(source.slice(start, end) + source.slice(keys, hashEnd) + '\n({get:()=>ui,setUi})', sandbox);
  const handle = dock(el, { view, get ui() { return api.get(); }, setUi: api.setUi });
  const render = () => handle.render(state(), new Set(['ui'])); render();
  const key = (key, extra = {}) => { const e = { key, target: doc.activeElement, preventDefault() { this.defaultPrevented = true; }, ...extra };
    handlers.keydown(e); render(); return e; };
  return { doc, el, win, root, header, insp, handle, storage, sandbox, api, handlers, render, key };
}

test('LP8: focused Max button opens/restores with labels, inert header and exact scroll restore', () => {
  const x = graphSetup(), max = x.el.querySelector('.dk-max');
  assert.equal(max.hidden, false); assert.equal(max.getAttribute('aria-pressed'), 'false');
  assert.match(max.getAttribute('aria-label'), /Maximise/);
  x.win.scrollX = 2; x.win.scrollY = 487;
  fire(max, 'click'); x.render();
  assert.equal(x.el.dataset.state, 'max'); assert.equal(max.getAttribute('aria-pressed'), 'true');
  assert.match(max.getAttribute('aria-label'), /Restore/);
  assert.equal(x.header.inert, true); assert.equal(x.insp.inert, false);
  assert.equal(x.root.classList.contains('card-open'), true);
  assert.equal(x.root.style.getPropertyValue('--card-scroll-top'), '-487px');
  x.win.scrollX = x.win.scrollY = 0;
  for (const mode of ['ring', 'holo']) {
    fire(x.el.querySelector('[data-mode="' + mode + '"]'), 'click'); x.render();
    assert.equal(x.el.dataset.mode, mode); assert.equal(x.el.dataset.state, 'max');
    assert.equal(x.root.style.getPropertyValue('--card-scroll-top'), '-487px');
  }
  fire(max, 'click'); x.render();
  assert.equal(x.el.dataset.state, 'expanded'); assert.equal(x.header.inert, false);
  assert.equal(x.root.classList.contains('card-open'), false);
  assert.equal(x.win.scrollY, 487); assert.equal(x.win.scrollX, 2);
  assert.equal(x.doc.activeElement, max);
  x.handle.destroy();
});

for (const [width, height] of [[382, 562], [1440, 900]]) for (const entry of ['button', 'f', '#state=max', '#graph=max']) {
  test(`LP8b: ${entry} captures scroll before graph becomes fixed at ${width}x${height}`, () => {
    const x = graphSetup();
    x.win.innerWidth = width; x.win.innerHeight = height;
    let y = 300;
    Object.defineProperty(x.win, 'scrollY', {
      get() {
        // Layout after removing the graph from document flow clamps the page offset.
        if (x.el.dataset.state === 'max' || x.root.classList.contains('dk-max')) y = 0;
        return y;
      },
      set(value) { y = value; },
    });
    x.win.scrollX = 3;
    if (entry === 'button') { fire(x.el.querySelector('.dk-max'), 'click'); x.render(); }
    else if (entry === 'f') x.key('f');
    else { x.sandbox.location.hash = entry; x.handlers.hashchange(); x.render(); }
    assert.equal(x.el.dataset.state, 'max');
    assert.equal(x.root.style.getPropertyValue('--card-scroll-top'), '-300px');
    assert.equal(x.win.scrollY, 0, 'fixed layout really clamps the fake page');
    x.key('Escape');
    assert.equal(x.win.scrollY, 300);
    assert.equal(x.win.scrollX, 3);
    x.handle.destroy();
  });
}

test('LP8: F/T/R and inspector-first Escape work inside focused expansion; destroy releases the lock', () => {
  const x = graphSetup();
  x.key('f'); assert.equal(x.el.dataset.state, 'max');
  x.key('r'); assert.equal(x.el.dataset.mode, 'ring');
  x.key('h'); assert.equal(x.el.dataset.mode, 'holo');
  x.key('r'); x.key('t'); assert.equal(x.el.dataset.mode, 'holo', 'T alias');
  // Exercise the same lock the actual inspector sheet takes above the graph.
  const ins = sheetInspector({ doc: x.doc, s: state() });
  x.sandbox.open = { type: 'machine', id: 'alpha' };
  x.key('Escape'); assert.equal(x.sandbox.open, null);
  assert.equal(x.el.dataset.state, 'max', 'first Escape only closes inspector');
  ins.select(null); assert.equal(x.root.classList.contains('card-open'), true, 'graph still holds lock');
  x.key('Escape'); assert.equal(x.el.dataset.state, 'expanded');
  assert.equal(x.root.classList.contains('card-open'), false); assert.equal(x.win.scrollY, 375);
  x.key('f'); x.win.scrollY = 0; x.handle.destroy();
  assert.equal(x.root.classList.contains('card-open'), false); assert.equal(x.header.inert, false);
  assert.equal(x.win.scrollY, 375); ins.handle.destroy();
});

test('LP8: graph max is transient across storage, reload and an initial max hash; shortcuts keep exclusions', () => {
  for (const hash of ['', '#state=max']) {
    const x = graphSetup('graph', hash);
    assert.equal(x.el.dataset.state, 'expanded', 'always starts as a page');
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { repeat: true },
      { target: { tagName: 'INPUT' } }, { target: { isContentEditable: true } }]) {
      x.key('f', extra); assert.equal(x.el.dataset.state, 'expanded');
    }
    x.key('f'); assert.equal(x.el.dataset.state, 'max');
    assert.equal(JSON.parse(x.storage.value).state, 'expanded', 'save stores previous page state');
    const reopened = graphSetup('graph', hash, x.storage.value);
    assert.equal(reopened.el.dataset.state, 'expanded'); reopened.handle.destroy();
    x.handle.destroy();
  }
});

for (const view of ['graph', 'pipeline', 'machines', 'accounts', 'terminal']) {
  test(`LP8b: rejected incoming max on ${view} preserves the saved collapsed preference`, () => {
    for (const alias of ['#state=max', '#graph=max']) for (const when of ['load', 'hashchange']) {
      if (view === 'graph' && when === 'hashchange') continue; // graph can explicitly expand this visit
      // A collapsed state may have an older expanded prev from an earlier max/restore cycle.
      const stored = JSON.stringify({ ...defaults(), state: 'collapsed', prev: 'expanded' });
      const x = graphSetup(view, when === 'load' ? alias : '', stored);
      if (when === 'hashchange') { x.sandbox.location.hash = alias; x.handlers.hashchange(); x.render(); }
      assert.equal(x.api.get().state, 'collapsed', alias + ' on ' + when);
      x.api.setUi({ legend: false });
      assert.equal(JSON.parse(x.storage.value).state, 'collapsed', 'later saves retain the ops preference');
      const reopened = graphSetup('ops', '', x.storage.value);
      assert.equal(reopened.el.dataset.state, 'collapsed');
      reopened.handle.destroy(); x.handle.destroy();
    }
  });
}

test('LP8 preservation: ops Max, G and Escape retain their state transitions without the focused lock', () => {
  const x = graphSetup('ops');
  x.key('g'); assert.equal(x.el.dataset.state, 'collapsed');
  x.key('f'); assert.equal(x.el.dataset.state, 'max');
  assert.equal(x.root.classList.contains('card-open'), false);
  x.key('Escape'); assert.equal(x.el.dataset.state, 'collapsed');
  x.key('g'); assert.equal(x.el.dataset.state, 'expanded');
  x.key('f'); x.key('f'); assert.equal(x.el.dataset.state, 'expanded');
  x.handle.destroy();
});



test('LP8b: expanded Holo keeps dock focus through Ring and restores camera focus on H/T', () => {
  const x = graphSetup();
  x.doc.hidden = false;
  for (const cv of x.el.querySelectorAll('canvas')) cv.getContext = () => null;
  for (const view of x.el.querySelectorAll('.dk-view')) {
    let hidden = view.hidden;
    Object.defineProperty(view, 'hidden', {
      get: () => hidden,
      set(value) {
        hidden = value;
        // Native focus cannot stay in a subtree that becomes display:none.
        if (value && view.contains(x.doc.activeElement)) x.doc.body.focus();
      },
    });
  }
  x.key('t'); x.key('f');
  const wrap = x.el.querySelector('.hv-scene');
  assert.equal(wrap.getAttribute('tabindex'), '0');
  wrap.focus();
  x.key('r');
  assert.ok(x.el.contains(x.doc.activeElement), 'focus must stay in the dock when the Holo is hidden');
  assert.equal(x.doc.activeElement.closest('.dk-view')?.hidden, undefined, 'focus moves to a visible switch');
  x.key('t');
  assert.equal(x.doc.activeElement, wrap, 'restored Holo retains its camera target');
  assert.equal(fire(x.doc.activeElement, 'keydown', { key: 'ArrowRight' }).defaultPrevented, true);
  // A removed target cannot be restored; the selected mode button is the fallback.
  x.key('r'); wrap.remove(); x.key('t');
  assert.equal(x.doc.activeElement, x.el.querySelector('[data-mode="holo"]'));
  x.handle.destroy();
});

test('LP8: expanded graph CSS fills safe areas with internal scrolling and a 44px Max target', () => {
  const d = css('dock'), expanded = '.app.scroll-view>#dock.dock.fill[data-state="max"]';
  const rule = suffix => { const marker = expanded + suffix + '{', start = d.indexOf(marker); assert.ok(start >= 0, marker); return d.slice(start + marker.length, d.indexOf('}', start)); };
  assert.match(rule(''), /position:fixed/); assert.match(rule(''), /inset:0/);
  for (const side of ['top', 'right', 'bottom', 'left']) assert.match(rule(''), new RegExp('safe-area-inset-' + side));
  assert.match(css('holo'), /data-state="max"[^}]*\.hv-host\{[^}]*overflow-y:auto[^}]*overscroll-behavior:contain/);
  assert.match(rule(' .dk-view[data-v="ring"]'), /overflow-y:auto/);
  assert.match(d, /\.dock\.fill \.dk-max\{[^}]*min-width:44px;min-height:44px/);
  assert.match(css('chrome'), /html\.is-scroll-view\.dk-max\.card-open body\{[^}]*overflow:hidden/);
});

test('LP8: expanded Ring draws port/name labels at historical max widths, folded ports only, details below', () => {
  for (const [width, height, labelled] of [[382, 440, false], [669, 690, true], [704, 690, true], [786, 570, true], [1440, 800, true]]) {
    const { doc, el } = dom(), drawn = [];
    doc.defaultView.innerWidth = width;
    el.clientWidth = width; el.clientHeight = height;
    const model = graphModel(state());
    const handle = ring(el, { fill: true, graph: () => model, dockState: () => 'max', active: () => true,
      selId: () => null, fx: () => [], now: () => 1000000 });
    const canvas = new Proxy({ measureText: t => ({ width: t.length * 6 }), fillText: t => drawn.push(t) },
      { get: (target, k) => target[k] ?? (() => {}) });
    for (const cv of el.querySelectorAll('canvas')) cv.getContext = () => canvas;
    handle.render(state(), new Set(['ui']));
    assert.equal(drawn.some(t => t.includes('lane-1')), labelled, 'radial names at ' + width);
    if (!labelled) assert.ok(drawn.includes('01'), 'folded ring keeps port numbers');
    assert.match(el.textContent, /Busy.*Reading the ring.*Machine arcs/);
    assert.ok(el.querySelectorAll('.rg-n').every(n => n.getAttribute('aria-label').includes('Port')));
    const sq = parseFloat(el.querySelector('.rg').style.getPropertyValue('--sq'));
    assert.ok(sq <= width && sq <= height);
    handle.destroy();
  }
});

// FX1: catches flattened row grids, reassignment on refresh, and lost expansion handlers.
for (const view of ['machines', 'ops']) test(`FX1: independent machine columns survive expansion and refresh on ${view}`, () => {
  const { doc, el } = dom();
  doc.querySelector = () => true;
  let tracks = '300px 300px';
  doc.defaultView.getComputedStyle = () => ({ gridTemplateColumns: tracks });
  let changed = 0, disconnected = false;
  const targets = [];
  doc.defaultView.ResizeObserver = class {
    constructor(fn) { changed = fn; }
    observe(target) { targets.push(target); }
    disconnect() { disconnected = true; }
  };
  const handle = machines(el, { view });
  const s = { machines: ['alpha','bravo','charlie','delta'].map(id => ({ id, agents: [] })) };
  handle.render(s);
  const groups = () => el.children.map(c => c.children.map(n => n.dataset.m));
  assert.deepEqual(groups(), [['alpha','charlie'],['bravo','delta']]);
  const alpha = el.querySelector('[data-m="alpha"]');
  fire(alpha, 'keydown', { key: 'Enter' });
  assert.equal(alpha.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(groups(), [['alpha','charlie'],['bravo','delta']]);
  s.machines.reverse(); handle.render(s, new Set(['machines']));
  assert.deepEqual(groups(), [['alpha','charlie'],['bravo','delta']], 'refresh keeps column and reading order');
  assert.equal(el.querySelector('[data-m="alpha"]').getAttribute('aria-expanded'), 'true');
  assert.ok(targets.includes(el), 'FX1c F3: observe the machines container before firing its resize callback');
  tracks = '600px'; changed();
  assert.deepEqual(groups(), [['alpha','bravo','charlie','delta']], 'one column restores original reading order');
  tracks = '300px 300px'; changed();
  assert.deepEqual(groups(), [['alpha','charlie'],['bravo','delta']]);
  handle.destroy(); assert.equal(disconnected, true);
});

// FX1: catches row-coupled role sections and card lists on every arrangement.
for (const view of ['pipeline', 'ops']) for (const width of [382,704,786,1440]) {
  test(`FX1: role and agent columns on ${view} at ${width}`, () => {
    const x = setup(view); x.doc.defaultView.innerWidth = width;
    x.doc.defaultView.getComputedStyle = el => ({ fontSize: '16px', gridTemplateColumns:
      el.classList.contains('cards') ? '160px 160px' : '200px 200px 200px 200px 200px' });
    const kinds = [['plan',3],['build',18],['verify',2],['merge',1],['human',1]];
    x.s.machines[0].agents = kinds.flatMap(([kind,n]) => Array.from({length:n}, (_,i) => ({
      name: kind + '-' + i, kind, title: 'Synthetic '.repeat(i % 4 + 1),
      status: ['busy','idle','wait'][i % 3], procs: [] })));
    x.s.machines[0].unrecorded = [{ name:'inferred',tool:'claude',proc:{cpu:0,rss:0} }];
    x.handle.resize(width,786); x.handle.render(x.s, new Set(['agents']));
    const cols = x.el.querySelector('.pl-cols');
    const roleGroups = cols.children.map(c => c.children.map(r => r.dataset.role));
    if (width === 704 || width === 786) assert.deepEqual(roleGroups,
      [['plan','review','merge','approval'],['build']]);
    else if (width === 382) assert.deepEqual(roleGroups, [['plan','build','review','merge','approval']]);
    else assert.deepEqual(roleGroups, [['plan'],['build'],['review'],['merge'],['approval']]);
    const cards = x.el.querySelector('.sg[data-role="build"] [data-cards]');
    assert.equal(cards.children.length, 2);
    assert.equal(cards.children[0].children.length, 10);
    assert.equal(cards.children[1].children.length, 9);
    const before = cards.children.map(c => c.children.map(a => a.dataset.id));
    x.s.machines[0].agents.reverse(); x.handle.render(x.s,new Set(['agents']));
    assert.deepEqual(cards.children.map(c => c.children.map(a => a.dataset.id)), before);
    fire(x.el.querySelector('[data-role-focus="build"]'), 'click'); x.render();
    assert.equal(x.el.querySelectorAll('.sg').filter(r => !r.hidden).length, 1);
    assert.equal(cards.children.length, 1, 'role focus is a single reading column');
    assert.equal(cards.querySelectorAll('.ag').length, 19);
    x.handle.destroy();
  });
}

test('FX1: spare auto-fit tracks do not create empty columns', () => {
  const { doc, el } = dom(), positions = new Map();
  const nodes = ['alpha','bravo'].map(id => { const n = doc.createElement('section'); n.dataset.m = id; return n; });
  el.append(...nodes);
  stackColumns(el, nodes, 5, positions, 'mc-column');
  assert.equal(el.children.length, 2);
  assert.ok(el.children.every(c => c.children.length === 1));
});

test('FX1: regrouping preserves keyboard focus without scrolling', () => {
  const { doc, el } = dom(), positions = new Map();
  const nodes = ['alpha','bravo'].map(id => {
    const n = doc.createElement('section'); n.dataset.m = id;
    const remove = n.remove.bind(n);
    n.remove = () => { if (doc.activeElement === n) doc.activeElement = doc.body; remove(); };
    return n;
  });
  el.append(...nodes); nodes[0].focus();
  stackColumns(el, nodes, 2, positions, 'mc-column');
  assert.equal(doc.activeElement, nodes[0]);
  assert.equal(nodes[0].focusOptions.preventScroll, true);
});

// F1: retaining a whole empty modulo bucket must not leave a blank strip after refresh.
for (const view of ['machines', 'ops']) for (const [tracks, removed, want] of [
  ['300px 300px', ['alpha', 'charlie'], [['bravo', 'delta']]],
  ['200px 200px 200px', ['bravo', 'echo'], [['alpha', 'delta'], ['charlie', 'foxtrot']]],
  ['200px 200px 200px', ['charlie', 'foxtrot'], [['alpha', 'delta'], ['bravo', 'echo']]],
]) test(`FX1b F1: machine refresh drops empty buckets on ${view}: ${removed}`, () => {
  const { doc, el } = dom();
  doc.querySelector = () => true;
  doc.defaultView.getComputedStyle = () => ({ gridTemplateColumns: tracks });
  const handle = machines(el, { view });
  const ids = tracks === '300px 300px' ? ['alpha', 'bravo', 'charlie', 'delta']
    : ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'];
  const s = { machines: ids.map(id => ({ id, agents: [] })) };
  const groups = () => el.children.map(col => col.children.map(n => n.dataset.m));
  try {
    handle.render(s);
    s.machines = s.machines.filter(m => !removed.includes(m.id)).reverse();
    handle.render(s, new Set(['machines']));
    assert.deepEqual(groups(), want, 'compact empty buckets without splitting surviving groups');
    handle.render(s, new Set(['machines']));
    assert.deepEqual(groups(), want, 'a second refresh keeps the compact layout');
    s.machines = ids.map(id => ({ id, agents: [] }));
    handle.render(s, new Set(['machines']));
    assert.equal(el.children.length, tracks.split(' ').length, 'returning cards restore their buckets');
    s.machines = [];
    handle.render(s, new Set(['machines']));
    assert.equal(el.querySelectorAll('.mc-column').length, 0);
    assert.ok(el.querySelector('.mempty'));
  } finally { handle.destroy(); }
});

for (const view of ['pipeline', 'ops']) test(`FX1b F1: pipeline card refresh drops empty buckets on ${view}`, () => {
  const x = setup(view);
  x.doc.defaultView.getComputedStyle = () => ({ fontSize: '16px', gridTemplateColumns: '160px 160px' });
  x.s.machines[0].unrecorded = [];
  x.s.machines[0].agents = [0, 1, 2, 3, 4, 5].map(i => ({ name: 'builder-' + i, kind: 'build', status: 'idle', procs: [] }));
  const cards = x.el.querySelector('.sg[data-role="build"] [data-cards]');
  try {
    x.handle.render(x.s, new Set(['agents']));
    const before = cards.children.map(col => col.children.map(n => n.dataset.id));
    assert.deepEqual(before, [['alpha|agent|builder-0', 'alpha|agent|builder-2', 'alpha|agent|builder-4'],
      ['alpha|agent|builder-1', 'alpha|agent|builder-3', 'alpha|agent|builder-5']]);
    const removed = new Set(before[0]);
    x.s.machines[0].agents = x.s.machines[0].agents.filter(a => !removed.has('alpha|agent|' + a.name));
    x.handle.render(x.s, new Set(['agents']));
    assert.deepEqual(cards.children.map(col => col.children.map(n => n.dataset.id)), [before[1]]);
    x.handle.render(x.s, new Set(['agents']));
    assert.equal(cards.children.length, 1);
    x.s.machines[0].agents = [];
    x.handle.render(x.s, new Set(['agents']));
    assert.equal(cards.querySelectorAll('.ag-column').length, 0);
    assert.match(cards.textContent, /No agents in this role/);
  } finally { x.handle.destroy(); }
});

test('FX1b F1: role columns drop an emptied middle bucket and keep surviving roles together', () => {
  const { doc, el } = dom(), positions = new Map();
  const nodes = ['plan', 'build', 'review', 'merge', 'approval'].map(role => {
    const n = doc.createElement('section'); n.dataset.role = role; return n;
  });
  el.append(...nodes);
  stackColumns(el, nodes, 3, positions, 'pl-column');
  const kept = [nodes[0], nodes[2], nodes[3]];
  nodes[1].remove(); nodes[4].remove();
  stackColumns(el, kept, 3, positions, 'pl-column');
  assert.deepEqual(el.children.map(col => col.children.map(n => n.dataset.role)), [['plan', 'merge'], ['review']]);
  stackColumns(el, kept.slice().reverse(), 3, positions, 'pl-column');
  assert.deepEqual(el.children.map(col => col.children.map(n => n.dataset.role)), [['plan', 'merge'], ['review']]);
});

const columnGroups = (el, key) => el.children.map(col => col.children.map(n => n.dataset[key]));
function pipelineColumns(view) {
  const { doc, el } = dom();
  doc.defaultView.innerWidth = 1440; el.clientWidth = 1200;
  const tracks = { roles: '200px 200px 200px 200px 200px', cards: '160px 160px' };
  doc.defaultView.getComputedStyle = node => ({ fontSize: '16px', gridTemplateColumns:
    node.classList.contains('pl-cols') ? tracks.roles : node.classList.contains('cards') ? tracks.cards : 'none' });
  const observer = { targets: [] };
  doc.defaultView.ResizeObserver = class {
    constructor(callback) { observer.fire = callback; }
    observe(node) { observer.targets.push(node); }
    disconnect() {}
  };
  const s = state();
  s.machines[0].unrecorded = [];
  s.machines[0].agents = Array.from({ length: 6 }, (_, i) => ({ name: 'lane-' + i, kind: 'build', status: 'idle', procs: [] }));
  const handle = pipeline(el, { view, ui: defaults(), now: () => 1000000 });
  handle.render(s);
  return { handle, tracks, observer, s, cols: el.querySelector('.pl-cols'),
    cards: el.querySelector('.sg[data-role="build"] [data-cards]'), el };
}

// M3c/M3d: neither role nor card column counts may be a hard-coded desktop default.
for (const view of ['pipeline', 'ops']) for (const [count, roles, cards] of [
  [1, [['plan', 'build', 'review', 'merge', 'approval']], [[0, 1, 2, 3, 4, 5]]],
  [3, [['plan', 'merge'], ['build', 'approval'], ['review']], [[0, 3], [1, 4], [2, 5]]],
  [4, [['plan', 'approval'], ['build'], ['review'], ['merge']], [[0, 4], [1, 5], [2], [3]]],
]) test(`FX1b F2 F3: ${view} role and card stacks follow ${count} CSS tracks`, () => {
  const x = pipelineColumns(view);
  try {
    x.tracks.roles = Array(count).fill('200px').join(' ');
    x.tracks.cards = Array(count).fill('160px').join(' ');
    x.handle.render(x.s, new Set(['ui']));
    assert.deepEqual(columnGroups(x.cols, 'role'), roles);
    assert.deepEqual(columnGroups(x.cards, 'id'), cards.map(col => col.map(i => 'alpha|agent|lane-' + i)));
    const roleColumns = [...x.cols.children], cardColumns = [...x.cards.children];
    x.handle.render(x.s, new Set(['ui']));
    roleColumns.forEach((col, i) => assert.ok(x.cols.children[i] === col, 'role column wrapper is retained'));
    cardColumns.forEach((col, i) => assert.ok(x.cards.children[i] === col, 'card column wrapper is retained'));
  } finally { x.handle.destroy(); }
});

// M8: a CSS-only size change must regroup both levels, with no call to handle.resize().
for (const view of ['pipeline', 'ops']) test(`FX1b F4: ${view} observer alone re-columns roles and cards`, () => {
  const x = pipelineColumns(view);
  try {
    assert.deepEqual(columnGroups(x.cols, 'role'), [['plan'], ['build'], ['review'], ['merge'], ['approval']]);
    assert.equal(x.cards.children.length, 2);
    assert.ok(x.observer.targets.includes(x.cols), 'observe the role grid');
    for (const cards of x.el.querySelectorAll('[data-cards]')) assert.ok(x.observer.targets.includes(cards), 'observe each card grid');
    x.tracks.roles = '240px 240px 240px'; x.tracks.cards = '100px 100px 100px 100px';
    x.observer.fire();
    assert.deepEqual(columnGroups(x.cols, 'role'), [['plan', 'merge'], ['build', 'approval'], ['review']]);
    assert.deepEqual(columnGroups(x.cards, 'id'), [[0, 4], [1, 5], [2], [3]].map(col => col.map(i => 'alpha|agent|lane-' + i)));
    x.tracks.roles = '720px'; x.tracks.cards = '720px';
    x.observer.fire();
    assert.deepEqual(columnGroups(x.cols, 'role'), [['plan', 'build', 'review', 'merge', 'approval']]);
    assert.deepEqual(columnGroups(x.cards, 'id'), [[0, 1, 2, 3, 4, 5].map(i => 'alpha|agent|lane-' + i)]);
  } finally { x.handle.destroy(); }
});

// M7: explicit machine resize must work independently of ResizeObserver support.
for (const view of ['machines', 'ops']) test(`FX1b F5: ${view} handle.resize re-columns across CSS track changes`, () => {
  const { doc, el } = dom();
  doc.querySelector = () => true;
  let tracks = '300px 300px';
  doc.defaultView.getComputedStyle = () => ({ gridTemplateColumns: tracks });
  const handle = machines(el, { view });
  try {
    handle.render({ machines: ['alpha', 'bravo', 'charlie', 'delta'].map(id => ({ id, agents: [] })) });
    assert.deepEqual(columnGroups(el, 'm'), [['alpha', 'charlie'], ['bravo', 'delta']]);
    const before = [...el.children];
    handle.resize(); handle.resize();
    before.forEach((col, i) => assert.ok(el.children[i] === col, 'machine column wrapper is retained'));
    tracks = '200px 200px 200px'; handle.resize();
    assert.deepEqual(columnGroups(el, 'm'), [['alpha', 'delta'], ['bravo'], ['charlie']]);
    tracks = '600px'; handle.resize();
    assert.deepEqual(columnGroups(el, 'm'), [['alpha', 'bravo', 'charlie', 'delta']]);
    tracks = '300px 300px'; handle.resize();
    assert.deepEqual(columnGroups(el, 'm'), [['alpha', 'charlie'], ['bravo', 'delta']]);
  } finally { handle.destroy(); }
});

// M13: unchanged columns() calls retain actual wrappers, not just equivalent markup.
for (const [key, className] of [['m', 'mc-column'], ['id', 'ag-column'], ['role', 'pl-column']]) {
  test(`FX1b F7: repeated stackColumns calls reuse ${className} elements`, () => {
    const { doc, el } = dom(), positions = new Map();
    const nodes = ['alpha', 'bravo', 'charlie', 'delta'].map(id => {
      const n = doc.createElement('section'); n.dataset[key] = id; return n;
    });
    el.append(...nodes);
    stackColumns(el, nodes, 2, positions, className);
    const before = [...el.children];
    for (let i = 0; i < 3; i++) {
      stackColumns(el, nodes.slice().reverse(), 2, positions, className);
      assert.equal(el.children.length, before.length);
      before.forEach((col, index) => assert.ok(el.children[index] === col, 'column wrapper is retained'));
    }
  });
}

// FX1c F1 / M-spare-min: shrinking buckets to the live card count remaps retained ordinals.
const removalCases = [
  { count: 5, ids: ['alpha', 'bravo', 'charlie', 'delta', 'echo'], removed: ['bravo'],
    before: [['alpha'], ['bravo'], ['charlie'], ['delta'], ['echo']],
    after: [['alpha'], ['charlie'], ['delta'], ['echo']] },
  { count: 3, ids: ['alpha', 'bravo', 'charlie'], removed: ['bravo'],
    before: [['alpha'], ['bravo'], ['charlie']], after: [['alpha'], ['charlie']] },
  { count: 3, ids: ['alpha', 'bravo', 'charlie', 'delta'], removed: ['bravo', 'charlie'],
    before: [['alpha', 'delta'], ['bravo'], ['charlie']], after: [['alpha', 'delta']] },
];
for (const view of ['machines', 'ops']) for (const c of removalCases) {
  test(`FX1c F1: machine stacks stay intact on ${view}, ${c.ids.length} cards/${c.count} tracks minus ${c.removed}`, () => {
    const { doc, el } = dom();
    doc.querySelector = () => true;
    doc.defaultView.getComputedStyle = () => ({ gridTemplateColumns: Array(c.count).fill('200px').join(' ') });
    const handle = machines(el, { view });
    const s = { machines: c.ids.map(id => ({ id, agents: [] })) };
    try {
      handle.render(s);
      assert.deepEqual(columnGroups(el, 'm'), c.before);
      s.machines = s.machines.filter(m => !c.removed.includes(m.id)).reverse();
      handle.render(s, new Set(['machines']));
      assert.deepEqual(columnGroups(el, 'm'), c.after, 'removal only drops empty buckets; surviving stacks never split or merge');
      s.machines.reverse(); handle.render(s, new Set(['machines']));
      assert.deepEqual(columnGroups(el, 'm'), c.after, 'subsequent refresh keeps the compact stacks');
      s.machines = c.ids.map(id => ({ id, agents: [] }));
      handle.render(s, new Set(['machines']));
      assert.deepEqual(columnGroups(el, 'm'), c.before, 'returning cards retain their original buckets');
    } finally { handle.destroy(); }
  });
}
for (const view of ['pipeline', 'ops']) for (const c of removalCases) {
  test(`FX1c F1: agent stacks stay intact on ${view}, ${c.ids.length} cards/${c.count} tracks minus ${c.removed}`, () => {
    const { doc, el } = dom();
    doc.defaultView.innerWidth = 1440; el.clientWidth = 1200;
    doc.defaultView.getComputedStyle = () => ({ fontSize: '16px', gridTemplateColumns: Array(c.count).fill('160px').join(' ') });
    const s = state();
    s.machines[0].unrecorded = [];
    const agents = c.ids.map(name => ({ name, kind: 'build', status: 'idle', procs: [] }));
    s.machines[0].agents = agents;
    const handle = pipeline(el, { view, ui: defaults(), now: () => 1000000 });
    const cards = el.querySelector('.sg[data-role="build"] [data-cards]');
    const agentIds = groups => groups.map(col => col.map(name => 'alpha|agent|' + name));
    try {
      handle.render(s);
      assert.deepEqual(columnGroups(cards, 'id'), agentIds(c.before));
      s.machines[0].agents = agents.filter(a => !c.removed.includes(a.name)).reverse();
      handle.render(s, new Set(['agents']));
      assert.deepEqual(columnGroups(cards, 'id'), agentIds(c.after), 'removal only drops empty buckets; surviving stacks never split or merge');
      s.machines[0].agents.reverse(); handle.render(s, new Set(['agents']));
      assert.deepEqual(columnGroups(cards, 'id'), agentIds(c.after), 'subsequent refresh keeps the compact stacks');
      s.machines[0].agents = agents;
      handle.render(s, new Set(['agents']));
      assert.deepEqual(columnGroups(cards, 'id'), agentIds(c.before), 'returning cards retain their original buckets');
    } finally { handle.destroy(); }
  });
}

// FX1c F2 / M-focus-roles: hidden roles must not create a spare column above the focused role.
for (const view of ['pipeline', 'ops']) for (const width of [704, 786]) {
  test(`FX1c F2: focusing each band role uses one container on ${view} at ${width}`, () => {
    const x = setup(view);
    x.doc.defaultView.innerWidth = width;
    x.doc.defaultView.getComputedStyle = () => ({ fontSize: '16px', gridTemplateColumns: '200px 400px' });
    const cols = x.el.querySelector('.pl-cols');
    const band = [['plan', 'review', 'merge', 'approval'], ['build']];
    try {
      x.handle.resize(width, 786);
      assert.equal(x.el.querySelector('.pl').dataset.mode, 'band');
      assert.deepEqual(columnGroups(cols, 'role'), band);
      for (const role of ['plan', 'build', 'review', 'merge', 'approval']) {
        fire(x.el.querySelector('[data-role-focus="' + role + '"]'), 'click'); x.render();
        assert.equal(cols.children.length, 1, 'focused role has no spare column of hidden roles');
        assert.deepEqual(columnGroups(cols, 'role'), [['plan', 'build', 'review', 'merge', 'approval']]);
        assert.deepEqual(cols.querySelectorAll('.sg').filter(n => !n.hidden).map(n => n.dataset.role), [role]);
        fire(x.el.querySelector('[data-all-roles]'), 'click'); x.render();
        assert.deepEqual(columnGroups(cols, 'role'), band, 'All roles restores the band columns');
      }
    } finally { x.handle.destroy(); }
  });
}
for (const opener of ['port', 'role']) for (const view of ['pipeline', 'ops'])
  test(`P2d ${view} ${opener} pop-out uses the page clock and refreshes approval wait age`, () => {
    const x = setup(view);
    try {
      const a = x.s.machines[0].agents[0];
      a.hooks = [{ currentTool: null, lastToolOk: null, lastTurnResult: null, lab: null,
        wait: { tool: 'Write', since: 940 } }];
      x.handle.render(x.s, new Set(['agents']));
      const target = x.el.querySelectorAll(opener === 'port' ? '[data-port]' : '.ag').find(n => n.getAttribute('aria-label').includes('lane-1'));
      assert.ok(target);
      fire(target, 'click');
      const dialog = x.el.querySelector('.pl-pop-card');
      assert.equal(x.el.querySelector('.pl-popover').hidden, false);
      assert.match(dialog.textContent, /Waiting for approval: Write · 1 m 00 s/);
      assert.doesNotMatch(dialog.textContent, /time unknown/);
      x.ctx.now = () => 1030000;
      x.handle.render(x.s, new Set(['agents']));
      assert.match(dialog.textContent, /Waiting for approval: Write · 1 m 30 s/);
    } finally { x.handle.destroy(); }
  });
