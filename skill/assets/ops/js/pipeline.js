// The "Agent Activity" bus and the role columns (contract §5, §6, §8), ported from the Option D prototype.
// P1 honesty: one numbered port per agent in role order; the only structure on the bus is machine membership
// (one lane per machine); nothing travels along it (the store's packet kinds are empty in P1). Only observed pulses light anything:
// a pulse with an exact Claude pid join lights its card, every other pulse lights its machine's lane. Columns are
// roles from the record's kind, not live stages. The helpers above mount() are pure and unit tested; mount()
// (DOM, canvas) is covered by the headless checks.
import { esc as escape, hex, MB } from './fmt.js';
import { ROLES, viewLayout, widthTier } from './tiers.js';
import { rate as rateOf, emptyText } from './derive.js';
import { INFERRED } from './provenance.js';
import { machineOf, hostOf } from './views.js';
import { inspectorHTML } from './inspector.js';
import { keyAction } from './ui-state.js';

export const TITLE = 'Agent Activity';
export const CAPTION = 'by role, not live stage';

const own = (o, k) => (o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const list = v => (Array.isArray(v) ? v : []);
const str = v => (v === undefined || v === null ? '' : String(v));
const pad2 = n => String(n).padStart(2, '0');

const ROLE_OF = { coord: 'plan', plan: 'plan', agy: 'review', verify: 'review', merge: 'merge', human: 'approval' };
export const roleOf = kind => (typeof kind === 'string' && Object.hasOwn(ROLE_OF, kind) ? ROLE_OF[kind] : 'build');

// Records name a kind; an unrecorded proc only has its tool.
export const harnessOf = (kind, tool) => {
  const k = kind !== undefined ? kind : tool;
  return k === 'codex' ? 'codex' : k === 'agy' ? 'agy' : k === 'human' ? 'person' : 'claude';
};

// The id ctx.select() and the inspector receive. Records and unrecorded procs live in different namespaces.
export const agentId = (machine, name, unrecorded) => str(machine) + (unrecorded ? '|proc|' : '|agent|') + str(name);

// Labels and colours shared with the classic template.
const KIND = { coord: 'Claude coordinator', merge: 'Claude merger', plan: 'Claude planning', build: 'Claude builder', codex: 'Codex lane',
  agy: 'agy first pass', verify: 'Claude review', agent: 'Agent', subagent: 'Claude subagent', human: 'Person' };
const STATUS = { busy: 'busy', review: 'in review', wait: 'waiting', idle: 'idle', check: 'check', off: 'not running' };
const STC = { review: '#ffd21f', wait: '#ff7a2f', idle: '#5d678f', off: '#5d678f', check: '#5d678f' };
const HARN = { claude: 'Claude', codex: 'Codex', agy: 'agy', person: 'Person' };
const TRUNK = '#6d7bd0';

// Harness glyph: circle Claude, hexagon Codex, diamond agy, square person. Inferred: dashed orange stroke.
export function glyph(harness, fill, inferred) {
  const at = 'class="shp" fill="' + hex(fill) + '" stroke="' + (inferred ? INFERRED : '#0b0b0b') + '" stroke-width="'
    + (inferred ? 1.3 : 1) + '"' + (inferred ? ' stroke-dasharray="2 1.4"' : '');
  let el;
  if (harness === 'codex') {
    const p = [0, 1, 2, 3, 4, 5].map(k => {
      const t = (Math.PI / 3) * k + Math.PI / 6;
      return (5.8 * Math.cos(t)).toFixed(2) + ',' + (5.8 * Math.sin(t)).toFixed(2);
    }).join(' ');
    el = '<polygon points="' + p + '" ' + at + '/>';
  } else if (harness === 'agy') el = '<rect x="-4.1" y="-4.1" width="8.2" height="8.2" transform="rotate(45)" ' + at + '/>';
  else if (harness === 'person') el = '<rect x="-4.7" y="-4.7" width="9.4" height="9.4" ' + at + '/>';
  else el = '<circle r="5.2" ' + at + '/>';
  return '<svg class="sh" viewBox="-6.5 -6.5 13 13" aria-hidden="true">' + el + '</svg>';
}

function procText(ps, hasProcs, harness) {
  if (harness === 'person') return 'no process';
  if (!hasProcs) return 'no sample';
  const xs = list(ps);
  if (!xs.length) return 'no process';
  const n = k => xs.reduce((t, p) => t + (typeof p[k] === 'number' && Number.isFinite(p[k]) ? p[k] : 0), 0);
  return Math.round(n('cpu')) + '% · ' + MB(n('rss'));
}

const hm = s => { const d = new Date(s * 1000); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };
const hms = s => { const d = new Date(s * 1000); return hm(s) + ':' + pad2(d.getSeconds()); };
const staleText = since => (Number.isFinite(since) ? 'stale since ' + hm(since) : 'stale');

// state (store shape) -> {roles: [{id, label, n, cards}], ports: [card] in port order, machines: [{id, name, color, ports, ...}]}
export function buildModel(state) {
  const s = state || {}, by = {};
  for (const r of ROLES) by[r.id] = [];
  const breaks = list(s.breaks);
  const machines = list(s.machines).map((m, mi) => {
    const color = hex(m.color, mi), host = hostOf(s, m.id) || {}, stale = host.stale === true;
    const mm = { id: str(m.id), name: str(m.name || m.id), color, ports: [], stale,
      staleText: stale ? staleText(host.staleSince) : '', breaks: breaks.filter(b => b && machineOf(s, b.host) === m.id).length };
    const base = { machine: mm.id, machineName: mm.name, color, stale, staleText: mm.staleText };
    for (const a of list(m.agents)) {
      const harness = harnessOf(a.kind), status = str(a.status) || 'idle', label = STATUS[status] || status;
      const badge = a.badge && typeof a.badge === 'object' ? a.badge : { cls: '', text: label, title: null };
      by[roleOf(a.kind)].push({ ...base, id: agentId(m.id, a.name), name: str(a.name), harness, role: roleOf(a.kind),
        kindLabel: str(a.kindLabel || KIND[a.kind] || a.kind || 'Agent'), title: str(a.title), status,
        badge: { cls: str(badge.cls), text: str(badge.text), title: badge.title ? str(badge.title) : null },
        fill: status === 'busy' ? color : STC[status] || STC.idle, inferred: false, notInRecords: false,
        procText: procText(a.procs, m.hasProcs, harness) });
    }
    for (const u of list(m.unrecorded)) {
      const harness = harnessOf(undefined, u.tool), act = u.proc && typeof u.proc.act === 'string' ? u.proc.act : null;
      const status = Object.hasOwn(STATUS, act) ? act : 'idle', role = harness === 'agy' ? 'review' : 'build';
      by[role].push({ ...base, id: agentId(m.id, u.name, true), name: str(u.name), harness, role,
        kindLabel: HARN[harness] + ' process', title: '', status,
        badge: { cls: ' inf', text: '≈ ' + (act ? STATUS[status] : 'running'),
          title: 'Inferred, not measured: a running process that no record names, so it is not in records.' },
        fill: status === 'busy' ? color : STC[status] || STC.idle, inferred: true, notInRecords: true,
        procText: procText(u.proc ? [u.proc] : [], true, harness) });
    }
    return mm;
  });
  const ports = ROLES.flatMap(r => by[r.id]);
  const mIndex = new Map(machines.map(m => [m.id, m]));
  ports.forEach((c, i) => { c.port = i; c.pn = pad2(i + 1); const m = mIndex.get(c.machine); if (m) m.ports.push(i); });
  return { roles: ROLES.map(r => ({ id: r.id, label: r.label, n: by[r.id].length, cards: by[r.id] })), ports, machines };
}

// The ref inspector.js reads: {type: 'agent' | 'unrecorded', machine, name, eventId?, kbd?}.
export function inspectRef(c, eventId, kbd) {
  const r = { type: c.notInRecords ? 'unrecorded' : 'agent', machine: c.machine, name: c.name };
  if (eventId != null) r.eventId = eventId;
  if (kbd) r.kbd = true;
  return r;
}

// ctx.selected() gives the inspector's ref (or, from another caller, a plain card id) -> the card id, else null.
export function selectedId(ref) {
  if (typeof ref === 'string') return ref;
  if (!ref || typeof ref !== 'object' || (ref.type !== 'agent' && ref.type !== 'unrecorded')) return null;
  return agentId(ref.machine, ref.name, ref.type === 'unrecorded');
}

export function cardHTML(c, esc = escape) {
  const label = (c.inferred ? '≈ ' : '') + c.name;
  const aria = label + ', ' + c.kindLabel + ' on ' + c.machineName + ', port ' + c.pn + ', ' + c.badge.text
    + (c.notInRecords ? ', inferred, not in records' : '') + (c.stale ? ', ' + c.staleText : '');
  return '<div class="ag s-' + esc(c.status) + ' prov-' + (c.inferred ? 'inferred' : 'reported') + (c.stale ? ' stale' : '')
    + '" data-c="' + hex(c.color) + '" data-id="' + esc(c.id) + '" tabindex="0" role="button" aria-haspopup="dialog" aria-label="' + esc(aria) + '">'
    + '<div class="r1">' + glyph(c.harness, c.fill, c.inferred) + '<b class="nm">' + esc(label) + '</b>'
    + '<i class="led" title="lights on an observed event"></i><span class="pt" title="activity port">' + esc(c.pn) + '</span></div>'
    + '<div class="r2"><span class="kd">' + esc(c.kindLabel) + '</span><span class="st' + esc(c.badge.cls) + '"'
    + (c.badge.title ? ' title="' + esc(c.badge.title) + '"' : '') + '>' + esc(c.badge.text) + '</span></div>'
    + (c.inferred ? '<div class="tt dsh">≈ inferred, not in records</div>' : '<div class="tt">' + esc(c.title) + '</div>')
    + '<div class="r4"><span class="pr">' + esc(c.procText) + '</span></div>'
    + (c.stale ? '<div class="tags"><span class="tg tst">' + esc(c.staleText) + '</span></div>' : '')
    + '</div>';
}

const LIT_MS = 2000;
const PULSED_MS = 5000; // a click this soon after a card pulse names that pulse's event // a pulse older than this when first seen is not lit (a hidden tab, a slow frame)

// New pulses since `seen` (a pulse id) -> card ids (exact pid joins) and machine ids (everything else).
export function pulseTargets(state, seen, nowMs) {
  const s = state || {}, out = { cards: [], machines: [], last: seen };
  for (const p of list(s.pulses)) {
    if (!p || !(p.id > seen)) continue;
    out.last = Math.max(out.last, p.id);
    if (!(nowMs - p.at <= LIT_MS)) continue;
    if (own(own(s.hosts, p.host), 'stale') === true) continue;
    const mid = machineOf(s, p.host);
    const [k, v] = p.agent ? ['cards', agentId(mid, p.agent)] : ['machines', str(mid)];
    if (!out[k].includes(v)) out[k].push(v);
  }
  return out;
}

const JOIN_MAX = 400;

// Remembers which log ids were pid-joined to a card (pulses are short-lived; the log is not). Cleared on a reset.
export function rememberJoins(joins, state) {
  const s = state || {};
  let max = 0;
  for (const k of joins.keys()) max = k;
  if (!(s.lastId >= max)) joins.clear();
  for (const p of list(s.pulses)) if (p && p.agent && Number.isInteger(p.id)) joins.set(p.id, { host: machineOf(s, p.host), agent: p.agent });
  while (joins.size > JOIN_MAX) joins.delete(joins.keys().next().value);
  return joins;
}

const TRACE_MAX = 18;

// Recent events per role: only those pid-joined to a card of that role. Nothing else is attributed.
export function traces(state, joins, model) {
  const out = {}, cards = new Map(model.ports.map(c => [c.id, c]));
  for (const r of model.roles) out[r.id] = [];
  const log = list(state && state.log);
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i], j = e && joins.get(e.id);
    const c = j && cards.get(agentId(j.host, j.agent));
    if (!c || out[c.role].length >= TRACE_MAX) continue;
    out[c.role].push({ id: e.id, ts: e.ts, name: c.name, color: c.color, text: str(e.text), inferred: e.provenance !== 'observed' });
  }
  return out;
}

