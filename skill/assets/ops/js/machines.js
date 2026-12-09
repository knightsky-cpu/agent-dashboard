// Machine blocks (.mc) for /ops and /view/machines (docs/p4-design.md §5, §6), ported from the
// Option D prototype. The HTML builders are pure and exported for node tests; mount() is the thin
// DOM part. Never renders the machine `host` field. No sparkline (no history route yet) and no
// tailnet/RTT row (nothing measures it). All data text through esc, all colours through hex.
import { patchHTML } from './patch-html.js';
import { vitalsModel, number } from './telemetry-model.js';
import { bindTapGuard } from './tap.js';
import { esc, hex, GB, MB, RATE, dur, withKey } from './fmt.js';
import { viewLayout } from './tiers.js';
import { machineOf, hostOf } from './views.js';

export const PULSE_MS = 1400; // a machine-level pulse is a brief highlight, then gone
export const EMPTY = 'No machines in the records yet';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const fin = v => typeof v === 'number' && Number.isFinite(v);
const clampPct = p => Math.max(0, Math.min(100, fin(p) ? p : 0));
const GHZ = m => (m / 1000).toFixed(1);
const shortGpu = g => String(g || '').replace(/\s*\(.*\)/, '').replace(' Laptop', '');

// Epoch seconds -> local "HH:MM"; '' for anything that is not a finite number.
export const hhmm = sec => {
  if (!fin(sec)) return '';
  const d = new Date(sec * 1000);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
};
const hms = sec => {
  if (!fin(sec)) return '';
  const d = new Date(sec * 1000);
  return hhmm(sec) + ':' + String(d.getSeconds()).padStart(2, '0');
};

// CPU: live use over the probe window; older probes without sys fall back to load / cores (classic).
// The extra text is the real 1-minute load average, never cpu * cores.
export function cpuGauge(x) {
  const S = isObj(x.sys) ? x.sys : {}, load = Array.isArray(x.load) ? x.load : [], cores = x.cores;
  const pct = fin(S.cpu_pct) ? S.cpu_pct : fin(load[0]) && cores > 0 ? load[0] * 100 / cores : null;
  return { pct: pct === null ? 0 : pct, val: pct === null ? '?' : Math.round(pct) + '%',
    x: [fin(load[0]) ? 'ld ' + load[0].toFixed(1) : '', fin(cores) ? cores + 'c' : ''].filter(Boolean).join(' · ') };
}

export function memGauge(x) {
  const p = fin(x.mem_used_pct) ? x.mem_used_pct : null;
  return { pct: p === null ? 0 : p, val: p === null ? '?' : Math.round(p) + '%',
    x: fin(x.mem_total) ? (fin(x.mem_used) ? GB(x.mem_used) + ' of ' : '') + (x.mem_total / 2 ** 30).toFixed(0) + ' GB' : '' };
}

// The first GPU with a busy percentage, else one with a clock against its max (the classic
// "clock only" case, e.g. integrated GPUs that report no utilisation). null when there is none.
export function gpuGauge(S) {
  const gs = isObj(S) && Array.isArray(S.gpus) ? S.gpus.filter(isObj) : [];
  const g = gs.find(v => fin(v.pct)) || gs.find(v => fin(v.mhz) && v.max_mhz > 0);
  if (!g) return null;
  if (fin(g.pct)) {
    return { pct: g.pct, val: Math.round(g.pct) + '%', x: shortGpu(g.name), clock: false,
      title: String(g.name || '') + (fin(g.mem) ? ' · ' + MB(g.mem) + ' in use' : '') };
  }
  return { pct: g.mhz * 100 / g.max_mhz, val: String(Math.round(g.mhz)), clock: true,
    x: 'MHz of ' + Math.round(g.max_mhz) + ' · ' + shortGpu(g.name),
    title: String(g.name || '') + ' clock, of ' + Math.round(g.max_mhz) + ' MHz (no busy reading)' };
}

