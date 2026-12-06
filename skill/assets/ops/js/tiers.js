// Width tiers, dock sizing and focused-view layout (contract §4, §7). Pure: no DOM.

export const SUB_W = 1180; // below this: the Duo, tablets and phones (sub-desktop)

export function widthTier(w) {
  if (!(w >= 520)) return 'fold';
  if (w < 900) return 'narrow';
  if (w < SUB_W) return 'mid';
  if (w < 1800) return 'wide';
  return 'wall';
}

// h and coarse refine the width tier: short viewports get slimmer chrome below a desktop, coarse pointers get 44px targets.
export function tierInfo(w, h, coarse) {
  const sub = w < SUB_W;
  return { tier: widthTier(w), sub, touch: sub || !!coarse, short: sub && h <= 700, rootPx: w >= 2300 ? 20 : 16 };
}

export const MODES = ['tree', 'ring'];

// Until the user picks a mode: Tree on a desktop; below one, Ring when portrait (or square), Tree when landscape.
export function autoMode(w, h, saved) {
  const s = saved || {};
  if (s.chosen && MODES.includes(s.mode)) return s.mode;
  return w < SUB_W && w <= h ? 'ring' : 'tree';
}

// Dock heights in CSS px at a 16px root; they scale with the root font (20px from 2300px).
export const SPEC = {
  tree: { vh: 0.34, min: 240, max: 420, low: 180 },
  ring: { vh: 0.56, min: 380, max: 760, low: 300 },
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v, d) => (Number.isFinite(+v) && v !== null && v !== '' ? +v : d);

// s: {mode, state, h: {tree, ring} (0 = default), w, chrome, bodyW, headerH, stripH}; measured values are optional.
// Returns {height, low, cap} for the dock's total height in px.
export function dockHeight(s, vh, rem) {
  const mode = MODES.includes(s.mode) ? s.mode : 'tree';
  const w = num(s.w, 0), u = num(rem, 16) / 16, spec = SPEC[mode];
  vh = num(vh, 0);
  const sub = w < SUB_W, fold = w < 520;
  const low = Math.round(spec.low * u);
  const cap = Math.max(low, vh - Math.round((sub ? (fold ? 44 : 110) : 96) * u));
  if (s.state === 'max') return { height: vh, low, cap };
  if (s.state === 'collapsed') return { height: Math.round(num(s.stripH, 44 * u)), low, cap };
  let def;
  if (!sub) def = clamp(vh * spec.vh, spec.min * u, spec.max * u) + num(s.chrome, 0);
  else if (mode === 'tree') def = clamp(vh * 0.34, 190 * u, Math.min(420 * u, vh * 0.42));
  else if (fold) def = clamp(num(s.bodyW, w) + num(s.headerH, 0) + 2, 300 * u, vh * 0.8);
  else def = clamp(vh * 0.44, 300 * u, Math.min(760 * u, vh * 0.56));
  const user = num((s.h || {})[mode], 0);
  return { height: Math.round(clamp(user > 0 ? user : def, low, cap)), low, cap };
}

export const AREAS = ['machines', 'pipeline', 'graph', 'terminal', 'accounts'];

// The frame every focused view shares: padding, a one-line heading (a label, not navigation) and the body below it.
// The view root is exactly w x h; only lists inside the body scroll.
function frame(area, w, h) {
  w = num(w, 0); h = num(h, 0);
  const info = tierInfo(w, h, false), fold = info.tier === 'fold';
  const pad = fold ? 8 : info.tier === 'wall' ? 16 : 12, gap = fold ? 8 : 12;
  const headH = info.short ? 28 : 36;
  return { area, tier: info.tier, pageScroll: false, pad, gap, headH,
    bodyW: Math.max(0, w - 2 * pad), bodyH: Math.max(0, h - 2 * pad - headH - gap) };
}

