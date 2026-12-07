// RL1: invented rows and a scroller that clamps on replacement, as browser layout does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as views from '../../skill/assets/ops/js/views.js';
import { withKey } from '../../skill/assets/ops/js/fmt.js';
import { mount, shellHTML } from '../../skill/assets/ops/js/panels.js';

const main = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
const row = id => ({ id, ts: 1000 + id, hostId: 'alpha', host: 'alpha', kind: 'proc.start', provenance: 'observed', text: 'synthetic event' });
const state = ids => ({ log: ids.map(row), breaks: [], pulses: [], hosts: {}, machines: [], collector: true, storeId: 'synthetic-store', lastId: Math.max(0, ...ids) });
const range = (n, start = 1) => Array.from({ length: n }, (_, i) => start + i);

function scroller(view, overrides = {}) {
  const handlers = {}, parts = {}, opened = [], details = [];
  let html = '', rows = [], top = 0, replay = { generation: 0, pending: false }, writes = 0;
  const listeners = new Map();
  const control = () => ({ hidden: false, textContent: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; },
    focus(o) { this.focusOptions = o; }, classList: { toggle() {} } });
  for (const name of ['logn', 'log-toggle', 'log-new', 'log-status']) parts[name] = control();
  const height = id => id % 4 === 0 ? 35 : 20; // Includes wrapping/break-sized rows.
  const log = parts.log = {
    hidden: false, clientHeight: 100, clientTop: 1,
    get scrollHeight() { return rows.reduce((sum, r) => sum + height(r.id), 0) + 8; },
    get scrollTop() { return top; },
    set scrollTop(v) { top = Math.max(0, Math.min(v, this.scrollHeight - this.clientHeight)); },
    getBoundingClientRect() { return { top: 50, bottom: 152, height: 102 }; },
    get innerHTML() { return this.html || ''; },
    set innerHTML(v) {
      writes++; this.html = v;
      rows = [...v.matchAll(/data-ev="(\d+)"/g)].map(m => ({ id: Number(m[1]), dataset: { ev: m[1] },
        getBoundingClientRect() {
          const i = rows.indexOf(this), y = 55 + rows.slice(0, i).reduce((sum, r) => sum + height(r.id), 0) - top;
          return { top: y, bottom: y + height(this.id), height: height(this.id) };
        }, focus(o) { this.focusOptions = o; }, getAttribute(k) { return k === 'data-ev' ? this.dataset.ev : null; },
      }));
      this.scrollTop = top;
    },
    querySelectorAll() { return rows; },
    querySelector() { return rows[0] || null; },
    addEventListener(k, fn) { listeners.set(k, fn); },
    removeEventListener(k, fn) { if (listeners.get(k) === fn) listeners.delete(k); },
  };
  const el = {
    ownerDocument: { defaultView: {}, addEventListener() {}, removeEventListener() {} },
    get innerHTML() { return html; }, set innerHTML(v) { html = v; },
    querySelector(sel) {
      const name = /data-part="([\w-]+)"/.exec(sel)?.[1];
      if (name) return html.includes('data-part="' + name + '"') ? parts[name] : null;
      if (sel === '.pn-log') return control();
      return null;
    },
    addEventListener(k, fn) { handlers[k] = fn; }, removeEventListener(k) { delete handlers[k]; },
  };
  const ctx = { view, opts: view === 'runlog' ? { only: ['log'], fill: true } : {},
    ui: { logCollapsed: view === 'runlog' }, logReplay: () => replay, openInspector: (r, event) => { opened.push(r); details.push(event); }, reducedMotion: () => false, ...overrides };
  const h = mount(el, ctx);
  return { el, log, parts, ctx, h, opened, details, listeners, get writes() { return writes; },
    render(s, dirty = ['log']) { h.render(s, new Set(dirty)); },
    replay(value) { replay = value; },
    scroll(value) { log.scrollTop = value; listeners.get('scroll')?.(); },
    click(selector, id) { handlers.click({ type: 'click', detail: 0, target: { closest: s => s === selector ? { dataset: { ev: String(id) } } : null } }); },
    anchor() { const r = rows.find(r => r.getBoundingClientRect().bottom > 51); return r && [r.id, r.getBoundingClientRect().top]; },
  };
}

test('RL1: runlog plan streams in a viewport frame with inspector; Pipeline has no log', () => {
  const p = views.planFor('runlog');
  assert.equal(p.view, 'runlog'); assert.equal(p.header, 'strip'); assert.equal(p.scroll, false);
  assert.equal(p.feed, true); assert.equal(p.events, true); assert.equal(p.inspector, true);
  assert.deepEqual(p.regions.map(r => [r.id, r.module, r.opts]), [['panels', 'panels', { only: ['log'], fill: true }]]);
  assert.deepEqual(views.planFor('pipeline').regions.map(r => r.id), ['pipeline']);
  assert.deepEqual(views.planFor('ops').regions.map(r => r.id), ['machines', 'pipeline', 'panels', 'dock']);
});