// Detail rows [label, text] from a metrics record, as the classic Details panel has them.
export function detailRows(x) {
  if (!isObj(x) || !x.ok) return [];
  const S = isObj(x.sys) ? x.sys : {}, c = isObj(S.cpu) ? S.cpu : {}, M = isObj(S.mem) ? S.mem : {};
  const rows = [], add = (k, v) => { if (v) rows.push([k, v]); };
  add('CPU', [c.model, c.p ? c.p + ' performance + ' + c.e + ' efficiency cores' : fin(x.cores) ? x.cores + ' threads' : '',
    c.mhz ? GHZ(c.mhz) + (c.max_mhz ? ' of ' + GHZ(c.max_mhz) : '') + ' GHz' : '',
    fin(c.temp) ? Math.round(c.temp) + ' °C' : ''].filter(Boolean).join(' · '));
  if (Array.isArray(x.load) && x.load.length === 3 && x.load.every(fin)) add('Load', x.load.map(v => v.toFixed(1)).join(' / '));
  (Array.isArray(S.gpus) ? S.gpus.filter(isObj) : []).forEach(g => {
    add('GPU', [g.name, fin(g.pct) ? Math.round(g.pct) + '% busy' : fin(g.mhz) ? Math.round(g.mhz) + ' of ' + Math.round(g.max_mhz || 0) + ' MHz' : '',
      fin(g.mem) ? MB(g.mem) + (g.mem_total ? ' of ' + MB(g.mem_total) : '') + ' memory' : '', g.gtt ? MB(g.gtt) + ' shared' : '',
      fin(g.temp) ? Math.round(g.temp) + ' °C' : '', fin(g.watts) ? g.watts.toFixed(1) + ' W' : ''].filter(Boolean).join(' · '));
  });
  add('Memory', [x.mem_used ? GB(x.mem_used) + ' GB used' : '', M.wired ? GB(M.wired) + ' GB wired' : '',
    M.compressed ? GB(M.compressed) + ' GB compressed' : '', M.cached ? GB(M.cached) + ' GB cached' : '',
    M.avail ? GB(M.avail) + ' GB available' : ''].filter(Boolean).join(' · '));
  if (Array.isArray(S.swap) && S.swap[1]) add('Swap', GB(S.swap[0]) + ' of ' + GB(S.swap[1]) + ' GB');
  if (Array.isArray(S.disk) && S.disk[1]) add('Disk', Math.round(S.disk[0] / 2 ** 30) + ' of ' + Math.round(S.disk[1] / 2 ** 30) + ' GB (' + Math.round(S.disk[0] * 100 / S.disk[1]) + '%)');
  if (Array.isArray(S.net)) add('Network', 'in ' + RATE(S.net[0]) + ' · out ' + RATE(S.net[1]));
  if (fin(S.uptime) && S.uptime > 0) add('Up', dur(S.uptime));
  return rows;
}

// The last observed event logged for this machine (for the inspector), or null.
function lastEvent(state, id) {
  const log = Array.isArray(state.log) ? state.log : [];
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (e && machineOf(state, e.host) === id && e.provenance === 'observed') return e;
  }
  return null;
}

// Latest mapped host.vitals only; absent readings never add a warning.
export function healthWarnings(state, machine, now) {
  const v = vitalsModel(state, machine, now);
  if (v.at === null) return [];
  const warnings = [], temp = number(v.data.temp?.cpu_c), pressure = v.data.mem?.pressure;
  if (v.disk !== null && v.disk >= 90) warnings.push('Disk ' + Math.round(v.disk) + '% full');
  if (temp !== null && temp >= 85) warnings.push('CPU ' + Math.round(temp) + ' °C');
  if (pressure != null && pressure !== 'normal') warnings.push('Memory pressure');
  if (v.stale) warnings.push('Vitals stale');
  return warnings;
}

