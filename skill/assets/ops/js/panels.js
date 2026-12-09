import { patchHTML } from './patch-html.js';

// Bottom-row panels (docs/p4-design.md §5, §6): Run log, Dispatch, Tokens & context and the
// accounts slot that accounts-slot.js fills. The HTML builders are pure; mount() writes the shell
// once and then rebuilds only the parts whose dirty keys changed. Every data string goes through
// esc and every colour through hex. The machine `host` field is never read.
import { bindTapGuard } from './tap.js';
import { esc, hex } from './fmt.js';
import { norm } from './provenance.js';
import { emptyText, dispatch, tokens, contexts } from './derive.js';
import { machineOf, hostOf } from './views.js';
import { drawnHookEdges } from './store.js';

export const LOG_ROWS = 120;
const CTX_ROWS = 6;
const UNKNOWN = '#8d96bf';

const list = x => (Array.isArray(x) ? x : []);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const pad = n => String(n).padStart(2, '0');

// ts is epoch seconds (P1 envelope); shown in the viewer's local time.
export function hms(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '--:--:--';
  const d = new Date(ts * 1000);
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

// Machine id -> {name, c}. Names and colours only: the `host` field is never read.
function machineIndex(state) {
  const out = new Map();
  list(state && state.machines).forEach((m, i) => {
    if (isObj(m) && typeof m.id === 'string') out.set(m.id, { name: m.name || m.id, c: hex(m.color, i) });
  });
  return out;
}
const who = (idx, id) => (id != null && idx.get(id)) || { name: id || 'unknown machine', c: hex(UNKNOWN) };
const staleOf = (state, id) => {
  const h = hostOf(state, id);
  return !!(h && h.stale === true);
};

// ---------- run log ----------

const BREAKS = new Set(['gap', 'collector.reset']);
const CATS = new Set(['collector', 'proc', 'session', 'turn', 'token', 'compaction', 'adapter', 'gap']);
const seq = v => (v === null || v === undefined || v === '' ? '?' : String(v));

// The text of a visible break: never interpolated across, just named.
export function breakText(b) {
  if (b && b.kind === 'collector.reset') return 'collector restarted';
  return 'data missing from seq ' + seq(b && b.from_seq) + ' to ' + seq(b && b.to_seq);
}

// Log entries, newest first. Break details (seq range) come from state.breaks by event id.
export function logItems(state) {
  const brk = new Map(list(state && state.breaks).filter(isObj).map(b => [b.id, b]));
  return list(state && state.log).filter(isObj).slice().reverse()
    .map(e => (BREAKS.has(e.kind) ? { ...e, brk: brk.get(e.id) || { kind: e.kind } } : e));
}

export function logCount(state) {
  const n = logItems(state).length;
  if (state && state.collector === false) return n + ' events · feed off';
  if (!n) return '0 events · newest first';
  return (n > LOG_ROWS ? LOG_ROWS + ' of ' + n : n + (n === 1 ? ' event' : ' events')) + ' · newest first';
}

// opts.flashAfter: rows with a larger id that also produced a pulse get the one-shot highlight.
// Pulses exist only for live observed events on fresh hosts (store §6), so backfill never flashes.
export function logHTML(state, opts = {}) {
  if (state && state.collector === false) return '<p class="empty">' + esc(emptyText.collectorOff) + '</p>';
  const items = logItems(state).slice(0, LOG_ROWS);
  if (!items.length) return '<p class="empty">' + esc(emptyText.events) + '</p>';
  const idx = machineIndex(state);
  const after = typeof opts.flashAfter === 'number' ? opts.flashAfter : Infinity;
  const pulsed = new Set(list(state.pulses).filter(isObj).map(p => p.id));
  return items.map(e => {
    const m = who(idx, machineOf(state, e.host));
    const prov = norm(e.provenance);
    const inf = prov === 'inferred';
    const kind = String(e.kind ?? '');
    const cat = CATS.has(kind.split('.')[0]) ? kind.split('.')[0] : 'other';
    const hasId = Number.isInteger(e.id);
    const flash = hasId && !opts.reduced && e.id > after && pulsed.has(e.id);
    const cls = 'lr' + (e.brk ? ' brk' : '') + (inf ? ' dsh' : '') + (flash ? ' nw' : '');
    const text = e.brk ? breakText(e.brk) : e.text;
    const tag = hasId ? 'button' : 'div';
    return '<' + tag + (hasId ? ' type="button"' : '') + ' class="' + cls + '"' + (hasId ? ' data-ev="' + e.id + '"' : '')
      + ' data-c="' + m.c + '"><time>' + hms(e.ts) + '</time><i class="d"></i>'
      + '<span class="a">' + esc(m.name) + '</span><span class="ty k-' + cat + '">' + esc(kind) + '</span>'
      + '<span class="dd">' + esc(text) + '</span><span class="pv' + (inf ? ' dsh' : '') + '">' + (inf ? '≈ inferred' : esc(prov)) + '</span>'
      + '</' + tag + '>';
  }).join('');
}

// ---------- dispatch ----------

const STATUS_WORD = { busy: 'busy', review: 'in review', wait: 'waiting', idle: 'idle', check: 'check', off: 'not running' };
const KNOWN = new Set(Object.keys(STATUS_WORD));

// par = agents busy now; ser = agents in review or waiting. A status count: P1 has no edges, so
// nothing here claims an order of hand-offs.
export function dispatchHTML(state) {
  const ms = list(state && state.machines).filter(m => isObj(m) && typeof m.id === 'string');
  if (!ms.length) return '<p class="empty">No machines yet</p>';
  const d = dispatch(state);
  const counts = new Map(d.machines.map(r => [r.machine, r]));
  const rows = ms.map((m, i) => {
    const r = counts.get(m.id) || { n: 0, par: 0, ser: 0 };
    const blocks = list(m.agents).filter(isObj).map(a => {
      const s = KNOWN.has(a.status) ? a.status : 'other';
      const inf = a.basis === 'inferred';
      return '<i class="s-' + s + (inf ? ' dsh' : '') + '" title="' + esc(a.name) + ': ' + esc(STATUS_WORD[s] || 'unknown') + (inf ? ' (≈ inferred)' : '') + '"></i>';
    }).concat(list(m.unrecorded).filter(isObj).map(u =>
      '<i class="u dsh" title="' + esc(u.name) + ': not in records (≈ inferred)"></i>'));
    const stale = staleOf(state, m.id);
    return '<div class="dr' + (stale ? ' stale' : '') + '" data-m="' + esc(m.id) + '" data-c="' + hex(m.color, i) + '">'
      + '<b>' + esc(m.name || m.id) + '</b><span class="blk">' + (blocks.length ? blocks.join('') : '<span class="none">no agents</span>') + '</span>'
      + '<span class="dn"><b>' + r.par + '</b> par · <b>' + r.ser + '</b> ser</span>'
      + '<span class="bar"><i data-w="' + (r.n ? Math.round((r.par * 100) / r.n) : 0) + '"></i></span></div>';
  });
  return rows.join('') + '<p class="note"><b>' + d.par + '</b> busy now (par), <b>' + d.ser
    + '</b> in review or waiting (ser). Status counts only. ' + (drawnHookEdges(state).length ? 'Observed links cover the retained history window only; a missing start draws no edge.' : 'P1 records no hand-off order. Hook state covers the retained history window only.') + '</p>';
}

// ---------- tokens and context ----------

const GLYPH = {
  claude: '<circle cx="6" cy="6" r="4.6"/>',
  codex: '<polygon points="6,1 10.6,3.5 10.6,8.5 6,11 1.4,8.5 1.4,3.5"/>',
  agy: '<polygon points="6,.8 11.2,6 6,11.2 .8,6"/>',
};
const glyph = h => '<svg class="gl" viewBox="0 0 12 12" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.4">'
  + (GLYPH[h] || GLYPH.claude) + '</g></svg>';
const HARN_C = { claude: '#00e5ff', codex: '#a6ff00', agy: '#9d7bff' };

export function fmtTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '–';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}