function machines(L, count) {
  const n = Math.max(1, count), cardMin = 260, minRowH = L.tier === 'fold' ? 88 : 120;
  const cols = clamp(Math.floor((L.bodyW + L.gap) / (cardMin + L.gap)), 1, n);
  const rows = Math.ceil(n / cols);
  const colW = Math.floor((L.bodyW - (cols - 1) * L.gap) / cols);
  const fitH = Math.floor((L.bodyH - (rows - 1) * L.gap) / rows);
  const rowH = Math.max(minRowH, fitH);
  return { ...L, cols, rows, colW, rowH, minRowH, scroll: fitH < minRowH ? 'internal' : 'none',
    detail: rowH >= 200 ? 'full' : 'compact' };
}

export const ROLES = [
  { id: 'plan', label: 'Plan', weight: 1 },
  { id: 'build', label: 'Build', weight: 2.3 },
  { id: 'review', label: 'Review', weight: 1 },
  { id: 'merge', label: 'Merge', weight: 0.85 },
  { id: 'approval', label: 'Human approval', weight: 0.85 },
];

// fold: activity on top, then every role section stacked in one scrolling container (no tabs);
// narrow: activity band above a 3x2 role grid; mid and up: activity column plus the five role columns.
function pipeline(L) {
  const { bodyW: W, bodyH: H, gap } = L;
  const role = (r, w, h) => ({ id: r.id, label: r.label, w, h });
  if (L.tier === 'fold') {
    const ah = Math.min(Math.max(96, Math.round(H * 0.3)), Math.max(0, H - gap));
    return { ...L, arrangement: 'stack', tabs: false, activity: { w: W, h: ah },
      sections: { h: Math.max(0, H - ah - gap), scroll: 'internal' }, roles: ROLES.map((r) => role(r, W, null)) };
  }
  if (L.tier === 'narrow') {
    const ah = Math.round(H * 0.22), rw = Math.floor((W - 2 * gap) / 3);
    const rh = Math.floor((H - ah - 2 * gap) / 2);
    return { ...L, arrangement: 'band', tabs: false, activity: { w: W, h: ah },
      roles: ROLES.map((r) => role(r, rw, rh)) };
  }
  // The activity column gives way so the lightest role column keeps 96px (matters just above 900).
  const total = ROLES.reduce((a, r) => a + r.weight, 0), lightest = Math.min(...ROLES.map((r) => r.weight));
  const need = Math.ceil((96 / lightest) * total);
  const aw = Math.min(L.tier === 'mid' ? 140 : L.tier === 'wide' ? 220 : 260, W - ROLES.length * gap - need);
  const unit = (W - aw - ROLES.length * gap) / total;
  return { ...L, arrangement: 'columns', tabs: false, activity: { w: aw, h: H },
    roles: ROLES.map((r) => role(r, Math.floor(unit * r.weight), H)) };
}

// The ring is a square; its side column (key, roster) goes right or below, and the ring gives up at most 10% to make room.
function graph(L, w, h, saved) {
  const { bodyW: W, bodyH: H, gap } = L, full = Math.min(W, H), least = Math.ceil(full * 0.9);
  const right = Math.min(full, W - 224 - gap), below = Math.min(full, H - 120 - gap);
  let ring;
  if (right >= least && right >= below) ring = { size: right, side: 'right', sideW: Math.min(360, W - right - gap), sideH: H };
  else if (below >= least) ring = { size: below, side: 'below', sideW: W, sideH: H - below - gap };
  else ring = { size: full, side: 'none', sideW: 0, sideH: 0 };
  const minW = L.tier === 'wide' || L.tier === 'wall' ? 0 : 1216; // 76rem: below a desktop the tree scrolls sideways
  return { ...L, mode: autoMode(w, h, saved), ring,
    tree: { w: W, h: H, minW, scroll: minW > W ? 'x' : 'none' } };
}

// opts: {count: machines shown (default 5), saved: the stored UI state, for the graph's mode}
export function viewLayout(area, w, h, opts) {
  if (!AREAS.includes(area)) return null;
  const o = opts || {}, L = frame(area, w, h);
  if (area === 'machines') return machines(L, num(o.count, 5));
  if (area === 'pipeline') return pipeline(L);
  if (area === 'graph') return graph(L, w, h, o.saved);
  return { ...L, scroll: 'internal' };
}