for (const [view, other, label] of [['pipeline', 'runlog', 'Run Log'], ['runlog', 'pipeline', 'Pipeline']]) {
  test(`RL1 control: ${view} header navigates in place to keyed ${other}`, () => {
    assert.equal(typeof views.viewLinkHTML, 'function');
    // RL1b M3b: unrelated query parameters must not travel with either peer link.
    for (const [search, suffix] of [['?k=a%2Bb%20c', '?k=a%2Bb%20c'], ['', ''],
      ['?x=1&k=a%2Bb%20c', '?k=a%2Bb%20c'], ['?k=a%2Bb%20c&x=1', '?k=a%2Bb%20c'], ['?x=1', '']]) {
      const hdrEl = { innerHTML: '', insertAdjacentHTML(where, html) { assert.equal(where, 'beforeend'); this.innerHTML += html; } };
      const sandbox = { hdrEl, chrome: [], hdr: null, plan: views.planFor(view), search,
        shared: { withKey: path => withKey(path, search) }, ctxFor() {}, mountChip() {}, viewLinkHTML: views.viewLinkHTML,
        header: { mount(el) { el.innerHTML = '<span>strip</span>'; return {}; } } };
      const begin = main.indexOf('if (hdrEl) {'), end = main.indexOf('\nconst lgEl', begin);
      vm.runInNewContext(main.slice(begin, end), sandbox);
      const href = '/view/' + other + suffix;
      assert.ok(hdrEl.innerHTML.includes('href="' + href + '"'), hdrEl.innerHTML);
      assert.ok(hdrEl.innerHTML.includes('>' + label + '</a>'));
      assert.doesNotMatch(hdrEl.innerHTML, /target=|onclick=/);
    }
  });
}

test('RL1b M3g: other focused views have no Pipeline or Run Log peer link', () => {
  for (const view of ['machines', 'graph', 'terminal', 'accounts', 'ops']) {
    const calls = [];
    assert.equal(views.viewLinkHTML(view, path => { calls.push(path); return withKey(path, '?k=synthetic'); }), '', view);
    assert.deepEqual(calls, [], view);
  }
});

test('RL1: focused shell has no Hide toggle and ignores saved collapse', () => {
  assert.doesNotMatch(shellHTML({ only: ['log'], fill: true }), /data-log-toggle/);
  assert.match(shellHTML(), /data-log-toggle/);
  const x = scroller('runlog'); x.render(state(range(20)));
  assert.equal(x.log.hidden, false); assert.match(x.el.innerHTML, /role="log"/);
});

