// accounts-panel.js (P4b contract §3): DOM smoke tests against a tiny fake element.
// All data is synthetic. The model is injected through ctx.model so the panel tests alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const panelUrl = new URL('../../skill/assets/ops/js/accounts-panel.js', import.meta.url);
const modelUrl = new URL('../../skill/assets/ops/js/accounts-model.js', import.meta.url);
const { mountAccountsChip, mountAccountsPanel } = await import(panelUrl);

const OFF_TEXT = 'Account readings are off on this server';
const FIVE_MIN = 5 * 60 * 1000;
const COOLDOWN = 20 * 1000;

// ---------- fakes ----------

// Fake CSSOM: querySelectorAll('[data-c]' | '[data-w]') returns one node per attribute in the current
// innerHTML; every style write lands in el.styled as [attr, value, property, written].
function fakeEl() {
  const listeners = {};
  const styled = [];
  return {
    innerHTML: '',
    listeners,
    styled,
    querySelectorAll(sel) {
      const m = /^\[(data-[a-z]+)\]$/.exec(sel);
      if (!m) return [];
      const re = new RegExp(`\\s${m[1]}="([^"]*)"`, 'g');
      return [...this.innerHTML.matchAll(re)].map(([, v]) => ({
        getAttribute: (n) => (n === m[1] ? v : null),
        style: {
          setProperty: (prop, val) => styled.push([m[1], v, prop, val]),
          set width(val) { styled.push([m[1], v, 'width', val]); },
        },
      }));
    },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    // dispatch a click on an element carrying data-act=<act> (or on nothing actionable)
    click(act) {
      const hit = act ? { getAttribute: (n) => (n === 'data-act' ? act : null) } : null;
      const evt = { target: { closest: (sel) => (sel === '[data-act]' ? hit : null) }, preventDefault() {} };
      for (const fn of listeners.click || []) fn(evt);
    },
  };
}

function fakeTimers() {
  let next = 1;
  const t = { intervals: new Map(), timeouts: new Map(), cleared: [], clearedT: [] };
  t.setInterval = (fn, ms) => { const id = next++; t.intervals.set(id, { fn, ms }); return id; };
  t.clearInterval = (id) => { t.cleared.push(id); t.intervals.delete(id); };
  t.setTimeout = (fn, ms) => { const id = next++; t.timeouts.set(id, { fn, ms }); return id; };
  t.clearTimeout = (id) => { t.clearedT.push(id); t.timeouts.delete(id); };
  t.fireTimeouts = () => { const all = [...t.timeouts.values()]; t.timeouts.clear(); all.forEach((x) => x.fn()); };
  return t;
}

const claudeCard = {
  provider: 'claude', title: 'Claude', account: 'u•••@e•••.com', plan: 'plan-a', status: 'ok',
  asOf: 'as of 10:05',
  meters: [
    { label: 'Weekly (all models)', percent: 42, resets: 'resets in 3 d', tone: 'ok' },
    { label: 'Five hour', percent: 130, resets: 'resets in 2 h', tone: 'orange' },
  ],
};
const codexCard = {
  provider: 'codex', title: 'Codex', account: '', plan: 'plan-b', status: 'ok',
  note: 'from the last Codex reading on alpha, 12 min ago',
  meters: [{ label: 'Primary window', percent: 81, resets: 'resets in 40 min', tone: 'amber' }],
};

function fakeModel(over = {}) {
  const calls = { cards: [] };
  const model = {
    calls,
    cards(body, state, now) {
      calls.cards.push({ body, state, now });
      const out = [];
      if (body && body.enabled) out.push(claudeCard);
      out.push(codexCard);
      return out;
    },
    chip(cards) { return cards.some((c) => c.provider === 'claude') ? 'Claude 42% wk' : 'Accounts'; },
    contexts() {
      return [
        { label: 'lane-1', harness: 'codex', percent: 37, approx: true },
        { label: 'lane-2', harness: 'claude', percent: null, text: 'No Claude context reading yet' },
      ];
    },
    ...over,
  };
  return model;
}

function makeCtx(over = {}) {
  const timers = fakeTimers();
  const fetched = [];
  const subs = [];
  let unsubscribed = 0;
  let opened = 0;
  let state = { tag: 's0' };
  const replies = over.replies || {};
  const ctx = {
    fetchJSON(path) {
      fetched.push(path);
      const r = replies[path] !== undefined ? replies[path] : { enabled: true, providers: [{ provider: 'claude' }] };
      return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
    },
    getState: () => state,
    subscribe(fn) { subs.push(fn); return () => { unsubscribed++; }; },
    openPanel() { opened++; },
    setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    now: () => 1000,
    model: over.model || fakeModel(),
  };
  return {
    ctx, timers, fetched, subs,
    get unsubscribed() { return unsubscribed; },
    get opened() { return opened; },
    setState(s) { state = s; subs.forEach((f) => f(s)); },
  };
}

