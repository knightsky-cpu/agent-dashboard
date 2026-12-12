import { patchHTML } from './patch-html.js';
import { hex as paletteHex } from './fmt.js';

// accounts-panel.js: DOM side of the P4b accounts and usage panel (docs/p4b-accounts.md §3).
// Owns its escaping and delegates clicks on el; the DOM patcher keeps action nodes alive.
// String-only elements are also supported for the standalone rendering tests.
//
// ctx = {fetchJSON(path) -> Promise, getState() -> store state, subscribe(fn) -> unsubscribe,
//        openPanel(), and optional overrides: model, now, setInterval, clearInterval,
//        setTimeout, clearTimeout}.

// The pure model is loaded lazily so a missing or broken model never stops the page;
// ctx.model overrides it (tests, or a page that already holds the module).
let realModel = null;
try { realModel = await import('./accounts-model.js'); } catch (_) { realModel = null; }

const POLL_MS = 5 * 60 * 1000; // D-A4: usage every 5 min
const REQUEST_MS = 20 * 1000; // The server owns the 60-second floor; the page waits for a reading.
const PATH = '/accounts.json';
const OFF_TEXT = 'Account readings are off on this server';
const FAIL_TEXT = 'Account readings unavailable right now';
const EMPTY_TEXT = 'No account data yet';
const TONES = new Set(['ok', 'amber', 'orange', 'none']);

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function str(v) { return typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''); }

function tone(m) {
  for (const k of ['level', 'tone', 'colour', 'color']) {
    const t = typeof m[k] === 'string' ? m[k].toLowerCase() : '';
    if (TONES.has(t)) return t;
  }
  return '';
}

function hex(v) { return typeof v === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(v) ? v : ''; }

function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }

// One meter row. m: {label, text, percent, fill, level|tone, colour, resets, active, approx|estimate}.
function meterHtml(m, label) {
  const pct = num(m.percent);
  const fill = num(m.fill);
  const n = pct === null ? null : Math.max(0, Math.min(100, Math.round(fill !== null ? fill : pct)));
  // no reading: grey (tone-none), whatever level or colour came with it
  const t = n === null ? 'none' : tone(m);
  const c = n === null ? '' : (hex(m.colour) || hex(m.color));
  const off = m.active === false;
  const cls = 'acc-m' + (t ? ' tone-' + t : '') + (off ? ' acc-m-off' : '') + (n === null ? ' acc-m-none' : '');
  const colour = c ? ` data-c="${c}" data-anim="style"` : ''; // CSSOM writes survive patchHTML
  const approx = m.approx === true || m.estimate === true;
  const val = str(m.text) || (pct === null ? '—' : (approx ? '≈ ' : '') + Math.round(pct) + '%');
  const side = [str(m.resets) || str(m.resetsText), off ? 'inactive' : ''].filter(Boolean).join(' · ');
  return `<div class="${cls}"${colour}><div class="acc-m-top"><span class="acc-m-l">${esc(label)}</span>`
    + `<span class="acc-m-v">${esc(val)}</span></div>`
    + (n === null ? '' : `<div class="acc-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${n}"`
      + ` aria-valuetext="${esc(val + ' used')}" aria-label="${esc(label)}"><i data-w="${n}" data-anim="style"></i></div>`)
    + (side ? `<div class="acc-m-r">${esc(side)}</div>` : '') + '</div>';
}

// The exact form the server mask produces (accounts_feed.mask_email), as in accounts-model.js.
const MASKED = /^[A-Za-z0-9]•••@[A-Za-z0-9]•••\.[A-Za-z]{2,24}$/;
// Belt and braces for D-A1: an email that is not the exact mask is shown as "hidden".
function email(v) {
  const e = str(v);
  return !e || e === 'hidden' || MASKED.test(e) ? e : 'hidden';
}