export function traceHTML(rows, esc = escape) {
  if (!rows.length) return '<li class="none">' + esc(emptyText.events) + '</li>';
  return rows.map(r => '<li data-c="' + hex(r.color) + '"><i></i>' + (Number.isFinite(r.ts) ? hms(r.ts) + ' ' : '')
    + '<b>' + esc(r.name) + '</b> ' + esc(r.text) + (r.inferred ? ' <span class="w">≈</span>' : '') + '</li>').join('');
}

export function busInfo(state, nowMs, n) {
  const s = state || {}, r = rateOf(s.log, nowMs);
  return {
    ports: n > 0 ? n + (n === 1 ? ' port' : ' ports') : 'no ports',
    rate: r === null ? emptyText.events : (Number.isInteger(r) ? r : r.toFixed(1)) + '/min',
    notice: s.collector === false ? emptyText.collectorOff : null,
  };
}

// Focused pages choose an arrangement by width; /ops retains its area sizing.
export function arrangement(view, w, h) {
  if (view === 'pipeline') {
    const tier = widthTier(Number.isFinite(w) ? w : 0);
    const mode = tier === 'fold' ? 'stack' : tier === 'narrow' ? 'band' : 'columns';
    return { mode, strip: mode !== 'columns', tier, fit: true };
  }
  const L = viewLayout('pipeline', w, h);
  return { mode: L.arrangement, strip: L.arrangement !== 'columns', tier: L.tier, activityW: L.activity.w,
    activityH: L.activity.h, roles: L.roles, fit: view === 'pipeline' };
}