// Everything a block shows, from a store machine and the page state. `host` is never read.
export function machineModel(m, i, state, now = Date.now()) {
  const st = isObj(state) ? state : {};
  if (isObj(m.presence)) {
    const p = m.presence, now = fin(st.liveAt) ? st.liveAt / 1000 : p.checked;
    const minutes = fin(now) && fin(p.last_seen) ? Math.max(0, Math.floor((now - p.last_seen) / 60)) : null;
    const ago = minutes === null ? '' : minutes < 60 ? minutes + ' min ago'
      : minutes < 1440 ? Math.floor(minutes / 60) + ' h ago' : Math.floor(minutes / 1440) + ' d ago';
    return { id: String(m.id), name: m.name || m.id, os: p.os, color: hex(m.color, i), presence: true,
      status: p.state === 'online' ? 'Online' : p.state === 'offline' ? 'Offline' + (ago ? ' · last seen ' + ago : '') : 'Status unknown' };
  }
  const h = hostOf(st, m.id);
  const x = isObj(m.metrics) ? m.metrics : null, ok = !!x && x.ok === true;
  const S = ok && isObj(x.sys) ? x.sys : {};
  const agents = Array.isArray(m.agents) ? m.agents : [];
  return {
    id: String(m.id), name: m.name || m.id, os: m.os, role: m.role, color: hex(m.color, i),
    agents: agents.length, agentNames: agents.map(a => a.name), unrecorded: Array.isArray(m.unrecorded) ? m.unrecorded.length : 0,
    ok, stale: !!(h && h.stale), staleSince: h ? h.staleSince : null,
    cpu: ok ? cpuGauge(x) : null, gpu: ok ? gpuGauge(S) : null, mem: ok ? memGauge(x) : null,
    net: ok && Array.isArray(S.net) ? S.net : null, temp: ok && isObj(S.cpu) && fin(S.cpu.temp) ? S.cpu.temp : null,
    cores: ok && Array.isArray(S.cores) ? S.cores.filter(fin) : [],
    warnings: healthWarnings(st, m.id, now),
    rows: ok ? detailRows(x) : [], last: lastEvent(st, m.id),
  };
}

const bar = p => '<span class="bar"><i class="' + (p >= 90 ? 'hot' : '') + '" data-w="' + clampPct(p).toFixed(1) + '"></i></span>';
const kvRow = (k, g) => g
  ? '<span class="k">' + k + '</span>' + bar(g.pct) + '<b class="v">' + esc(g.val) + '</b><span class="x"' + (g.title ? ' title="' + esc(g.title) + '"' : '') + '>' + esc(g.x) + '</span>'
  : '<span class="k">' + k + '</span><span class="bar none"></span><b class="v">–</b><span class="x">no reading</span>';
const drow = (k, v) => '<div class="row"><span>' + esc(k) + '</span><b>' + esc(v) + '</b></div>';
const RS = b => (b >= 2 ** 20 ? (b / 2 ** 20).toFixed(1) + 'M' : Math.round(b / 1024) + 'K');

function detailsHTML(v) {
  let h = '';
  if (v.cores.length) {
    h += '<h4>' + v.cores.length + ' cores now</h4><div class="cores" title="Use of each core at the last reading">'
      + v.cores.map(p => '<span><i class="' + (p >= 90 ? 'hot' : '') + '" data-h="' + Math.max(2, clampPct(p)).toFixed(0) + '"></i></span>').join('') + '</div>';
  }
  h += v.rows.map(([k, t]) => drow(k, t)).join('');
  if (v.stale) h += drow('Stale', 'no fresh sample since ' + (hhmm(v.staleSince) || 'unknown'));
  h += drow('Agents', v.agentNames.length ? v.agentNames.join(', ') : 'none on this machine');
  if (v.last) {
    h += '<div class="row"><span>Last event</span><b><button type="button" class="ev" data-ev="' + esc(v.last.id) + '" data-host="' + esc(v.id)
      + '">' + esc(v.last.kind) + (hms(v.last.ts) ? ' · ' + esc(hms(v.last.ts)) : '') + '</button></b></div>';
  }
  return h;
}

