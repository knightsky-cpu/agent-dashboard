// The mission graph dock (contract §5, §6, §8), ported from the Option D prototype's GRAPH controller.
// One panel, two views (Holo | Ring), three states on /ops. /view/graph has page flow and transient max.
// Link notes follow observed hook edges; busy and waiting include hook approval waits.
// The live dot and pulses come only from observed events; stale hosts never pulse.
// Pure helpers and mounted DOM/canvas behavior have synthetic tests; the lead checks rendered layout.
import { esc as escape, hex } from './fmt.js';
import { hookMachines, hookEdges, travellingTraces } from './store.js';
import { counters, emptyText } from './derive.js';
import { dockHeight, SUB_W } from './tiers.js';
import { STATES, step, gripKey } from './ui-state.js';
import { INFERRED, norm } from './provenance.js';
import { machineOf, hostOf, graphFrame } from './views.js';
import * as holoView from './holo-view.js';
import * as ringView from './ring-view.js';
import { lockCardScroll } from './inspector.js';
import { selectGraph } from './graph-live.js';

export const PULSE_LIFE = 1100; // ms an observed pulse ring animates
export const STILL_LIFE = 1300; // ms a reduced-motion still highlight stays
export const NO_FLIGHT = 'hand-offs in flight: 0';
export const SUB = Object.freeze({
  holo: 'free-floating machine clouds · stage ↕ · observed idle time ↔ · size = CPU · glow = status',
  ring: 'every agent on a ring of machine arcs · hand-off, subagent and message traces',
});

