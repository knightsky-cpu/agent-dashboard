// Tree layout for the mission graph (contract §4), ported from the Option D prototype's TREE.
// Columns are tiers, rows ("bands") are machines. Pure: no DOM, no canvas.
// P1 has no edges and no parents: tiers come from `kind` alone and every edge-driven part is simply empty.

import { edgeStyle, norm } from './provenance.js';

// anything not observed/reported/declared, including a missing provenance, is inferred (contract §4)
const isInf = e => norm(e.provenance) === 'inferred';
// id-keyed lookups: no inherited members ('constructor', '__proto__', ...)
const dict = () => Object.create(null);

// T0 owner | T1 command | T2 coordination | T3 builders and lanes | T4 first pass | T5 verdict | T6 merge.
// coord is T2 unless it is the top coordinator (T1); any other kind, including unknown ones, is T3.
const KIND_TIER = { plan: 2, coord: 2, merge: 6, agy: 4, verify: 5, human: 0 };

const KO = { build: 0, codex: 1 }; // builders first, then Codex lanes, then the rest
const ko = a => (Object.hasOwn(KO, a.kind) ? KO[a.kind] : 2);
const list = v => (Array.isArray(v) ? v : []);

// T1 is the coordinator without a parent (else the first coordinator); a person is never T1. Unlike the prototype, no coordinator ⇒ no T1:
// a builder is never promoted into the command column.
function topOf(agents) {
  const cs = agents.filter(a => a.kind === 'coord' && a.harness !== 'person');
  return cs.find(a => !a.parent) || cs[0] || null;
}

function tierOf(a, top) {
  if (a.harness === 'person') return 0;
  if (a === top) return 1;
  return Object.hasOwn(KIND_TIER, a.kind) ? KIND_TIER[a.kind] : 3;
}

// model = {machines:[{id,color}], agents:[{id,name,kind,machine,provenance,parent?}], edges:[]}. Returns
// {top, tier:{id:n}, bands:[{m,t3,t4,t5,n,tops,bots}], t2, t2band:{id:row index|null}, t6, t0}; model order is kept.
export function buildBands(model) {
  const agents = list(model && model.agents).filter(a => a && a.id != null);
  const top = topOf(agents), tier = dict();
  for (const a of agents) tier[a.id] = tierOf(a, top);
  const bands = list(model && model.machines).filter(m => m && m.id != null).map(m => {
    const here = agents.filter(a => a.machine === m.id && tier[a.id] >= 3 && tier[a.id] <= 5);
    const at = t => here.filter(a => tier[a.id] === t);
    const t3 = at(3).map((a, i) => [a, i]).sort((x, y) => ko(x[0]) - ko(y[0]) || x[1] - y[1]).map(x => x[0]);
    return { m, t3, t4: at(4), t5: at(5), n: here.length };
  });
  const bandOf = dict();
  bands.forEach((b, i) => [...b.t3, ...b.t4, ...b.t5].forEach(a => { bandOf[a.id] = i; }));
  const t2 = agents.filter(a => tier[a.id] === 2), t2band = dict(), used = new Set();
  const take = (a, i) => { t2band[a.id] = i; if (i != null) used.add(i); };
  t2.forEach(a => { // with parents (P2): level with the row holding most of its children
    const cnt = dict();
    agents.forEach(k => { const i = bandOf[k.id]; if (k.parent === a.id && i != null) cnt[i] = (cnt[i] || 0) + 1; });
    const best = Object.keys(cnt).map(Number).sort((x, y) => cnt[y] - cnt[x] || x - y).find(i => !used.has(i));
    if (best != null) take(a, best);
  });
  t2.forEach(a => { // without parents (P1): its own machine's row, else the first free row with agents, else the first row
    if (Object.hasOwn(t2band, a.id)) return;
    const own = bands.findIndex(b => b.m.id === a.machine);
    let i = own >= 0 && bands[own].n && !used.has(own) ? own : bands.findIndex((b, k) => b.n && !used.has(k));
    if (i < 0) i = bands.length ? 0 : null;
    take(a, i);
  });
  // per row: one channel above the chips per delegating parent outside the row (an inferred route gets its own,
  // prefixed ≈), and one channel below the chips per review-target tier
  const edges = list(model && model.edges);
  bands.forEach(b => {
    const ids = new Set([...b.t3, ...b.t4, ...b.t5].map(a => a.id)), tops = [], bots = [];
    edges.forEach(e => {
      if (!e || !ids.has(e.to)) return;
      if (isInf(e)) { if (!tops.includes('≈' + e.from)) tops.push('≈' + e.from); return; }
      if (e.type === 'delegate' && !ids.has(e.from) && !tops.includes(e.from)) tops.push(e.from);
      if (e.type === 'review' && ids.has(e.from) && tier[e.from] === 3 && !bots.includes(tier[e.to])) bots.push(tier[e.to]);
    });
    const t = k => (Object.hasOwn(tier, k) ? tier[k] : 9);
    tops.sort((x, y) => (x[0] === '≈') - (y[0] === '≈') || t(x) - t(y));
    bots.sort((x, y) => x - y);
    b.tops = tops; b.bots = bots;
  });
  const at = t => agents.filter(a => tier[a.id] === t);
  return { top, tier, bands, t2, t2band, t6: at(6), t0: at(0) };
}

