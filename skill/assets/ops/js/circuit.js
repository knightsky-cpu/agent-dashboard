// PW4 Circuit: git-first. The MAIN bus runs along the top edge; each machine is a board section with a header (name,
// counts, loose LEDs for agents on no worktree, a stale stamp). Each worktree with agents (and the main checkout) is a
// trace forking off the bus with a 45° jog to a chip carrying its branch; agents are LEDs on their chip. Worktrees with
// no agent sit on pads in a hatched, unpowered zone (orphans only when the machine reports links). Same live data as the
// Board, through the shared model in systems.js. Only names, kinds, statuses, tool names and counts are drawn.
import { viewModel, mountView, mirrorHTML, legendRows, fitText, wrapText, textWidth, FONT, BOLD, C, FAIL_MS, DASH, NO_DASH } from './systems.js';
import { ageText } from './board.js';

export { mirrorHTML };
const PITCH = 22, BUS_Y = 46, TOP = 54, ROW0 = 3, LINE_H = 14, PACKET_MS = 700, ARRIVE_MS = 500;
// Density levels, roomiest first. wide: the branch beside its chip; stk: above it (narrow columns).
const LV = [
  { hdr: 22, gap: 5, pad: 26, padGap: 4, bot: 6, sgap: 8, wide: { hot: 44, warm: 30 }, stk: { hot: 50, warm: 38 } },
  { hdr: 22, gap: 4, pad: 25, padGap: 4, bot: 5, sgap: 7, wide: { hot: 34, warm: 26 }, stk: { hot: 40, warm: 36 } },
  { hdr: 22, gap: 3, pad: 24, padGap: 3, bot: 5, sgap: 6, wide: { hot: 28, warm: 24 }, stk: { hot: 37, warm: 24 } },
  { hdr: 22, gap: 2, pad: 23, padGap: 2, bot: 4, sgap: 5, wide: { hot: 24, warm: 24 }, stk: { hot: 24, warm: 24 } },
];
const LETTER = { plan: 'P', build: 'B', review: 'R', merge: 'M', you: 'Y' };
const K = Object.freeze({ board: '#0a0d19', chip: '#0e1329', quiet: '#2a3358', bus: '#c8f7ff', cyan: '#00e5ff', hatch: '#1a2038',
  pad: '#07090f', padEdge: '#4a5480', amberDark: '#2a1606', offLamp: '#2a1a10' });
const MAIN_FONT = '700 12px ui-monospace, Menlo, monospace', OP_FONT = '700 11px ui-monospace, Menlo, monospace';
const CIRCUIT_LEGEND = [['busy', 'busy'], ['wait', 'waiting'], ['idle', 'idle'], ['packet', 'tool'], ['fail', 'tool fail'],
  ['pad', 'no agent'], ['missing', 'missing'], ['off', 'off: counted']];

const hot = w => w.linked.some(a => a.mood !== 'idle');
const weight = w => w.linked.reduce((n, a) => n + (a.mood === 'busy' ? 2 : a.mood === 'wait' ? 3 : 0.3), 0);

// Circuit order: the board's loose LEDs, then each trace (main first) followed by its LEDs, then pads, then off agents.
export function buildCircuit(state, nowMs) {
  const m = viewModel(state, nowMs);
  for (const x of m.machines) {
    x.rows = x.worktrees.filter(w => w.linked.length || w.rank === 0);
    x.pads = x.worktrees.filter(w => !x.rows.includes(w));
  }
  m.entries = m.machines.flatMap(x => [...x.loose, ...x.rows.flatMap(w => [w, ...w.linked]), ...x.pads, ...x.agents.filter(a => a.mood === 'off')]);
  m.waiting = m.machines.flatMap(x => x.agents.filter(a => a.mood === 'wait'));
  return m;
}

const noteOf = x => !x.hasInventory ? 'branch data not available' : !x.worktrees.length ? 'no worktrees'
  : !x.linksReported ? 'links not reported' : null;
const padsPer = (cw, wide) => Math.max(1, Math.floor((cw - 28 + 6) / ((wide ? 170 : 150) + 6)));
const rowBase = (w, lv, wide) => (wide ? lv.wide : lv.stk)[hot(w) ? 'hot' : 'warm'];
function needOf(x, lv, cw, wide) {
  const note = noteOf(x);
  let h = lv.hdr + ROW0 + (note ? wrapText(note, cw - 30).length * LINE_H + 2 : 0);
  for (const w of x.rows) h += rowBase(w, lv, wide) + lv.gap;
  if (x.pads.length) h += Math.ceil(x.pads.length / padsPer(cw, wide)) * (lv.pad + lv.padGap);
  return h + lv.bot;
}
// Contiguous split of the machine list into c columns that minimises the tallest column.
function partition(needs, c, gap) {
  const n = needs.length, pre = [0];
  for (const v of needs) pre.push(pre[pre.length - 1] + v);
  const span = (a, b) => pre[b] - pre[a] + gap * (b - a - 1);
  const best = [Array.from({ length: n + 1 }, (_, i) => i ? span(0, i) : 0)], cut = [Array(n + 1).fill(0)];
  for (let k = 1; k < c; k++) {
    best.push(Array(n + 1).fill(Infinity)); cut.push(Array(n + 1).fill(0));
    for (let i = k + 1; i <= n; i++) for (let j = k; j < i; j++) {
      const v = Math.max(best[k - 1][j], span(j, i));
      if (v < best[k][i]) { best[k][i] = v; cut[k][i] = j; }
    }
  }
  const groups = [];
  for (let k = c - 1, i = n; k >= 0; k--) { const j = k ? cut[k][i] : 0; groups.unshift([j, i]); i = j; }
  return { max: best[c - 1][n], groups, hs: groups.map(([a, b]) => span(a, b)) };
}