const own = (o, k) => (o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const list = v => (Array.isArray(v) ? v : []);
const str = v => (v === undefined || v === null ? '' : String(v));
const pad2 = n => String(n).padStart(2, '0');
const num = (v, d) => (v !== null && v !== '' && Number.isFinite(+v) ? +v : d);
const hm = s => { const d = new Date(s * 1000); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };

// The same ids as the pipeline cards, so a selection made anywhere highlights everywhere.
export const agentId = (machine, name, unrecorded) => str(machine) + (unrecorded ? '|proc|' : '|agent|') + str(name);

export function selectedId(ref) {
  if (!ref || typeof ref !== 'object' || (ref.type !== 'agent' && ref.type !== 'unrecorded')) return null;
  return agentId(ref.machine, ref.name, ref.type === 'unrecorded');
}

const KIND = { coord: 'Claude coordinator', merge: 'Claude merger', plan: 'Claude planning', build: 'Claude builder', codex: 'Codex lane',
  agy: 'agy first pass', verify: 'Claude review', agent: 'Agent', subagent: 'Claude subagent', human: 'Person' };
const STATUS = { busy: 'busy', review: 'in review', wait: 'waiting', idle: 'idle', check: 'check', off: 'not running' };
const STC = { review: '#ffd21f', wait: '#ff7a2f', idle: '#5d678f', off: '#5d678f', check: '#6d7bd0' };
const HARN = { claude: 'Claude', codex: 'Codex', agy: 'agy', person: 'Person' };
const ROLES = ['plan', 'build', 'review', 'merge', 'approval'];
const ROLE_OF = { coord: 'plan', plan: 'plan', agy: 'review', verify: 'review', merge: 'merge', human: 'approval' };
const roleOf = k => (typeof k === 'string' && Object.hasOwn(ROLE_OF, k) ? ROLE_OF[k] : 'build');
const harnessOf = k => (k === 'codex' ? 'codex' : k === 'agy' ? 'agy' : k === 'human' ? 'person' : 'claude');

// Harness glyph: circle Claude, hexagon Codex, diamond agy, square person; inferred: dashed orange stroke.
export function glyph(harness, fill, inferred) {
  const at = 'class="shp" fill="' + hex(fill) + '" stroke="' + (inferred ? INFERRED : '#0b0b0b') + '" stroke-width="'
    + (inferred ? 1.3 : 1) + '"' + (inferred ? ' stroke-dasharray="2 1.4"' : '');
  let el;
  if (harness === 'codex') {
    const p = [0, 1, 2, 3, 4, 5].map(k => { const t = (Math.PI / 3) * k + Math.PI / 6; return (5.8 * Math.cos(t)).toFixed(2) + ',' + (5.8 * Math.sin(t)).toFixed(2); }).join(' ');
    el = '<polygon points="' + p + '" ' + at + '/>';
  } else if (harness === 'agy') el = '<rect x="-4.1" y="-4.1" width="8.2" height="8.2" transform="rotate(45)" ' + at + '/>';
  else if (harness === 'person') el = '<rect x="-4.7" y="-4.7" width="9.4" height="9.4" ' + at + '/>';
  else el = '<circle r="5.2" ' + at + '/>';
  return '<svg class="sh" viewBox="-6.5 -6.5 13 13" aria-hidden="true">' + el + '</svg>';
}

// Store state -> Ring model and shared dock header. Ports follow the pipeline's order (role, then machine, records
// before unrecorded procs), so "port 07" is the same agent on the bus and the ring.
// The Graph page instead retains its live order through hook-to-process joins.
// {machines: [{id, name, os, color, stale, staleText, breaks, ids}], agents: [...], byId}
export function graphModel(state, { live = false, now = Date.now(), previous = null, selection = null } = {}) {
  const s = state || {}, by = {}, byId = Object.create(null);
  if (live) selection = selectGraph(s, now, previous);
  for (const r of ROLES) by[r] = [];
  const breaks = list(s.breaks);
  const machines = (selection?.machines ?? hookMachines(s)).filter(m => m && typeof m.id === 'string').map((m, mi) => {
    const color = hex(m.color, mi), h = hostOf(s, m.id) || {}, stale = h.stale === true;
    const mm = { id: m.id, name: str(m.name || m.id), os: str(m.os), color, stale,
      staleText: stale ? (Number.isFinite(h.staleSince) ? 'stale since ' + hm(h.staleSince) : 'stale') : '',
      breaks: breaks.filter(b => b && machineOf(s, b.host) === m.id).length, ids: [] };
    const base = { machine: mm.id, machineName: mm.name, color, stale, staleText: mm.staleText };
    for (const a of list(m.agents)) {
      if (!a || typeof a !== 'object') continue;
      const status = str(a.status) || (a.hookOnly ? 'unknown' : 'idle'), harness = harnessOf(a.kind), label = STATUS[status] || status;
      const badge = a.badge && typeof a.badge === 'object' && a.badge.text ? str(a.badge.text) : label;
      const basisInferred = !!(a.basis && typeof a.basis === 'object' && norm(a.basis.basis) === 'inferred');
      by[roleOf(a.kind)].push({ ...base, ...(selection ? { phase: a.phase, opacity: a.opacity } : {}), id: selection ? a.id : agentId(m.id, a.name), name: str(a.name), kind: str(a.kind) || 'agent', harness,
        hookKeys: a.hookKeys,
        kindLabel: str(a.kindLabel || KIND[a.kind] || a.kind || 'Agent'), status, statusLabel: badge, basisInferred,
        provenance: a.hookOnly ? 'observed' : 'reported', inferred: false, ref: { type: 'agent', machine: mm.id, name: str(a.name) } });
    }
    for (const u of list(m.unrecorded)) {
      if (!u || typeof u !== 'object') continue;
      const p = u.proc && typeof u.proc === 'object' ? u.proc : {}, tool = str(u.tool || p.tool);
      const harness = harnessOf(tool), act = typeof p.act === 'string' ? p.act : null;
      const status = u.hooks?.some(h => h.wait) ? 'wait' : Object.hasOwn(STATUS, act) ? act : 'idle';
      by[harness === 'agy' ? 'review' : 'build'].push({ ...base, ...(selection ? { phase: u.phase, opacity: u.opacity } : {}), id: selection ? u.id : agentId(m.id, u.name, true), name: str(u.name),
        hookKeys: u.hookKeys,
        kind: harness === 'codex' ? 'codex' : harness === 'agy' ? 'agy' : 'build', harness, kindLabel: HARN[harness] + ' process',
        status, statusLabel: u.hooks?.some(h => h.wait) ? '≈ Waiting for approval' : '≈ ' + (act ? STATUS[status] : 'running'), basisInferred: true,
        provenance: 'inferred', inferred: true, ref: { type: 'unrecorded', machine: mm.id, name: str(u.name) } });
    }
    return mm;
  });
  const agents = ROLES.flatMap(r => by[r]);
  if (selection) agents.sort((a, b) => selection.order.indexOf(a.id) - selection.order.indexOf(b.id));
  const mIndex = new Map(machines.map(m => [m.id, m]));
  agents.forEach((a, i) => {
    a.port = i; a.pn = pad2(i + 1);
    a.fill = a.status === 'busy' ? a.color : STC[a.status] || STC.idle;
    a.svg = glyph(a.harness, a.fill, a.inferred);
    byId[a.id] = a;
    const m = mIndex.get(a.machine); if (m) m.ids.push(a.id);
  });
  return { machines, agents, byId, edges: hookEdges(s, agents), ...(selection ? { selection } : {}) };
}

// The focused graph has no collapsed strip; max is an explicit, transient overlay.
export function effState(ui, fill) {
  const s = ui && STATES.includes(ui.state) ? ui.state : 'expanded';
  return fill && s === 'collapsed' ? 'expanded' : s;
}

// o: {ui, fill, vw, vh, rem, headerH, footH, bodyW}. total: the dock's height in px (null: CSS sizes it);
// body: the graph body's height; dockVar: the --dock-h the page reserves (null: leave it as it is).
export function dockSize(o) {
  const ui = (o && o.ui) || {}, state = effState(ui, o && o.fill), mode = ui.mode === 'ring' ? 'ring' : 'holo';
  const rem = num(o && o.rem, 16), u = rem / 16, hh = Math.max(0, num(o && o.headerH, 0)), fh = Math.max(0, num(o && o.footH, 0));
  const vw = num(o && o.vw, 0), vh = num(o && o.vh, 0), strip = Math.round(hh + fh + 1);
  const d = dockHeight({ mode, state, h: ui.h || {}, w: vw, chrome: Math.max(0, hh + fh - Math.round(92 * u)),
    bodyW: num(o && o.bodyW, vw), headerH: hh, stripH: strip }, vh, rem);
  const out = { state, mode, low: d.low, cap: d.cap };
  if (o && o.fill) return { ...out, total: null, body: null, dockVar: 0 };
  if (state === 'max') return { ...out, total: null, body: null, dockVar: null };
  if (state === 'collapsed') return { ...out, total: strip, body: 0, dockVar: strip };
  return { ...out, total: d.height, body: Math.max(0, d.height - hh - fh - 1), dockVar: d.height };
}

// Records only (derive.counters): an unrecorded process is never counted as a busy agent.
export function headerCounts(state) {
  const c = counters(state);
  return { busy: c.busy || 0, waiting: c.wait || 0 };
}

export function summary(mode, state, c, links = false) {
  return (mode === 'ring' ? 'Ring' : 'Holo') + ' view, ' + (state === 'max' ? 'maximised' : state) + ': ' + c.busy + ' busy, '
    + c.waiting + ' waiting. ' + (links ? 'Observed delegate and message links in the retained history window.' : 'Observed hand-off, subagent and message traces; retained history window only.');
}

export function flightCount(state, selection, now, reduced = false) {
  return travellingTraces(state, selection || selectGraph(state, now), now, reduced).filter(t => t.type === 'handoff').length;
}

// The header's "last event": the newest run-log entry, or the empty and collector-off texts.
export function lastEvent(state, esc = escape) {
  const s = state || {};
  if (s.collector === false) { const t = str(s.notice) || emptyText.collectorOff; return { text: t, html: esc(t) }; }
  const log = list(s.log), e = log[log.length - 1];
  if (!e) return { text: emptyText.events, html: esc(emptyText.events) };
  const mid = machineOf(s, e.host), m = list(s.machines).find(x => x && x.id === mid), name = m ? str(m.name || m.id) : mid ? str(mid) : 'unknown machine';
  const inf = norm(e.provenance) === 'inferred';
  return { text: '#' + e.id + ' ' + name + ' · ' + (inf ? '≈ ' : '') + str(e.text),
    html: '<b>#' + esc(e.id) + '</b> ' + esc(name) + ' · ' + (inf ? '<span class="w">≈ </span>' : '') + esc(e.text) };
}

// Pulses (observed events only, made by the store) -> what the views draw now: {kind: 'agent'|'machine', id, k 0..1, still, eventId}.
// An exact pid join lights its agent; any other pulse lights its machine. Stale hosts and unknown machines never pulse.
export function pulseFx(state, model, now, rm) {
  const s = state || {}, out = [], life = rm ? STILL_LIFE : PULSE_LIFE;
  if (!model) return out;
  for (const trace of travellingTraces(s, model.selection, now, rm)) {
    const machine = model.machines.find(m => m.id === trace.fromMachine);
    if (machine) out.push({ ...trace, color: machine.color });
  }
  for (const p of list(s.pulses)) {
    // Hand-offs only draw as validated, log-retained traces, never a fallback pulse.
    if (p?.kind === 'handoff') continue;
    if (own(model.selection?.traceEvents, p?.id)) continue;
    if (!p || !Number.isFinite(p.at)) continue;
    const age = Math.max(0, now - p.at);
    if (!(age < life)) continue;
    if (own(own(s.hosts, p.host), 'stale') === true) continue;
    const mid = machineOf(s, p.host), m = model.machines.find(x => x.id === mid);
    if (!m || m.stale) continue;
    const aid = model.selection ? own(model.selection.eventNodes, p.id) : p.agent ? agentId(mid, p.agent) : null;
    const fx = { k: rm ? 1 : Math.min(1, age / life), still: !!rm, eventId: p.id, color: m.color };
    if (aid && model.byId[aid]) out.push({ kind: 'agent', id: aid, ...fx });
    else out.push({ kind: 'machine', id: m.id, ...fx });
  }
  return out;
}

// The newest pulse for an agent within 5 s: clicking a pulsed element opens the inspector with its source event (§8).
export function recentPulse(state, id, now) {
  const ps = list(state && state.pulses);
  for (let i = ps.length - 1; i >= 0; i--) {
    const p = ps[i];
    if (p && p.agent && agentId(machineOf(state, p.host), p.agent) === id && now - p.at < 5000) return p.id;
  }
  return null;
}

// The live dot blinks once for each new pulse (an observed event), never for backfill or an old pulse seen late.
export function newPulses(state, seen, now) {
  const s = state || {};
  let from = seen;
  const reset = Number.isFinite(s.lastId) && s.lastId < seen;
  if (reset) from = 0;
  let last = from, blink = false;
  for (const p of list(s.pulses)) {
    if (!p || !(p.id > from) || (reset && p.id > s.lastId)) continue;
    last = Math.max(last, p.id);
    if (now - p.at <= 2000) blink = true;
  }
  return { blink, last };
}

/* ------------------------------------------------------------------ DOM ------------------------------------------------------------------ */

const HOLO_ICON = '<svg viewBox="0 0 18 14" aria-hidden="true"><path d="M3 10 9 2 15 10 3 10 9 13 15 10M9 2v11" fill="none" stroke="currentColor" stroke-width="1.1"/><circle cx="9" cy="7" r="2" fill="currentColor"/></svg>';
const RING_ICON = '<svg viewBox="-8 -7 16 14" aria-hidden="true"><circle r="5.9" fill="none" stroke="currentColor" stroke-width="1.7" stroke-dasharray="6.6 2.6"/><path d="M-4.1 -2.6Q0 0 3.4 3.4M-4.6 2.2Q0 0 4.4 -2.4" fill="none" stroke="currentColor" stroke-width=".9"/></svg>';
const FOOT_RING = '<span><i class="k-arc"></i>machine arc</span><span><b class="pr"></b>pulse = 1 observed event</span>'
  + '<span><i class="k-inf"></i>≈ inferred, not in records</span><span>hand-off, subagent and message traces</span>';
const DESC = 'One mission graph in two views. Holo: free-floating machine clouds; height is role or kind, '
  + 'distance is time since observed activity, size is CPU or a no-sample floor, and glow is status. '
  + 'Observed events send comets from the machine core; event-order ribbons are not messages. '
  + 'Ring: every agent on a ring of machine arcs. Observed hand-off, subagent and message traces. '
  + 'Enter opens an agent card or inspector. Keys: H Holo (T alias), R ring, ';

export function mount(el, ctx) {
  const doc = el.ownerDocument, win = doc.defaultView, html = doc.documentElement;
  const esc = ctx.esc || escape;
  const fill = ctx.view === 'graph' || !!(ctx.opts && ctx.opts.fill);
  const description = links => (links ? DESC.replace('Observed hand-off, subagent and message traces.',
    'Observed delegate links (cyan) and message hand-offs (amber). Retained history window only; starts outside it are not drawn.') : DESC)
    + (fill ? 'F maximise, ' : 'G collapse, F maximise, ') + 'L shows or hides the legends, Escape back.';
  el.classList.add('dock');
  el.classList.toggle('fill', fill);
  el.setAttribute('aria-describedby', 'dkDesc');
  el.innerHTML = '<div class="dk-hd">'
    + '<div class="dk-edge" aria-hidden="true"></div>'
    + '<div class="dk-grip" role="separator" aria-orientation="horizontal" tabindex="0" aria-controls="dkBody" '
    + 'aria-label="Resize the mission graph. Up and down arrow keys change its height; Enter resets it." title="Drag to resize · double-click resets"><i></i></div>'
    + '<span class="dk-live" aria-hidden="true" title="Lights once per observed event"></span>'
    + '<div class="dk-tt"><b>Mission graph</b><span class="dk-sub"></span></div>'
    + '<div class="dk-sw" role="radiogroup" aria-label="Graph type: H for Holo (T alias), R for ring"><i class="thumb" aria-hidden="true"></i>'
    + '<button type="button" role="radio" data-mode="holo" aria-keyshortcuts="H T" aria-checked="true" tabindex="0" title="Holo Space (H; T alias)">' + HOLO_ICON + '<span class="t">Holo</span><kbd>H</kbd></button>'
    + '<button type="button" role="radio" data-mode="ring" aria-checked="false" tabindex="-1" title="Signal ring (R)">' + RING_ICON + '<span class="t">Ring</span><kbd>R</kbd></button></div>'
    + '<div class="dk-cts" aria-hidden="true" title="' + esc(NO_FLIGHT) + '"><span data-k="bsy" title="busy agents"><b>0</b>busy</span>'
    + '<span data-k="wai" title="waiting agents"><b>0</b>wait<i class="lf">ing</i></span>'
    + '<span data-k="flight" title="hand-offs in flight"><b>0</b>hand-offs in flight</span></div>'
    + '<span class="dk-last" aria-hidden="true"></span>'
    + '<span class="vh dk-sum"></span>'
    + '<div class="dk-bts">'
    + '<button class="dk-btn dk-max" type="button" aria-pressed="false"><span class="ic mx" aria-hidden="true">⤢</span><span class="t">Max</span><kbd>F</kbd></button>'
    + '<button class="dk-btn dk-col" type="button" aria-expanded="true" aria-controls="dkBody"><span class="ic" aria-hidden="true">▾</span><span class="t">Hide</span><kbd>G</kbd></button>'
    + '</div></div>'
    + '<p id="dkDesc" class="vh">' + description(false) + '</p>'
    + '<div class="dk-body" id="dkBody"><p class="dk-note" role="status" hidden></p>'
    + '<div class="dk-view" data-v="holo"></div><div class="dk-view" data-v="ring" hidden></div></div>'
    + '<div class="dk-ft">'
    + '<span class="dk-key" data-for="holo" role="note" aria-label="Holo view key"><span>↕ stage · ↔ observed idle time · size CPU · ≈ inferred · hand-off, subagent and message traces</span></span>'
    + '<span class="dk-key" data-for="ring" role="note" aria-label="Ring view key">' + FOOT_RING + '</span>'
    + '<button type="button" class="lgb dk-lgc" aria-keyshortcuts="L" title="Show the legends (L)"><span class="lgb-c"><span class="ic" aria-hidden="true">▸</span>Legend<kbd aria-hidden="true">L</kbd></span></button>'
    + '<span class="dk-keys" aria-hidden="true"><kbd>H</kbd>Holo <kbd>R</kbd>ring ' + (fill ? '<kbd>F</kbd>max ' : '<kbd>G</kbd>hide <kbd>F</kbd>max ')
    + '<kbd>L</kbd>legend <kbd>Esc</kbd>back</span>'
    + '</div>';
  const q = s => el.querySelector(s);
  const R = { hd: q('.dk-hd'), grip: q('.dk-grip'), edge: q('.dk-edge'), live: q('.dk-live'), sub: q('.dk-sub'), sw: q('.dk-sw'),
    bsy: q('[data-k="bsy"] b'), wai: q('[data-k="wai"] b'), last: q('.dk-last'), sum: q('.dk-sum'), max: q('.dk-max'), col: q('.dk-col'),
    body: q('.dk-body'), note: q('.dk-note'), ft: q('.dk-ft'), lgc: q('.dk-lgc'),
    views: { holo: q('.dk-view[data-v="holo"]'), ring: q('.dk-view[data-v="ring"]') } };
  const radios = [...R.sw.querySelectorAll('[role="radio"]')];
  if (fill) { R.col.hidden = true; R.grip.hidden = true; R.edge.hidden = true; }

  let model = graphModel({}), last = null, fx = [], seen = 0, size = null, applied = '', dragH = 0, drag = null, swipe = null;
  let inerted = [], blinkT = 0, stillT = 0, hdrH = -1, unlock = null;
  let graphTimer = 0, flightTimer = 0;
  const modeFocus = new Map();
  const timers = new Set();
  const later = (fn, ms) => { const t = win.setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; };
  const cancel = t => { win.clearTimeout(t); timers.delete(t); };
  const ui = () => ctx.ui || {};
  const now = () => (ctx.now ? ctx.now() : Date.now());
  const rm = () => !!(ctx.reducedMotion && ctx.reducedMotion());
  const invalidate = k => { if (ctx.invalidate) ctx.invalidate(k); };
  const state = () => effState(ui(), fill);
  const mode = () => (ui().mode === 'ring' ? 'ring' : 'holo');
  const showing = () => state() !== 'collapsed' && !doc.hidden;

  // the views share this ctx: the model, the pulses to draw, the selection and whether they are on screen
  const sub = Object.create(ctx, {
    graph: { value: () => model }, fx: { value: () => fx }, dockState: { value: state }, fill: { value: fill },
    liveGraph: { value: () => model.selection || null },
    selId: { value: () => {
      const ref = ctx.selected ? ctx.selected() : null;
      return model.selection ? model.agents.find(a => a.ref.type === ref?.type && a.machine === ref.machine && a.name === ref.name)?.id ?? null : selectedId(ref);
    } },
    pick: { value: (id, kbd) => pick(id, kbd) },
    legendShown: { value: () => ui().legend !== false },
  });
  const views = { holo: holoView.mount(R.views.holo, Object.create(sub, { active: { value: () => mode() === 'holo' && showing() } })),
    ring: ringView.mount(R.views.ring, Object.create(sub, { active: { value: () => mode() === 'ring' && showing() } })) };

  // Opens (or, for the open agent, closes) the inspector; a node pulsed in the last 5 s carries its source event id.
  function pick(id, kbd) {
    const a = model.byId[id];
    if (!a) return;
    const ref = { ...a.ref };
    const ev = last ? recentPulse(last, id, now()) : null;
    if (ev != null) ref.eventId = ev;
    if (kbd) ref.kbd = true;
    if (ctx.openInspector) ctx.openInspector(ref); else if (ctx.select) ctx.select(ref);
  }

  /* ---- state, mode and size ---- */
  function applyUi() {
    const st = state(), md = mode(), key = st + '|' + md + '|' + fill;
    if (key === applied) return false;
    const [was, wasMode] = applied.split('|');
    const hadFocus = el.contains(doc.activeElement) ? doc.activeElement : null, swFocus = R.sw.contains(doc.activeElement);
    const switching = fill && was === 'max' && st === 'max' && md !== wasMode;
    const contentFocus = switching && R.views[wasMode].contains(hadFocus);
    if (contentFocus) modeFocus.set(wasMode, hadFocus);
    // Capture the page offset before fixed positioning can shrink the document and clamp it.
    // Share LP7's lock with the inspector: closing one layer must not unlock the other.
    if (fill && st === 'max' && !unlock) unlock = lockCardScroll(doc);
    if ((st === 'max') !== (was === 'max')) { el.classList.add('nt'); later(() => el.classList.remove('nt'), 60); }
    applied = key;
    el.dataset.state = st; el.dataset.mode = md;
    html.classList.toggle('dk-max', st === 'max');
    if (st !== 'max' && unlock) { unlock(); unlock = null; }
    setInert(st === 'max');
    radios.forEach(b => { const on = b.dataset.mode === md; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; });
    R.views.holo.hidden = md !== 'holo'; R.views.ring.hidden = md !== 'ring';
    R.sub.textContent = SUB[md];
    const col = st === 'collapsed';
    R.col.setAttribute('aria-expanded', String(!col));
    R.col.querySelector('.ic').textContent = col ? '▴' : '▾'; R.col.querySelector('.t').textContent = col ? 'Show' : 'Hide';
    R.col.title = col ? 'Expand the mission graph (G)' : 'Collapse to the live strip (G)';
    R.col.setAttribute('aria-label', col ? 'Expand the mission graph' : 'Collapse the mission graph to a live strip');
    R.max.setAttribute('aria-pressed', String(st === 'max')); R.max.querySelector('.t').textContent = st === 'max' ? 'Restore' : 'Max';
    R.max.title = st === 'max' ? 'Restore (F or Esc)' : 'Maximise (F); Esc returns';
    R.max.setAttribute('aria-label', st === 'max' ? 'Restore the mission graph' : 'Maximise the mission graph');
    el.setAttribute('aria-label', 'Mission graph, ' + (md === 'holo' ? 'Holo Space' : 'signal ring') + ', ' + (st === 'max' ? 'maximised' : st));
    // focus never falls back to the page body
    const restoreFocus = switching && (swFocus || contentFocus) ? modeFocus.get(md) : null;
    if (restoreFocus && R.views[md].contains(restoreFocus)) restoreFocus.focus({ preventScroll: true });
    else if (swFocus || contentFocus) { const r = radios.find(b => b.dataset.mode === md); if (r) r.focus({ preventScroll: true }); }
    else if (hadFocus && was === 'max' && st !== 'max') R.max.focus({ preventScroll: true });
    else if (hadFocus && st === 'collapsed' && !R.hd.contains(hadFocus)) R.col.focus({ preventScroll: true });
    else if (st === 'max' && !hadFocus) { el.setAttribute('tabindex', '-1'); el.focus({ preventScroll: true }); }
    return true;
  }
  // max: the overlay owns focus, so everything else in the page is inert (the inspector stays usable above it)
  function setInert(on) {
    inerted.forEach(x => { x.inert = false; });
    inerted = [];
    if (!on || !el.parentElement) return;
    for (const x of el.parentElement.children) if (x !== el && x.id !== 'insp' && !x.inert) { x.inert = true; inerted.push(x); }
  }
  function measure() {
    const rem = parseFloat(win.getComputedStyle(html).fontSize) || 16;
    const s = dockSize({ ui: dragH ? { ...ui(), h: { ...(ui().h || {}), [mode()]: dragH } } : ui(), fill, vw: win.innerWidth, vh: win.innerHeight,
      rem, headerH: R.hd.offsetHeight, footH: R.ft.offsetHeight, bodyW: R.body.clientWidth });
    if (s.total == null) el.style.height = ''; else el.style.height = s.total + 'px';
    if (s.dockVar != null) html.style.setProperty('--dock-h', s.dockVar + 'px');
    const bodyH = s.body == null ? '' : s.body + 'px';
    for (const k of ['holo', 'ring']) if (R.views[k].style.height !== bodyH) R.views[k].style.height = bodyH;
    R.grip.setAttribute('aria-valuemin', String(s.low)); R.grip.setAttribute('aria-valuemax', String(s.cap));
    R.grip.setAttribute('aria-valuenow', String(s.state === 'expanded' && s.total ? s.total : 0));
    R.grip.setAttribute('aria-valuetext', (s.mode === 'holo' ? 'Holo' : 'Ring') + ' panel ' + (s.total || 0) + ' pixels high');
    size = s;
    return s;
  }

  /* ---- render ---- */
  function scheduleGraph() {
    cancel(graphTimer); graphTimer = 0;
    if (!model.selection || !showing()) return;
    const tick = () => { graphTimer = 0; if (last) render(last, new Set(['pulses'])); };
    if ((model.selection.fading || (mode() === 'ring' && fx.some(f => f.kind === 'trace'))) && !rm()) graphTimer = later(tick, 16);
    else if (Number.isFinite(model.selection.nextAt)) graphTimer = later(tick, Math.max(1, model.selection.nextAt - now()));
  }
  function render(st, dirty) {
    const all = !dirty || !last;
    const has = k => all || dirty.has(k);
    const before = model;
    if (ctx.view === 'graph') model = graphModel(st, { live: true, now: now(), previous: model.selection });
    else if (has('machines') || has('agents') || has('hosts') || has('ui') || has('log')) model = graphModel(st);
    if (ctx.view === 'graph') ctx.setGraphSelection?.(model.selection);
    if (model.selection && ctx.selected) {
      const ref = ctx.selected();
      const was = before.agents.find(a => a.ref.type === ref?.type && a.machine === ref.machine && a.name === ref.name);
      if (was && !model.byId[was.id] && ctx.select) ctx.select(null);
    }
    const uiChanged = applyUi();
    if (all || uiChanged || has('ui') || !size) measure();
    const c = model.selection ? { busy: model.agents.filter(a => a.status === 'busy').length, waiting: model.agents.filter(a => a.status === 'wait').length } : headerCounts(st);
    if (R.bsy.textContent !== String(c.busy)) R.bsy.textContent = String(c.busy);
    if (R.wai.textContent !== String(c.waiting)) R.wai.textContent = String(c.waiting);
    const le = lastEvent(st, esc);
    if (R.last.innerHTML !== le.html) R.last.innerHTML = le.html;
    R.last.title = le.text;
    const links = model.edges.length > 0;
    R.sub.textContent = SUB[mode()] + (links ? ' · observed links' : '');
    if (links && mode() === 'ring') R.sub.textContent = 'every agent on a ring of machine arcs · observed links';
    R.sum.textContent = summary(mode(), state(), c, links);
    const flights = flightCount(st, model.selection, now(), rm());
    if (q('.dk-cts')) q('.dk-cts').title = 'hand-offs in flight: ' + flights;
    if (q('[data-k="flight"] b')) q('[data-k="flight"] b').textContent = String(flights);
    cancel(flightTimer); flightTimer = 0;
    if (flights) {
      const end = Math.min(...list(st?.pulses).filter(p => p && p.kind === 'handoff' && Number.isFinite(p.at))
        .map(p => p.at + (rm() ? STILL_LIFE : 1250)).filter(t => t > now()));
      if (Number.isFinite(end)) flightTimer = later(() => {
        flightTimer = 0; if (last) render(last, new Set(['pulses']));
      }, Math.max(1, end - now()));
    }
    if (q('[id="dkDesc"]')) q('[id="dkDesc"]').textContent = description(links);
    const holoKey = q('[data-for="holo"]'), ringKey = q('[data-for="ring"]');
    if (holoKey) holoKey.textContent = links ? '↕ stage · ↔ observed idle time · size CPU · ≈ inferred · delegate cyan · message amber · hand-off traces · retained history only' : '↕ stage · ↔ observed idle time · size CPU · ≈ inferred · hand-off, subagent and message traces';
    if (ringKey) ringKey.innerHTML = links ? FOOT_RING.replace('hand-off, subagent and message traces', 'observed delegate and message chords · hand-off traces · retained history only') : FOOT_RING;
    const off = st && st.collector === false;
    R.note.hidden = !off; R.note.textContent = off ? str(st.notice) || emptyText.collectorOff : '';
    const legend = ui().legend !== false;
    R.lgc.setAttribute('aria-expanded', String(legend));
    // the live dot: only a new pulse (an observed event) lights it, briefly; a CSS fade, never a loop
    if (st && Number.isFinite(st.lastId) && st.lastId < seen) seen = 0;
    if (has('pulses')) {
      const np = newPulses(st, seen, now());
      seen = np.last;
      if (np.blink && !doc.hidden) {
        R.live.classList.add('on');
        cancel(blinkT); blinkT = later(() => R.live.classList.remove('on'), rm() ? 450 : 280);
      }
    }
    fx = pulseFx(st, model, now(), rm());
    // reduced motion: a still highlight, cleared once by a timer (no frame loop runs under reduced motion)
    if (rm() && fx.length) {
      const end = Math.min(...list(st && st.pulses).filter(p => p && Number.isFinite(p.at)).map(p => p.at + STILL_LIFE).filter(t => t > now()));
      if (Number.isFinite(end)) { cancel(stillT); stillT = later(() => invalidate('pulses'), end - now() + 30); }
    }
    last = st;
    const d = new Set(dirty || []);
    if (all || uiChanged) ['machines', 'agents', 'hosts', 'ui', 'pulses', 'log'].forEach(k => d.add(k));
    // Notify Holo even when hidden so it stops its own frame loop immediately.
    // Keep each renderer isolated, as the previous dock did for its active view.
    try { views.holo.render(st, d); } catch (e) { /* one view never stops the dock */ }
    if (showing() && mode() === 'ring') {
      try { views.ring.render(st, d); } catch (e) { /* one view never stops the dock */ }
    }
    scheduleGraph();
  }

  /* ---- controls ---- */
  const setUi = p => { if (ctx.setUi) ctx.setUi(p); };
  const onClick = e => {
    const t = e.target;
    const r = t.closest('[role="radio"]');
    if (r && R.sw.contains(r)) { setUi(step(ui(), r.dataset.mode)); return; }
    if (t.closest('.dk-col')) { setUi(step(ui(), 'dock')); return; }
    if (R.max.contains(t)) { setUi(step(ui(), 'max')); return; }
    if (t.closest('.dk-lgc')) { setUi({ legend: true }); }
  };
  const onSwKey = e => {
    const k = e.key;
    let m = null;
    if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'ArrowRight' || k === 'ArrowDown') m = mode() === 'holo' ? 'ring' : 'holo';
    else if (k === 'Home') m = 'holo'; else if (k === 'End') m = 'ring';
    if (m) { e.preventDefault(); setUi(step(ui(), m)); }
  };
  // drag the grip or the top edge; each mode keeps its own height, saved when the drag ends
  const onDown = e => {
    if (fill || state() !== 'expanded' || e.button !== 0 || !size) return;
    drag = { y: e.clientY, h: size.total };
    el.classList.add('drag');
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (x) { /* ignore */ }
    e.preventDefault();
  };
  const onMove = e => {
    if (!drag || !size) return;
    dragH = Math.round(Math.max(size.low, Math.min(size.cap, drag.h + (drag.y - e.clientY))));
    invalidate('ui');
  };
  const onUp = e => {
    if (drag) {
      drag = null; el.classList.remove('drag');
      if (dragH) { const h = dragH; dragH = 0; setUi({ h: { ...(ui().h || {}), [mode()]: h } }); }
    }
    if (swipe && e && e.pointerId === swipe.id) {
      const dy = e.clientY - swipe.y, st = state();
      swipe = null;
      if (Math.abs(dy) < 8) { if (st === 'collapsed') setUi(step(ui(), 'dock')); return; }
      if (dy < -24) setUi(step(ui(), st === 'collapsed' ? 'dock' : 'max'));
      else if (dy > 24) setUi(step(ui(), st === 'max' ? 'escape' : 'dock'));
    }
  };
  const onCancel = () => { swipe = null; if (drag) { drag = null; dragH = 0; el.classList.remove('drag'); invalidate('ui'); } };
  const onDbl = () => setUi({ h: { ...(ui().h || {}), [mode()]: 0 } });
  const onGripKey = e => {
    if (!size || size.total == null) return;
    const r = gripKey(e, size.total, win.innerHeight, size.low, size.cap);
    if (r === null) return;
    e.preventDefault();
    setUi({ h: { ...(ui().h || {}), [mode()]: r === 'reset' ? 0 : r } });
  };
  // below a desktop the header is also a bottom-sheet handle: tap the strip to open it, swipe up to open or maximise,
  // swipe down to restore or collapse
  const onHdDown = e => {
    if (fill || win.innerWidth >= SUB_W || e.button !== 0 || e.target.closest('button,[role="separator"],.dk-edge')) return;
    swipe = { y: e.clientY, id: e.pointerId };
  };
  el.addEventListener('click', onClick);
  R.sw.addEventListener('keydown', onSwKey);
  R.grip.addEventListener('pointerdown', onDown);
  R.edge.addEventListener('pointerdown', onDown);
  R.grip.addEventListener('dblclick', onDbl);
  R.grip.addEventListener('keydown', onGripKey);
  R.hd.addEventListener('pointerdown', onHdDown);
  win.addEventListener('pointermove', onMove);
  win.addEventListener('pointerup', onUp);
  win.addEventListener('pointercancel', onCancel);
  // the header can wrap to two lines on narrow screens: re-measure when its height changes
  const ro = win.ResizeObserver ? new win.ResizeObserver(() => {
    const h = R.hd.offsetHeight;
    if (h !== hdrH) { hdrH = h; size = null; invalidate('ui'); }
  }) : null;
  if (ro) ro.observe(R.hd);

  return {
    render,
    frame(width, rem) { return graphFrame(width, 0, rem); },
    resize(w, h) {
      size = null;
      if (last) render(last, new Set(['ui']));
    },
    destroy() {
      if (ctx.view === 'graph') ctx.setGraphSelection?.(null);
      for (const t of timers) win.clearTimeout(t);
      timers.clear();
      if (ro) ro.disconnect();
      setInert(false);
      if (unlock) { unlock(); unlock = null; }
      html.classList.remove('dk-max');
      el.removeEventListener('click', onClick);
      R.sw.removeEventListener('keydown', onSwKey);
      R.grip.removeEventListener('pointerdown', onDown);
      R.edge.removeEventListener('pointerdown', onDown);
      R.grip.removeEventListener('dblclick', onDbl);
      R.grip.removeEventListener('keydown', onGripKey);
      R.hd.removeEventListener('pointerdown', onHdDown);
      win.removeEventListener('pointermove', onMove);
      win.removeEventListener('pointerup', onUp);
      win.removeEventListener('pointercancel', onCancel);
      views.holo.destroy(); views.ring.destroy();
      el.innerHTML = '';
    },
  };
}