// W, H: the drawing area in CSS px; u: root font / 16. opts: {big: the maximised dock, touch: the larger-type tier}.
// Returns null when there is nothing to draw on. Chip boxes are in g.N; g.contentW can exceed W on very narrow screens.
export function layoutTree(model, W, H, u, opts) {
  if (!(W > 0 && H > 0 && Number.isFinite(W) && Number.isFinite(H))) return null;
  u = u > 0 && Number.isFinite(u) ? u : 1;
  const o = opts || {}, big = !!o.big, touch = !!o.touch;
  const B = buildBands(model), bands = B.bands, tight = H < 200 * u, P = (tight ? 5 : 8) * u;
  // vertical: column tags, the top rail (coordinator to merger), the jumper rail, then one row per machine
  // (a short area drops the tags and tightens the gaps so chips stay legible)
  const labH = H >= 196 * u ? 12 * u : 0;
  const railT = P + labH + 3 * u, railJ = railT + 4 * u, Y0 = railJ + (tight ? 3.5 : 5) * u, Y1 = H - P;
  const wOf = b => (b.n ? 1 : tight ? 0.2 : 0.3), gapY = (tight ? 2 : 4) * u;
  const TC = b => (Math.max(1, b.tops.length) * 4 + 1.5) * u, BC = b => (b.bots.length * 3.5 + 2.5) * u;
  const weight = bands.reduce((s, b) => s + wOf(b), 0);
  const unit = weight ? Math.max(12 * u, (Y1 - Y0 - gapY * (bands.length - 1)) / weight) : 0;
  const live = bands.filter(b => b.n);
  const ch = Math.max(14 * u, Math.min((big ? 48 : 36) * u, ...live.map(b => unit - TC(b) - BC(b) - 2 * u)));
  // horizontal: T1 command | T2 coordination | machine label | T3 builders and lanes | T4 first pass | T5 verdict | T6 merge | T0 owner
  const most = k => Math.max(1, ...bands.map(b => b[k].length));
  const nb3 = most('t3'), n4 = most('t4'), n5 = most('t5');
  const nCols = 4 + nb3 + n4 + n5, LW = (big ? 58 : touch ? 56 : 48) * u;
  const gx = Math.max(6 * u, Math.min(16 * u, W * 0.011));
  const gp = { g1: 20 * u, gs: 20 * u + LW, gx, gr: gx + 6 * u, gm: 24 * u, ga: 22 * u };
  const sumG = () => gp.g1 + gp.gs + (nb3 - 1) * gp.gx + gp.gr + (n4 - 1) * gp.gx + gp.gx + (n5 - 1) * gp.gx + gp.gm + gp.ga;
  // Only the focused max view opts into panning instead of compressing its boxes.
  const maxCw = (big ? 200 : 160) * u, minCw = (o.pan ? 100 : 24) * u;
  let cw = (W - 2 * P - sumG()) / nCols;
  if (cw > maxCw) { // capped chips: the gaps (not the label column) take the slack
    const k = 1 + (cw - maxCw) * nCols / sumG();
    for (const q of Object.keys(gp)) if (q !== 'gs') gp[q] *= k;
    cw = Math.min((W - 2 * P - sumG()) / nCols, maxCw);
  }
  cw = Math.max(cw, minCw);
  const x1 = P, x2 = x1 + cw + gp.g1, x3 = x2 + cw + gp.gs, x3r = x3 + nb3 * cw + (nb3 - 1) * gp.gx, x4 = x3r + gp.gr,
    x4r = x4 + n4 * cw + (n4 - 1) * gp.gx, x5 = x4r + gp.gx, x5r = x5 + n5 * cw + (n5 - 1) * gp.gx, x6 = x5r + gp.gm, x0 = x6 + cw + gp.ga;
  const X1 = x1 + cw + gp.g1 / 2, XS = x2 + cw + 8 * u, XB0 = x2 + cw + 14 * u, XB1 = x5r + Math.min(8 * u, gp.gm * 0.3), XM = (XB1 + x6) / 2;
  const N = dict();
  const box = (id, l, cy, w) => (N[id] = { id, l, r: l + w, w, t: cy - ch / 2, b: cy + ch / 2, cy, cx: l + w / 2 });
  let y = Y0;
  bands.forEach(b => {
    const h = unit * wOf(b), tc = TC(b), bc = BC(b);
    b.y0 = y; b.y1 = y + h; y += h + gapY;
    b.cy = b.n ? b.y0 + tc + (h - tc - bc) / 2 : (b.y0 + b.y1) / 2;
    b.ch = dict(); b.tops.forEach((k, i) => { b.ch[k] = b.y0 + (2.5 + 4 * i) * u; });
    b.rv = {}; b.bots.forEach((t, i) => { b.rv[t] = b.cy + ch / 2 + (3 + 3.5 * i) * u; });
    b.t3.forEach((a, j) => { box(a.id, x3 + j * (cw + gp.gx), b.cy, cw).band = b; });
    b.t4.forEach((a, j) => { box(a.id, x4 + j * (cw + gp.gx), b.cy, cw).band = b; });
    b.t5.forEach((a, j) => { box(a.id, x5 + j * (cw + gp.gx), b.cy, cw).band = b; });
  });
  const midY = live.length ? (live[0].cy + live[live.length - 1].cy) / 2 : (Y0 + Y1) / 2;
  const stackAt = (xs, x, cy) => xs.forEach((a, i) => { box(a.id, x, cy + (i - (xs.length - 1) / 2) * (ch + 12 * u), cw); });
  const byRow = new Map(); // T2 agents sharing a row are stacked around it rather than drawn on top of each other
  B.t2.forEach(a => { const i = B.t2band[a.id]; if (!byRow.has(i)) byRow.set(i, []); byRow.get(i).push(a); });
  byRow.forEach((xs, i) => stackAt(xs, x2, i == null ? midY : bands[i].cy));
  if (B.top) box(B.top.id, x1, midY, cw);
  stackAt(B.t6, x6, midY); stackAt(B.t0, x0, midY);
  const g = { u, W, H, N, ch, big, cw, gx: gp.gx, P, labH, railT, railJ, X1, XS, XB0, XB1, XM, LW, tier: B.tier, bands,
    cols: { x1, x2, x3, x3r, x4, x4r, x5, x5r, x6, x0 }, contentW: x0 + cw + P };
  // chip type: a narrow chip keeps its room for the designator; the touch tier never goes below 11px
  const gs = Math.round(Math.max(9, Math.min(15 * u, ch * 0.42, cw * 0.17)));
  const dzf = Math.max(touch ? 11 : 8, Math.min((big ? 15 : 12.5) * u, (cw - gs - 17 * u) / 8 / 0.65));
  const nnf = Math.max(touch ? 11 : 7.5, Math.min((big ? 11.5 : 9) * u, dzf * 0.8));
  const r1 = v => Math.round(v * 10) / 10;
  g.fonts = { gs, dzf: r1(dzf), nnf: r1(nnf), compact: ch < (touch ? 30 : 27) * u };
  g.E = list(model && model.edges).filter(Boolean).map(e => {
    const pts = route(g, e);
    return pts && { e, pts, col: edgeStyle(e.type, e.provenance).color, P: prep(pts) };
  }).filter(Boolean);
  g.byId = dict();
  for (const x of g.E) g.byId[x.e.id] = x;
  g.J = junctions(g.E);
  return g;
}