function rowGeom(w, colX, y, cw, h, wide) {
  const sx = colX + 10, chipR = colX + cw - 6, main = w.rank === 0;
  const short = (w.missing ? '! ' : '') + w.label;
  let mode, chip, cy, labelX = 0, labelY = 0, label;
  if (wide) {
    const lw = Math.max(70, Math.min(150, Math.round(cw * 0.3)));
    mode = 0; chip = { x: sx + 16 + lw + 6, y: y + 3, h: h - 6 }; cy = y + h / 2; label = fitText(short, lw); labelX = sx + 16; labelY = cy - 8;
  } else if (h >= 36) {
    mode = 1; chip = { x: sx + 12, y: y + 15, h: h - 17 }; cy = chip.y + chip.h / 2; label = fitText(short, chipR - sx - 16); labelX = chip.x + 2; labelY = y + 7;
  } else { mode = 2; chip = { x: sx + 12, y: y + 1, h: h - 2 }; cy = y + h / 2; }
  chip.w = chipR - chip.x;
  const jog = main ? 0 : mode === 0 ? h >= 28 ? 8 : 6 : 6;
  const n = w.linked.length, maxCells = Math.max(1, Math.floor((chip.w - 14 - (wide ? 56 : 40)) / PITCH));
  const shown = n <= maxCells ? n : maxCells - 1, more = n - shown, cells = shown + (more ? 1 : 0);
  const lx0 = chipR - 4 - cells * PITCH, ledH = Math.min(22, h);
  const leds = w.linked.slice(0, shown).map((a, i) => ({ kind: 'led', entry: a, x: lx0 + i * PITCH, y: cy - ledH / 2, w: PITCH, h: ledH,
    cx: lx0 + i * PITCH + 6, cy, letter: LETTER[a.stage] || 'B' }));
  const textX = chip.x + 9, textW = lx0 - textX - 4, lines = [];
  if (mode === 2) { label = fitText(short, textW); lines.push({ text: label, y: cy, bold: false }); }
  else if (chip.h >= 32) lines.push({ text: fitText(w.repo, textW), y: cy - 6, bold: true }, { text: fitText(w.name, textW), y: cy + 7, bold: false });
  else lines.push({ text: textWidth(w.repo + ' · ' + w.name) <= textW ? w.repo + ' · ' + w.name : fitText(w.repo, textW), y: cy, bold: false });
  return { kind: 'chip', entry: w, x: colX, y, w: cw, h, mode, sx, jog, cy, tapY: cy - jog, chip, label, labelX, labelY,
    textX, lines: lines.filter(l => l.text), leds, ledMore: more, moreText: more ? '+' + more : '', moreX: lx0 + shown * PITCH + 2,
    hot: hot(w), pathLen: 0 };
}

function padText(w, room, known) {
  const base = (w.missing ? '! ' : '') + w.label;
  if (!known) return fitText(base, room);
  const suffix = 'no agent · ' + ageText(w.ageS), full = base + ' · ' + suffix;
  if (textWidth(full) <= room) return full;
  if (textWidth(suffix) + 40 <= room) return fitText(base, room - textWidth(' · ' + suffix)) + ' · ' + suffix;
  return fitText(suffix, room);
}