const flush = () => new Promise((r) => setImmediate(r));

test('panel: a no-plan-limits card shows the message in place of meters', async () => {
  const el = fakeEl();
  const h = makeCtx({ model: fakeModel({ cards: () => [{ ...claudeCard, planLimits: false }], contexts: () => [] }) });
  const panel = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.match(el.innerHTML, /No plan limits reported/);
  assert.doesNotMatch(el.innerHTML, /role="meter"/);
  panel.destroy();
});

test('panel: the real model renders a scoped label as escaped text', async () => {
  const el = fakeEl();
  const body = { enabled: true, providers: [{ provider: 'agy', status: 'ok',
    meters: [{ kind: 'weekly', group: '<Model-B>', percent: 8 }] }] };
  const h = makeCtx({ replies: { '/accounts.json': body } });
  delete h.ctx.model;
  const panel = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.match(el.innerHTML, /&lt;Model-B&gt; · Weekly/);
  assert.doesNotMatch(el.innerHTML, /<Model-B>/);
  panel.destroy();
});

// ---------- panel ----------

test('panel loads /accounts.json on mount and renders the model cards', async () => {
  const el = fakeEl(); const h = makeCtx();
  const p = mountAccountsPanel(el, h.ctx);
  assert.equal(typeof p.update, 'function'); assert.equal(typeof p.destroy, 'function');
  await flush();
  assert.deepEqual(h.fetched, ['/accounts.json']);
  assert.match(el.innerHTML, /Claude/);
  assert.match(el.innerHTML, /u•••@e•••\.com/);
  assert.match(el.innerHTML, /plan-a/);
  assert.match(el.innerHTML, /from the last Codex reading on alpha, 12 min ago/);
  assert.match(el.innerHTML, /resets in 3 d/);
  const last = h.ctx.model.calls.cards.at(-1);
  assert.deepEqual(last.body, { enabled: true, providers: [{ provider: 'claude' }] });
  assert.deepEqual(last.state, { tag: 's0' });
  assert.equal(last.now, 1000);
  assert.doesNotMatch(el.innerHTML, new RegExp(OFF_TEXT));
  p.destroy();
});

test('disabled feed shows the exact off text and still shows the passive Codex card', async () => {
  const el = fakeEl(); const h = makeCtx({ replies: { '/accounts.json': { enabled: false, providers: [] } } });
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.ok(el.innerHTML.includes(OFF_TEXT), el.innerHTML);
  assert.match(el.innerHTML, /Codex/);
  assert.doesNotMatch(el.innerHTML, /plan-a/);
  p.destroy();
});

test('meters carry role=meter with clamped aria-valuenow, and a colour class', async () => {
  const el = fakeEl(); const h = makeCtx();
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  const meters = el.innerHTML.match(/<[^>]*role="meter"[^>]*>/g) || [];
  assert.ok(meters.length >= 3, el.innerHTML);
  assert.ok(meters.some((m) => /aria-valuenow="42"/.test(m)));
  assert.ok(meters.some((m) => /aria-valuenow="100"/.test(m)), 'clamped to 100');
  assert.ok(meters.every((m) => /aria-valuemin="0"/.test(m) && /aria-valuemax="100"/.test(m)));
  assert.match(el.innerHTML, /tone-amber/);
  assert.match(el.innerHTML, /tone-orange/);
  p.destroy();
});

test('a meter without a finite percent is not a role=meter', async () => {
  const model = fakeModel({ cards: () => [{ provider: 'agy', title: 'agy', meters: [{ label: 'Weekly', percent: 'x' }] }],
    contexts: () => [] });
  const el = fakeEl(); const h = makeCtx({ model });
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.doesNotMatch(el.innerHTML, /role="meter"/);
  assert.doesNotMatch(el.innerHTML, /NaN/);
  p.destroy();
});