// account is {email, plan, org} from the model (org is only a boolean), or a plain string.
function accountParts(c) {
  const a = c.account;
  if (a && typeof a === 'object') {
    return [email(a.email), str(a.plan) || str(c.plan), a.org === true ? 'organisation' : ''].filter(Boolean);
  }
  const t = str(a);
  return [t.includes('@') ? email(t) : t, str(c.plan)].filter(Boolean);
}

const QUIET = new Set(['', 'ok', 'none']);

function cardHtml(c) {
  if (!c || typeof c !== 'object') return '';
  const title = str(c.name) || str(c.title) || str(c.label) || str(c.provider) || 'Account';
  const status = str(c.status);
  const sub = accountParts(c);
  const note = str(c.note) || (c.planLimits === false ? 'No plan limits reported' : '');
  const asOf = str(c.asOfText) || (typeof c.asOf === 'string' ? c.asOf : '');
  const meters = c.planLimits !== false && Array.isArray(c.meters) ? c.meters.filter((m) => m && typeof m === 'object') : [];
  const provider = str(c.provider).toLowerCase().replace(/[^a-z0-9-]/g, '');
  return `<article class="acc-card${provider ? ' acc-' + provider : ''}">`
    + `<header class="acc-card-h"><h3>${esc(title)}</h3>`
    + (QUIET.has(status) ? '' : `<span class="acc-st">${esc(status)}</span>`) + '</header>'
    + (sub.length ? `<p class="acc-sub">${sub.map(esc).join(' · ')}</p>` : '')
    + (c.identityText ? `<p class="acc-sub">${esc(c.identityText)}</p>` : '')
    + (Array.isArray(c.machines) && c.machines.length ? `<p class="acc-machines acc-sub">${c.machines.map(esc).join(' · ')}</p>` : '')
    + (meters.length ? '<div class="acc-meters">'
      + meters.map((m) => meterHtml(m, str(m.label) || str(m.kind) || 'Usage')).join('') + '</div>' : '')
    + (note ? `<p class="acc-note${c.stale && note.startsWith('Last reading failed') ? ' acc-stale' : ''}">${esc(note)}</p>` : '')
    + (asOf && !note.startsWith('Last reading failed') ? `<p class="acc-asof${c.stale ? ' acc-stale' : ''}">${esc(asOf)}</p>` : '')
    + '</article>';
}

const PROVIDER_NAMES = { claude: 'Claude', codex: 'Codex', agy: 'agy' };

// The page's CSP allows no inline style attributes, so colours and bar widths travel as data-c / data-w
// and are written through the CSSOM after each paint. Both are re-checked here: hex only, 0-100 only.
function paintStyles(el) {
  if (!el || typeof el.querySelectorAll !== 'function') return;
  for (const node of el.querySelectorAll('[data-c]')) {
    const c = hex(node.getAttribute('data-c'));
    if (c) node.style.setProperty('--c', c);
  }
  for (const node of el.querySelectorAll('[data-w]')) {
    const w = Number(node.getAttribute('data-w'));
    if (Number.isFinite(w)) node.style.width = Math.max(0, Math.min(100, Math.round(w))) + '%';
  }
}

function contextHtml(x, state) {
  if (!x || typeof x !== 'object') return '';
  const session = str(x.session);
  const at = Array.isArray(state?.machines) ? state.machines.findIndex(m => m && m.id === x.machine) : -1;
  const machine = at >= 0 ? state.machines[at] : null;
  const name = str(machine?.name) || str(x.machine) || (session ? 'unknown machine' : '');
  const where = [name, session ? session.slice(0, 8) + '…' : ''].filter(Boolean).join(' · ');
  const prov = str(x.provider);
  const label = str(x.label) || where || PROVIDER_NAMES[prov] || prov || 'session';
  const head = str(x.harness) ? label + ' · ' + str(x.harness) : label;
  if (num(x.percent) !== null) {
    const m = Object.assign({}, x, { approx: x.approx !== false && x.estimate !== false,
      colour: (machine ? paletteHex(machine.color, at) : '') || x.colour });
    return `<li class="acc-ctx">${meterHtml(m, head)}</li>`;
  }
  return `<li class="acc-ctx acc-ctx-na"><span class="acc-m-l">${esc(head)}</span>`
    + `<span class="acc-m-v">${esc(str(x.text) || 'not reported')}</span></li>`;
}