// Places one board. budget limits its height (overflow): traces, then pads, that do not fit are counted as +N.
function placeSection(x, colX, y, cw, lv, wide, heights, budget, gapExtra) {
  const s = { machine: x, x: colX, y, w: cw, h: 0, hdr: lv.hdr, rows: [], pads: [], loose: [], note: null, more: 0, moreText: '', moreX: 0,
    stamp: null, name: '', nameX: colX + 32, stats: '', statsX: 0, looseMore: 0, looseMoreText: '', looseMoreX: 0, hatch: null, extra: 0 };
  const limit = y + budget - lv.bot;
  let yy = y + lv.hdr + ROW0;
  const note = noteOf(x);
  if (note) { const lines = wrapText(note, cw - 30); s.note = { x: colX + 22, y: yy, w: cw - 28, h: lines.length * LINE_H, lines }; yy += s.note.h + 2; }
  let full = false;
  for (const w of x.rows) {
    const h = heights.get(w);
    if (full || yy + h > limit) { full = true; s.more++; continue; }
    s.rows.push(rowGeom(w, colX, yy, cw, h, wide)); yy += h + lv.gap + gapExtra;
  }
  if (x.pads.length) {
    const per = padsPer(cw, wide), pw = (cw - 28 - (per - 1) * 6) / per, known = x.linksReported;
    x.pads.forEach((w, j) => {
      const r = Math.floor(j / per), c = j % per, py = yy + r * (lv.pad + lv.padGap);
      if (full || py + lv.pad > limit) { full = true; s.more++; return; }
      s.pads.push({ kind: 'pad', entry: w, x: colX + 22 + c * (pw + 6), y: py, w: pw, h: lv.pad, gridCol: c, orphan: w.orphan,
        text: padText(w, pw - 14, known) });
    });
    if (s.pads.length) {
      const last = s.pads[s.pads.length - 1];
      yy = last.y + lv.pad + lv.padGap;
      if (s.pads[0].orphan) s.hatch = { x: colX + 16, y: s.pads[0].y - 2, w: cw - 18, h: last.y + last.h - s.pads[0].y + 4 };
    }
  }
  s.h = Math.min(budget, yy - y + lv.bot);
  // Header: name, then counts, loose LEDs right-aligned before the hidden count and the stale stamp.
  s.name = fitText(x.name.toUpperCase(), Math.max(40, cw * 0.4));
  let right = colX + cw - 6;
  if (x.stale) { const sw = textWidth('STALE') + 10; s.stamp = { x: right - sw, y: y + (lv.hdr - LINE_H) / 2, w: sw, h: LINE_H }; right -= sw + 6; }
  if (s.more) { s.moreText = '+' + s.more; s.moreX = right - textWidth(s.moreText); right = s.moreX - 6; }
  s.statsX = s.nameX + textWidth(s.name) + 8;
  const maxLoose = Math.max(0, Math.floor((right - s.statsX - 40) / PITCH)), n = x.loose.length;
  const shown = n <= maxLoose ? n : Math.max(0, maxLoose - 1);
  s.looseMore = n - shown;
  const x0 = right - (shown + (s.looseMore ? 1 : 0)) * PITCH, ledH = Math.min(22, lv.hdr);
  s.loose = x.loose.slice(0, shown).map((a, i) => ({ kind: 'led', entry: a, x: x0 + i * PITCH, y: y + (lv.hdr - ledH) / 2, w: PITCH, h: ledH,
    cx: x0 + i * PITCH + 6, cy: y + lv.hdr / 2, letter: LETTER[a.stage] || 'B' }));
  if (s.looseMore) { s.looseMoreText = '+' + s.looseMore; s.looseMoreX = x0 + shown * PITCH + 2; }
  const c = x.counts, room = x0 - 4 - s.statsX;
  const parts = [c.busy && c.busy + ' busy', c.wait && c.wait + ' wait', c.idle && c.idle + ' idle', c.off && c.off + ' off'].filter(Boolean);
  let stats = parts.join(' · ');
  for (const alt of [c.busy + 'b ' + c.wait + 'w ' + c.idle + 'i · ' + c.off + ' off', c.busy + 'b ' + c.wait + 'w ' + c.idle + 'i', c.busy + 'b ' + c.wait + 'w']) {
    if (textWidth(stats) <= room) break;
    stats = alt;
  }
  s.stats = room > 0 ? fitText(stats, room) : '';
  return s;
}

function operator(model, W) {
  const w = W >= 560 ? Math.min(500, Math.round(W * 0.44)) : W - 12 - 66, x = W - 6 - w, list = model.waiting;
  const op = { x, y: 4, w, h: 38, lit: list.length > 0, title: '', sub: '', tags: [], more: null };
  const maxX = x + w - 8, tx = x + 30;
  op.title = fitText(op.lit ? 'AWAITING OPERATOR · ' + list.length : 'OPERATOR · CLEAR', maxX - tx);
  op.sub = op.lit ? '' : fitText('no approval waits', maxX - tx);
  let cx = tx;
  for (let i = 0; i < list.length; i++) {
    const restW = i < list.length - 1 ? textWidth('+' + (list.length - i)) + 12 : 0;
    let text = list[i].name, tw = textWidth(text) + 10;
    if (cx + tw + restW > maxX) {
      if (i === 0) { text = fitText(list[i].name, maxX - cx - restW - 10); tw = textWidth(text) + 10; }
      else { op.more = { x: cx, y: op.y + 19, w: restW - 4, h: 15, text: '+' + (list.length - i) }; break; }
    }
    if (!text) { op.more = { x: cx, y: op.y + 19, w: restW - 4, h: 15, text: '+' + (list.length - i) }; break; }
    op.tags.push({ kind: 'tag', entry: list[i], x: cx, y: op.y + 19, w: tw, h: 15, text }); cx += tw + 4;
  }
  return op;
}