// polyline with cumulative arc length, for pulses travelling along a trace
export const prep = pts => {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return { pts, cum, len: cum[cum.length - 1] };
};

// Orthogonal route for one edge, always from sender to recipient; null when either end is not placed.
export function route(g, e) {
  const A = Object.hasOwn(g.N, e.from) ? g.N[e.from] : null, B = Object.hasOwn(g.N, e.to) ? g.N[e.to] : null;
  if (!A || !B) return null;
  const tA = g.tier[e.from], tB = g.tier[e.to], b = B.band;
  if (isInf(e)) { // its own exit and its own channel: never shares a declared trace
    const x = A.l + A.w * 0.22, k = b && b.ch['≈' + e.from];
    if (k != null) return [[x, k > A.cy ? A.b : A.t], [x, k], [B.cx, k], [B.cx, B.t]];
    return [[x, B.cy > A.cy ? A.b : A.t], [x, B.cy], [B.l, B.cy]];
  }
  if (e.type === 'delegate') {
    if (tB === 2) return [[A.r, A.cy], [g.X1, A.cy], [g.X1, B.cy], [B.l, B.cy]];
    if (tB === 6) return [[A.cx, A.t], [A.cx, g.railT], [B.cx, g.railT], [B.cx, B.t]];
    if (b && b.ch[e.from] != null) {
      const sx = tA <= 1 ? g.X1 : g.XS, y = b.ch[e.from];
      return [[A.r, A.cy], [sx, A.cy], [sx, y], [B.cx, y], [B.cx, B.t]];
    }
  }
  if (e.type === 'review' && b && A.band === b) {
    if (tA === 3 && b.rv[tB] != null) { const y = b.rv[tB]; return [[A.cx, A.b], [A.cx, y], [B.cx, y], [B.cx, B.b]]; }
    if (Math.abs(A.cy - B.cy) < 1 && B.l > A.r) return [[A.r, A.cy], [B.l, B.cy]];
  }
  if (e.type === 'merge' && tB === 6) return [[A.r, A.cy], [g.XM, A.cy], [g.XM, B.cy], [B.l, B.cy]];
  if (e.type === 'approve' && B.l > A.r) {
    const xm = (A.r + B.l) / 2;
    return Math.abs(A.cy - B.cy) < 1 ? [[A.r, A.cy], [B.l, B.cy]] : [[A.r, A.cy], [xm, A.cy], [xm, B.cy], [B.l, B.cy]];
  }
  if (e.type === 'message' && tB < tA && B.r < A.l) {
    const y = A.cy + g.ch * 0.28, x = B.cx + B.w * 0.25;
    return [[A.l, y], [x, y], [x, y > B.cy ? B.b : B.t]];
  }
  return jumper(g, A, B);
}