for (const view of ['runlog', 'ops']) {
  test(`RL1 ${view}: a partially visible row stays at the same offset with new and break rows`, () => {
    // RL1b M5d: both kinds of break preserve the held window and count.
    for (const kind of ['collector.reset', 'gap']) {
      const x = scroller(view); x.render(state(range(30))); x.scroll(132);
      const before = x.anchor();
      const next = state(range(33)); next.log.at(-1).kind = kind;
      next.breaks = [{ id: 33, kind, from_seq: 8, to_seq: 10 }];
      x.render(next); assert.deepEqual(x.anchor(), before, kind);
      x.render(next, ['machines', 'hosts', 'ui']); assert.deepEqual(x.anchor(), before, kind);
      assert.equal(x.parts['log-new'].hidden, false); assert.equal(x.parts['log-new'].textContent, '3 new');
      assert.match(x.parts['log-new'].attrs['aria-label'], /3 new.*newest/i);
    }
  });
  test(`RL1 ${view}: newest stays live, including near-zero scroll`, () => {
    const x = scroller(view); x.render(state(range(30))); x.scroll(1);
    x.render(state(range(32))); assert.equal(x.log.scrollTop, 0);
    assert.match(x.log.innerHTML, /data-ev="32"/); assert.equal(x.parts['log-new'].hidden, true);
  });
  test(`RL1 control ${view}: count accumulates once, button jumps and clears, then live resumes`, () => {
    const x = scroller(view); x.render(state(range(30))); x.scroll(132);
    x.render(state(range(32))); x.render(state(range(32))); x.render(state(range(35)));
    assert.equal(x.parts['log-new'].textContent, '5 new');
    x.click('[data-log-new]');
    assert.equal(x.log.scrollTop, 0); assert.equal(x.parts['log-new'].hidden, true);
    assert.match(x.log.innerHTML, /data-ev="35"/);
    x.render(state(range(36))); assert.equal(x.parts['log-new'].hidden, true); assert.equal(x.log.scrollTop, 0);
    x.click('[data-ev]', 36); assert.deepEqual(x.opened, [{ type: 'event', id: 36 }]);
  });
  test(`RL1b M4f ${view}: manually returning to newest renders held arrivals and clears the count`, () => {
    const x = scroller(view); x.render(state(range(30))); x.scroll(132); x.render(state(range(32)));
    assert.doesNotMatch(x.log.innerHTML, /data-ev="32"/);
    x.scroll(0); assert.equal(x.parts['log-new'].hidden, true);
    assert.equal(x.parts['log-new'].textContent, '0 new');
    assert.match(x.log.innerHTML, /data-ev="32"/);
    x.render(state(range(33))); assert.match(x.log.innerHTML, /data-ev="33"/);
  });
  for (const offset of [1, 2]) {
    test(`RL1c R1 ${view}: returning to scroll(${offset}) renders held rows and clears the new button`, () => {
      const x = scroller(view); x.render(state(range(30))); x.scroll(132); x.render(state(range(32)));
      assert.doesNotMatch(x.log.innerHTML, /data-ev="32"/);
      assert.equal(x.parts['log-new'].textContent, '2 new'); assert.equal(x.parts['log-new'].hidden, false);
      x.scroll(offset);
      assert.match(x.log.innerHTML, /data-ev="32"/);
      assert.equal(x.log.scrollTop, 0);
      assert.equal(x.parts['log-new'].textContent, '0 new'); assert.equal(x.parts['log-new'].hidden, true);
      x.render(state(range(33))); assert.match(x.log.innerHTML, /data-ev="33"/);
      assert.equal(x.parts['log-new'].hidden, true);
    });
  }
  test(`RL1c R1 ${view}: scroll(3) keeps holding rows and counting new arrivals`, () => {
    const x = scroller(view); x.render(state(range(30))); x.scroll(132); x.render(state(range(32)));
    const html = x.log.innerHTML, writes = x.writes;
    x.scroll(3);
    assert.equal(x.log.scrollTop, 3); assert.equal(x.log.innerHTML, html); assert.equal(x.writes, writes);
    assert.equal(x.parts['log-new'].textContent, '2 new'); assert.equal(x.parts['log-new'].hidden, false);
    const before = x.anchor(); x.render(state(range(33)));
    assert.deepEqual(x.anchor(), before); assert.equal(x.log.innerHTML, html);
    assert.equal(x.parts['log-new'].textContent, '3 new'); assert.equal(x.parts['log-new'].hidden, false);
  });
  test(`RL1b M5f/M5c ${view}: replay preserves count and anchor, then live eviction still holds`, () => {
    const x = scroller(view); x.render(state(range(30))); x.scroll(132); x.render(state(range(32)));
    const before = x.anchor();
    assert.equal(x.parts['log-new'].textContent, '2 new');
    x.replay({ generation: 1, pending: true }); x.render(state([]));
    assert.deepEqual(x.anchor(), before);
    assert.equal(x.parts['log-new'].textContent, '2 new'); assert.equal(x.parts['log-new'].hidden, false);
    x.render(state([]), ['hosts']); assert.deepEqual(x.anchor(), before);
    assert.equal(x.parts['log-new'].textContent, '2 new');
    x.replay({ generation: 1, pending: false }); x.render(state(range(34)));
    assert.deepEqual(x.anchor(), before);
    assert.equal(x.parts['log-new'].textContent, '4 new'); assert.equal(x.parts['log-new'].hidden, false);
    assert.doesNotMatch(x.parts['log-status'].textContent, /no longer/);
    x.render(state(range(140, 141))); assert.deepEqual(x.anchor(), before);
    assert.equal(x.parts['log-new'].textContent, '144 new');
    assert.equal(x.parts['log-status'].textContent, '');
  });
  test(`RL1 ${view}: reset without anchor goes newest and announces it, including empty history`, () => {
    for (const ids of [range(10, 100), []]) {
      const x = scroller(view); x.render(state(range(30))); x.scroll(132);
      x.replay({ generation: 1, pending: true }); x.render(state([]));
      x.replay({ generation: 1, pending: false }); x.render(state(ids));
      assert.equal(x.log.scrollTop, 0); assert.equal(x.parts['log-new'].hidden, true);
      assert.match(x.parts['log-status'].textContent, /no longer.*newest/i);
      // RL1b M5j: a later ordinary render clears the obsolete reset announcement.
      x.render(state([...ids, 110]));
      assert.match(x.log.innerHTML, /data-ev="110"/);
      assert.equal(x.parts['log-status'].textContent, '');
    }
  });
  test(`RL1 ${view}: reset coalesced with replay checks row identity, not recycled id alone`, () => {
    const x = scroller(view); x.render(state(range(30))); x.scroll(132);
    x.replay({ generation: 1, pending: false });
    const next = state(range(30)); next.log.forEach(r => { r.ts += 10000; }); x.render(next);
    assert.equal(x.log.scrollTop, 0); assert.match(x.parts['log-status'].textContent, /no longer/);
  });
  test(`RL1 ${view}: live eviction of the capped rows does not displace reading; jump shows latest`, () => {
    const x = scroller(view); x.render(state(range(140))); x.scroll(400); const before = x.anchor();
    x.render(state(range(140, 141))); assert.deepEqual(x.anchor(), before);
    assert.equal(x.parts['log-new'].textContent, '140 new');
    x.click('[data-log-new]'); assert.equal(x.log.scrollTop, 0); assert.match(x.log.innerHTML, /data-ev="280"/);
  });
  test(`RL1b M4g ${view}: replay keeps a partly visible row even when the next fully visible row is gone`, () => {
    const x = scroller(view); x.render(state(range(30))); x.scroll(132);
    const before = x.anchor(), top = x.log.getBoundingClientRect().top + x.log.clientTop;
    const partial = x.log.querySelectorAll().find(r => r.id === before[0]);
    assert.ok(partial.getBoundingClientRect().top < top);
    assert.ok(partial.getBoundingClientRect().bottom > top);
    const full = x.log.querySelectorAll().find(r => r.getBoundingClientRect().top >= top);
    assert.notEqual(full.id, partial.id);
    x.replay({ generation: 1, pending: false });
    x.render(state([partial.id]));
    assert.deepEqual(x.anchor(), before);
    assert.equal(x.parts['log-status'].textContent, '');
  });
  test(`RL1b M5i ${view}: restarted lower ids count new arrivals after returning to newest`, () => {
    const x = scroller(view); x.render(state(range(140))); x.scroll(400);
    x.replay({ generation: 1, pending: true }); x.render(state([]));
    x.replay({ generation: 1, pending: false }); x.render(state(range(30)));
    assert.equal(x.log.scrollTop, 0); assert.match(x.parts['log-status'].textContent, /no longer/);
    x.scroll(132); const before = x.anchor();
    x.render(state(range(32))); x.render(state(range(32)));
    assert.deepEqual(x.anchor(), before);
    assert.equal(x.parts['log-new'].textContent, '2 new'); assert.equal(x.parts['log-new'].hidden, false);
    x.render(state(range(33))); assert.equal(x.parts['log-new'].textContent, '3 new');
  });
  test(`RL1c R4 ${view}: first lower-id batch after empty replay highlights only pulsed rows once`, () => {
    const x = scroller(view); x.render(state(range(140))); x.scroll(400);
    const before = x.anchor();
    x.replay({ generation: 1, pending: true }); x.render(state([]));
    assert.deepEqual(x.anchor(), before);
    x.replay({ generation: 1, pending: false }); x.render(state([]));
    assert.equal(x.log.scrollTop, 0); assert.match(x.log.innerHTML, /No recent events/);
    assert.match(x.parts['log-status'].textContent, /no longer.*newest/i);
    const next = state(range(3)); next.pulses = [{ id: 1 }, { id: 3 }];
    x.render(next);
    for (const id of [1, 3]) assert.match(x.log.innerHTML, new RegExp('class="lr nw" data-ev="' + id + '"'));
    assert.match(x.log.innerHTML, /class="lr" data-ev="2"/);
    assert.equal(x.parts['log-new'].hidden, true);
    x.render(next); assert.doesNotMatch(x.log.innerHTML, /class="lr nw"/);
  });
  test(`RL1b M4o ${view}: event total updates while the rendered window is held`, () => {
    const x = scroller(view); x.render(state(range(30))); x.scroll(132);
    const before = x.anchor(), html = x.log.innerHTML;
    assert.equal(x.parts.logn.textContent, '30 events · newest first');
    x.render(state(range(32)));
    assert.equal(x.parts.logn.textContent, '32 events · newest first');
    x.render(state(range(140)));
    assert.equal(x.parts.logn.textContent, '120 of 140 · newest first');
    assert.equal(x.log.innerHTML, html); assert.deepEqual(x.anchor(), before);
  });
  for (const pending of [false, true]) {
    test(`RL1b M4k/M4l ${view}: collector off replaces held rows with replay pending=${pending}`, () => {
      const x = scroller(view); x.render(state(range(30))); x.scroll(132); x.render(state(range(32)));
      assert.equal(x.parts['log-new'].textContent, '2 new');
      const generation = pending ? 1 : 0;
      x.replay({ generation, pending }); x.render({ ...state(range(32)), collector: false });
      assert.match(x.log.innerHTML, /Event feed not enabled/); assert.doesNotMatch(x.log.innerHTML, /data-ev=/);
      assert.equal(x.log.scrollTop, 0); assert.equal(x.parts['log-new'].hidden, true);
      assert.equal(x.parts['log-new'].textContent, '0 new');
      assert.equal(x.parts.logn.textContent, '32 events · feed off');
      x.replay({ generation, pending: false }); x.render(state(range(34)));
      assert.match(x.log.innerHTML, /data-ev="34"/); assert.equal(x.parts['log-new'].hidden, true);
    });
  }
  test(`RL1 ${view}: collector-off and empty states remain available; destroy removes scroll listener`, () => {
    const x = scroller(view); x.render(state([])); assert.match(x.log.innerHTML, /No recent events/);
    x.render({ ...state([]), collector: false }); assert.match(x.log.innerHTML, /Event feed not enabled/);
    x.h.destroy(); assert.equal(x.listeners.size, 0);
  });
}