// n port centres spread evenly over [start, start + len].
export function portPos(n, len, start) {
  const L = Number.isFinite(len) && len > 0 ? len : 0, s0 = Number.isFinite(start) ? start : 0;
  const k = Math.max(0, Math.floor(n) || 0);
  return Array.from({ length: k }, (_, i) => s0 + ((i + 0.5) * L) / k);
}

export function legendShown(ui) {
  const u = typeof ui === 'function' ? ui() : ui;
  return !(u && u.legend === false);
}

/* ------------------------------------------------------------------ DOM ------------------------------------------------------------------ */

const KEY_HTML = '<div><i class="k-trunk"></i>trunk: every agent port</div>'
  + '<div><i class="k-lane"></i>machine lane: its agents\' ports</div>'
  + '<div><i class="k-lit"></i>lit: an observed event</div>'
  + '<div><i class="k-inf"></i>≈ inferred, not in records</div>'
  + '<div><i class="k-brk"></i>break: events missing</div>';

export function mount(el, ctx) {
  const doc = el.ownerDocument, win = doc.defaultView;
  const esc = ctx.esc || escape;
  const root = doc.createElement('div');
  root.className = 'pl';
  root.innerHTML = '<section class="pl-bus" aria-label="' + TITLE + ': one numbered port per agent">'
    + '<div class="pl-bh"><b>' + TITLE + '</b><span class="pl-rate"></span><div class="pl-ml"></div>'
    + '<button type="button" data-activity-toggle aria-expanded="true" aria-controls="activity-content">Hide</button></div>'
    + '<div id="activity-content" class="pl-activity">'
    + '<p class="pl-note" hidden></p>'
    + '<div class="pl-rail"><canvas aria-hidden="true"></canvas><div class="pl-fx" aria-hidden="true"></div></div>'
    + '<div class="pl-ports" aria-label="Agent ports"></div>'
    + '<div class="pl-key buskey" role="note" aria-label="' + TITLE + ' key">' + KEY_HTML + '</div>'
    + '<button type="button" class="lgb pl-lgc" aria-keyshortcuts="L" title="Show the legends (L)"><span class="lgb-c"><span class="ic" aria-hidden="true">▸</span>Legend</span></button>'
    + '</div></section>'
    + '<div class="pl-roles"><div class="pl-rh"><span class="ttl" data-role-title>Roles</span><span class="pl-cap">' + CAPTION + '</span>'
    + '<button type="button" data-all-roles hidden>All roles</button></div><div class="pl-cols">'
    + ROLES.map((r, i) => '<section class="sg" data-role="' + r.id + '" aria-label="Role ' + (i + 1) + ', ' + r.label + '">'
      + '<button type="button" class="sgh" data-role-focus="' + r.id + '" aria-pressed="false" aria-expanded="true" aria-controls="role-' + r.id + '"><span class="sn">' + (i + 1) + '</span><span class="role-label" role="heading" aria-level="3">' + r.label + '</span><span class="sc"><span data-cnt></span><span class="strip" data-strip></span></span></button>'
      + '<div class="cards" id="role-' + r.id + '" data-cards></div>'
      + '<div class="trace" aria-label="Recent events for this role"><ol data-trace></ol></div></section>').join('')
    + '</div></div><div class="pl-popover" hidden><section class="insp pl-pop-card" role="dialog" aria-modal="true" tabindex="-1"></section></div>';
  el.append(root);
  const q = s => root.querySelector(s);
  const R = { rate: q('.pl-rate'), note: q('.pl-note'), rail: q('.pl-rail'), cv: q('.pl-rail canvas'), fx: q('.pl-fx'),
    ml: q('.pl-ml'), chip: q('.pl-lgc'), roles: {}, activity: q('.pl-activity'), toggle: q('[data-activity-toggle]'),
    ports: q('.pl-ports'), title: q('[data-role-title]'), all: q('[data-all-roles]'), popover: q('.pl-popover'), dialog: q('.pl-pop-card') };
  for (const r of ROLES) {
    const s = q('.sg[data-role="' + r.id + '"]');
    R.roles[r.id] = { el: s, cnt: s.querySelector('[data-cnt]'), strip: s.querySelector('[data-strip]'), cards: s.querySelector('[data-cards]'),
      trace: s.querySelector('[data-trace]'), button: s.querySelector('[data-role-focus]'), html: null, tHtml: null };
  }

  let model = buildModel({}), last = null, seen = 0, size = { w: 0, h: 0 }, A = null, G = null, drawSig = '', mlHtml = '';
  const joins = new Map(), timers = new Set(), pulsedAt = new Map();
  let popId = null, returnPort = null, portsHTML = '';
  const ui = () => (typeof ctx.ui === 'function' ? ctx.ui() : ctx.ui) || {};
  const setUi = patch => { if (ctx.setUi) ctx.setUi(patch); };
  const later = (fn, ms) => { const t = win.setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };

  // Opens (or, for the open card, closes) the inspector. A card pulsed in the last few seconds carries its source event id.
  // The inspector shows the "context: P2" hint; cards never show a context gauge in P1.
  function pick(id, kbd) {
    const c = model.ports.find(x => x.id === id);
    if (!c) return;
    const p = pulsedAt.get(id), now = ctx.now ? ctx.now() : Date.now();
    const ref = inspectRef(c, p && now - p.at < PULSED_MS ? p.id : null, kbd);
    if (ctx.openInspector) ctx.openInspector(ref);
    else if (ctx.select) ctx.select(ref);
  }

  function closePopover() {
    if (!popId) return;
    const id = popId;
    popId = null;
    R.popover.hidden = true;
    R.dialog.innerHTML = '';
    const port = [...R.ports.querySelectorAll('[data-port]')].find(p => p.dataset.port === id);
    const target = port || returnPort;
    if (target && root.contains(target) && !ui().activityCollapsed) target.focus({ preventScroll: true });
    else R.toggle.focus({ preventScroll: true });
    returnPort = null;
  }

  function renderPopover(state) {
    if (!popId) return;
    const c = model.ports.find(x => x.id === popId);
    const detail = c && inspectorHTML(state, inspectRef(c), { esc, hex });
    if (!detail) { closePopover(); return; }
    const html = detail + '<p class="pl-port-details">' + esc(ROLES.find(r => r.id === c.role).label + ' · Port ' + c.pn + ' · ' + c.procText
      + (c.stale ? ' · ' + c.staleText : '')) + '</p>';
    if (R.dialog.innerHTML !== html) {
      const focused = R.dialog.contains(doc.activeElement);
      R.dialog.innerHTML = html;
      if (focused) R.dialog.querySelector('[data-close]').focus({ preventScroll: true });
    }
    R.dialog.setAttribute('aria-label', 'Agent card: ' + (c.inferred ? '≈ ' : '') + c.name);
    R.dialog.style.setProperty('--c', hex(c.color));
  }

  function openPort(port) {
    popId = port.dataset.port;
    returnPort = port;
    renderPopover(last);
    if (!popId) return;
    R.popover.hidden = false;
    R.dialog.querySelector('[data-close]').focus({ preventScroll: true });
  }

  function clearRole() {
    const role = ui().role;
    setUi({ role: null });
    if (R.roles[role]) R.roles[role].button.focus({ preventScroll: true });
  }

  const onClick = e => {
    if (e.target === R.popover || (R.dialog.contains(e.target) && e.target.closest('[data-close]'))) { closePopover(); return; }
    if (R.dialog.contains(e.target)) return;
    const port = e.target.closest('[data-port]');
    if (port && root.contains(port)) { openPort(port); return; }
    const role = e.target.closest('[data-role-focus]');
    if (role) { setUi({ role: role.dataset.roleFocus }); return; }
    if (e.target.closest('[data-all-roles]')) { clearRole(); return; }
    if (e.target.closest('[data-activity-toggle]')) { setUi({ activityCollapsed: !ui().activityCollapsed }); return; }
    if (e.target.closest('.pl-lgc')) { if (ctx.setUi) ctx.setUi({ legend: true }); return; }
    const a = e.target.closest('.ag');
    if (a && root.contains(a)) pick(a.dataset.id, false);
  };
  const onKey = e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('ag')) { e.preventDefault(); pick(e.target.dataset.id, true); }
  };
  // Capture Escape before the page's dock/inspector handler. A popover consumes only its own keys.
  const onDocKey = e => {
    const escape = keyAction({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, repeat: e.repeat,
      targetTag: e.target && e.target.tagName, editable: !!(e.target && e.target.isContentEditable) }) === 'escape';
    if (escape && popId) { e.preventDefault(); e.stopPropagation(); closePopover(); }
    else if (escape && ui().role && !(ctx.selected && ctx.selected())) { e.preventDefault(); e.stopPropagation(); clearRole(); }
    else if (e.key === 'Tab' && popId) {
      const buttons = [...R.dialog.querySelectorAll('button')];
      const first = buttons[0], end = buttons[buttons.length - 1];
      if (e.shiftKey ? doc.activeElement === first || !R.dialog.contains(doc.activeElement) : doc.activeElement === end || !R.dialog.contains(doc.activeElement)) {
        e.preventDefault(); (e.shiftKey ? end : first).focus({ preventScroll: true });
      }
    }
  };
  root.addEventListener('click', onClick);
  root.addEventListener('keydown', onKey);
  doc.addEventListener('keydown', onDocKey, true);
  // The rail's size can change without a resize() call (stylesheet arriving, the dock or a sibling growing): redraw then.
  let railSize = '';
  const ro = win.ResizeObserver ? new win.ResizeObserver(() => {
    const k = R.rail.clientWidth + 'x' + R.rail.clientHeight;
    if (k !== railSize) { railSize = k; if (last) draw(); }
  }) : null;
  if (ro) ro.observe(R.rail);

  function layout() {
    const fit = ctx.view === 'pipeline';
    const w = fit ? win.innerWidth : size.w || el.clientWidth, h = fit ? null : size.h || el.clientHeight;
    A = arrangement(fit ? 'pipeline' : 'ops', w, h);
    root.dataset.mode = A.mode;
    root.classList.toggle('fit', fit);
    if (!fit) {
      root.style.setProperty('--aw', Math.max(96, Math.round(A.activityW)) + 'px');
      root.style.setProperty('--ah', Math.max(96, Math.round(A.activityH)) + 'px');
    }
    root.style.setProperty('--rw', ROLES.map(r => r.weight + 'fr').join(' '));
  }

  /* ---- canvas: trunk, machine lanes, port chips (redrawn only when the geometry or the data changes) ---- */
  function draw() {
    const cv = R.cv, W = R.rail.clientWidth, H = R.rail.clientHeight;
    if (doc.hidden || !W || !H) { G = null; return; }
    const dpr = Math.min(1.5, win.devicePixelRatio || 1);
    const cw = Math.round(W * dpr), ch = Math.round(H * dpr);
    if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
    const c = cv.getContext('2d');
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    const u = (parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16) / 16;
    const mono = win.getComputedStyle(root).getPropertyValue('--mono').trim() || 'ui-monospace, Menlo, monospace';
    const fs = Math.max(win.innerWidth < 1180 ? 11 : 9.5, 9 * u);
    const P = model.ports, n = P.length;
    c.lineCap = 'round'; c.lineJoin = 'round';
    if (!n) { G = null; return; }
    const vert = !A.strip;
    // geometry: along = the axis ports are spread on; across = lanes
    const chipW = vert ? 26 * u : Math.max(10, Math.min(26 * u, W / n - 3));
    const step = vert ? (H - 12 * u) / n : (W - 8 * u) / n;
    const chipH = vert ? Math.max(9, Math.min(14 * u, step - 3)) : Math.max(12, Math.min(16 * u, H * 0.28));
    const pos = vert ? portPos(n, H - 12 * u, 6 * u) : portPos(n, W - 8 * u, 4 * u);
    const nm = model.machines.length;
    const trunk = vert ? 4 * u + chipW + 9 * u : 3 * u + chipH + 7 * u;
    const lane0 = trunk + 9 * u, laneEnd = vert ? Math.min(W - 6 * u, lane0 + 10 * u * Math.max(1, nm)) : H - 4 * u;
    const lstep = nm > 1 ? Math.min((vert ? 9 : 5) * u, (laneEnd - lane0) / (nm - 1)) : 0;
    const laneAt = mi => lane0 + mi * lstep;
    // pt(a, b): a along the port axis, b across it
    const pt = (a, b) => (vert ? [b, a] : [a, b]);
    const line = (a0, b0, a1, b1) => { const p = pt(a0, b0), q2 = pt(a1, b1); c.beginPath(); c.moveTo(p[0], p[1]); c.lineTo(q2[0], q2[1]); c.stroke(); };
    const first = pos[0], lastP = pos[n - 1];
    // trunk
    c.strokeStyle = TRUNK; c.globalAlpha = 0.75; c.lineWidth = 1.6 * u; line(first, trunk, lastP, trunk);
    c.globalAlpha = 0.16; c.lineWidth = 6 * u; line(first, trunk, lastP, trunk); c.globalAlpha = 1;
    // machine lanes: a line through the ports of each machine's agents, ticks to the trunk; stale lanes dimmed and dashed
    const lanes = {};
    model.machines.forEach((m, mi) => {
      const ps = m.ports.map(i => pos[i]);
      const b = laneAt(mi);
      lanes[m.id] = { b, a0: ps.length ? Math.min(...ps) : first, a1: ps.length ? Math.max(...ps) : first, color: m.color };
      if (!ps.length) return;
      const L = lanes[m.id];
      c.strokeStyle = m.color; c.setLineDash(m.stale ? [3 * u, 3 * u] : []);
      c.globalAlpha = m.stale ? 0.25 : 0.6; c.lineWidth = 1.2 * u;
      if (L.a1 > L.a0) line(L.a0, b, L.a1, b);
      c.globalAlpha = m.stale ? 0.15 : 0.28; c.lineWidth = 1;
      for (const a of ps) line(a, trunk, a, b);
      c.setLineDash([]);
      c.fillStyle = m.color; c.globalAlpha = m.stale ? 0.35 : 0.9;
      for (const a of ps) { const p = pt(a, b); c.beginPath(); c.arc(p[0], p[1], 1.7 * u, 0, Math.PI * 2); c.fill(); }
      if (m.breaks) { // a break in the feed: the lane is cut before its first port, never interpolated
        const a = L.a0 - Math.min(7 * u, step * 0.45);
        c.globalAlpha = 0.95; c.strokeStyle = '#e8ecff'; c.lineWidth = 1.2 * u;
        line(a - 1.5 * u, b - 3 * u, a - 1.5 * u, b + 3 * u); line(a + 1.5 * u, b - 3 * u, a + 1.5 * u, b + 3 * u);
      }
      c.globalAlpha = 1;
    });
    // ports reaching on towards the role columns (vertical) or the role brackets (strip)
    if (vert) {
      const xEnd = W - 2 * u, xs = laneAt(Math.max(0, nm - 1)) + 6 * u;
      if (xEnd > xs + 8 * u) {
        P.forEach((card, i) => { c.strokeStyle = card.color; c.globalAlpha = card.stale ? 0.08 : 0.18; c.lineWidth = 1; c.setLineDash(card.inferred ? [3 * u, 2 * u] : []); line(pos[i], xs, pos[i], xEnd); });
        c.setLineDash([]); c.globalAlpha = 1;
      }
    } else {
      const by = laneAt(Math.max(0, nm - 1)) + 6 * u, ly = by + 5 * u + fs / 2;
      if (ly + fs / 2 <= H + 1) {
        c.font = '600 ' + fs + 'px ' + mono; c.textAlign = 'center'; c.textBaseline = 'middle';
        let k = 0;
        model.roles.forEach((r, ri) => {
          const ids = r.cards.map(x => x.port); if (!ids.length) { return; }
          const x0 = pos[ids[0]] - step / 2 + 1.5, x1 = pos[ids[ids.length - 1]] + step / 2 - 1.5;
          c.strokeStyle = '#3c4780'; c.lineWidth = 1; c.beginPath(); c.moveTo(x0, by - 3 * u); c.lineTo(x0, by); c.lineTo(x1, by); c.lineTo(x1, by - 3 * u); c.stroke();
          c.fillStyle = '#8d96bf'; c.fillText(String(ri + 1), (x0 + x1) / 2, ly); k++;
        });
      }
    }
    // Port junctions on the rail; the numbered boxes are real buttons in the wrapping port list.
    c.font = '500 ' + fs + 'px ' + mono; c.textAlign = 'center'; c.textBaseline = 'middle';
    const chips = {};
    P.forEach((card, i) => {
      const a = pos[i];
      const [x, y] = vert ? [4 * u, a - chipH / 2] : [a - chipW / 2, 3 * u];
      const [w, h] = [vert ? chipW : chipW, chipH];
      chips[card.id] = { x, y, w, h };
      c.strokeStyle = TRUNK; c.globalAlpha = 0.5; c.lineWidth = 1;
      if (vert) line(a, x + w, a, trunk); else line(a, y + h, a, trunk);
      c.globalAlpha = 1; c.fillStyle = TRUNK; { const p = pt(a, trunk); c.beginPath(); c.arc(p[0], p[1], 1.8 * u, 0, Math.PI * 2); c.fill(); }
    });
    G = { vert, u, lanes, chips, trunk };
  }

  /* ---- pulses: short-lived DOM highlights over the canvas; fading is a CSS transition, never a loop ---- */
  function flash(rect, color, cls) {
    const rm = ctx.reducedMotion && ctx.reducedMotion();
    const i = doc.createElement('i');
    i.className = 'lit on ' + cls + (rm ? ' rm' : '');
    i.style.cssText = 'left:' + rect.x + 'px;top:' + rect.y + 'px;width:' + rect.w + 'px;height:' + rect.h + 'px;--c:' + hex(color);
    R.fx.append(i);
    if (!rm) later(() => i.classList.remove('on'), 60);
    later(() => i.remove(), rm ? 1200 : 1300);
  }
  function lightMachine(id) {
    const L = G && G.lanes[id];
    if (!L) return;
    const pad = 4 * G.u, a0 = L.a0 - pad, a1 = L.a1 + pad;
    flash(G.vert ? { x: L.b - 3 * G.u, y: a0, w: 6 * G.u, h: a1 - a0 } : { x: a0, y: L.b - 3 * G.u, w: a1 - a0, h: 6 * G.u }, L.color, 'lane');
  }
  function lightCard(id) {
    const card = model.ports.find(x => x.id === id);
    if (!card) return false;
    const ch = G && G.chips[id];
    if (ch) flash({ x: ch.x - 2, y: ch.y - 2, w: ch.w + 4, h: ch.h + 4 }, card.color, 'chip');
    const port = [...R.ports.querySelectorAll('[data-port]')].find(p => p.dataset.port === id);
    if (port && !card.stale) {
      port.classList.add('pulse');
      later(() => port.classList.remove('pulse'), 650);
    }
    const elc = R.roles[card.role].cards.querySelector('.ag[data-id="' + cssEsc(id) + '"]');
    if (elc) {
      elc.classList.add('pulse');
      later(() => elc.classList.remove('pulse'), ctx.reducedMotion && ctx.reducedMotion() ? 1200 : 650);
    }
    return true;
  }
  const cssEsc = s => (win.CSS && win.CSS.escape ? win.CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&'));

  function renderRoles(state) {
    const active = doc.activeElement, focusId = active && root.contains(active) && active.classList.contains('ag') ? active.dataset.id : null;
    for (const r of model.roles) {
      const ref = R.roles[r.id];
      const html = r.cards.length ? r.cards.map(c => cardHTML(c, esc)).join('') : '<p class="none">No agents in this role</p>';
      if (html !== ref.html) { ref.cards.innerHTML = html; ref.html = html; }
      const busy = r.cards.filter(c => c.status === 'busy').length;
      ref.cnt.textContent = r.n + (r.n === 1 ? ' agent' : ' agents');
      const strip = r.cards.map(c => '<i data-bg="' + hex(c.fill) + '"></i>').join('');
      if (ref.strip.innerHTML !== strip) ref.strip.innerHTML = strip;
      ref.el.setAttribute('aria-label', 'Role ' + (ROLES.findIndex(x => x.id === r.id) + 1) + ', ' + r.label + ': ' + r.n + ' agents, ' + busy + ' busy (' + CAPTION + ')');
    }
    if (focusId) { const f = root.querySelector('.ag[data-id="' + cssEsc(focusId) + '"]'); if (f && f !== active) f.focus(); }
    const sel = selectedId(ctx.selected ? ctx.selected() : null);
    root.querySelectorAll('.ag').forEach(a => a.classList.toggle('sel', a.dataset.id === sel));
  }

  function render(state, dirty) {
    const all = !dirty || !last;
    const has = k => all || dirty.has(k);
    if (!A) layout();
    if (has('machines') || has('agents') || has('hosts') || has('log') || has('ui')) model = buildModel(state);
    if (has('machines') || has('agents') || has('hosts') || has('ui')) renderRoles(state);
    const focus = model.roles.find(r => r.id === ui().role);
    root.classList.toggle('role-focused', !!focus);
    R.title.textContent = focus ? 'Roles · ' + focus.label : 'Roles';
    R.all.hidden = !focus;
    for (const r of model.roles) {
      const ref = R.roles[r.id], shown = !focus || r.id === focus.id;
      ref.el.hidden = !shown;
      ref.button.setAttribute('aria-expanded', String(shown));
      ref.button.setAttribute('aria-pressed', String(!!focus && shown));
    }
    const collapsed = ui().activityCollapsed === true;
    root.classList.toggle('activity-collapsed', collapsed);
    R.activity.hidden = collapsed;
    R.rail.hidden = collapsed;
    R.toggle.setAttribute('aria-expanded', String(!collapsed));
    R.toggle.setAttribute('aria-label', (collapsed ? 'Show' : 'Hide') + ' Agent Activity');
    R.toggle.textContent = collapsed ? 'Show' : 'Hide';
    if (collapsed && popId) closePopover();
    const ph = model.ports.map(c => '<button type="button" class="pl-port' + (c.inferred ? ' prov-inferred' : '') + (c.stale ? ' stale' : '')
      + '" data-c="' + hex(c.color) + '" data-port="' + esc(c.id) + '" aria-haspopup="dialog" aria-label="'
      + esc('Port ' + c.pn + ': ' + c.name + ' on ' + c.machineName + (c.inferred ? ', ≈ inferred, not in records' : '') + (c.stale ? ', ' + c.staleText : ''))
      + '">' + esc((c.inferred ? '≈ ' : '') + c.pn) + '</button>').join('');
    if (ph !== portsHTML) {
      const active = doc.activeElement, id = active && active.dataset && active.dataset.port;
      R.ports.innerHTML = ph; portsHTML = ph;
      if (id) { const p = [...R.ports.querySelectorAll('[data-port]')].find(p => p.dataset.port === id); if (p) p.focus({ preventScroll: true }); }
    }
    renderPopover(state);
    const b = busInfo(state, ctx.now ? ctx.now() : Date.now(), model.ports.length);
    R.rate.textContent = b.ports + ' · ' + b.rate;
    R.rate.title = R.rate.textContent;
    R.note.hidden = !b.notice; R.note.textContent = b.notice || '';
    root.style.setProperty('--np', String(Math.max(1, model.ports.length)));
    const ml = model.machines.map(m => '<span data-c="' + hex(m.color) + '"' + (m.stale ? ' class="stale"' : '') + '><i></i>' + esc(m.name)
      + (m.stale ? ' <em>' + esc(m.staleText) + '</em>' : '') + (m.breaks ? ' <em>break</em>' : '') + '</span>').join('');
    if (ml !== mlHtml) { R.ml.innerHTML = ml; mlHtml = ml; }
    const legend = legendShown(ctx.ui);
    R.ml.hidden = !collapsed && !legend;
    root.classList.toggle('lg-off', !legend);
    R.chip.setAttribute('aria-expanded', String(legend));
    const sig = [A && A.mode, model.ports.map(c => c.id + c.color + c.stale + c.inferred).join(','),
      model.machines.map(m => m.id + m.stale + m.breaks).join(','), legend, !!b.notice].join('|');
    if (sig !== drawSig || !G) { drawSig = sig; draw(); }
    if (has('log') || has('pulses')) {
      rememberJoins(joins, state);
      const t = traces(state, joins, model);
      for (const r of model.roles) {
        const ref = R.roles[r.id], html = traceHTML(t[r.id], esc);
        if (html !== ref.tHtml) { ref.trace.innerHTML = html; ref.tHtml = html; }
      }
    }
    if (state && state.lastId < seen) seen = 0; // after a reset ids start again
    if (has('pulses')) {
      const p = pulseTargets(state, seen, ctx.now ? ctx.now() : Date.now());
      seen = p.last;
      for (const q2 of list(state && state.pulses)) if (q2 && q2.agent) pulsedAt.set(agentId(machineOf(state, q2.host), q2.agent), { id: q2.id, at: q2.at });
      if (!doc.hidden) {
        for (const id of p.cards) if (!lightCard(id)) { const m = id.split('|')[0]; if (!p.machines.includes(m)) lightMachine(m); }
        for (const m of p.machines) lightMachine(m);
      }
    }
    last = state;
  }

  return {
    render,
    resize(w, h) {
      size = { w: w || 0, h: h || 0 };
      layout();
      drawSig = '';
      if (last) render(last, new Set(['ui']));
    },
    destroy() {
      for (const t of timers) win.clearTimeout(t);
      timers.clear();
      if (ro) ro.disconnect();
      root.removeEventListener('click', onClick);
      root.removeEventListener('keydown', onKey);
      doc.removeEventListener('keydown', onDocKey, true);
      root.remove();
    },
  };
}