// The fallback wire: out of the sender's left side into the chip-free gutter, up to the jumper rail above the rows,
// across, and down the recipient's gutter, so it never passes under another chip.
export function jumper(g, A, B) {
  const off = Math.min(g.gx * 0.5, 5 * g.u), xa = A.l - off, xb = B.l - off;
  return [[A.l, A.cy], [xa, A.cy], [xa, g.railJ], [xb, g.railJ], [xb, B.cy], [B.l, B.cy]];
}

// Solder pads: an interior vertex where traces of one type and provenance meet from three or more directions.
export function junctions(E) {
  const inf = x => isInf(x.e);
  const key = (x, y) => Math.round(x * 2) + ',' + Math.round(y * 2), cand = new Map();
  E.forEach(Ei => Ei.pts.slice(1, -1).forEach(p => {
    const k = key(p[0], p[1]) + Ei.e.type + (inf(Ei) ? 'i' : '');
    if (!cand.has(k)) cand.set(k, { x: p[0], y: p[1], type: Ei.e.type, inf: inf(Ei), col: Ei.col, dirs: new Set(), edges: new Set() });
  }));
  const dir = (a, b) => (Math.abs(b[0] - a[0]) > Math.abs(b[1] - a[1]) ? (b[0] > a[0] ? 'E' : 'W') : b[1] > a[1] ? 'S' : 'N');
  const near = (v, lo, hi) => v >= Math.min(lo, hi) - 0.6 && v <= Math.max(lo, hi) + 0.6;
  cand.forEach(j => E.forEach(Ei => {
    if (Ei.e.type !== j.type || inf(Ei) !== j.inf) return;
    const P = Ei.pts;
    for (let i = 1; i < P.length; i++) {
      const a = P[i - 1], b = P[i];
      const onX = Math.abs(a[0] - b[0]) < 0.6 && Math.abs(j.x - a[0]) < 0.6 && near(j.y, a[1], b[1]);
      const onY = Math.abs(a[1] - b[1]) < 0.6 && Math.abs(j.y - a[1]) < 0.6 && near(j.x, a[0], b[0]);
      if (!onX && !onY) continue;
      j.edges.add(Ei.e.id);
      if (Math.hypot(j.x - a[0], j.y - a[1]) >= 0.8) j.dirs.add(dir(b, a));
      if (Math.hypot(j.x - b[0], j.y - b[1]) >= 0.8) j.dirs.add(dir(a, b));
    }
  }));
  return [...cand.values()].filter(j => j.dirs.size >= 3);
}

// Short chip label. The prototype's designator table keyed by sample ids is deliberately not ported.
export function designator(a) {
  const src = (a && (a.name || a.id)) || '';
  return String(src).replace(/[^A-Za-z0-9]+/g, '-').toUpperCase().slice(0, 8) || '?';
}