test('RL1: the real dispatch exposes reset generation and history completion even between frames', () => {
  const sandbox = { initial: () => ({ lastId: 30, storeId: 'one' }), DIRTY: [], dirtyOf: () => [],
    deps: {}, reduce: (s, a) => a.next || s, loop: { request() {} } };
  const start = main.indexOf('// ---------- state ----------'), end = main.indexOf('const fetchJSON', start);
  const api = vm.runInNewContext(main.slice(start, end) + '\n({dispatch, replay: () => logReplay})', sandbox);
  api.dispatch({ type: 'reset', next: { lastId: 0, storeId: null } });
  assert.equal(api.replay().generation, 1); assert.equal(api.replay().pending, true);
  api.dispatch({ type: 'history', next: { lastId: 30, storeId: 'one' } });
  assert.equal(api.replay().pending, false);
  api.dispatch({ type: 'snapshot', next: { lastId: 0, storeId: 'two' } });
  assert.equal(api.replay().generation, 2); assert.equal(api.replay().pending, true);
  assert.match(main.slice(main.indexOf('const shared = {'), main.indexOf('// ---------- the page frame')), /logReplay:\s*\(\) => logReplay/);
});

test('RL1b M5g: a snapshot changing only storeId starts replay even with unchanged lastId', () => {
  const sandbox = { initial: () => ({ lastId: 30, storeId: 'one' }), DIRTY: [], dirtyOf: () => [],
    deps: {}, reduce: (s, a) => a.next || s, loop: { request() {} } };
  const start = main.indexOf('// ---------- state ----------'), end = main.indexOf('const fetchJSON', start);
  const api = vm.runInNewContext(main.slice(start, end) + '\n({dispatch, replay: () => logReplay})', sandbox);
  api.dispatch({ type: 'snapshot', next: { lastId: 30, storeId: 'one' } });
  assert.equal(api.replay().generation, 0); assert.equal(api.replay().pending, false);
  api.dispatch({ type: 'snapshot', next: { lastId: 30, storeId: 'two' } });
  assert.equal(api.replay().generation, 1); assert.equal(api.replay().pending, true);
  api.dispatch({ type: 'history', next: { lastId: 30, storeId: 'two' } });
  assert.equal(api.replay().generation, 1); assert.equal(api.replay().pending, false);
});

