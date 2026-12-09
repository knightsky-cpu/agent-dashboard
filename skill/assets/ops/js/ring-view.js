// Ring view of the mission graph dock (contract §5), ported from the prototype's RING (G4 Signal Matrix).
// Every agent on a ring of machine arcs (ring-layout.js), transparent node buttons over a canvas, a centre readout and a
// side column. Observed hook links are chords; observed events pulse a joined node or its machine arc.
// Two canvases: static geometry/links and event pulse rings.
// The helpers above mount() are pure and unit tested; mount() (DOM, canvas) is covered by the headless checks.
import { bindTapGuard } from './tap.js';
import { esc as escape, hex } from './fmt.js';
import { allocRing, nodeAngles, fitRing, chordPts } from './ring-layout.js';
import { rate as rateOf, emptyText, counters } from './derive.js';
import { SUB_W } from './tiers.js';
import { INFERRED } from './provenance.js';
import { machineOf } from './views.js';

const TAU = Math.PI * 2;
const DPR_MAX = 1.5;
const pad2 = n => String(n).padStart(2, '0');
const list = v => (Array.isArray(v) ? v : []);
const str = v => (v === undefined || v === null ? '' : String(v));
const aid = (machine, name) => str(machine) + '|agent|' + str(name); // dock.js agentId for a record

export const TALKERS = 'Observed hand-off, subagent and message traces; no retained delegate or message links';

export const ringInput = model => model.machines.map(m => ({ id: m.id, ids: m.ids.slice() }));

// 1-based port numbers -> "ports 01–03, 05"
export function portRanges(ns) {
  const xs = list(ns).slice().sort((a, b) => a - b), rg = [];
  for (const k of xs) { const r = rg[rg.length - 1]; if (r && k === r[1] + 1) r[1] = k; else rg.push([k, k]); }
  return rg.length ? 'ports ' + rg.map(r => (r[0] === r[1] ? pad2(r[0]) : pad2(r[0]) + '–' + pad2(r[1]))).join(', ') : 'no ports';
}

export function arcsHTML(model, esc = escape) {
  return model.machines.map(m => {
    const as = m.ids.map(id => model.byId[id]).filter(Boolean);
    const bz = as.filter(a => a.status === 'busy').length, wt = as.filter(a => a.status === 'wait').length;
    const r = [m.os, portRanges(as.map(a => a.port + 1)), as.length + (as.length === 1 ? ' agent' : ' agents'), m.staleText].filter(Boolean).join(' · ');
    return '<div class="sgr' + (m.stale ? ' stale' : '') + '" data-c="' + hex(m.color) + '"><i></i><b>' + esc(m.name) + '</b><span class="blk">'
      + (as.length ? as.map(a => '<u title="' + esc(a.name + ': ' + a.statusLabel) + '"' + (a.inferred ? ' class="inf"' : '') + ' data-bg="' + hex(a.fill)
        + '"></u>').join('') : '<span class="na">no agents</span>')
      + '</span><span class="n"><b>' + bz + '</b> busy · <b>' + wt + '</b> wait</span><span class="r">' + esc(r) + '</span></div>';
  }).join('');
}

export function chipsHTML(agents, sel, esc = escape, empty = 'Nobody is busy.') {
  if (!agents.length) return '<p class="none">' + esc(empty) + '</p>';
  return agents.map(a => '<button type="button" class="chip' + (a.inferred ? ' dsh' : '') + (a.id === sel ? ' on' : '') + '" data-cc="' + hex(a.color)
    + '" data-go="' + esc(a.id) + '" aria-label="' + esc(a.name + ', ' + a.statusLabel + ' on ' + a.machineName + '. Opens the inspector.') + '">'
    + a.svg + esc(a.name) + '</button>').join('');
}

// Shared compact activity panel for Ring and Holo; both use the dock's graph model.
export function activitySections(agents, selected, esc = escape) {
  const busy = agents.filter(a => a.status === 'busy'), wait = agents.filter(a => a.status === 'wait');
  return {
    nb: busy.length + (busy.length === 1 ? ' agent' : ' agents'),
    nw: wait.length + (wait.length === 1 ? ' agent' : ' agents'),
    busy: chipsHTML(busy, selected, esc, 'Nobody is busy.'),
    wait: chipsHTML(wait, selected, esc, 'Nobody is waiting.'),
  };
}
export function activityHTML(agents, selected, esc = escape) {
  const s = activitySections(agents, selected, esc);
  return '<h4>Busy <span data-s="nb">' + s.nb + '</span></h4><div class="chips" data-s="busy">' + s.busy
    + '</div><h4>Waiting <span data-s="nw">' + s.nw + '</span></h4><div class="chips" data-s="wait">' + s.wait + '</div>';
}

// The centre readout: busy and waiting; the foot is the event rate, "No recent events" or the collector-off notice.
export function readoutHTML(c, rate, notice, esc = escape) {
  const ft = notice ? notice : rate === null || rate === undefined ? emptyText.events : (Number.isInteger(rate) ? rate : rate.toFixed(1)) + ' ev/min';
  return '<span class="k">Signal matrix</span><div class="rw"><b>' + pad2(c.busy) + '</b><span>busy</span><b class="w">' + pad2(c.waiting)
    + '</b><span>waiting</span></div><span class="ft">' + esc(ft) + '</span>';
}