function safe(fn, fallback) {
  try { const v = fn(); return v === undefined ? fallback : v; } catch (_) { return fallback; }
}

// The shell passes the same fetch boundary to both slots. Own one reading/poller until its last slot leaves.
const sources = new WeakMap();
function sourceFor(ctx, headerOnly = false) {
  // Invalid fetch boundaries still fail inside load's promise and render the fallback.
  const key = typeof ctx.fetchJSON === 'function' ? ctx.fetchJSON : {};
  if (sources.has(key)) {
    const source = sources.get(key);
    if (!headerOnly) source.startPolling();
    return source;
  }
  const timers = {
    si: ctx.setInterval || ((f, ms) => globalThis.setInterval(f, ms)),
    ci: ctx.clearInterval || ((id) => globalThis.clearInterval(id)),
    st: ctx.setTimeout || ((f, ms) => globalThis.setTimeout(f, ms)),
    ct: ctx.clearTimeout || ((id) => globalThis.clearTimeout(id)),
  };
  const s = { body: null, failed: false, loaded: false, dead: false, timers, seq: 0, applied: 0 };
  const listeners = new Set();
  const repaint = () => { for (const paint of listeners) paint(); };
  const load = path => {
    const id = ++s.seq;
    const fresh = () => {
      if (s.dead || id < s.applied) return false;
      s.applied = id;
      return true;
    };
    return Promise.resolve()
      .then(() => ctx.fetchJSON(path))
      .then(b => { if (!fresh()) return; s.body = b && typeof b === 'object' ? b : null; s.failed = !s.body; s.loaded = true; repaint(); },
        () => { if (!fresh()) return; s.failed = true; s.loaded = true; repaint(); });
  };
  let iv = null;
  const source = { s, load, repaint, listeners,
    startPolling() {
      if (iv !== null) return;
      iv = timers.si(() => { load(PATH); }, POLL_MS);
      load(PATH);
    },
    request() {
      if (s.pending != null || s.dead) return;
      s.requestAt = Math.max((ctx.now ? ctx.now() : Date.now()) / 1000, ctx.getState?.()?.accountReadingAt ?? 0);
      s.pending = timers.st(() => { s.pending = null; repaint(); }, REQUEST_MS);
      repaint();
      load(PATH + '?refresh=1');
    },
    observe(state, auto) {
      if (s.pending != null && state?.accountReadingAt > s.requestAt) {
        timers.ct(s.pending); s.pending = null; repaint();
      }
      if (auto && state?.snapshotLoaded && !s.autoDone) {
        s.autoDone = true;
        source.request();
      }
    },
    release() {
    if (listeners.size) return;
    s.dead = true;
    if (iv !== null) timers.ci(iv);
    if (s.pending != null) timers.ct(s.pending);
    sources.delete(key);
  } };
  sources.set(key, source);
  if (!headerOnly) source.startPolling();
  return source;
}

function controller(el, ctx, render, onAct, headerOnly = false) {
  const model = ctx.model || realModel || {};
  const source = sourceFor(ctx, headerOnly), { s, load } = source;
  const now = () => (ctx.now ? ctx.now() : Date.now());
  let dead = false, shown = null;
  const view = () => {
    const state = safe(() => (ctx.getState ? ctx.getState() : undefined), undefined);
    const cs = safe(() => (typeof model.cards === 'function' ? model.cards(s.body, state, now()) : []), []);
    return { state, cards: Array.isArray(cs) ? cs : [] };
  };
  const paint = () => {
    if (dead) return;
    source.observe(safe(() => ctx.getState?.(), undefined), headerOnly && ctx.feed !== false);
    const html = render(s, headerOnly ? null : view(), model);
    if (html === shown) return;
    patchHTML(el, html);
    shown = html;
    paintStyles(el);
  };
  const repaint = () => ctx.keepPlace ? ctx.keepPlace(paint) : paint();
  source.listeners.add(repaint);
  const onClick = evt => {
    const t = evt && evt.target && typeof evt.target.closest === 'function' ? evt.target.closest('[data-act]') : null;
    const act = t && typeof t.getAttribute === 'function' ? t.getAttribute('data-act') : null;
    if (act) onAct(act, { s, load, request: source.request, paint: source.repaint, repaint: source.repaint });
  };
  el.addEventListener('click', onClick);
  const unsub = ctx.subscribe ? ctx.subscribe(() => paint()) : null;
  repaint();
  return {
    update: paint,
    destroy() {
      if (dead) return;
      dead = true;
      if (typeof unsub === 'function') unsub();
      source.listeners.delete(repaint);
      source.release();
      el.removeEventListener('click', onClick);
    },
  };
}