for (const storeId of ['synthetic-store', null]) {
  test(`RL1c R2: lowered snapshot lastId starts replay with unchanged storeId=${storeId}`, () => {
    const sandbox = { initial: () => ({ lastId: 30, storeId }), DIRTY: [], dirtyOf: () => [],
      deps: {}, reduce: (s, a) => a.next || s, loop: { request() {} } };
    const start = main.indexOf('// ---------- state ----------'), end = main.indexOf('const fetchJSON', start);
    const api = vm.runInNewContext(main.slice(start, end) + '\n({dispatch, replay: () => logReplay})', sandbox);
    assert.equal(api.replay().generation, 0); assert.equal(api.replay().pending, false);
    api.dispatch({ type: 'snapshot', next: { lastId: 10, storeId } });
    assert.equal(api.replay().generation, 1); assert.equal(api.replay().pending, true);
    api.dispatch({ type: 'history', next: { lastId: 10, storeId } });
    assert.equal(api.replay().generation, 1); assert.equal(api.replay().pending, false);
    api.dispatch({ type: 'snapshot', next: { lastId: 10, storeId } });
    assert.equal(api.replay().generation, 1); assert.equal(api.replay().pending, false);
    api.dispatch({ type: 'snapshot', next: { lastId: 0, storeId } });
    assert.equal(api.replay().generation, 2); assert.equal(api.replay().pending, true);
  });
}

