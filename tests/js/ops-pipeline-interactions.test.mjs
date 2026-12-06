// Small synthetic DOM for actual mount/event tests; no browser or dependencies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mount as pipeline } from '../../skill/assets/ops/js/pipeline.js';
import { mount as panels } from '../../skill/assets/ops/js/panels.js';
import { defaults, load, save } from '../../skill/assets/ops/js/ui-state.js';

class Element {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase(); this.ownerDocument = doc; this.children = []; this.attrs = {}; this.dataset = {};
    this.handlers = {}; this.hidden = false; this.clientWidth = 0; this.clientHeight = 0; this._text = '';
    this.style = { setProperty() {} };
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
  addEventListener(k, fn) { (this.handlers[k] ||= new Set()).add(fn); }
  removeEventListener(k, fn) { this.handlers[k]?.delete(fn); }
  focus() { this.ownerDocument.activeElement = this; }
}
function dom() {
  const doc = new Element('document', null); doc.ownerDocument = doc;
  doc.createElement = tag => new Element(tag, doc);
  doc.documentElement = doc.createElement('html'); doc.append(doc.documentElement);
  doc.body = doc.createElement('body'); doc.documentElement.append(doc.body);
  doc.defaultView = { innerWidth: 669, setTimeout, clearTimeout, getComputedStyle: () => ({ fontSize: '16px', getPropertyValue: () => '' }) };
  const el = doc.createElement('div'); doc.body.append(el);
  return { doc, el };
}
function fire(target, type, extra = {}) {
  const e = { target, key: '', preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...extra };
  for (let n = target; n; n = n.parentNode) {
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
function setup(view = 'pipeline') {
  const { doc, el } = dom(); let ui = defaults();
  const storage = { getItem() { return this.value || null; }, setItem(k, v) { this.value = v; } };
  const ctx = { view, get ui() { return ui; }, now: () => 1000000,
    setUi(patch) { ui = { ...ui, ...patch }; save(storage, ui); }, openInspector() {} };
  const handle = pipeline(el, ctx), s = state(); handle.render(s);
  return { doc, el, handle, ctx, storage, s, render: () => handle.render(s, new Set(['ui'])) };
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
  const x = setup();
  for (const b of x.el.querySelectorAll('[data-role-focus]')) {
    assert.ok(b.querySelector('h3') === null, 'button content is phrasing');
    assert.ok(b.querySelector('[role="heading"][aria-level="3"]'));
    assert.equal(b.getAttribute('type'), 'button');
  }
  x.handle.destroy();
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