// TM1 (owner, 2026-12-11): the Token Meter button lives in Accounts & usage only.
// Opening the app still checks once, after the first snapshot, with nothing shown.
export function watchAccounts(ctx) {
  const source = sourceFor(ctx, true), quiet = () => {};
  source.listeners.add(quiet);
  const look = () => source.observe(safe(() => ctx.getState?.(), undefined), ctx.feed !== false);
  const unsub = ctx.subscribe ? ctx.subscribe(look) : null;
  look();
  let dead = false;
  return {
    update: look,
    destroy() {
      if (dead) return;
      dead = true;
      if (typeof unsub === 'function') unsub();
      source.listeners.delete(quiet);
      source.release();
    },
  };
}

export function mountAccountsChip(el, ctx) {
  return controller(el, ctx, (s, v, model) => {
    const text = str(safe(() => (typeof model.chip === 'function' ? model.chip(v.cards) : ''), '')) || 'Accounts';
    return `<button type="button" class="acc-chip" data-act="open" aria-label="${esc(text + ': open the accounts panel')}">${esc(text)}</button>`;
  }, (act) => {
    if (act === 'open' && typeof ctx.openPanel === 'function') ctx.openPanel();
  });
}

export function mountAccountsPanel(el, ctx) {
  return controller(el, ctx, (s, v, model) => {
    const cooling = s.pending != null;
    let msg = '';
    if (s.body && s.body.enabled === false) msg = OFF_TEXT;
    else if (s.failed) msg = FAIL_TEXT;
    const ctxs = safe(() => (typeof model.contexts === 'function' ? model.contexts(v.state) : []), []);
    const list = Array.isArray(ctxs) ? ctxs : [];
    const signedOut = str(safe(() => model.signedOutText?.(v.state), ''));
    const claudeCards = v.cards.filter(c => c.provider === 'claude');
    const otherCards = v.cards.filter(c => c.provider !== 'claude');
    return '<section class="acc-panel" aria-label="Accounts and usage">'
      + '<header class="acc-head"><h2 class="acc-ttl">Accounts &amp; usage</h2>'
      + `<button type="button" class="acc-refresh" data-act="refresh" title="Token Meter"${cooling ? ' disabled aria-disabled="true" aria-busy="true"' : ''}>`
      + (cooling ? 'Reading…' : 'Token Meter') + '</button></header>'
      + (msg ? `<p class="acc-msg" role="status">${esc(msg)}</p>` : '')
      + '<div class="acc-cards">'
      + (v.cards.length || signedOut ? claudeCards.map(cardHtml).join('')
        + (signedOut ? `<p class="acc-signedout acc-note">${esc(signedOut)}</p>` : '')
        + otherCards.map(cardHtml).join('') : (s.loaded ? `<p class="acc-empty">${esc(EMPTY_TEXT)}</p>` : '<p class="acc-empty">Loading…</p>'))
      + '</div>'
      + (list.length ? '<section class="acc-ctxs" aria-label="Context per session"><h3>Context per session</h3><ul>'
        + list.map(x => contextHtml(x, v.state)).join('') + '</ul></section>' : '')
      + '</section>';
  }, (act, { request }) => {
    if (act === 'refresh') request();
  });
}