for (const lastId of [0, 30]) {
  test(`RL1c R3: first snapshot establishing storeId at lastId=${lastId} does not start replay`, () => {
    const sandbox = { initial: () => ({ lastId: 0, storeId: null }), DIRTY: [], dirtyOf: () => [],
      deps: {}, reduce: (s, a) => a.next || s, loop: { request() {} } };
    const start = main.indexOf('// ---------- state ----------'), end = main.indexOf('const fetchJSON', start);
    const api = vm.runInNewContext(main.slice(start, end) + '\n({dispatch, replay: () => logReplay})', sandbox);
    api.dispatch({ type: 'snapshot', next: { lastId, storeId: 'synthetic-store' } });
    assert.equal(api.replay().generation, 0); assert.equal(api.replay().pending, false);
    api.dispatch({ type: 'history', next: { lastId, storeId: 'synthetic-store' } });
    assert.equal(api.replay().generation, 0); assert.equal(api.replay().pending, false);
  });
}


test('RL1: a held row keeps its own inspector data after live retention evicts it', () => {
  const x = scroller('runlog'); x.render(state(range(30))); x.scroll(132);
  const id = x.anchor()[0]; x.render(state(range(140, 141))); x.click('[data-ev]', id);
  assert.deepEqual(x.opened, [{ type: 'event', id }]);
  assert.deepEqual(x.details, [row(id)]);
});

test('RL1: real inspector render receives held event data without changing the store or other regions', () => {
  const frames = [], seen = [], event = row(25), original = { log: [], pulses: [] };
  const insp = { render(s) { seen.push(['inspector', s]); } };
  const hdr = { render(s) { seen.push(['header', s]); } };
  const sandbox = { initial: () => original, DIRTY: [], dirtyOf: () => [], deps: {}, reduce: s => s,
    inspector: { sameRef: (a, b) => a?.type === b?.type && a?.id === b?.id },
    insp, hdr, chrome: [hdr, insp], rm: true, PULSE_MS: 5000, createLoop: views.createLoop,
    requestAnimationFrame: fn => frames.push(fn), doc: { hidden: false }, window: { scrollY: 0 },
    plan: views.planFor('runlog'), ui: {}, fitGraph() {}, root: {},
  };
  const stateStart = main.indexOf('// ---------- state ----------'), stateEnd = main.indexOf('const fetchJSON', stateStart);
  const selectStart = main.indexOf('let open = null;'), selectEnd = main.indexOf('// ---------- the shared ctx', selectStart);
  const loopStart = main.indexOf('// ---------- the single rAF loop'), loopEnd = main.indexOf('// ---------- sizes', loopStart);
  const api = vm.runInNewContext(main.slice(stateStart, stateEnd) + main.slice(selectStart, selectEnd)
    + main.slice(loopStart, loopEnd) + '\n({openInspector, state: () => state})', sandbox);
  api.openInspector({ type: 'event', id: 25 }, event); frames.shift()();
  const log = seen.find(([name]) => name === 'inspector')[1].log;
  assert.equal(log.length, 1); assert.equal(log[0], event);
  assert.equal(seen.find(([name]) => name === 'header')[1], original);
  assert.equal(api.state(), original); assert.equal(original.log.length, 0);
  seen.length = 0;
  api.openInspector({ type: 'event', id: 25 }, event); frames.shift()();
  assert.equal(seen.find(([name]) => name === 'inspector')[1], original);
});