test('all data text is escaped (& < > " \')', async () => {
  const bad = `<img src=x onerror="a('b')">&`;
  const model = fakeModel({
    cards: () => [{ provider: bad, title: bad, account: bad, plan: bad, note: bad, asOf: bad,
      meters: [{ label: bad, percent: 10, resets: bad, tone: bad }] }],
    contexts: () => [{ label: bad, percent: null, text: bad }],
  });
  const el = fakeEl(); const h = makeCtx({ model });
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.doesNotMatch(el.innerHTML, /<img/);
  assert.doesNotMatch(el.innerHTML, /onerror="/);
  assert.match(el.innerHTML, /&lt;img src=x onerror=&quot;a\(&#39;b&#39;\)&quot;&gt;&amp;/);
  assert.doesNotMatch(el.innerHTML, /tone-&lt;/, 'unknown tones are dropped, not echoed into a class');
  p.destroy();
});

test('contexts: Codex percent is a meter marked ≈; others show their text', async () => {
  const el = fakeEl(); const h = makeCtx();
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.match(el.innerHTML, /lane-1/);
  assert.match(el.innerHTML, /≈ 37%/);
  assert.match(el.innerHTML, /aria-valuenow="37"/);
  assert.match(el.innerHTML, /lane-2/);
  assert.match(el.innerHTML, /No Claude context reading yet/);
  p.destroy();
});

test('refresh button fetches ?refresh=1, then waits up to 20 s', async () => {
  const el = fakeEl(); const h = makeCtx();
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  const header = () => el.innerHTML.match(/<header class="acc-head">([\s\S]*?)<\/header>/)?.[1];
  const followsTitle = () => assert.match(header(), /^<h2 class="acc-ttl">Accounts &amp; usage<\/h2><button[^>]*data-act="refresh"/);
  followsTitle();
  assert.match(el.innerHTML, /<button[^>]*data-act="refresh"(?![^>]*disabled)[^>]*>/);
  el.click('refresh');
  await flush();
  assert.deepEqual(h.fetched, ['/accounts.json', '/accounts.json?refresh=1']);
  assert.match(el.innerHTML, /<button[^>]*data-act="refresh"[^>]*disabled[^>]*>/);
  followsTitle();
  const cd = [...h.timers.timeouts.values()];
  assert.equal(cd.length, 1); assert.equal(cd[0].ms, COOLDOWN);
  el.click('refresh');
  await flush();
  assert.equal(h.fetched.length, 2, 'no second refresh while awaiting a reading');
  h.timers.fireTimeouts();
  followsTitle();
  assert.match(el.innerHTML, /<button[^>]*data-act="refresh"(?![^>]*disabled)[^>]*>/);
  el.click('refresh');
  await flush();
  assert.equal(h.fetched.at(-1), '/accounts.json?refresh=1');
  assert.equal(h.fetched.length, 3);
  p.destroy();
});

test('clicks outside an action do nothing', async () => {
  const el = fakeEl(); const h = makeCtx();
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  el.click(null);
  await flush();
  assert.equal(h.fetched.length, 1);
  p.destroy();
});

test('panel polls /accounts.json every 5 minutes through ctx.setInterval', async () => {
  const el = fakeEl(); const h = makeCtx();
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  const ivs = [...h.timers.intervals.values()];
  assert.equal(ivs.length, 1); assert.equal(ivs[0].ms, FIVE_MIN);
  ivs[0].fn();
  await flush();
  assert.deepEqual(h.fetched, ['/accounts.json', '/accounts.json']);
  p.destroy();
});

test('store changes re-render, and update() re-renders with the latest state', async () => {
  const el = fakeEl(); const h = makeCtx();
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.equal(h.subs.length, 1);
  h.setState({ tag: 's1' });
  assert.deepEqual(h.ctx.model.calls.cards.at(-1).state, { tag: 's1' });
  const n = h.ctx.model.calls.cards.length;
  p.update();
  assert.equal(h.ctx.model.calls.cards.length, n + 1);
  p.destroy();
});

test('a failed fetch says so and still shows the passive cards', async () => {
  const el = fakeEl(); const h = makeCtx({ replies: { '/accounts.json': new Error('404') } });
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.match(el.innerHTML, /Account readings unavailable/);
  assert.match(el.innerHTML, /Codex/);
  assert.doesNotMatch(el.innerHTML, /404/);
  p.destroy();
});

test('a throwing model does not break the panel', async () => {
  const model = fakeModel({ cards: () => { throw new Error('boom'); }, contexts: () => { throw new Error('boom'); } });
  const el = fakeEl(); const h = makeCtx({ model });
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.match(el.innerHTML, /No account data yet/);
  p.destroy();
});

test('destroy unsubscribes, clears timers, drops the listener and ignores late replies', async () => {
  let resolve;
  const el = fakeEl(); const h = makeCtx();
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  el.click('refresh');
  await flush();
  h.ctx.fetchJSON = () => new Promise((r) => { resolve = r; });
  [...h.timers.intervals.values()][0].fn();
  await flush();
  const ivId = [...h.timers.intervals.keys()][0];
  const toId = [...h.timers.timeouts.keys()][0];
  p.destroy();
  assert.equal(h.unsubscribed, 1);
  assert.ok(h.timers.cleared.includes(ivId));
  assert.ok(h.timers.clearedT.includes(toId));
  assert.equal((el.listeners.click || []).length, 0);
  const html = el.innerHTML;
  resolve({ enabled: false, providers: [] });
  await flush();
  assert.equal(el.innerHTML, html, 'no render after destroy');
  p.destroy(); // idempotent
  assert.equal(h.unsubscribed, 1);
});

test('timers default to the globals when ctx has none', async () => {
  const saved = { si: globalThis.setInterval, ci: globalThis.clearInterval };
  const seen = [];
  globalThis.setInterval = (fn, ms) => { seen.push(['set', ms]); return 77; };
  globalThis.clearInterval = (id) => { seen.push(['clear', id]); };
  try {
    const el = fakeEl(); const h = makeCtx();
    delete h.ctx.setInterval; delete h.ctx.clearInterval;
    const p = mountAccountsPanel(el, h.ctx);
    await flush();
    p.destroy();
  } finally {
    globalThis.setInterval = saved.si; globalThis.clearInterval = saved.ci;
  }
  assert.deepEqual(seen, [['set', FIVE_MIN], ['clear', 77]]);
});

// ---------- chip ----------

test('chip shows the model chip text and opens the panel on click', async () => {
  const el = fakeEl(); const h = makeCtx();
  const c = mountAccountsChip(el, h.ctx);
  await flush();
  assert.deepEqual(h.fetched, ['/accounts.json']);
  assert.match(el.innerHTML, /<button[^>]*data-act="open"[^>]*>/);
  assert.match(el.innerHTML, /Claude 42% wk/);
  el.click('open');
  assert.equal(h.opened, 1);
  c.destroy();
});

test('chip says "Accounts" with nothing to show, polls every 5 min, and cleans up', async () => {
  const el = fakeEl(); const h = makeCtx({ replies: { '/accounts.json': { enabled: false, providers: [] } } });
  const c = mountAccountsChip(el, h.ctx);
  await flush();
  assert.match(el.innerHTML, />Accounts</);
  const [[id, iv]] = [...h.timers.intervals.entries()];
  assert.equal(iv.ms, FIVE_MIN);
  iv.fn(); await flush();
  assert.equal(h.fetched.length, 2);
  h.setState({ tag: 's2' });
  c.update();
  c.destroy();
  assert.equal(h.unsubscribed, 1);
  assert.ok(h.timers.cleared.includes(id));
  assert.equal((el.listeners.click || []).length, 0);
});

test('chip text is escaped', async () => {
  const model = fakeModel({ chip: () => '<b>"x"&\'y\'</b>' });
  const el = fakeEl(); const h = makeCtx({ model });
  const c = mountAccountsChip(el, h.ctx);
  await flush();
  assert.match(el.innerHTML, /&lt;b&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;\/b&gt;/);
  c.destroy();
});

// ---------- real model (only once accounts-model.js exists) ----------

test('without ctx.model the panel uses accounts-model.js', { skip: !existsSync(modelUrl) && 'accounts-model.js not present yet' }, async () => {
  const el = fakeEl(); const h = makeCtx({ replies: { '/accounts.json': { enabled: false, providers: [] } } });
  delete h.ctx.model;
  h.ctx.getState = () => ({});
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.ok(el.innerHTML.includes(OFF_TEXT), el.innerHTML);
  p.destroy();
});

// ---------- accounts.css (static checks; the 382 px fit is also for the headless pass) ----------

const cssUrl = new URL('../../skill/assets/ops/accounts.css', import.meta.url);
const css = () => readFileSync(cssUrl, 'utf8');

test('accounts.css defines the matte black theme vars from the prototype', () => {
  const t = css();
  for (const [k, v] of [['--panel', '#0a0d1c'], ['--edge', '#1c2340'], ['--ink', '#e8ecff'],
    ['--dim', '#8d96bf'], ['--review', '#ffd21f'], ['--wait', '#ff7a2f']]) {
    assert.match(t, new RegExp(`${k}\\s*:\\s*${v}`, 'i'), k);
  }
  assert.doesNotMatch(t, /@import|url\(\s*['"]?https?:/i, 'no remote resources');
});

test('TR1b accounts header keeps Refresh beside the title on the left at every width', () => {
  const t = css().replace(/\/\*[\s\S]*?\*\//g, '');
  const heads = [...t.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector]) => selector.includes('.acc-head'));
  assert.equal(heads.length, 1, 'one header rule applies at all widths');
  assert.match(heads[0][2], /justify-content:\s*flex-start\s*;/);
  assert.match(heads[0][2], /gap:\s*\.5rem\s*;/);
  assert.match(heads[0][2], /flex-wrap:\s*wrap\s*;/);
  assert.match(t, /@media\s*\(pointer:\s*coarse\)\s*\{\s*\.acc-refresh,\s*\.acc-chip\s*\{\s*min-height:\s*44px/);
});

test('accounts.css: one column below 900 px, two columns from 900 px', () => {
  const t = css();
  const base = t.match(/\.acc-cards\s*\{[^}]*\}/);
  assert.ok(base, '.acc-cards rule');
  assert.match(base[0], /grid-template-columns\s*:\s*minmax\(0,\s*1fr\)/);
  const mq = t.match(/@media\s*\(min-width:\s*900px\)\s*\{([\s\S]*?)\}\s*\}/);
  assert.ok(mq, '@media (min-width: 900px)');
  assert.match(mq[1], /\.acc-cards\s*\{[^}]*grid-template-columns\s*:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
});

test('accounts.css never forces width past 382 px and wraps long text', () => {
  const t = css();
  for (const m of t.matchAll(/(?:^|[;{\s])(min-width|width)\s*:\s*(\d+(?:\.\d+)?)px/g)) {
    assert.ok(Number(m[2]) <= 382, `${m[1]}: ${m[2]}px`);
  }
  assert.match(t, /overflow-wrap\s*:\s*anywhere/);
  assert.match(t, /min-width\s*:\s*0/);
  assert.doesNotMatch(t, /white-space\s*:\s*nowrap/, 'nowrap risks horizontal overflow at 382 px');
});

test('accounts.css styles every tone class the panel emits', () => {
  const t = css();
  for (const k of ['ok', 'amber', 'orange', 'none']) assert.match(t, new RegExp(`\\.tone-${k}\\b`), k);
});

// ---------- the model's real card shape (from tests/js/ops-accounts-model.test.mjs) ----------

const shapedModel = () => fakeModel({
  cards: () => [
    { provider: 'claude', name: 'Claude', status: 'ok',
      account: { email: 'u•••@e•••.com', plan: 'plan-a', org: true },
      asOf: 1796558100500, asOfText: 'as of 4 min ago', note: '',
      meters: [
        { label: 'weekly_all', text: '42%', percent: 42, fill: 42, level: 'ok', colour: '#00e5ff', resets: 'resets in 3 d', window: 'wk', active: true },
        { label: 'weekly_scoped', text: '150%', percent: 150, fill: 100, level: 'orange', colour: '#ff7a2f', resets: '', window: 'wk', active: false },
        { label: 'session', text: '—', percent: null, fill: 0, level: 'none', colour: '#5d678f', resets: '', window: '5h', active: true },
      ] },
    { provider: 'codex', name: 'Codex', status: 'none', account: { email: null, plan: null, org: null },
      asOf: null, asOfText: '', note: 'No Codex turn seen yet', meters: [] },
    { provider: 'agy', name: 'agy', status: 'pending', account: { email: null, plan: null, org: null },
      asOf: null, asOfText: '', note: 'Waiting for the first reading', meters: [] },
  ],
  contexts: () => [
    { provider: 'codex', machine: 'bravo', session: 's-b1', percent: 78.125, text: '≈ 78%', estimate: true },
    { provider: 'codex', machine: 'bravo', session: 's-b2', percent: null, text: '—', estimate: true },
    { provider: 'claude', machine: null, session: null, percent: null, text: 'No Claude context reading yet', estimate: false },
  ],
});

test('model shape: name, account object, organisation flag, as-of text and notes', async () => {
  const el = fakeEl(); const h = makeCtx({ model: shapedModel() });
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  const t = el.innerHTML;
  assert.match(t, /<h3>Claude<\/h3>/);
  assert.match(t, /u•••@e•••\.com · plan-a · organisation/);
  assert.doesNotMatch(t, /\[object Object\]/);
  assert.match(t, /as of 4 min ago/);
  assert.match(t, /No Codex turn seen yet/);
  assert.match(t, /Waiting for the first reading/);
  assert.match(t, /acc-st[^>]*>pending</);
  assert.doesNotMatch(t, /acc-st[^>]*>(ok|none)</, 'no badge for ok or none');
  p.destroy();
});

test('model shape: meter text, fill for aria-valuenow, hex colour, inactive marked, dash without a meter', async () => {
  const el = fakeEl(); const h = makeCtx({ model: shapedModel() });
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  const t = el.innerHTML;
  assert.match(t, />150%</, 'the model text is shown verbatim');
  assert.match(t, /aria-valuenow="100"/);
  assert.match(t, /data-c="#ff7a2f"/);
  assert.ok(el.styled.some((x) => x[2] === '--c' && x[3] === '#ff7a2f'), 'colour set through the CSSOM');
  assert.ok(el.styled.some((x) => x[2] === 'width' && x[3] === '100%'), 'bar width set through the CSSOM');
  assert.match(t, /acc-m-off/);
  assert.match(t, /inactive/);
  assert.match(t, /session<\/span><span class="acc-m-v">—</);
  assert.equal((t.match(/role="meter"/g) || []).length, 3, 'two card meters + one context meter');
  p.destroy();
});

test('colours pass only as #rgb/#rrggbb', async () => {
  const model = fakeModel({ cards: () => [{ provider: 'agy', name: 'agy', meters: [
    { label: 'a', text: '1%', percent: 1, colour: 'red;background:url(x)' },
    { label: 'b', text: '2%', percent: 2, colour: '#abc' }] }], contexts: () => [] });
  const el = fakeEl(); const h = makeCtx({ model });
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.doesNotMatch(el.innerHTML, /url\(/);
  assert.match(el.innerHTML, /data-c="#abc"/);
  assert.deepEqual([...new Set(el.styled.filter((x) => x[2] === '--c').map((x) => x[3]))], ['#abc']);
  p.destroy();
});

test('model shape: contexts use the model text and label by machine and session', async () => {
  const el = fakeEl(); const h = makeCtx({ model: shapedModel() });
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  const t = el.innerHTML;
  assert.match(t, /bravo · s-b1…/);
  assert.match(t, />≈ 78%</);
  assert.match(t, /aria-valuenow="78"/);
  assert.match(t, /bravo · s-b2…<\/span><span class="acc-m-v">—</);
  assert.match(t, /Claude<\/span><span class="acc-m-v">No Claude context reading yet</);
  p.destroy();
});

const modelReady = async () => {
  try { const m = await import(modelUrl); return Array.isArray(m.cards(null, {}, 0)); } catch (_) { return false; }
};

test('LC1c context rendering resolves machine ids against current names and colours', () => {
  const el = fakeEl(), h = makeCtx({ model: fakeModel({ contexts: () => [
    { provider: 'claude', machine: 'm1', session: 'session-a', percent: 25, text: '25%', estimate: false },
    { provider: 'codex', machine: 'beta', session: 'session-b', percent: 50, text: '≈ 50%', estimate: true },
  ] }) });
  let state = { machines: [{ id: 'm1', name: 'beta', color: '#112233' },
    { id: 'beta', name: 'Other Machine', color: '#445566' }] };
  h.ctx.getState = () => state;
  const p = mountAccountsPanel(el, h.ctx);
  try {
    assert.match(el.innerHTML, /data-c="#112233"[\s\S]*beta · session-/);
    assert.match(el.innerHTML, /data-c="#445566"[\s\S]*Other Machine · session-/);
    state = { machines: [{ id: 'm1', name: 'Renamed', color: '#abcdef' }] };
    p.update();
    assert.match(el.innerHTML, /data-c="#abcdef"[\s\S]*Renamed · session-/);
  } finally { p.destroy(); }
});

test('LC1 real model renders short Claude session labels, direct and computed context, and updates on subscription', async () => {
  const el = fakeEl(), h = makeCtx();
  delete h.ctx.model;
  let state = { machines: [{ id: 'alpha', name: 'Alpha' }], sessions: {
    a: { host: 'alpha', harness: 'claude', sessionId: 'session-direct', contextTs: 102,
      context: { used_percent: 25, estimate: false } },
    b: { host: 'alpha', harness: 'claude', sessionId: 'session-derived', contextTs: 101,
      context: { used_percent: 50, estimate: true } },
  } };
  h.ctx.getState = () => state;
  let repaint;
  h.ctx.subscribe = fn => { repaint = fn; return () => {}; };
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.match(el.innerHTML, /Alpha · session-…/);
  assert.doesNotMatch(el.innerHTML, /session-direct|session-derived/);
  assert.match(el.innerHTML, />25%</);
  assert.doesNotMatch(el.innerHTML, /≈ 25%/);
  assert.match(el.innerHTML, />≈ 50%</);
  assert.match(el.innerHTML, /agy does not report context/);
  state = { ...state, sessions: {} }; repaint();
  assert.match(el.innerHTML, /No Claude context reading yet/);
  p.destroy();
});

test('with the real model and fixtures: chip and panel', { skip: !(await modelReady()) && 'accounts-model.js not implemented yet' }, async () => {
  const fx = (n) => JSON.parse(readFileSync(new URL(`../fixtures/p4b/${n}`, import.meta.url), 'utf8'));
  const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
  const mk = () => {
    const h = makeCtx({ replies: { '/accounts.json': fx('server-enabled.json') } });
    delete h.ctx.model;
    h.ctx.getState = () => ({ ...fx('state-sessions.json'), machines: [{ id: 'bravo', name: 'bravo' }],
      codexAccounts: { bravo: { read_at: NOW / 1000 - 720, weekly: { used_percent: 96, resets_at: NOW / 1000 + 432000 } } } });
    h.ctx.now = () => NOW;
    return h;
  };
  const ce = fakeEl(); const ch = mk();
  const c = mountAccountsChip(ce, ch.ctx); await flush();
  assert.match(ce.innerHTML, />Codex 96% wk</);
  c.destroy();
  const pe = fakeEl(); const ph = mk();
  const p = mountAccountsPanel(pe, ph.ctx); await flush();
  assert.match(pe.innerHTML, /from the last Codex reading on bravo, 12 min ago/);
  assert.match(pe.innerHTML, /role="meter"/);
  assert.doesNotMatch(pe.innerHTML, /\[object Object\]|undefined|NaN/);
  assert.doesNotMatch(pe.innerHTML, /live/i);
  p.destroy();
});

// ---------- fix-accounts ----------

test('a meter with null/NaN percent is grey (tone-none) and drops any severity colour', async () => {
  const model = fakeModel({ cards: () => [{ provider: 'claude', name: 'Claude', meters: [
    { label: 'a', text: '—', percent: null, level: 'orange', colour: '#ff7a2f' },
    { label: 'b', percent: NaN, tone: 'amber', colour: '#ffd21f' }] }], contexts: () => [] });
  const el = fakeEl(); const h = makeCtx({ model });
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  const t = el.innerHTML;
  assert.equal((t.match(/class="acc-m tone-none acc-m-none"/g) || []).length, 2, t);
  assert.doesNotMatch(t, /tone-(orange|amber)/);
  assert.doesNotMatch(t, /--c:#ff|data-c="#ff/);
  assert.deepEqual(el.styled, []);
  p.destroy();
});

test('panel shows an account email only in the exact masked form', async () => {
  const mk = (email) => fakeModel({ cards: () => [{ provider: 'claude', name: 'Claude',
    account: { email, plan: 'plan-a' }, meters: [] }], contexts: () => [] });
  for (const [email, want] of [['u•••@e•••.com', 'u•••@e•••.com'], ['user@example.com', 'hidden'],
    ['u•••@e•••.com.evil', 'hidden'], ['hidden', 'hidden']]) {
    const el = fakeEl(); const h = makeCtx({ model: mk(email) });
    const p = mountAccountsPanel(el, h.ctx);
    await flush();
    assert.match(el.innerHTML, new RegExp(`acc-sub">${want.replace(/\./g, '\\.')} · plan-a<`), email);
    assert.doesNotMatch(el.innerHTML, /example|evil/);
    p.destroy();
  }
});

function deferredCtx() {
  const h = makeCtx();
  const pending = [];
  h.ctx.fetchJSON = (path) => new Promise((resolve, reject) => { pending.push({ path, resolve, reject }); });
  return { h, pending };
}

test('a reply started before the most recent applied one is dropped', async () => {
  const el = fakeEl(); const { h, pending } = deferredCtx();
  const p = mountAccountsPanel(el, h.ctx);
  el.click('refresh');
  await flush();
  assert.deepEqual(pending.map((x) => x.path), ['/accounts.json', '/accounts.json?refresh=1']);
  pending[1].resolve({ enabled: false, providers: [] }); // newer reply lands first
  await flush();
  assert.ok(el.innerHTML.includes(OFF_TEXT));
  pending[0].resolve({ enabled: true, providers: [{ provider: 'claude' }] }); // older reply: stale
  await flush();
  assert.ok(el.innerHTML.includes(OFF_TEXT), 'stale reply must not overwrite the newer one');
  assert.doesNotMatch(el.innerHTML, /plan-a/);
  p.destroy();
});

test('a stale failure is dropped too; replies in order are all applied', async () => {
  const el = fakeEl(); const { h, pending } = deferredCtx();
  const p = mountAccountsPanel(el, h.ctx);
  [...h.timers.intervals.values()][0].fn(); // poll: second request
  await flush();
  pending[1].resolve({ enabled: true, providers: [{ provider: 'claude' }] });
  await flush();
  pending[0].reject(new Error('late'));
  await flush();
  assert.doesNotMatch(el.innerHTML, /Account readings unavailable/);
  assert.match(el.innerHTML, /plan-a/);
  // in order: request 3 then 4, both applied, the last one wins
  [...h.timers.intervals.values()][0].fn();
  [...h.timers.intervals.values()][0].fn();
  await flush();
  pending[2].resolve({ enabled: false, providers: [] });
  await flush();
  assert.ok(el.innerHTML.includes(OFF_TEXT));
  pending[3].resolve({ enabled: true, providers: [{ provider: 'claude' }] });
  await flush();
  assert.match(el.innerHTML, /plan-a/);
  p.destroy();
});

test('accounts.css: meter value keeps to a share of the row so long labels wrap instead of overflowing', () => {
  const t = css();
  assert.match(t, /\.acc-m-l\s*\{[^}]*flex\s*:\s*1 1 auto/);
  assert.match(t, /\.acc-m-v\s*\{[^}]*max-width\s*:\s*\d+%/);
  assert.match(t, /\.acc-m-v\s*\{[^}]*flex\s*:\s*0 0 auto/, 'short values like 150% never break');
  assert.match(t, /\.acc-m-none[^{]*\{[^}]*--c\s*:\s*var\(--idle\)/);
});

// ---------- align-accounts: CSP has no 'unsafe-inline' for styles (p4-design, ops-dom-nostyle) ----------

test('no style= attribute in any rendered markup; colours and widths go through the CSSOM', async () => {
  const el = fakeEl(); const h = makeCtx({ model: shapedModel() });
  const p = mountAccountsPanel(el, h.ctx);
  await flush();
  assert.doesNotMatch(el.innerHTML, /style\s*=/i);
  const widths = el.styled.filter((x) => x[2] === 'width').map((x) => x[3]);
  assert.ok(widths.length >= 3 && widths.every((w) => /^(100|[1-9]?\d)%$/.test(w)), JSON.stringify(widths));
  assert.ok(el.styled.filter((x) => x[2] === '--c').every((x) => /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(x[3])));
  const ce = fakeEl(); const c = mountAccountsChip(ce, makeCtx({ model: shapedModel() }).ctx);
  await flush();
  assert.doesNotMatch(ce.innerHTML, /style\s*=/i);
  c.destroy(); p.destroy();
});

test('the panel source never builds a style attribute', () => {
  const src = readFileSync(panelUrl, 'utf8');
  assert.doesNotMatch(src, /style\s*=\s*["'\\]|style="|setAttribute\(\s*['"`]style/);
});

test('an element without querySelectorAll still renders (CSSOM step is skipped)', async () => {
  const el = fakeEl(); delete el.querySelectorAll;
  const p = mountAccountsPanel(el, makeCtx({ model: shapedModel() }).ctx);
  await flush();
  assert.match(el.innerHTML, /role="meter"/);
  p.destroy();
});


test('LP1 context session ids are shortened before any DOM insertion, including meter attributes', async () => {
  const ids = ['session-long-synthetic', 'short'];
  const model = fakeModel({ contexts: () => ids.map((session, i) => ({
    provider: 'codex', machine: '<Alpha display>', session,
    percent: i ? null : 25, text: i ? '—' : '≈ 25%', estimate: true,
  })) });
  const el = fakeEl();
  const writes = [];
  Object.defineProperty(el, 'innerHTML', { get: () => writes.at(-1) || '', set: html => writes.push(html) });
  const p = mountAccountsPanel(el, makeCtx({ model }).ctx);
  await flush();
  for (const html of writes) {
    assert.ok(!html.includes(ids[0]));
    assert.match(html, /&lt;Alpha display&gt; · session-…/);
    assert.match(html, /&lt;Alpha display&gt; · short…/);
    assert.doesNotMatch(html, /<Alpha display>/);
  }
  p.destroy();
});