// Parts of one block: the <section> attributes and its inner HTML (mount() updates them separately).
export function cardParts(v, opts) {
  if (v.presence) return { cls: 'mc presence', c: v.color, label: v.name + ', ' + v.status,
    inner: '<header><span aria-hidden="true">📱</span><h3>' + esc(v.name) + '</h3><span class="os">' + esc(v.os || 'OS unknown')
      + '</span></header><p class="presence-status">' + esc(v.status) + '</p>' };
  const o = opts || {}, on = !!o.expanded;
  const cls = 'mc' + (v.ok ? '' : ' off') + (v.stale ? ' stale' : '') + (o.pulse && !v.stale ? ' pulse' : '');
  const label = v.name + ', ' + v.agents + ' agents' + (v.stale ? ', stale' : '') + (v.ok ? '' : ', no metrics') + '. Enter shows or hides details.';
  let inner = '<header><h3>' + esc(v.name) + '</h3><span class="os">' + esc([v.os, v.role].filter(Boolean).join(' · ')) + '</span>'
    + '<span class="tg2">' + v.agents + ' agents'
    + (v.unrecorded ? ' <span class="inf" title="' + v.unrecorded + ' agent process(es) not in the records (inferred)">+' + v.unrecorded + '</span>' : '')
    + '</span></header>';
  if (v.stale) inner += '<p class="stl">stale since ' + esc(hhmm(v.staleSince) || '?') + '</p>';
  if (v.ok) {
    inner += '<div class="kv">' + kvRow('cpu', v.cpu) + kvRow('gpu', v.gpu) + kvRow('mem', v.mem) + '</div>';
    const nl = (v.net ? '<span>net ↓<b>' + esc(RS(v.net[0])) + '</b> ↑<b>' + esc(RS(v.net[1])) + '</b></span>' : '')
      + (v.temp !== null ? '<span>temp <b>' + Math.round(v.temp) + '°C</b></span>' : '');
    if (nl) inner += '<div class="nl">' + nl + '</div>';
  } else {
    inner += '<p class="down">No metrics right now (machine did not answer)</p>';
  }
  inner += on ? '<div class="hd">' + detailsHTML(v) + '</div>' : '<div class="hd" hidden></div>';
  if (v.warnings?.length) inner += '<p class="vitals-warnings">' + esc(v.warnings.join(' · ')) + '</p>';
  return { cls, c: v.color, expanded: on, label, inner };
}

export function cardHTML(v, opts) {
  const p = cardParts(v, opts);
  if (v.presence) return '<section class="' + p.cls + '" data-c="' + esc(p.c) + '" data-m="' + esc(v.id)
    + '" aria-label="' + esc(p.label) + '">' + p.inner + '</section>';
  return '<section class="' + p.cls + '" data-c="' + esc(p.c) + '" data-m="' + esc(v.id) + '" tabindex="0" role="button" aria-expanded="'
    + p.expanded + '" aria-label="' + esc(p.label) + '">' + p.inner + '</section>';
}

const asSet = v => (v instanceof Set ? v : new Set(Array.isArray(v) ? v : []));

export function models(state, now = Date.now()) {
  const ms = isObj(state) && Array.isArray(state.machines) ? state.machines : [];
  const phones = isObj(state) && Array.isArray(state.presenceMachines) ? state.presenceMachines : [];
  return [...ms, ...phones].map((m, i) => machineModel(m, i, state, now));
}

// opts: {expanded: ids (array or Set), pulsing: ids (Set or array), now: epoch milliseconds}
export function listHTML(state, opts) {
  const o = opts || {}, ex = asSet(o.expanded), pu = asSet(o.pulsing);
  const vs = models(state, o.now);
  if (!vs.length) return '<p class="mempty">' + esc(EMPTY) + '</p>';
  return vs.map(v => cardHTML(v, { expanded: ex.has(v.id), pulse: pu.has(v.id) })).join('');
}

// Observed machine-level pulses still fresh at nowMs and newer than sinceId. The store only queues
// observed envelopes; card-level ones (exact Claude pid join) carry `agent` and are left to the cards.
export function machinePulses(state, nowMs, sinceId) {
  if (!isObj(state) || !Array.isArray(state.pulses)) return [];
  const ids = new Set((state.machines || []).map(m => m.id));
  const hosts = isObj(state.hosts) ? state.hosts : {};
  return state.pulses.filter(p => isObj(p) && !p.agent && p.id > (sinceId || 0) && ids.has(machineOf(state, p.host))
    && fin(p.at) && nowMs - p.at < PULSE_MS && nowMs >= p.at
    && !(Object.prototype.hasOwnProperty.call(hosts, p.host) && hosts[p.host] && hosts[p.host].stale));
}