export function layoutCircuit(model, width, height, prev) {
  const W = Math.max(0, width), H = Math.max(0, height), compact = W < 520, legend = legendRows(CIRCUIT_LEGEND, W);
  const xs = model.machines, n = xs.length, maxC = Math.max(1, Math.min(n || 1, Math.floor((W - 12 + 8) / (170 + 8))));
  let avail = H - TOP - legend.h - 2;
  const candidates = [];
  if (n) for (let li = 0; li < LV.length; li++) for (let c = 1; c <= maxC; c++) {
    const cw = (W - 12 - 8 * (c - 1)) / c, wide = cw >= 300, lv = LV[li];
    const part = partition(xs.map(x => needOf(x, lv, cw, wide)), c, lv.sgap);
    const score = part.max <= avail ? li * 10000 + (wide ? 0 : 1000) + Math.abs(cw - 400) + 220 * (avail - part.max) / avail
      : 1e6 + part.max - avail + li;
    candidates.push({ c, li, cw, wide, part, score });
  }
  let pick = candidates.reduce((a, b) => !a || b.score < a.score ? b : a, null);
  // Hysteresis: keep the current arrangement unless another is clearly better, so boards do not reshuffle on a status flip.
  const kept = prev && prev.width === W && prev.height === H && prev.pick ? candidates.find(c => c.c === prev.pick.c && c.li === prev.pick.li) : null;
  if (kept && kept.score < 1e6 && kept.score - pick.score < 90) pick = kept;
  const sections = [], columns = [];
  let moreMachines = 0;
  if (pick && pick.score < 1e6) {
    const { c, cw, wide, li } = pick, lv = LV[li], roomy = wide ? LV[0].wide : LV[0].stk;
    pick.part.groups.forEach(([a, b], k) => {
      const colX = 6 + k * (cw + 8), group = xs.slice(a, b), heights = new Map();
      let slack = avail - pick.part.hs[k];
      const rows = group.flatMap(x => x.rows);
      for (const w of rows) heights.set(w, rowBase(w, lv, wide));
      // Attention first: spare height goes to the busiest traces, then quiet ones, up to the roomiest density.
      for (const pass of [true, false]) {
        const grow = rows.filter(w => hot(w) === pass && heights.get(w) < roomy[pass ? 'hot' : 'warm']);
        const total = grow.reduce((t, w) => t + (pass ? weight(w) + 0.5 : 1), 0);
        if (!total || slack <= 1) continue;
        let used = 0;
        for (const w of grow) {
          const add = Math.min(roomy[pass ? 'hot' : 'warm'] - heights.get(w), slack * (pass ? weight(w) + 0.5 : 1) / total);
          heights.set(w, heights.get(w) + add); used += add;
        }
        slack -= used;
      }
      const gaps = rows.length, eg = gaps ? Math.max(0, Math.min(12, slack / (gaps + 2))) : 0;
      slack -= eg * gaps;
      const extra = Math.max(0, slack) / group.length;
      let y = TOP;
      for (const x of group) {
        const s = placeSection(x, colX, y, cw, lv, wide, heights, Infinity, eg);
        s.extra = extra; s.h += extra; sections.push(s); y += s.h + lv.sgap;
      }
      columns.push({ x: colX + 10, top: BUS_Y, bottom: TOP });
    });
  } else if (n) {
    // Overflow: the densest level and most columns; each board gets an even share, and what does not fit becomes +N.
    avail -= 16;
    const c = maxC, cw = (W - 12 - 8 * (c - 1)) / c, wide = cw >= 300, lv = LV[LV.length - 1];
    pick = { c, li: LV.length - 1, overflow: true };
    const minH = lv.hdr + ROW0 + 2 * LINE_H + 2 + lv.bot, share = Math.max(minH, avail / Math.ceil(n / c) - lv.sgap);
    const heights = new Map(xs.flatMap(x => x.rows.map(w => [w, rowBase(w, lv, wide)])));
    let k = 0, y = TOP;
    for (const x of xs) {
      if (k >= c) { moreMachines++; continue; }
      if (y + minH > TOP + avail) { k++; y = TOP; if (k >= c) { moreMachines++; continue; } }
      const s = placeSection(x, 6 + k * (cw + 8), y, cw, lv, wide, heights, Math.min(share, TOP + avail - y), 0);
      sections.push(s); y += s.h + lv.sgap;
    }
    for (let j = 0; j <= Math.min(k, c - 1); j++) columns.push({ x: 6 + j * (cw + 8) + 10, top: BUS_Y, bottom: TOP });
  }
  // Each column's spine drops from the bus to its last tap.
  for (const s of sections) {
    const col = columns.find(c => c.x === s.x + 10);
    if (!col) continue;
    for (const r of s.rows) col.bottom = Math.max(col.bottom, r.tapY);
    for (const p of s.pads) if (p.gridCol === 0) col.bottom = Math.max(col.bottom, p.y + p.h / 2);
    col.bottom = Math.max(col.bottom, s.y + s.hdr / 2);
  }
  for (const s of sections) for (const r of s.rows) r.pathLen = (r.tapY - BUS_Y) + r.jog * Math.SQRT2 + (r.chip.x - r.sx - r.jog);
  const op = operator(model, W);
  const items = [...op.tags, ...sections.flatMap(s => [...s.loose, ...s.rows.flatMap(r => [...r.leds, r]), ...s.pads])];
  return { width: W, height: H, compact, legend, busY: BUS_Y, top: { op, origin: fitText('origin/main', op.x - 16) }, sections, columns, items,
    moreMachines, moreText: moreMachines ? fitText('+' + moreMachines + ' machines · keyboard list has all', W - 16) : '',
    pick: pick ? { c: pick.c, li: pick.li } : null, candidates: candidates.map(({ c, li, score }) => ({ c, li, score })) };
}