export function tipHTML(a, esc = escape) {
  return '<b>' + esc(a.name) + '</b><span class="p">port ' + esc(a.pn) + ' · ' + esc(a.machineName) + '</span> · ' + esc(a.kindLabel) + '<br>' + esc(a.statusLabel)
    + (a.inferred ? '<br><span class="i">≈ inferred, not in records</span>' : '') + (a.stale ? '<br><span class="i">' + esc(a.staleText) + '</span>' : '');
}

export const nodeLabel = a => 'Port ' + a.pn + ', ' + a.name + ', ' + a.kindLabel + ' on ' + a.machineName + ', ' + a.statusLabel
  + (a.inferred ? ', inferred, not in records' : '') + (a.stale ? ', ' + a.staleText : '') + '. Enter opens the inspector.';

// The ring gets a square of min(width, height); the side column needs 14rem beside it, and the ring gives up at most a
// tenth of its square to make that room; otherwise the column stacks under the ring.
export function sideFit(bw, bh, rem) {
  const r14 = 14 * (rem > 0 ? rem : 16);
  let sq = Math.max(140, Math.floor(Math.min(bw || 0, bh || 0)));
  if (bw - sq < r14 && bw - Math.floor(sq * 0.9) >= r14) sq = Math.floor(bw - r14);
  return { sq, stack: !(bw - sq >= r14) };
}

export const isBig = (state, W, H, u) => (state === 'max' && W >= 560 * u && H >= 480 * u) || (W >= 700 * u && H >= 620 * u);

// Activity: observed pulses joined to an agent (exact pid join), remembered by pulse id, counted over the last minute.
export function remember(seen, state, model = null) {
  const s = state || {};
  let max = 0;
  for (const k of seen.keys()) max = Math.max(max, k);
  if (Number.isFinite(s.lastId) && s.lastId < max) seen.clear();
  for (const p of list(s.pulses)) {
    const id = model?.selection ? model.selection.eventNodes[p?.id] : p?.agent ? aid(machineOf(s, p.host), p.agent) : null;
    if (id && Number.isInteger(p.id) && !seen.has(p.id)) seen.set(p.id, { id, at: p.at });
  }
  if (model?.selection) for (const [key, p] of seen) if (!model.byId[p.id]) seen.delete(key);
  while (seen.size > 400) seen.delete(seen.keys().next().value);
  return seen;
}
export function levels(seen, now) {
  const n = {};
  for (const v of seen.values()) if (now - v.at < 60000 && now - v.at >= -60000) n[v.id] = Math.min(6, (n[v.id] || 0) + 1);
  return n;
}

const kRow = (svg, txt) => '<svg viewBox="0 0 34 14" aria-hidden="true">' + svg + '</svg><span>' + txt + '</span>';
export const KEY_RING = '<div class="sgk">'
  + kRow('<path d="M3 13A15 15 0 0 1 31 13" fill="none" stroke="#00e5ff" stroke-width="2.4"/>', 'machine arc: one per machine, labelled outside the ring; port numbers outside')
  + kRow('<circle cx="10" cy="7" r="4" fill="#00e5ff"/><path d="M20 3.5L23.5 7 20 10.5 16.5 7Z" fill="#ffd21f"/><rect x="26" y="3.6" width="6.8" height="6.8" fill="#5d678f"/>', 'node: shape = harness, fill = status; glow = busy in its machine colour')
  + kRow('<circle cx="17" cy="7" r="4.5" fill="#5d678f" stroke="#ff7a2f" stroke-width="1.3" stroke-dasharray="2 1.4"/>', '≈ inferred, not in records: dashed orange')
  + kRow([0, 1, 2, 3, 4, 5].map(k => '<rect x="' + (4 + k * 4.6) + '" y="5.5" width="3" height="3" fill="' + (k < 2 ? '#00e5ff' : '#ffffff26') + '"/>').join(''), 'tick bar: observed events joined to that agent, last minute')
  + kRow('<path d="M12 2H22L17 11Z" fill="#ffd21f"/>', 'amber notch: waiting')
  + kRow('<circle cx="17" cy="7" r="5.5" fill="none" stroke="#00e5ff" stroke-width="1.3"/><circle cx="17" cy="7" r="2.2" fill="#00e5ff"/>', 'ring or arc pulse: one observed event on that agent or machine')
  + kRow('<path d="M3 13A15 15 0 0 1 31 13" fill="none" stroke="#8d96bf" stroke-width="2" stroke-dasharray="2 3" opacity=".6"/>', 'dashed, dimmed arc: the host is stale; it never pulses')
  + kRow('<path d="M2 7H32" stroke="#3a4268" stroke-width="1" stroke-dasharray="1 3"/>', 'hand-off, subagent and message traces; retained history window only')
  + '</div>';

const lgBtn = (hide) => '<button type="button" class="lgb' + (hide ? '' : ' show') + '" data-lg="' + (hide ? 'hide' : 'show') + '" aria-keyshortcuts="L" title="'
  + (hide ? 'Hide' : 'Show') + ' the legends (L)"><span class="lgb-c"><span class="ic" aria-hidden="true">' + (hide ? '▾' : '▸') + '</span>' + (hide ? 'Hide' : 'Legend') + '</span></button>';