export const expandedSet = ui => new Set(isObj(ui) && Array.isArray(ui.machineDetails) ? ui.machineDetails.filter(s => typeof s === 'string') : []);
export const toggleDetails = (list, id) => {
  const cur = Array.isArray(list) ? list.filter(s => typeof s === 'string') : [];
  return cur.includes(id) ? cur.filter(s => s !== id) : cur.concat(id);
};

// /view/machines: the grid columns from tiers.viewLayout (one column at 382x562).
export function gridStyle(w, h, count) {
  const L = viewLayout('machines', w, h, { count: Math.max(1, count || 0) });
  return 'grid-template-columns:repeat(' + L.cols + ',minmax(0,1fr))';
}

// CSS chooses track widths; each track contains its own natural-height stack.
export function trackCount(el) {
  const win = el.ownerDocument.defaultView;
  const tracks = win && win.getComputedStyle ? win.getComputedStyle(el).gridTemplateColumns : '';
  return tracks && tracks !== 'none' ? Math.max(1, tracks.trim().split(/\s+/).length) : 1;
}

// First-seen order is retained across refreshes. Heights never enter assignment.
// DOM and keyboard order both run down each column, then across to the next.
export function stackColumns(el, nodes, count, positions, className) {
  if (!nodes.length) return;
  const phones = nodes.filter(n => n.classList?.contains('presence'));
  const regular = nodes.filter(n => !phones.includes(n));
  for (const node of regular) {
    const key = node.dataset.m ?? node.dataset.id ?? node.dataset.role;
    if (!positions.has(key)) positions.set(key, positions.size);
  }
  const ordinal = node => positions.get(node.dataset.m ?? node.dataset.id ?? node.dataset.role);
  const buckets = Array.from({ length: Math.max(1, count) }, () => []);
  for (const node of regular.slice().sort((a, b) => ordinal(a) - ordinal(b))) buckets[ordinal(node) % buckets.length].push(node);
  // Compact empty buckets after removals without splitting the surviving stacks.
  const groups = buckets.filter(group => group.length);
  if (phones.length) groups.push(phones);
  const columnClass = group => className + (group === phones ? ' presence-column' : '');
  const old = [...el.children];
  if (old.length === groups.length && old.every((col, i) => col.className === columnClass(groups[i])
      && col.children.length === groups[i].length && groups[i].every((n, j) => col.children[j] === n))) return;
  const active = el.ownerDocument.activeElement;
  const restore = active && el.contains(active);
  for (const node of nodes) node.remove();
  for (const col of [...el.children]) col.remove();
  for (const group of groups) {
    const col = el.ownerDocument.createElement('div');
    col.className = columnClass(group);
    col.append(...group);
    el.append(col);
  }
  if (restore && el.ownerDocument.activeElement !== active) active.focus({ preventScroll: true });
}

function ensureSheet(doc) {
  if (!doc || !doc.head || doc.querySelector('link[href*="/ops/assets/machines.css"]')) return;
  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = withKey('/ops/assets/machines.css', doc.defaultView ? doc.defaultView.location.search : '');
  doc.head.append(link);
}