// Codex totals come from its session logs and carry "≈"; other harnesses report no token totals.
export function tokensHTML(state) {
  return tokens(state).map(t => {
    const h = String(t.harness);
    const head = '<div class="hx" data-hn="' + esc(h) + '" data-c="' + hex(HARN_C[h]) + '"><span class="hn">' + glyph(h) + esc(t.label) + '</span>';
    if (h === 'codex' && typeof t.total === 'number') {
      return head + '<span class="hs">' + t.sessions + (t.sessions === 1 ? ' session' : ' sessions') + '</span>'
        + '<span class="v dsh">≈ ' + fmtTokens(t.total) + '</span></div>';
    }
    return head + '<span class="hs na">' + esc(t.note || emptyText.p2) + '</span><span class="v">–</span></div>';
  }).join('');
}

export function contextHTML(state) {
  const idx = machineIndex(state);
  const rows = contexts(state);
  const codex = rows.filter(r => r.harness === 'codex').slice(0, CTX_ROWS);
  const seen = new Map();
  const out = codex.map(r => {
    const mid = machineOf(state, r.machine);
    const m = who(idx, mid);
    const n = (seen.get(mid) || 0) + 1;
    seen.set(mid, n);
    const pct = Math.max(0, Math.min(100, Number(r.pct) || 0));
    return '<div class="cr dsh" data-c="' + m.c + '"><span class="n">' + glyph('codex') + 'codex · ' + esc(m.name) + (n > 1 ? ' #' + n : '') + '</span>'
      + '<span class="gb"><i' + (pct >= 80 ? ' class="hot"' : '') + ' data-w="' + pct + '"></i></span>'
      + '<span class="v">' + esc(r.text) + '</span></div>';
  });
  if (!codex.length) out.push('<p class="note">' + esc(emptyText.noCodex) + '</p>');
  for (const r of rows.filter(x => x.harness === 'claude' && x.pct !== null).slice(0, CTX_ROWS)) {
    const m = who(idx, machineOf(state, r.machine));
    const pct = Math.max(0, Math.min(100, Math.round(r.pct)));
    out.push('<div class="cr' + (r.estimate === true ? ' dsh' : '') + '" data-c="' + m.c + '"><span class="n">'
      + glyph('claude') + 'Claude · ' + esc(m.name) + ' · ' + esc(String(r.session).slice(0, 8)) + '…</span>'
      + '<span class="gb"><i' + (pct >= 80 ? ' class="hot"' : '') + ' data-w="' + pct + '"></i></span>'
      + '<span class="v">' + esc(r.text) + '</span></div>');
  }
  for (const r of rows.filter(x => x.harness !== 'codex' && x.pct === null)) {
    const label = r.harness === 'claude' ? 'Claude' : 'agy';
    out.push('<div class="cr na"><span class="n">' + glyph(r.harness) + label + ' context</span><span class="nt">' + esc(r.text) + '</span></div>');
  }
  return out.join('');
}

