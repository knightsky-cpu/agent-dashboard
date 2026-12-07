// Alignment with the committed P1 contract (align-dom): one feed per page and its visibility wiring (F10),
// CSSOM painting instead of style="" (CSP), and host_id -> machine id through the store (F8).
import test from 'node:test';
import assert from 'node:assert/strict';
import { planFor, bindVisibility, paint, PAINT_ATTRS, machineOf, hostOf, dirtyOf } from '../../skill/assets/ops/js/views.js';

// ---------- F10: one feed per page; events only where the stream is drawn ----------

test('planFor: the event stream only for ops, machines, pipeline and graph', () => {
  for (const v of ['ops', 'machines', 'pipeline', 'graph']) {
    assert.equal(planFor(v).feed, true, v);
    assert.equal(planFor(v).events, true, v);
  }
  assert.equal(planFor('accounts').feed, true);
  assert.equal(planFor('accounts').events, false);
  assert.equal(planFor('terminal').feed, false);
  assert.equal(planFor('terminal').events, false);
});

const fakeDoc = hidden => {
  const ls = {};
  return { hidden, addEventListener(t, f) { (ls[t] = ls[t] || []).push(f); },
    removeEventListener(t, f) { ls[t] = (ls[t] || []).filter(x => x !== f); },
    fire(t) { for (const f of ls[t] || []) f(); }, count: t => (ls[t] || []).length };
};
const fakeFeed = () => { const calls = []; return { calls, pause() { calls.push('pause'); }, resume() { calls.push('resume'); } }; };

test('bindVisibility: hidden pauses the feed, visible resumes it and calls onVisible', () => {
  const doc = fakeDoc(false), feed = fakeFeed();
  let shown = 0;
  const off = bindVisibility(doc, feed, () => shown++);
  doc.hidden = true; doc.fire('visibilitychange');
  doc.hidden = false; doc.fire('visibilitychange');
  assert.deepEqual(feed.calls, ['pause', 'resume']);
  assert.equal(shown, 1);
  off();
  assert.equal(doc.count('visibilitychange'), 0);
});

test('bindVisibility: a page that starts hidden pauses at once; no feed still redraws on visible', () => {
  const doc = fakeDoc(true), feed = fakeFeed();
  bindVisibility(doc, feed, () => {});
  assert.deepEqual(feed.calls, ['pause']);
  const d2 = fakeDoc(false);
  let shown = 0;
  bindVisibility(d2, null, () => shown++);
  d2.hidden = true; d2.fire('visibilitychange'); d2.hidden = false; d2.fire('visibilitychange');
  assert.equal(shown, 1);
});

// ---------- CSP: data-* hints painted through the CSSOM ----------

const fakeNode = data => {
  const props = {}, st = { setProperty(k, v) { props[k] = v; } };
  return { dataset: { ...data }, style: new Proxy(st, { set(t, k, v) { props[k] = v; return true; } }), props };
};
const fakeRoot = nodes => ({ querySelectorAll(sel) { this.sel = sel; return nodes; } });

test('paint: colours go through hex, sizes are clamped percentages, custom properties via setProperty', () => {
  const a = fakeNode({ c: '#ff2bd6', w: '42.5' });
  const b = fakeNode({ cc: 'red;x', h: '250' });
  const c = fakeNode({ bg: '#00e5ff', w: 'NaN' });
  const root = fakeRoot([a, b, c]);
  paint(root);
  for (const k of PAINT_ATTRS) assert.ok(root.sel.includes('[' + k + ']'), k);
  assert.deepEqual(a.props, { '--c': '#ff2bd6', width: '42.5%' });
  assert.equal(b.props['--cc'], '#00e5ff');  // hex() palette fallback, never the raw text
  assert.equal(b.props.height, '100%');
  assert.deepEqual(c.props, { background: '#00e5ff', width: '0%' });
});

test('paint: the root itself is painted too, and a missing root is a no-op', () => {
  const n = fakeNode({ c: '#a6ff00' });
  n.querySelectorAll = () => [];
  paint(n);
  assert.equal(n.props['--c'], '#a6ff00');
  paint(null);
});

// ---------- F8: host_id -> machine id is the store's job (snapshot machine_id); the DOM only reads its result ----------

test('machineOf: the machine id the store put on an entry; null (unknown machine) for anything else', () => {
  const s = { hosts: { alpha: { hostId: 'h-alpha', stale: false } }, hostMap: { 'h-alpha': 'alpha' } };
  assert.equal(machineOf(s, 'alpha'), 'alpha');
  assert.equal(machineOf(s, null), null);
  assert.equal(machineOf(s, ''), null);
  assert.equal(machineOf(s, 7), null);
});