// ctx per contract §5. The expanded set lives in ctx.ui.machineDetails and is saved with setUi; a
// local copy covers a ctx whose ui does not carry it. Pulses expire at render time (no timers): main.js
// keeps rendering 'pulses' while any pulse is fresh, so a highlight clears on the first frame after PULSE_MS.
export function mount(el, ctx) {
  const c = ctx || {};
  const doc = el.ownerDocument;
  const readUi = () => (typeof c.ui === 'function' ? c.ui() : c.ui) || {};
  const now = () => (typeof c.now === 'function' ? c.now() : Date.now());
  const grid = c.view === 'machines';
  ensureSheet(doc);
  el.classList.add('mcol', grid ? 'mgrid' : 'mstack');
  let state = null, expanded = expandedSet(readUi()), order = '', pulsing = new Set();
  const positions = new Map();
  const columns = () => stackColumns(el, [...el.querySelectorAll('[data-m]')], trackCount(el), positions, 'mc-column');
  const cache = new Map(); // id -> the parts last written

  const cardEl = id => [...el.querySelectorAll('[data-m]')].find(n => n.dataset.m === id) || null;
  function paint(only) {
    if (!state) return;
    const vs = models(state, now());
    const key = JSON.stringify(vs.map(v => [v.id, !!v.presence]));
    if (key !== order || !vs.length) {
      order = key;
      cache.clear();
      el.innerHTML = listHTML(state, { expanded, pulsing, now: now() });
      columns();
      return;
    }
    for (const v of vs) {
      if (only && !only.has(v.id)) continue;
      const p = cardParts(v, { expanded: expanded.has(v.id), pulse: pulsing.has(v.id) });
      const prev = cache.get(v.id), node = cardEl(v.id);
      if (!node) continue;
      if (!prev || prev.cls !== p.cls) node.className = p.cls;
      if (!prev || prev.c !== p.c) node.dataset.c = p.c; // painted through the CSSOM (views.paint)
      if (!v.presence && (!prev || prev.expanded !== p.expanded)) node.setAttribute('aria-expanded', String(p.expanded));
      if (!prev || prev.label !== p.label) node.setAttribute('aria-label', p.label);
      if (!prev || prev.inner !== p.inner) patchHTML(node, p.inner);
      cache.set(v.id, p);
    }
  }
  // Expansion changes only this column's natural height.
  function toggle(id) {
    if (models(state).some(m => m.id === id && m.presence)) return;
    const list = toggleDetails([...expanded], id);
    expanded = new Set(list);
    if (typeof c.setUi === 'function') c.setUi({ machineDetails: list });
    paint(new Set([id]));
  }
  const taps = bindTapGuard(el, '[data-ev],.mc');
  const onClick = e => {
    const ev = e.target.closest('[data-ev]');
    if (ev && el.contains(ev)) {
      if (!taps.accept(e, ev)) return;
      if (typeof c.openInspector === 'function') c.openInspector({ type: 'event', id: Number(ev.dataset.ev), host: ev.dataset.host });
      return;
    }
    if (e.target.closest('.hd')) return;
    const m = e.target.closest('.mc');
    if (m && el.contains(m) && taps.accept(e, m)) toggle(m.dataset.m);
  };
  const onKey = e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('mc')) {
      e.preventDefault();
      toggle(e.target.dataset.m);
    }
  };
  el.addEventListener('click', onClick);
  el.addEventListener('keydown', onKey);

  const win = doc.defaultView;
  const ro = win && win.ResizeObserver ? new win.ResizeObserver(() => columns()) : null;
  if (ro) ro.observe(el);

  return {
    render(s, dirty) {
      const d = dirty instanceof Set ? dirty : new Set(['machines', 'hosts', 'ui', 'log', 'pulses']);
      const first = state === null;
      state = s;
      el.classList.toggle('rm', typeof c.reducedMotion === 'function' && !!c.reducedMotion());
      if (d.has('ui')) {
        const u = readUi();
        if (Array.isArray(u.machineDetails)) expanded = expandedSet(u);
      }
      const next = new Set(machinePulses(s, now(), 0).map(p => machineOf(s, p.host)));
      const changed = new Set([...next].filter(id => !pulsing.has(id)).concat([...pulsing].filter(id => !next.has(id))));
      pulsing = next;
      if (first || d.has('machines') || d.has('hosts') || d.has('log') || d.has('ui')) paint();
      else if (changed.size) paint(changed);
    },
    resize() { columns(); },
    destroy() {
      taps.destroy();
      if (ro) ro.disconnect();
      el.removeEventListener('click', onClick);
      el.removeEventListener('keydown', onKey);
      el.classList.remove('mcol', 'mgrid', 'mstack', 'rm');
      el.innerHTML = '';
    },
  };
}