export function hitCircuit(G, x, y) {
  const op = G.top.op;
  if (y >= op.y + 12 && y <= op.y + op.h + 4) for (const t of op.tags) if (x >= t.x - 2 && x <= t.x + t.w + 2) return t.entry;
  for (const s of G.sections) {
    if (x < s.x || x > s.x + s.w || y < s.y || y > s.y + s.h) continue;
    for (const l of s.loose) if (x >= l.x && x < l.x + l.w && y >= l.y - 2 && y <= l.y + l.h + 2) return l.entry;
    for (const r of s.rows) {
      if (y < r.y - 1 || y > r.y + r.h + 1) continue;
      for (const l of r.leds) if (x >= l.x && x < l.x + l.w && y >= l.y && y <= l.y + l.h) return l.entry;
      if (x >= r.x + 14) return r.entry;
    }
    for (const p of s.pads) if (x >= p.x - 2 && x <= p.x + p.w + 2 && y >= p.y - 1 && y <= p.y + p.h + 1) return p.entry;
  }
  return null;
}

const PT = { x: 0, y: 0 };
// ---- draw: no allocation below this line until "end draw": every string, list and colour comes from layout.
function pointAt(r, busY, s) {
  const a = r.tapY - busY;
  if (s <= a) { PT.x = r.sx; PT.y = busY + Math.max(0, s); return; }
  s -= a;
  const d = r.jog * Math.SQRT2;
  if (s <= d) { const f = d ? s / d : 1; PT.x = r.sx + r.jog * f; PT.y = r.tapY + r.jog * f; return; }
  s -= d; PT.x = Math.min(r.chip.x, r.sx + r.jog + s); PT.y = r.cy;
}
function dot(g, x, y, r) { g.beginPath(); g.arc(x, y, r, 0, 6.283185307179586); g.fill(); }
function seg(g, x0, y0, x1, y1) { g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); }
function box(g, x, y, w, h, r) { g.beginPath(); if (g.roundRect) g.roundRect(x, y, w, h, r); else g.rect(x, y, w, h); }
function failAge(a, nowMs) { return a.failAt === null ? -1 : nowMs - a.failAt; }
function drawLed(g, l, color, t, nowMs, reduced, stale) {
  const a = l.entry, fa = failAge(a, nowMs), failing = fa >= 0 && fa < FAIL_MS, mood = a.mood;
  g.setLineDash(NO_DASH);
  if (failing) {
    g.globalAlpha = reduced ? 0.9 : 1 - fa / FAIL_MS; g.strokeStyle = C.failure; g.lineWidth = 1.5;
    g.beginPath(); g.arc(l.cx, l.cy, 6, 0, 6.283185307179586); g.stroke();
    g.globalAlpha = 1; g.fillStyle = C.failure; dot(g, l.cx, l.cy, 3.6);
  } else if (mood === 'busy') {
    g.globalAlpha = stale ? 0.1 : reduced ? 0.25 : 0.2 + 0.08 * Math.sin(t * 3 + l.cx * 0.07); g.fillStyle = color; dot(g, l.cx, l.cy, 8);
    g.globalAlpha = stale ? 0.55 : 1; g.fillStyle = color; dot(g, l.cx, l.cy, 3.6);
    g.fillStyle = C.white; g.globalAlpha = 0.85; dot(g, l.cx, l.cy, 1.5);
  } else if (mood === 'wait') {
    const b = reduced ? 1 : 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(t * 6));
    g.globalAlpha = b * 0.3; g.fillStyle = C.wait; dot(g, l.cx, l.cy, 8);
    g.globalAlpha = 0.35 + 0.65 * b; g.fillStyle = C.wait; dot(g, l.cx, l.cy, 3.6);
  } else { g.globalAlpha = 0.9; g.fillStyle = C.idle; dot(g, l.cx, l.cy, 3); }
  const arrived = a.flareAt === null ? -1 : nowMs - a.flareAt - PACKET_MS;
  if (!reduced && !stale && arrived >= 0 && arrived < ARRIVE_MS) {
    g.globalAlpha = 1 - arrived / ARRIVE_MS; g.strokeStyle = C.white; g.lineWidth = 1;
    g.beginPath(); g.arc(l.cx, l.cy, 5.6, 0, 6.283185307179586); g.stroke();
  }
  g.globalAlpha = 1; g.font = BOLD; g.fillStyle = failing ? C.failure : mood === 'busy' ? C.ink : mood === 'wait' ? C.wait : C.dim;
  g.fillText(l.letter, l.cx + 6, l.cy);
}
function drawRow(g, r, color, stale, t, nowMs, reduced) {
  const c = r.chip;
  g.lineCap = 'round'; g.lineJoin = 'round'; g.setLineDash(NO_DASH);
  if (r.hot) { g.strokeStyle = color; g.globalAlpha = 0.18; g.lineWidth = 5; g.beginPath(); g.moveTo(r.sx, r.tapY); if (r.jog) g.lineTo(r.sx + r.jog, r.cy); g.lineTo(c.x, r.cy); g.stroke(); }
  g.globalAlpha = r.hot ? 0.95 : 0.9; g.strokeStyle = r.hot ? color : C.faint; g.lineWidth = r.hot ? 2 : 1;
  g.beginPath(); g.moveTo(r.sx, r.tapY); if (r.jog) g.lineTo(r.sx + r.jog, r.cy); g.lineTo(c.x, r.cy); g.stroke();
  g.globalAlpha = 1; g.fillStyle = r.hot ? color : C.faint; dot(g, r.sx, r.tapY, r.hot ? 2.6 : 2);
  g.font = FONT;
  if (r.mode !== 2 && r.label) { g.fillStyle = r.entry.missing ? C.failure : r.hot ? color : C.dim; g.fillText(r.label, r.labelX, r.labelY); }
  g.fillStyle = K.chip; box(g, c.x, c.y, c.w, c.h, 3); g.fill();
  g.lineWidth = 1; g.strokeStyle = r.entry.missing ? C.failure : r.hot ? color : K.quiet; g.globalAlpha = r.hot ? 0.75 : 1; g.stroke();
  // A failed tool on this chip: a red outline that fades.
  let worst = -1;
  for (let i = 0; i < r.entry.linked.length; i++) {
    const fa = failAge(r.entry.linked[i], nowMs);
    if (fa >= 0 && fa < FAIL_MS && (worst < 0 || fa < worst)) worst = fa;
  }
  if (worst >= 0) { g.globalAlpha = reduced ? 0.9 : 1 - worst / FAIL_MS; g.strokeStyle = C.failure; g.lineWidth = 2; box(g, c.x, c.y, c.w, c.h, 3); g.stroke(); }
  g.globalAlpha = r.hot ? 0.5 : 0.9; g.fillStyle = r.hot ? color : K.quiet; g.beginPath();
  for (let px = c.x + 8; px < c.x + c.w - 8; px += 8) { g.rect(px, c.y - 2, 3, 2); g.rect(px, c.y + c.h, 3, 2); }
  g.fill(); g.globalAlpha = stale ? 0.7 : 1;
  for (let i = 0; i < r.lines.length; i++) {
    const line = r.lines[i];
    g.font = line.bold ? BOLD : FONT;
    g.fillStyle = r.mode === 2 && r.entry.missing ? C.failure : line.bold || r.hot ? C.ink : C.dim;
    g.fillText(line.text, r.textX, line.y);
  }
  for (let i = 0; i < r.leds.length; i++) drawLed(g, r.leds[i], color, t, nowMs, reduced, stale);
  if (r.moreText) { g.globalAlpha = 1; g.font = FONT; g.fillStyle = C.dim; g.fillText(r.moreText, r.moreX, r.cy); }
  g.globalAlpha = 1;
}
function drawSection(g, s, t, nowMs, reduced) {
  const m = s.machine, color = m.color, st = m.stale;
  g.setLineDash(NO_DASH); g.lineWidth = 1;
  g.globalAlpha = st ? 0.6 : 1; g.fillStyle = K.board; box(g, s.x, s.y, s.w, s.h, 5); g.fill();
  g.globalAlpha = st ? 0.25 : 0.4; g.strokeStyle = color; g.stroke();
  g.globalAlpha = st ? 0.05 : 0.1; g.fillStyle = color; g.fillRect(s.x + 1, s.y + 1, s.w - 2, s.hdr - 1);
  g.globalAlpha = st ? 0.2 : 0.35; g.fillRect(s.x + 1, s.y + s.hdr, s.w - 2, 1);
  if (s.hatch) {
    const z = s.hatch;
    g.save(); g.beginPath(); g.rect(z.x, z.y, z.w, z.h); g.clip();
    g.globalAlpha = 1; g.strokeStyle = K.hatch; g.lineWidth = 1; g.beginPath();
    for (let x = z.x - z.h; x < z.x + z.w; x += 8) { g.moveTo(x, z.y + z.h); g.lineTo(x + z.h, z.y); }
    g.stroke(); g.restore();
  }
  g.globalAlpha = st ? 0.7 : 1; g.fillStyle = color; g.fillRect(s.x + 20, s.y + s.hdr / 2 - 4, 8, 8);
  g.font = BOLD; g.fillText(s.name, s.nameX, s.y + s.hdr / 2);
  g.font = FONT; g.fillStyle = C.dim; if (s.stats) g.fillText(s.stats, s.statsX, s.y + s.hdr / 2);
  g.globalAlpha = 1;
  for (let i = 0; i < s.loose.length; i++) drawLed(g, s.loose[i], color, t, nowMs, reduced, st);
  g.font = FONT; g.fillStyle = C.dim;
  if (s.looseMoreText) g.fillText(s.looseMoreText, s.looseMoreX, s.y + s.hdr / 2);
  if (s.moreText) g.fillText(s.moreText, s.moreX, s.y + s.hdr / 2);
  if (s.stamp) {
    g.strokeStyle = C.failure; g.lineWidth = 1.5; g.strokeRect(s.stamp.x + 0.5, s.stamp.y + 0.5, s.stamp.w - 1, s.stamp.h - 1);
    g.font = BOLD; g.fillStyle = C.failure; g.fillText('STALE', s.stamp.x + 5, s.stamp.y + s.stamp.h / 2);
  }
  if (s.note) { g.font = FONT; g.fillStyle = C.dim; for (let j = 0; j < s.note.lines.length; j++) g.fillText(s.note.lines[j], s.note.x, s.note.y + LINE_H / 2 + j * LINE_H); }
  g.globalAlpha = st ? 0.55 : 1;
  for (let i = 0; i < s.rows.length; i++) drawRow(g, s.rows[i], color, st, t, nowMs, reduced);
  for (let i = 0; i < s.pads.length; i++) {
    const p = s.pads[i], cy = p.y + p.h / 2;
    g.globalAlpha = st ? 0.55 : 1;
    if (p.gridCol === 0) { g.strokeStyle = C.faint; g.lineWidth = 1; g.setLineDash(DASH); seg(g, s.x + 10, cy, p.x, cy); g.setLineDash(NO_DASH); }
    g.fillStyle = K.pad; box(g, p.x, p.y, p.w, p.h, 3); g.fill();
    g.setLineDash(p.orphan ? DASH : NO_DASH); g.strokeStyle = p.entry.missing ? C.failure : p.orphan ? K.padEdge : K.quiet; g.lineWidth = 1; g.stroke();
    g.setLineDash(NO_DASH); g.font = FONT; g.fillStyle = p.entry.missing ? C.failure : C.dim; g.fillText(p.text, p.x + 7, cy);
  }
  g.globalAlpha = 1;
}
function legendIcon(g, icon, x, y) {
  g.globalAlpha = 1; g.lineWidth = 1; g.setLineDash(NO_DASH);
  if (icon === 'busy') { g.fillStyle = K.cyan; dot(g, x, y, 3.4); }
  else if (icon === 'wait') { g.fillStyle = C.wait; dot(g, x, y, 3.4); }
  else if (icon === 'idle') { g.fillStyle = C.idle; dot(g, x, y, 3); }
  else if (icon === 'packet') { g.strokeStyle = K.cyan; g.lineWidth = 2; seg(g, x - 6, y, x + 2, y); g.fillStyle = C.white; dot(g, x + 3, y, 2.2); }
  else if (icon === 'fail') { g.strokeStyle = C.failure; g.lineWidth = 1.5; g.beginPath(); g.arc(x, y, 5, 0, 6.283185307179586); g.stroke(); }
  else if (icon === 'pad') { g.strokeStyle = K.padEdge; g.setLineDash(DASH); g.strokeRect(x - 5.5, y - 4.5, 11, 9); g.setLineDash(NO_DASH); }
  else if (icon === 'missing') { g.font = BOLD; g.fillStyle = C.failure; g.fillText('!', x - 2, y); }
  else { g.strokeStyle = C.faint; g.beginPath(); g.arc(x, y, 3.5, 0, 6.283185307179586); g.stroke(); }
}
export function drawCircuit(g, model, G, nowMs, reduced) {
  const W = G.width, H = G.height, t = reduced ? 0 : nowMs / 1000, busY = G.busY, op = G.top.op;
  g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; g.setLineDash(NO_DASH); g.lineWidth = 1; g.lineDashOffset = 0;
  g.clearRect(0, 0, W, H); g.fillStyle = C.back; g.fillRect(0, 0, W, H);
  g.textBaseline = 'middle'; g.textAlign = 'left'; g.font = FONT;
  for (let i = 0; i < G.sections.length; i++) drawSection(g, G.sections[i], t, nowMs, reduced);
  // spines: each column's drop from the MAIN bus
  g.lineCap = 'round';
  for (let i = 0; i < G.columns.length; i++) {
    const c = G.columns[i];
    g.globalAlpha = 0.16; g.strokeStyle = K.cyan; g.lineWidth = 6; seg(g, c.x, c.top, c.x, c.bottom);
    g.globalAlpha = 1; g.strokeStyle = K.bus; g.lineWidth = 2.2; seg(g, c.x, c.top, c.x, c.bottom);
    if (!reduced) { g.setLineDash(DASH); g.lineDashOffset = -t * 70; g.strokeStyle = C.white; g.globalAlpha = 0.5; seg(g, c.x, c.top, c.x, c.bottom); g.setLineDash(NO_DASH); g.lineDashOffset = 0; }
    g.globalAlpha = 1; g.fillStyle = K.bus; dot(g, c.x, busY, 4);
  }
  // MAIN along the top edge
  g.globalAlpha = 1; g.font = MAIN_FONT; g.fillStyle = K.bus; g.fillText('MAIN', 8, 16);
  if (G.top.origin) { g.font = FONT; g.fillStyle = C.dim; g.fillText(G.top.origin, 8, 32); }
  g.globalAlpha = 0.2; g.strokeStyle = K.cyan; g.lineWidth = 8; seg(g, 6, busY, W - 6, busY);
  g.globalAlpha = 1; g.strokeStyle = K.bus; g.lineWidth = 3; seg(g, 6, busY, W - 6, busY);
  if (!reduced) { g.setLineDash(DASH); g.lineDashOffset = -t * 90; g.strokeStyle = C.white; g.globalAlpha = 0.7; seg(g, 6, busY, W - 6, busY); g.setLineDash(NO_DASH); g.lineDashOffset = 0; }
  // the operator: approvals waiting anywhere
  const p = reduced ? 1 : 0.55 + 0.45 * (0.5 + 0.5 * Math.sin(t * 4));
  if (op.lit) {
    g.globalAlpha = 0.12 + 0.12 * p; g.fillStyle = C.wait; box(g, op.x, op.y, op.w, op.h, 5); g.fill();
    g.globalAlpha = 1; g.strokeStyle = C.wait; g.lineWidth = 1.5; g.stroke();
    g.fillStyle = C.wait; dot(g, op.x + 16, op.y + 19, 6);
    g.font = OP_FONT; g.fillText(op.title, op.x + 30, op.y + 10);
    for (let i = 0; i < op.tags.length; i++) {
      const tg = op.tags[i];
      g.fillStyle = K.amberDark; box(g, tg.x, tg.y, tg.w, tg.h, 3); g.fill(); g.strokeStyle = C.review; g.lineWidth = 1; g.stroke();
      g.font = FONT; g.fillStyle = C.review; g.fillText(tg.text, tg.x + 5, tg.y + tg.h / 2);
    }
    if (op.more) { g.font = FONT; g.fillStyle = C.dim; g.fillText(op.more.text, op.more.x + 5, op.more.y + op.more.h / 2); }
  } else {
    g.globalAlpha = 1; g.fillStyle = '#080a12'; box(g, op.x, op.y, op.w, op.h, 5); g.fill(); g.strokeStyle = C.edge; g.lineWidth = 1; g.stroke();
    g.fillStyle = K.offLamp; dot(g, op.x + 16, op.y + 19, 6);
    g.font = OP_FONT; g.fillStyle = C.dim; g.fillText(op.title, op.x + 30, op.y + 12);
    g.font = FONT; g.fillStyle = C.faint; g.fillText(op.sub, op.x + 30, op.y + 28);
  }
  // packets: each tool event runs from the bus down the spine and along the trace to its LED
  if (!reduced) for (let i = 0; i < G.sections.length; i++) {
    const s = G.sections[i];
    if (s.machine.stale) continue;
    for (let j = 0; j < s.rows.length; j++) {
      const r = s.rows[j];
      for (let k = 0; k < r.leds.length; k++) {
        const a = r.leds[k].entry, age = a.flareAt === null ? -1 : nowMs - a.flareAt;
        if (age < 0 || age >= PACKET_MS) continue;
        const fa = failAge(a, nowMs), col = fa >= 0 && fa < FAIL_MS ? C.failure : s.machine.color, at = r.pathLen * age / PACKET_MS;
        g.fillStyle = col;
        for (let q = 6; q >= 1; q--) { pointAt(r, busY, at - q * 6); g.globalAlpha = 0.6 * (1 - q / 7); dot(g, PT.x, PT.y, 2.4); }
        pointAt(r, busY, at); g.globalAlpha = 0.3; dot(g, PT.x, PT.y, 7);
        g.globalAlpha = 1; g.fillStyle = C.white; dot(g, PT.x, PT.y, 2.6);
      }
    }
  }
  g.globalAlpha = 1;
  if (G.moreText) { g.font = FONT; g.fillStyle = C.dim; g.fillText(G.moreText, 8, H - G.legend.h - 9); }
  if (!G.sections.length && !G.moreMachines) { g.font = FONT; g.textAlign = 'center'; g.fillStyle = C.dim; g.fillText('No machines yet', W / 2, TOP + (H - TOP - G.legend.h) / 2); g.textAlign = 'left'; }
  const y0 = H - G.legend.h + 2;
  g.globalAlpha = 1; g.strokeStyle = C.edge; g.lineWidth = 1; seg(g, 0, y0 - 1.5, W, y0 - 1.5);
  for (let r = 0; r < G.legend.rows.length; r++) {
    const row = G.legend.rows[r], y = y0 + 10 + r * 16;
    for (let k = 0; k < row.items.length; k++) {
      const it = row.items[k];
      legendIcon(g, it.icon, it.x + 6, y);
      g.globalAlpha = 1; g.font = FONT; g.fillStyle = C.dim; g.fillText(it.text, it.x + 16, y);
    }
  }
}
// ---- end draw

export function mount(el, ctx) {
  return mountView(el, ctx, { id: 'circuit', name: 'Circuit', caption: 'main bus, worktree chips, agent LEDs',
    build: buildCircuit, layout: layoutCircuit, draw: drawCircuit, hit: hitCircuit });
}