// ---------- shell and mount ----------

const ALL = ['log', 'dispatch', 'tokens', 'accounts'];

export function shellHTML(opts = {}) {
  const only = new Set(Array.isArray(opts.only) && opts.only.length ? opts.only : ALL);
  const parts = [];
  if (only.has('log')) parts.push('<section class="pn pn-log" aria-label="Run log"><div class="ph"><span class="ttl">Run log</span>'
    + '<span data-part="logn">0 events · newest first</span>'
    + '<button type="button" data-part="log-new" data-log-new aria-label="Show newest events" aria-controls="run-log" hidden>0 new</button>'
    + (opts.fill ? '' : '<button type="button" data-part="log-toggle" data-log-toggle aria-expanded="true" aria-controls="run-log">Hide</button>')
    + '</div><p class="log-status" data-part="log-status" role="status"></p><div id="run-log" class="log" data-part="log" role="log" aria-live="off"></div></section>');
  if (only.has('dispatch')) parts.push('<section class="pn pn-disp" aria-label="Dispatch"><div class="ph"><span class="ttl">Dispatch</span>'
    + '<span>busy agents per machine</span></div><div data-part="disp"></div></section>');
  if (only.has('tokens')) parts.push('<section class="pn pn-tok" aria-label="Tokens and context"><div class="ph"><span class="ttl">Tokens &amp; context</span>'
    + '<span>Codex tokens · Claude and Codex context</span></div><div data-part="tok"></div><div class="cxl" data-part="ctx"></div></section>');
  if (only.has('accounts')) parts.push('<section class="pn pn-acct" aria-label="Accounts"><div id="acctSlot" class="acct-slot" data-acct-panel></div></section>');
  // The wrapper is a size container: the grid falls back to the region's width when no data-tier is set.
  return '<div class="side-wrap"><div class="side' + (opts.compact ? ' compact' : '') + '">' + parts.join('') + '</div></div>';
}