test('hostOf: state.hosts is keyed by machine id; prototype keys and missing hosts give null', () => {
  const s = { hosts: { alpha: { hostId: 'h-alpha', stale: true } } };
  assert.equal(hostOf(s, 'alpha'), s.hosts.alpha);
  assert.equal(hostOf(s, 'h-alpha'), null);
  assert.equal(hostOf(s, 'constructor'), null);
  assert.equal(hostOf(s, '__proto__'), null);
  assert.equal(hostOf({}, 'alpha'), null);
  assert.equal(hostOf(null, 'alpha'), null);
});

test('no DOM module reads the /live.json collector block or a machine host field', async () => {
  const { readFileSync } = await import('node:fs');
  const mods = ['main', 'views', 'terminal-view', 'header', 'machines', 'pipeline', 'panels', 'dock', 'holo-view',
    'ring-view', 'inspector', 'legend', 'accounts-slot'];
  for (const f of mods) {
    const src = readFileSync(new URL('../../skill/assets/ops/js/' + f + '.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\.collector\b(?!\s*===?\s*(true|false))|\[['"]collector['"]\]|collector\.host_id|\.ssh\b/, f);
    assert.doesNotMatch(src, /\b(m|mm|machine|rec|x|v)\.host\b|\[['"]host['"]\]/, f);
  }
});

test('dirtyOf (coverage): the store\'s unknown-host bucket and host map mark hosts', () => {
  const a = { unknown: {}, hostMap: {} };
  assert.ok(dirtyOf(a, { ...a, unknown: { zulu: {} } }).has('hosts'));
  assert.ok(dirtyOf(a, { ...a, hostMap: { 'h-a': 'alpha' } }).has('hosts'));
});

test('R10 (coverage): every link to another view is built with withKey(path, location.search)', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const dir = new URL('../../skill/assets/ops/js/', import.meta.url);
  let seen = 0;
  for (const f of readdirSync(dir).filter(n => n.endsWith('.js'))) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    for (const m of src.matchAll(/['"`]\/(view\/|ops['"`?#])/g)) {
      seen++;
      const before = src.slice(Math.max(0, m.index - 40), m.index);
      assert.match(before, /withKey\(\s*$/, f + ': ' + src.slice(m.index, m.index + 30));
    }
  }
  assert.ok(seen >= 2, 'header and the accounts jump link');
});

// ---------- integrate: data-w / data-h are size hints only (paint() turns any other value into 0%) ----------
// Regression: panels.js tagged the token rows data-h="claude|codex|agy" and header.js used data-h="title|clock|…"
// as lookup keys; paint() read them as heights, so each token row became 0 px tall and the three rows overlapped.
import { readFileSync as readSrc } from 'node:fs';
import vmSrc from 'node:vm';
import { initial as initS, reduce as reduceS } from '../../skill/assets/ops/js/store.js';
import { tokensHTML, contextHTML, dispatchHTML, logHTML } from '../../skill/assets/ops/js/panels.js';
import { headerHTML, stripHTML } from '../../skill/assets/ops/js/header.js';
import { esc as escS } from '../../skill/assets/ops/js/fmt.js';

const sizeHints = html => [...String(html).matchAll(/\sdata-([wh])="([^"]*)"/g)].map(m => m[1] + '=' + m[2]);
const nonNumeric = html => sizeHints(html).filter(x => !/^[wh]=-?\d+(\.\d+)?$/.test(x));

test('integrate: panels and header markup never put a non-numeric value in a paint size hint (data-w / data-h)', () => {
  const fx = n => JSON.parse(readSrc(new URL('../fixtures/p4/' + n, import.meta.url), 'utf8'));
  const tpl = readSrc(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
  const b = '// @pure:status begin', e = '// @pure:status end';
  const deps = vmSrc.runInContext(tpl.slice(tpl.indexOf(b) + b.length, tpl.indexOf(e)) + '\n;({ liveStatus, liveBasis, badgeParts })', vmSrc.createContext({ LIVE: true }));
  const NOW = Date.parse('2026-12-06T10:03:12Z');
  let s = reduceS(initS(), { type: 'live', body: fx('live-basic.json'), now: NOW - 12000 }, deps);
  s = reduceS(s, { type: 'collector', on: true }, deps);
  s = reduceS(s, { type: 'snapshot', body: fx('snapshot-basic.json'), now: NOW }, deps);
  s = reduceS(s, { type: 'history', body: fx('history-basic.json'), now: NOW }, deps);
  const htmls = { tokens: tokensHTML(s), context: contextHTML(s), dispatch: dispatchHTML(s), log: logHTML(s),
    header: headerHTML(s, NOW, { esc: escS, search: '' }), strip: stripHTML(s, NOW, { esc: escS, view: 'pipeline' }),
    stripOff: stripHTML(null, NOW, { esc: escS, view: 'terminal', feed: false }) };
  for (const [k, h] of Object.entries(htmls)) assert.deepEqual(nonNumeric(h), [], k);
  assert.ok(sizeHints(htmls.context).length > 0, 'the context bars still carry numeric widths');
});