export function mount(el, ctx) {
  const doc = el.ownerDocument, win = doc.defaultView;
  const esc = ctx.esc || escape;
  el.innerHTML = '<div class="rg"><div class="rg-stage"><canvas class="rg-base" aria-hidden="true"></canvas><canvas class="rg-fx" aria-hidden="true"></canvas>'
    + '<div class="rg-core" aria-hidden="true"></div>'
    + '<div class="rg-nodes" role="group" aria-label="Agents on the signal ring. Arrow keys move between agents, Enter opens the inspector."></div>'
    + '<div class="rg-tip" hidden></div></div>'
    + '<aside class="rg-side" aria-label="Signal ring details: busy and waiting agents, key, machine arcs">'
    + '<section class="keyc">' + lgBtn(false) + '</section>'
    + '<section>' + activityHTML([], null, esc) + '</section>'
    + '<section class="key"><h4>Reading the ring ' + lgBtn(true) + '</h4>' + KEY_RING + '</section>'
    + '<section><h4>Machine arcs <span>clockwise from the top</span></h4><div data-s="arcs"></div></section>'
    + '<section><h4>Top talkers <span>events, last minute</span></h4><p class="none" data-link-note>' + esc(TALKERS) + '</p></section>'
    + '</aside></div>';
  const q = s => el.querySelector(s);
  const rg = q('.rg'), stage = q('.rg-stage'), cvB = q('.rg-base'), cvF = q('.rg-fx'), core = q('.rg-core'), nodesEl = q('.rg-nodes'), tip = q('.rg-tip'), side = q('.rg-side');
  const SS = {};
  side.querySelectorAll('[data-s]').forEach(x => { SS[x.dataset.s] = { el: x, html: null }; });
  const put = (k, html) => { // rewrite a section only when it changed, keeping keyboard focus on the same agent
    const s = SS[k];
    if (s.html === html) return;
    const fe = s.el.contains(doc.activeElement) ? doc.activeElement.dataset.go : null;
    s.html = html; s.el.innerHTML = html;
    if (fe) { const t = [...s.el.querySelectorAll('[data-go]')].find(x => x.dataset.go === fe); if (t) t.focus({ preventScroll: true }); }
  };

  let model = null, ring = null, ids = [], G = null, layoutSig = '', nodesSig = '', baseSig = '', fxDrawn = false, hov = null, sel = null, rove = null, dpr = 1, LV = {};
  const NB = new Map(), seen = new Map();
  const fonts = () => {
    const cs = win.getComputedStyle(el);
    return { mono: cs.getPropertyValue('--mono').trim() || 'ui-monospace, Menlo, monospace', disp: cs.getPropertyValue('--disp').trim() || 'system-ui, sans-serif' };
  };

  function nodes() {
    const sig = ids.join(',');
    if (sig === nodesSig) return;
    nodesSig = sig;
    const focus = nodesEl.contains(doc.activeElement) ? doc.activeElement.dataset.id : null;
    for (const [id, b] of NB) if (!ids.includes(id)) { b.remove(); NB.delete(id); }
    for (const id of ids) if (!NB.has(id)) {
      const b = doc.createElement('button');
      b.className = 'rg-n'; b.setAttribute('type', 'button'); b.setAttribute('data-id', id);
      b.setAttribute('aria-haspopup', 'dialog'); b.setAttribute('tabindex', '-1');
      nodesEl.append(b); NB.set(id, b);
    }
    if (!ids.includes(rove)) rove = ids[0] || null;
    setRove(rove);
    if (focus && NB.has(focus)) NB.get(focus).focus({ preventScroll: true });
    else if (focus) { nodesEl.setAttribute('tabindex', '-1'); nodesEl.focus({ preventScroll: true }); }
    if (hov && !NB.has(hov)) { hov = null; tip.hidden = true; }
    layoutSig = '';
  }
  const setRove = id => { rove = id; for (const [k, b] of NB) b.tabIndex = k === id ? 0 : -1; };

  function layout() {
    const bw = el.clientWidth, bh = el.clientHeight;
    const rem = parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16;
    const st = ctx.dockState(), tf = win.innerWidth < SUB_W ? 11 / 8 : 1;
    const sig = [bw, bh, rem, st, tf, nodesSig].join('|');
    if (sig === layoutSig) return false;
    layoutSig = sig;
    const f = sideFit(bw, bh, rem);
    rg.classList.toggle('stack', f.stack);
    el.classList.toggle('scroll', f.stack);
    rg.style.setProperty('--sq', f.sq + 'px');
    rg.style.height = f.stack ? '' : bh + 'px';
    const W = f.sq, H = f.sq;
    dpr = Math.min(DPR_MAX, ctx.dpr ? ctx.dpr() : win.devicePixelRatio || 1);
    for (const cv of [cvB, cvF]) { const w = Math.round(W * dpr), h = Math.round(H * dpr); if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; } }
    if (W < 80 || !bw || !bh) { G = null; return true; }
    const u0 = rem / 16, big = isBig(st, W, H, u0);
    const u = big ? u0 * Math.max(1, Math.min(1.45, Math.min(W, H) / (820 * u0))) : u0;
    const F = fonts();
    const fNm = '400 ' + (9 * u * Math.min(tf, 11 / 9)) + 'px ' + F.mono;
    const nameTxt = a => (a.inferred ? '≈ ' : '') + a.pn + '  ' + (a.name.length > 21 ? a.name.slice(0, 20) + '…' : a.name);
    const c = cvB.getContext('2d');
    if (c) c.font = fNm;
    const names = big ? ids.map(id => nameTxt(model.byId[id])) : [];
    G = fitRing(W, H, { u, tf, big, names, measure: t => (c ? c.measureText(t).width : t.length * 6 * u) });
    G.fName = '700 ' + (10.5 * u * (tf > 1 ? 1.15 : 1)) + 'px ' + F.disp;
    G.fSub = '400 ' + (8 * u * tf) + 'px ' + F.mono;
    G.fPort = '500 ' + (8 * u * tf) + 'px ' + F.mono;
    G.fNm = fNm; G.nameTxt = nameTxt;
    core.style.fontSize = Math.max(8.5, Math.min(17 * u, G.Rc * 0.088)).toFixed(1) + 'px';
    G.hub = Math.min(G.Rc * 0.7, Math.max(core.offsetWidth, core.offsetHeight) / 2 + 8 * u);
    const hs = Math.max(22, 2 * G.ns + 10 * u);
    for (const id of ids) {
      const b = NB.get(id), a = ring.ang[id];
      if (!b || a === undefined) continue;
      const x = G.cx + Math.cos(a) * G.R, y = G.cy + Math.sin(a) * G.R;
      b.style.width = b.style.height = hs + 'px'; b.style.left = (x - hs / 2).toFixed(1) + 'px'; b.style.top = (y - hs / 2).toFixed(1) + 'px';
    }
    tip.hidden = true;
    baseSig = '';
    return true;
  }

  /* ---- base layer: drawn once per change of data, hover, selection or size ---- */
  function shapePath(c, h, x, y, s) {
    c.beginPath();
    if (h === 'codex') { for (let k = 0; k < 6; k++) { const t = (Math.PI / 3) * k + Math.PI / 6, px = x + s * 1.13 * Math.cos(t), py = y + s * 1.13 * Math.sin(t); if (k) c.lineTo(px, py); else c.moveTo(px, py); } c.closePath(); }
    else if (h === 'agy') { const r = s * 1.22; c.moveTo(x, y - r); c.lineTo(x + r, y); c.lineTo(x, y + r); c.lineTo(x - r, y); c.closePath(); }
    else if (h === 'person') { const r = s * 0.9; c.rect(x - r, y - r, 2 * r, 2 * r); }
    else c.arc(x, y, s, 0, TAU);
  }
  // text along an arc; the lower half reads counter-clockwise so every label stays upright
  function arcText(c, txt, r, mid, sp) {
    const ch = [...txt], ws = ch.map(x => c.measureText(x).width), tot = ws.reduce((a, b) => a + b, 0) + sp * (ch.length - 1), flip = Math.sin(mid) > 0.1;
    let off = -tot / 2;
    ch.forEach((x, i) => {
      const s = off + ws[i] / 2, th = flip ? mid - s / r : mid + s / r;
      c.save(); c.translate(G.cx + Math.cos(th) * r, G.cy + Math.sin(th) * r); c.rotate(flip ? th - Math.PI / 2 : th + Math.PI / 2); c.fillText(x, 0, 0); c.restore();
      off += ws[i] + sp;
    });
  }
  function drawBase() {
    const c = cvB.getContext('2d');
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, cvB.width, cvB.height);
    const g = G;
    if (!g) return;
    const u = g.u, { cx, cy, R, Rc, Rb, ns } = g, foc = hov || sel, fm = foc && model.byId[foc] ? model.byId[foc].machine : null;
    const P = (r, a) => [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
    const dimN = id => !!foc && id !== foc && model.byId[id].machine !== fm;
    const alpha = id => ctx.reducedMotion?.() ? 1 : model.byId[id].opacity ?? 1;
    c.lineCap = 'round'; c.lineJoin = 'round';
    // scale ring: hairline with 5 degree ticks and 30 degree majors, a bezel outside the arcs, a dashed mid ring
    c.strokeStyle = '#8d96bf'; c.lineWidth = 1; c.globalAlpha = 0.18;
    c.beginPath(); c.arc(cx, cy, Rc + 2 * u, 0, TAU); c.stroke();
    c.beginPath();
    for (let k = 0; k < 72; k++) { const a = (k * TAU) / 72, l = k % 6 === 0 ? 5 * u : 2 * u, p0 = P(Rc + 2 * u, a), p1 = P(Rc + 2 * u - l, a); c.moveTo(p0[0], p0[1]); c.lineTo(p1[0], p1[1]); }
    c.stroke();
    c.globalAlpha = 0.08; c.beginPath(); c.arc(cx, cy, Rb + 3.6 * u, 0, TAU); c.stroke();
    c.setLineDash([2 * u, 5 * u]); c.beginPath(); c.arc(cx, cy, (Rc + g.hub) / 2, 0, TAU); c.stroke(); c.setLineDash([]);
    c.globalAlpha = 1;
    // machine arcs with labels outside; a stale host's arc is dashed and dimmed
    for (const sg of ring.list) {
      const m = model.machines.find(x => x.id === sg.id);
      if (!m) continue;
      const col = m.color, empty = !sg.ids.length, a0 = sg.a0 + ring.unit * 0.1, a1 = sg.a1 - ring.unit * 0.1, sd = !!fm && m.id !== fm;
      const as = sg.ids.map(id => model.byId[id]);
      c.lineCap = 'butt'; c.strokeStyle = col; c.lineWidth = 2.4 * u; c.globalAlpha = (empty || m.stale ? 0.4 : 0.88) * (sd ? 0.35 : 1);
      c.setLineDash(empty || m.stale ? [2 * u, 3 * u] : []);
      if (!empty && !m.stale) { c.shadowColor = col; c.shadowBlur = 8 * u; }
      c.beginPath(); c.arc(cx, cy, Rb, a0, a1); c.stroke(); c.shadowBlur = 0; c.setLineDash([]);
      c.lineWidth = 1; c.beginPath(); [a0, a1].forEach(a => { const p0 = P(Rb - 4 * u, a), p1 = P(Rb + 4 * u, a); c.moveTo(p0[0], p0[1]); c.lineTo(p1[0], p1[1]); }); c.stroke();
      c.lineCap = 'round';
      if (m.breaks) { // a break in the feed: a white double tick across the arc's start, never filled in
        const a = sg.a0 + ring.unit * 0.25, w = 0.012;
        c.strokeStyle = '#e8ecff'; c.globalAlpha = sd ? 0.35 : 0.9; c.lineWidth = 1.1 * u; c.beginPath();
        for (const d of [-w, w]) { const p0 = P(Rb - 4 * u, a + d), p1 = P(Rb + 4 * u, a + d); c.moveTo(p0[0], p0[1]); c.lineTo(p1[0], p1[1]); }
        c.stroke();
      }
      const busy = as.filter(a => a.status === 'busy').length, wt = as.filter(a => a.status === 'wait').length;
      c.globalAlpha = (sd ? 0.45 : 1) * (m.stale ? 0.7 : 1); c.textAlign = 'center'; c.textBaseline = 'middle';
      // in the large view the radial names start at Rn: the second label line is dropped when it would run into them
      const sub2 = !g.big || g.lab2 + 6 * u * g.tf <= g.Rn;
      c.font = g.fName; c.fillStyle = col; c.shadowColor = col; c.shadowBlur = m.stale ? 0 : 6 * u;
      arcText(c, m.name.toUpperCase() + (m.stale && !sub2 ? ' · STALE' : ''), g.lab1, sg.mid, 1.6 * u); c.shadowBlur = 0;
      c.font = g.fSub; c.fillStyle = m.stale ? '#ffae7a' : '#8d96bf';
      if (sub2) arcText(c, m.stale ? m.staleText : empty ? 'no agents' : as.length + ' · ' + busy + ' busy' + (wt ? ' · ' + wt + ' wait' : ''), g.lab2, sg.mid, 0.3 * u);
      c.globalAlpha = 1;
    }
    // Observed directed links use bowed chords in the Ring's own geometry.
    for (const edge of model.edges || []) {
      if (ring.ang[edge.from] === undefined || ring.ang[edge.to] === undefined) continue;
      const points = chordPts(ring.ang[edge.from], ring.ang[edge.to], { cx, cy, Rc: R });
      const stale = model.byId[edge.from].stale || model.byId[edge.to].stale;
      c.strokeStyle = edge.type === 'delegate' ? '#00e5ff' : '#ffb454';
      c.lineWidth = (edge.type === 'delegate' ? 2.2 : 1.2) * u; c.globalAlpha = stale ? .2 : .6;
      c.beginPath(); points.forEach(([x, y], i) => { if (i) c.lineTo(x, y); else c.moveTo(x, y); }); c.stroke();
      // A small arrow at the recipient records the direction, not a queue.
      const [end, prior] = [points.at(-1), points.at(-2)], direction = Math.atan2(end[1] - prior[1], end[0] - prior[0]);
      c.beginPath();
      for (const offset of [-.5, .5]) { c.moveTo(end[0] - 7 * u * Math.cos(direction + offset), end[1] - 7 * u * Math.sin(direction + offset)); c.lineTo(...end); }
      c.stroke();
    }
    c.globalAlpha = 1;
    // centre hub: the readout sits on it
    c.globalAlpha = 0.93; c.fillStyle = '#060817'; c.beginPath(); c.arc(cx, cy, g.hub, 0, TAU); c.fill();
    c.globalAlpha = 0.4; c.strokeStyle = '#6d7bd0'; c.lineWidth = 1; c.stroke();
    c.globalAlpha = 0.7; c.beginPath(); for (let k = 0; k < 4; k++) { const a = (k * Math.PI) / 2, p0 = P(g.hub, a), p1 = P(g.hub + 4 * u, a); c.moveTo(p0[0], p0[1]); c.lineTo(p1[0], p1[1]); } c.stroke();
    c.globalAlpha = 1;
    // inner ring of activity tick bars: observed events joined to that agent in the last minute
    const cells = g.tlen >= 17 * u ? 6 : 4, cl = g.tlen / cells;
    c.lineCap = 'butt'; c.lineWidth = 2.6 * u;
    for (const id of ids) {
      const ag = model.byId[id], a = ring.ang[id], lit = Math.round(((LV[id] || 0) / 6) * cells), d = dimN(id);
      c.beginPath();
      for (let k = 0; k < cells; k++) { const r0 = g.ti0 - k * cl, p0 = P(r0, a), p1 = P(r0 - cl * 0.64, a); c.moveTo(p0[0], p0[1]); c.lineTo(p1[0], p1[1]); }
      c.strokeStyle = ag.inferred ? INFERRED : '#ffffff'; c.globalAlpha = alpha(id) * (ag.inferred ? 0.25 : 0.09) * (d ? 0.5 : 1); c.stroke();
      if (lit) {
        c.beginPath();
        for (let k = 0; k < lit; k++) { const r0 = g.ti0 - k * cl, p0 = P(r0, a), p1 = P(r0 - cl * 0.64, a); c.moveTo(p0[0], p0[1]); c.lineTo(p1[0], p1[1]); }
        c.strokeStyle = ag.color; c.globalAlpha = alpha(id) * (d ? 0.28 : 0.9); c.stroke();
      }
    }
    c.lineCap = 'round'; c.globalAlpha = 1;
    // amber notches: waiting
    for (const id of ids) {
      if (model.byId[id].status !== 'wait') continue;
      const a = ring.ang[id], w = ring.unit * 0.3, p0 = P(Rb + 5.5 * u, a - w), p1 = P(Rb + 5.5 * u, a + w), p2 = P(Rb - 3 * u, a);
      c.globalAlpha = alpha(id) * (dimN(id) ? 0.4 : 1); c.fillStyle = '#ffd21f'; c.strokeStyle = '#05060c'; c.lineWidth = 0.8 * u;
      c.beginPath(); c.moveTo(p0[0], p0[1]); c.lineTo(p1[0], p1[1]); c.lineTo(p2[0], p2[1]); c.closePath(); c.fill(); c.stroke();
    }
    c.globalAlpha = 1;
    // nodes: shape = harness, fill = status, glow = busy in the machine colour; inferred dashed orange
    for (const id of ids) {
      const ag = model.byId[id], a = ring.ang[id], [x, y] = P(R, a), s = ag.status, d = dimN(id);
      c.globalAlpha = alpha(id) * (d ? 0.3 : 1) * (ag.stale ? 0.6 : 1);
      if (!ag.stale) {
        if (s === 'busy') { c.shadowColor = ag.color; c.shadowBlur = 12 * u; } else if (s === 'review') { c.shadowColor = '#ffd21f'; c.shadowBlur = 8 * u; } else if (s === 'wait') { c.shadowColor = '#ff7a2f'; c.shadowBlur = 7 * u; }
      }
      shapePath(c, ag.harness, x, y, ns); c.fillStyle = hex(ag.fill); c.fill(); c.shadowBlur = 0;
      c.lineWidth = (ag.inferred ? 1.4 : 1) * u; c.strokeStyle = ag.inferred ? INFERRED : '#05060c'; c.setLineDash(ag.inferred ? [2 * u, 1.6 * u] : []); c.stroke(); c.setLineDash([]);
      if (s === 'busy' && !ag.stale) { c.globalAlpha = alpha(id) * (d ? 0.2 : 0.55); c.strokeStyle = ag.color; c.lineWidth = 0.8 * u; c.beginPath(); c.arc(x, y, ns + 3.2 * u, 0, TAU); c.stroke(); }
    }
    c.globalAlpha = 1;
    // port numbers (compact) or radial names (large and maximised)
    for (const id of ids) {
      const ag = model.byId[id], a = ring.ang[id], d = dimN(id);
      c.globalAlpha = alpha(id) * (d ? 0.35 : 1);
      c.fillStyle = ag.inferred ? '#ff9a5c' : id === foc ? ag.color : foc && !d ? '#e8ecff' : g.big ? '#aab2d8' : '#7a83ad';
      if (!g.big) { c.font = g.fPort; c.textAlign = 'center'; c.textBaseline = 'middle'; const [x, y] = P(g.Rp, a); c.fillText((ag.inferred ? '≈' : '') + ag.pn, x, y); }
      else {
        const flip = Math.cos(a) < 0; c.save(); c.translate(cx, cy); c.rotate(flip ? a + Math.PI : a);
        c.font = g.fNm; c.textBaseline = 'middle'; c.textAlign = flip ? 'right' : 'left'; c.fillText(g.nameTxt(ag), flip ? -g.Rn : g.Rn, 0); c.restore();
      }
    }
    c.globalAlpha = 1;
    // selection reticle and hover ring
    if (sel && ring.ang[sel] !== undefined && model.byId[sel]) {
      const ag = model.byId[sel], [x, y] = P(R, ring.ang[sel]), mc = ag.inferred ? INFERRED : ag.color, r = ns + 6 * u;
      c.strokeStyle = mc; c.lineWidth = 1.3 * u; c.shadowColor = mc; c.shadowBlur = 8 * u; c.beginPath(); c.arc(x, y, r, 0, TAU); c.stroke(); c.shadowBlur = 0;
      c.beginPath(); for (let k = 0; k < 4; k++) { const t = (k * Math.PI) / 2 + Math.PI / 4; c.moveTo(x + Math.cos(t) * (r + 2 * u), y + Math.sin(t) * (r + 2 * u)); c.lineTo(x + Math.cos(t) * (r + 6 * u), y + Math.sin(t) * (r + 6 * u)); } c.stroke();
    }
    if (hov && hov !== sel && ring.ang[hov] !== undefined) {
      const [x, y] = P(R, ring.ang[hov]); c.strokeStyle = '#dfe4ff'; c.globalAlpha = 0.85; c.lineWidth = 1 * u; c.setLineDash([2.5 * u, 2 * u]);
      c.beginPath(); c.arc(x, y, ns + 5 * u, 0, TAU); c.stroke(); c.setLineDash([]); c.globalAlpha = 1;
    }
  }

  /* ---- fx: node pulse rings and arc pulses (observed events only); still under reduced motion ---- */
  function drawFx(fx) {
    const c = cvF.getContext('2d');
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, cvF.width, cvF.height);
    fxDrawn = false;
    const g = G;
    if (!g || !fx.length) return;
    const u = g.u, P = (r, a) => [g.cx + Math.cos(a) * r, g.cy + Math.sin(a) * r];
    c.lineCap = 'round';
    for (const o of fx) {
      const e = o.k, col = hex(o.color);
      if (o.kind === 'trace') {
        const endpoint = (node, machine) => {
          if (node && ring.ang[node] !== undefined) return P(g.R, ring.ang[node]);
          const sg = ring.list.find(m => m.id === machine);
          return sg ? P(g.Rb, (sg.a0 + sg.a1) / 2) : null;
        };
        const a = endpoint(o.fromNode, o.fromMachine), b = endpoint(o.node, o.machine);
        if (!a || !b) continue;
        const point = k => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
        const start = point(o.still ? 0 : Math.max(0, e - .25)), end = point(e);
        c.strokeStyle = c.fillStyle = '#ffb454'; c.globalAlpha = o.still ? .8 : 1 - e; c.lineWidth = 1.7 * u;
        c.beginPath(); c.moveTo(...start); c.lineTo(...end); c.stroke();
        c.beginPath(); c.arc(...end, 2.5 * u, 0, TAU); c.fill();
      } else if (o.kind === 'agent') {
        const a = ring.ang[o.id];
        if (a === undefined) continue;
        const [x, y] = P(g.R, a);
        c.strokeStyle = col; c.globalAlpha = o.still ? 0.9 : 1 - e; c.lineWidth = 1.4 * u;
        c.beginPath(); c.arc(x, y, g.ns + (o.still ? 5 * u : 2 * u + 10 * u * e), 0, TAU); c.stroke();
      } else {
        const sg = ring.list.find(x => x.id === o.id);
        if (!sg || !sg.ids.length) continue;
        const a0 = sg.a0 + ring.unit * 0.1, a1 = sg.a1 - ring.unit * 0.1, k = o.still ? 0 : Math.pow(e, 0.7);
        c.lineCap = 'butt'; c.strokeStyle = col; c.shadowColor = col; c.shadowBlur = 10 * u;
        c.globalAlpha = o.still ? 0.85 : 0.95 * Math.pow(1 - e, 1.3); c.lineWidth = (o.still ? 4.5 : 2.4 + 4 * (1 - e)) * u;
        c.beginPath(); c.arc(g.cx, g.cy, g.Rb + 7 * u * k, a0, a1); c.stroke(); c.shadowBlur = 0;
        if (!o.still) { c.globalAlpha = 0.5 * (1 - e); c.lineWidth = 1 * u; c.beginPath(); c.arc(g.cx, g.cy, g.Rb + 4 * u + 14 * u * k, a0, a1); c.stroke(); }
        c.lineCap = 'round';
      }
      fxDrawn = true;
    }
    c.globalAlpha = 1;
  }

  function showTip(id) {
    const a = model && model.byId[id];
    if (!G || !a || ring.ang[id] === undefined) { tip.hidden = true; return; }
    tip.style.setProperty('--c', a.inferred ? INFERRED : hex(a.color));
    tip.innerHTML = tipHTML(a, esc);
    tip.hidden = false;
    const x = G.cx + Math.cos(ring.ang[id]) * G.R, y = G.cy + Math.sin(ring.ang[id]) * G.R, tw = tip.offsetWidth, th = tip.offsetHeight;
    const lx = x > G.cx ? x - tw - 16 : x + 16, ly = Math.max(4, Math.min(G.H - th - 4, y - th / 2));
    tip.style.left = Math.max(4, Math.min(G.W - tw - 4, lx)) + 'px'; tip.style.top = ly + 'px';
  }

  function renderSide(st) {
    for (const [key, html] of Object.entries(activitySections(model.agents, sel, esc))) put(key, html);
    put('arcs', arcsHTML(model, esc));
  }

  function render(state, dirty) {
    if (!ctx.active() || doc.hidden) return;
    const has = k => !dirty || dirty.has(k);
    model = ctx.graph();
    ring = allocRing(ringInput(model));
    ids = nodeAngles(ring).map(x => x.id);
    nodes();
    const laid = layout();
    const s = ctx.selId();
    sel = s;
    if (has('pulses') || has('log')) remember(seen, state, model);
    LV = levels(seen, ctx.now ? ctx.now() : Date.now());
    const counts = model.selection ? { busy: model.agents.filter(a => a.status === 'busy').length, wait: model.agents.filter(a => a.status === 'wait').length } : counters(state);
    const c = { busy: counts.busy, waiting: counts.wait };
    const notice = state && state.collector === false ? str(state.notice) || emptyText.collectorOff : null;
    const ro = readoutHTML(c, rateOf(state && state.log, ctx.now ? ctx.now() : Date.now()), notice, esc);
    if (core.innerHTML !== ro) { core.innerHTML = ro; if (G) G.hub = Math.min(G.Rc * 0.7, Math.max(core.offsetWidth, core.offsetHeight) / 2 + 8 * G.u); }
    const links = !!model.edges?.length;
    const key = q('.sgk');
    const keyHTML = (links ? KEY_RING.replace('hand-off, subagent and message traces; retained history window only', 'observed delegate (cyan) and message (amber) chords; hand-off traces; retained history window only') : KEY_RING).replace(/^<div class="sgk">|<\/div>$/g, '');
    if (key && key.innerHTML !== keyHTML) key.innerHTML = keyHTML;
    q('[data-link-note]').textContent = (links ? 'Observed hand-offs only; no message content. Links leave with their start event in the retained history window.' : TALKERS)
      + ' Older state is outside the history window.';
    const bs = [JSON.stringify(model.edges), layoutSig, model.agents.map(a => a.id + a.status + a.fill + a.stale + a.opacity).join(','), model.machines.map(m => m.id + m.color + m.stale + m.staleText + m.breaks + m.name).join(','),
      JSON.stringify(LV), hov, sel, G && G.hub].join('|');
    if (bs !== baseSig) {
      baseSig = bs; drawBase();
      for (const id of ids) { const b = NB.get(id), a = model.byId[id]; if (b && a) b.setAttribute('aria-label', nodeLabel(a)); }
    }
    if (model.selection || laid || has('agents') || has('machines') || has('hosts') || has('ui')) renderSide(state);
    if (model.selection) for (const b of [...NB.values(), ...side.querySelectorAll('[data-go]')]) {
      const a = model.byId[b.dataset.id || b.dataset.go];
      if (a) b.style.opacity = String(ctx.reducedMotion?.() ? 1 : a.opacity);
    }
    const fx = ctx.fx();
    if (laid || fx.length || fxDrawn) drawFx(fx);
  }

  const setHov = (id, fromGraph) => {
    if (hov === id) return;
    hov = id;
    if (id && fromGraph) showTip(id); else tip.hidden = true;
    if (model && ctx.invalidate) ctx.invalidate('ui');
  };
  const nodeOf = e => { const b = e.target.closest && e.target.closest('.rg-n'); return b && nodesEl.contains(b) ? b : null; };
  const taps = bindTapGuard(el, '.rg-n,[data-go]');
  const onClick = e => { const b = nodeOf(e); if (b && taps.accept(e, b)) ctx.pick(b.dataset.id, e.detail === 0); };
  const onOver = e => { const b = nodeOf(e); if (b) setHov(b.dataset.id, true); };
  const onOut = e => { const b = nodeOf(e); if (b && !(e.relatedTarget && b.contains(e.relatedTarget)) && doc.activeElement !== b) setHov(null); };
  const onFocus = e => { const b = nodeOf(e); if (b) { setRove(b.dataset.id); setHov(b.dataset.id, true); } };
  const onBlur = () => setHov(null);
  const onKey = e => {
    const b = nodeOf(e);
    if (!b || !ids.length) return;
    const i = ids.indexOf(b.dataset.id);
    let j = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % ids.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + ids.length) % ids.length;
    else if (e.key === 'Home') j = 0; else if (e.key === 'End') j = ids.length - 1;
    if (j !== null) { e.preventDefault(); setRove(ids[j]); NB.get(ids[j]).focus(); }
  };
  const onSide = e => {
    const lg = e.target.closest('[data-lg]');
    if (lg && ctx.setUi) { ctx.setUi({ legend: lg.dataset.lg === 'show' }); return; }
    const b = e.target.closest('[data-go]');
    if (b && taps.accept(e, b)) ctx.pick(b.dataset.go, e.detail === 0);
  };
  const onSideOver = e => { const b = e.target.closest('[data-go]'); setHov(b ? b.dataset.go : null, false); };
  const onSideLeave = () => setHov(null);
  nodesEl.addEventListener('click', onClick);
  nodesEl.addEventListener('pointerover', onOver);
  nodesEl.addEventListener('pointerout', onOut);
  nodesEl.addEventListener('focusin', onFocus);
  nodesEl.addEventListener('focusout', onBlur);
  nodesEl.addEventListener('keydown', onKey);
  side.addEventListener('click', onSide);
  side.addEventListener('pointerover', onSideOver);
  side.addEventListener('pointerleave', onSideLeave);

  return {
    render,
    resize() { layoutSig = ''; },
    destroy() {
      taps.destroy();
      nodesEl.removeEventListener('click', onClick);
      nodesEl.removeEventListener('pointerover', onOver);
      nodesEl.removeEventListener('pointerout', onOut);
      nodesEl.removeEventListener('focusin', onFocus);
      nodesEl.removeEventListener('focusout', onBlur);
      nodesEl.removeEventListener('keydown', onKey);
      side.removeEventListener('click', onSide);
      side.removeEventListener('pointerover', onSideOver);
      side.removeEventListener('pointerleave', onSideLeave);
      el.innerHTML = '';
    },
  };
}