// RL1d: boundary and lifecycle assertions exercise the real mount and dispatch.
for (const view of ['runlog', 'ops']) {
  for (const offset of [1, 2]) {
    test(`RL1d R95-1 ${view}: scroll(${offset}) without held arrivals neither redraws nor snaps`, () => {
      const x = scroller(view); x.render(state(range(30)));
      const html = x.log.innerHTML, writes = x.writes;
      x.scroll(offset);
      assert.equal(x.log.scrollTop, offset);
      assert.equal(x.writes, writes); assert.equal(x.log.innerHTML, html);
      assert.equal(x.parts['log-new'].textContent, '0 new'); assert.equal(x.parts['log-new'].hidden, true);
    });
  }
  for (const [offset, held] of [[1, false], [2, false], [3, true]]) {
    test(`RL1d R95-2 ${view}: fresh arrivals at scroll(${offset}) are ${held ? 'held' : 'live'}`, () => {
      const x = scroller(view); x.render(state(range(30))); x.scroll(offset);
      const writes = x.writes, before = x.anchor();
      x.render(state(range(32)));
      assert.equal(x.parts['log-new'].hidden, !held);
      assert.equal(x.parts['log-new'].textContent, held ? '2 new' : '0 new');
      if (held) {
        assert.equal(x.log.scrollTop, 3); assert.equal(x.writes, writes);
        assert.deepEqual(x.anchor(), before); assert.doesNotMatch(x.log.innerHTML, /data-ev="32"/);
      } else {
        assert.equal(x.log.scrollTop, 0); assert.equal(x.writes, writes + 1);
        assert.match(x.log.innerHTML, /data-ev="32"/);
      }
    });
  }
  test(`RL1d R95-3 ${view}: replay at newest renders current empty and partial frames live`, () => {
    const x = scroller(view); x.render(state(range(30)));
    x.replay({ generation: 1, pending: true }); x.render(state([]));
    assert.match(x.log.innerHTML, /No recent events/); assert.doesNotMatch(x.log.innerHTML, /data-ev=/);
    assert.equal(x.parts.logn.textContent, '0 events · newest first');
    assert.equal(x.parts['log-status'].textContent, ''); assert.equal(x.parts['log-new'].hidden, true);
    x.render(state(range(2)));
    assert.match(x.log.innerHTML, /data-ev="2"/); assert.equal(x.parts.logn.textContent, '2 events · newest first');
    assert.equal(x.parts['log-new'].textContent, '0 new'); assert.equal(x.parts['log-new'].hidden, true);
    x.replay({ generation: 1, pending: false }); x.render(state(range(3)));
    assert.match(x.log.innerHTML, /data-ev="3"/); assert.equal(x.parts['log-new'].hidden, true);
  });
  test(`RL1d sweep ${view}: a row ending exactly at the content border is no longer visible`, () => {
    const x = scroller(view); x.render(state(range(30))); x.scroll(24);
    assert.deepEqual(x.anchor(), [29, 51]);
    const writes = x.writes;
    x.replay({ generation: 1, pending: false }); x.render(state([29]));
    assert.deepEqual(x.anchor(), [29, 51]); assert.equal(x.writes, writes);
    assert.equal(x.parts['log-status'].textContent, '');
  });
  test(`RL1d sweep ${view}: noninteger ids neither count nor advance the arrival watermark`, () => {
    const x = scroller(view); x.render(state(range(30))); x.scroll(132);
    const next = state(range(32)); next.log.push(row('40'), row(40.5));
    x.render(next); assert.equal(x.parts['log-new'].textContent, '2 new');
    x.render(next); assert.equal(x.parts['log-new'].textContent, '2 new');
    next.log.push(row(33)); x.render(next);
    assert.equal(x.parts['log-new'].textContent, '3 new');
  });
}

test('RL1d R95-4: reset announcements are a status region; log and newest button retain their ARIA contract', () => {
  for (const opts of [{}, { only: ['log'], fill: true }]) {
    const html = shellHTML(opts);
    assert.match(html, /<p\b[^>]*data-part="log-status"[^>]*role="status"/);
    assert.match(html, /<div\b[^>]*data-part="log"[^>]*role="log"[^>]*aria-live="off"/);
    assert.match(html, /<button\b[^>]*data-log-new[^>]*aria-label="Show newest events"[^>]*aria-controls="run-log"/);
  }
});

test('RL1d sweep: panels without a log mount, render and destroy without touching log controls', () => {
  const x = scroller('ops', { opts: { only: ['tokens'] } });
  assert.doesNotMatch(x.el.innerHTML, /data-part="log"/);
  x.render(state(range(3))); x.h.destroy();
  assert.equal(x.writes, 0); assert.equal(x.listeners.size, 0);
});

test('RL1d sweep: an early programmatic newest click is harmless before first render', () => {
  const x = scroller('runlog'); x.click('[data-log-new]');
  assert.equal(x.writes, 0);
  x.render(state(range(3))); assert.match(x.log.innerHTML, /data-ev="3"/);
});

test('RL1d sweep: missing row-query capability falls back to live rendering', () => {
  const x = scroller('runlog'); x.render(state(range(30))); x.scroll(132);
  x.log.querySelectorAll = undefined;
  x.render(state(range(32)));
  assert.match(x.log.innerHTML, /data-ev="32"/); assert.equal(x.log.scrollTop, 0);
  assert.equal(x.parts['log-new'].hidden, true);
});