const LOG_KEYS = ['log', 'machines', 'hosts', 'ui'];
const DISP_KEYS = ['machines', 'agents', 'hosts', 'log'];
const TOK_KEYS = ['machines', 'agents'];
const logIdentity = e => JSON.stringify([e.id, e.hostId, e.ts, e.kind]);

export function mount(el, ctx = {}) {
  const opts = (isObj(ctx.opts) && ctx.opts) || (isObj(ctx.region) && isObj(ctx.region.opts) && ctx.region.opts) || {};
  el.innerHTML = shellHTML(opts);
  const part = n => el.querySelector('[data-part="' + n + '"]');
  const P = { log: part('log'), logn: part('logn'), toggle: part('log-toggle'), fresh: part('log-new'), status: part('log-status'), disp: part('disp'), tok: part('tok'), ctx: part('ctx') };
  let flashAfter = null, shownLog = null;
  let latest = null, displayed = [], newCount = 0, generation = 0, resetPending = false;
  const countButton = () => {
    if (!P.fresh) return;
    P.fresh.hidden = newCount === 0;
    P.fresh.textContent = newCount + ' new';
    P.fresh.setAttribute('aria-label', newCount + ' new events; show newest');
  };
  const reader = () => {
    if (!P.log || !(P.log.scrollTop > 2) || typeof P.log.querySelectorAll !== 'function') return null;
    const top = P.log.getBoundingClientRect().top + (P.log.clientTop || 0);
    const row = [...P.log.querySelectorAll('[data-ev]')].find(n => n.getBoundingClientRect().bottom > top);
    return row ? displayed.find(e => e.id === Number(row.dataset.ev)) : null;
  };
  const drawLog = (state, newest = false) => {
    const anchor = newest ? null : reader();
    const replay = typeof ctx.logReplay === 'function' ? ctx.logReplay() : { generation: 0, pending: false };
    if (replay.generation !== generation) { generation = replay.generation; resetPending = true; }
    // Keep the existing window through empty reset/snapshot frames. History completion can be empty.
    if (anchor && replay.pending && !(state.collector === false)) return;
    const items = logItems(state);
    const missing = anchor && resetPending && !items.some(e => logIdentity(e) === logIdentity(anchor));
    if (!replay.pending) resetPending = false;
    if (anchor && !missing && !(state.collector === false)) {
      // Holding the rendered window also survives row-cap eviction and WebKit's scroll clamping.
      // New arrivals stay in the store until the reader returns to the newest or presses N new.
      if (flashAfter !== null) newCount += items.filter(e => Number.isInteger(e.id) && e.id > flashAfter).length;
    } else {
      const reduced = typeof ctx.reducedMotion === 'function' && !!ctx.reducedMotion();
      const html = logHTML(state, { flashAfter: flashAfter === null ? Infinity : flashAfter, reduced });
      if (html !== shownLog) { patchHTML(P.log, html); shownLog = html; }
      displayed = items.slice(0, LOG_ROWS);
      P.log.scrollTop = 0;
      newCount = 0;
      if (P.status) P.status.textContent = missing ? 'Your reading row is no longer available; showing newest events.' : '';
    }
    if (P.logn) P.logn.textContent = logCount(state);
    const top = items.find(e => Number.isInteger(e.id));
    // The newest id, not a running max: after a feed reset the ids may start again.
    flashAfter = top ? top.id : 0;
    countButton();
  };
  const newest = () => {
    if (!latest || !P.log) return;
    drawLog(latest, true);
  };
  const onScroll = () => { if (P.log.scrollTop <= 2 && newCount) newest(); };
  if (P.log && typeof P.log.addEventListener === 'function') P.log.addEventListener('scroll', onScroll);
  countButton();

  const taps = bindTapGuard(el, '[data-ev]');
  const onClick = e => {
    if (e.target.closest('[data-log-new]')) { newest(); return; }
    if (e.target.closest('[data-log-toggle]')) {
      const ui = typeof ctx.ui === 'function' ? ctx.ui() : ctx.ui;
      if (ctx.setUi) ctx.setUi({ logCollapsed: !(ui && ui.logCollapsed === true) });
      return;
    }
    const row = e && e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-ev]') : null;
    if (!row || !row.dataset || !taps.accept(e, row)) return;
    const id = Number(row.dataset.ev);
    if (Number.isInteger(id) && id > 0 && typeof ctx.openInspector === 'function') ctx.openInspector({ type: 'event', id }, displayed.find(e => e.id === id));
  };
  el.addEventListener('click', onClick);

  // The accounts slot: main.js hands accounts-slot.js's mountPanel in ctx.accounts. It shows the P4b panel
  // or its own "not installed" state; the panel follows the store through ctx.subscribe, not through render.
  const slot = el.querySelector('#acctSlot');
  let acct = null;
  if (slot && ctx.accounts && typeof ctx.accounts.mountPanel === 'function') {
    try { acct = ctx.accounts.mountPanel(slot) || null; } catch (e) { acct = null; }
  }

  return {
    slot,
    render(state, dirty) {
      if (!state) return;
      latest = state;
      const ui = typeof ctx.ui === 'function' ? ctx.ui() : ctx.ui;
      const collapsed = !opts.fill && !!(ui && ui.logCollapsed === true);
      if (P.log) P.log.hidden = collapsed;
      if (P.toggle) {
        P.toggle.setAttribute('aria-expanded', String(!collapsed));
        P.toggle.setAttribute('aria-label', (collapsed ? 'Show' : 'Hide') + ' Run log');
        P.toggle.textContent = collapsed ? 'Show' : 'Hide';
      }
      const logPanel = el.querySelector('.pn-log');
      if (logPanel) logPanel.classList.toggle('is-collapsed', collapsed);
      const all = !(dirty instanceof Set);
      const hit = keys => all || keys.some(k => dirty.has(k));
      if (P.log && hit(LOG_KEYS)) {
        drawLog(state);
      }
      if (P.disp && hit(DISP_KEYS)) P.disp.innerHTML = dispatchHTML(state);
      if (P.tok && hit(TOK_KEYS)) P.tok.innerHTML = tokensHTML(state);
      if (P.ctx && hit(TOK_KEYS)) P.ctx.innerHTML = contextHTML(state);
    },
    resize() {},
    destroy() {
      taps.destroy();
      el.removeEventListener('click', onClick);
      if (P.log && typeof P.log.removeEventListener === 'function') P.log.removeEventListener('scroll', onScroll);
      if (acct && typeof acct.destroy === 'function') { try { acct.destroy(); } catch (e) { /* the panel owns its errors */ } }
      acct = null;
      el.innerHTML = '';
    },
  };
}