test('RL1d sweep: non-snapshot actions cannot manufacture replay generations', () => {
  const sandbox = { initial: () => ({ lastId: 30, storeId: 'one' }), DIRTY: [], dirtyOf: () => [],
    deps: {}, reduce: (s, a) => a.next || s, loop: { request() {} } };
  const start = main.indexOf('// ---------- state ----------'), end = main.indexOf('const fetchJSON', start);
  const api = vm.runInNewContext(main.slice(start, end) + '\n({dispatch, replay: () => logReplay})', sandbox);
  api.dispatch({ type: 'history', next: { lastId: 10, storeId: 'two' } });
  assert.equal(api.replay().generation, 0); assert.equal(api.replay().pending, false);
  api.dispatch({ type: 'snapshot', next: { lastId: 5, storeId: 'two' } });
  assert.equal(api.replay().generation, 1); assert.equal(api.replay().pending, true);
  api.dispatch({ type: 'events', next: { lastId: 6, storeId: 'two' } });
  assert.equal(api.replay().generation, 1); assert.equal(api.replay().pending, true);
  api.dispatch({ type: 'history', next: { lastId: 6, storeId: 'two' } });
  assert.equal(api.replay().generation, 1); assert.equal(api.replay().pending, false);
});

test('RL1d sweep: main mounts an inspector only when both its element and plan allow it', () => {
  const start = main.indexOf('const inspEl ='), end = main.indexOf('// ---------- the single rAF loop', start);
  for (const present of [false, true]) for (const enabled of [false, true]) {
    const calls = [], element = {}, handle = {};
    const sandbox = { doc: { getElementById: () => present ? element : null }, plan: { inspector: enabled },
      chrome: [], ctxFor: () => ({}), inspector: { mount(el) { calls.push(el); return handle; } } };
    vm.runInNewContext(main.slice(start, end), sandbox);
    assert.deepEqual(calls, present && enabled ? [element] : []);
    assert.deepEqual(sandbox.chrome, present && enabled ? [handle] : []);
  }
});

test('RL1d sweep: held inspector data replaces its retained id once and never leaks into non-event selections', () => {
  const frames = [], seen = [], event = { ...row(25), text: 'synthetic held version' };
  const original = { log: [row(25), row(26)], pulses: [] };
  const insp = { render(s) { seen.push(['inspector', s]); } };
  const hdr = { render(s) { seen.push(['header', s]); } };
  const sandbox = { initial: () => original, DIRTY: [], dirtyOf: () => [], deps: {}, reduce: s => s,
    inspector: { sameRef: (a, b) => a?.type === b?.type && a?.id === b?.id },
    insp, hdr, chrome: [hdr, insp], rm: true, PULSE_MS: 5000, createLoop: views.createLoop,
    requestAnimationFrame: fn => frames.push(fn), doc: { hidden: false }, window: { scrollY: 0 },
    plan: views.planFor('runlog'), ui: {}, fitGraph() {}, root: {},
  };
  const stateStart = main.indexOf('// ---------- state ----------'), stateEnd = main.indexOf('const fetchJSON', stateStart);
  const selectStart = main.indexOf('let open = null;'), selectEnd = main.indexOf('// ---------- the shared ctx', selectStart);
  const loopStart = main.indexOf('// ---------- the single rAF loop'), loopEnd = main.indexOf('// ---------- sizes', loopStart);
  const api = vm.runInNewContext(main.slice(stateStart, stateEnd) + main.slice(selectStart, selectEnd)
    + main.slice(loopStart, loopEnd) + '\n({openInspector})', sandbox);
  api.openInspector({ type: 'event', id: 25 }, event); frames.shift()();
  const log = seen.find(([name]) => name === 'inspector')[1].log;
  assert.deepEqual(Array.from(log, e => e.id), [25, 26]);
  assert.equal(log[0], event); assert.equal(log[1], original.log[1]);
  assert.equal(seen.find(([name]) => name === 'header')[1], original);
  assert.equal(original.log[0].text, 'synthetic event');
  seen.length = 0;
  api.openInspector({ type: 'machine', id: 'alpha' }, event); frames.shift()();
  assert.equal(seen.find(([name]) => name === 'inspector')[1], original);
  assert.equal(seen.find(([name]) => name === 'header')[1], original);
});

test('RL1d sweep: a scrolled window with no eligible event row resumes live rendering', () => {
  const x = scroller('runlog'); x.render(state(range(30))); x.scroll(132);
  // The DOM boundary can supply no inspectable row even in a scrollable window.
  x.log.querySelectorAll = () => [];
  x.render(state(range(32)));
  assert.match(x.log.innerHTML, /data-ev="32"/); assert.equal(x.log.scrollTop, 0);
  assert.equal(x.parts['log-new'].hidden, true);
});
