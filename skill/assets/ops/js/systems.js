// PW4 Systems: machine-first. Each machine is a star, each worktree a planet on an orbit around it (main checkout
// innermost, lanes, review clones, then temporary ones outermost) and each agent a moon of the worktree its `wt`
// links it to; agents with no link orbit the star. The live facts come from the Board's model (buildBoard), so
// Board, Systems and Circuit always agree. This file also holds the mount and model that Circuit shares.
// Only names, kinds, statuses, tool names and counts are drawn or listed (D8); the list is escaped.
import { buildBoard, ageText } from './board.js';
import { bindTapGuard } from './tap.js';
import { esc } from './fmt.js';

export const KIND_RANK = Object.freeze({ main: 0, linked: 1, clone: 2 });
// The collector reports main, linked and clone; anything else counts as a temporary worktree (outermost).
export const rankOf = kind => typeof kind === 'string' && Object.hasOwn(KIND_RANK, kind) ? KIND_RANK[kind] : 3;
const KIND_WORD = ['main checkout', 'lane worktree', 'clone', 'temporary worktree'];
export const FLARE_MS = 600, FAIL_MS = 20000;
export const C = Object.freeze({ ink: '#e8ecff', dim: '#8d96bf', edge: '#1c2340', faint: '#3a4268', orbit: '#252e56', cold: '#9aa6d6',
  idle: '#5d678f', wait: '#ffbd55', failure: '#ff5a6e', back: '#0b0b0b', panel: '#0a0d1c', planet: '#131a36', hollow: '#0c0f1d',
  white: '#ffffff', review: '#ffd21f' });
// Layout measures text with the advance of an 11px monospace character, so no canvas is needed to lay out.
export const CH = 6.7;
export const FONT = '11px ui-monospace, Menlo, monospace', BOLD = '700 11px ui-monospace, Menlo, monospace';
export const textWidth = s => s.length * CH;
export function fitText(s, maxW) {
  const str = s == null ? '' : String(s);
  if (textWidth(str) <= maxW) return str;
  const n = Math.floor(maxW / CH) - 1;
  return n >= 1 ? str.slice(0, n) + '…' : '';
}
// A short note may take two lines on a narrow cell rather than lose its words.
export function wrapText(s, maxW) {
  if (textWidth(s) <= maxW) return [s];
  const cut = s.lastIndexOf(' ', Math.floor(maxW / CH));
  return cut > 0 ? [s.slice(0, cut), fitText(s.slice(cut + 1), maxW)] : [fitText(s, maxW)];
}
const finite = x => typeof x === 'number' && Number.isFinite(x);
const moodOf = status => status === 'busy' ? 'busy' : status === 'wait' ? 'wait' : status === 'off' ? 'off' : 'idle';
const MOODS = ['busy', 'wait', 'idle', 'off'];

// ---------- the shared model: the Board's rows regrouped by worktree link ----------
export function viewModel(state, nowMs) {
  const board = buildBoard(state, nowMs);
  const counts = { machines: board.rows.length, agents: 0, busy: 0, wait: 0, idle: 0, off: 0, worktrees: 0, orphans: 0 };
  const machines = board.rows.map(r => {
    const c = { busy: 0, wait: 0, idle: 0, off: 0 };
    // A failure stamped ahead of the page clock (hub clock ahead) counts from now, as the Board's age clamp does (M3).
    const agents = r.all.map(p => {
      const failAt = finite(p.failAt) ? Math.min(p.failAt, nowMs) : null;
      return { ...p, failAt, mood: moodOf(p.status), wtLabel: null, failing: failAt !== null && nowMs - failAt < FAIL_MS };
    });
    const worktrees = r.bays.map((b, i) => ({ ...b, rank: rankOf(b.worktreeKind), order: i, linked: [] }))
      .sort((a, b) => a.rank - b.rank || a.order - b.order);
    const byId = new Map(worktrees.map(w => [w.id, w])), loose = [];
    for (const a of agents) {
      c[a.mood]++;
      if (a.mood === 'off') continue;
      const w = a.wt ? byId.get(a.wt) : null;
      if (w) { w.linked.push(a); a.wtLabel = w.label; } else loose.push(a);
    }
    for (const k of MOODS) counts[k] += c[k];
    counts.agents += agents.length; counts.worktrees += worktrees.length;
    counts.orphans += worktrees.filter(w => w.orphan).length;
    return { id: r.id, name: r.name, color: r.color, stale: r.stale, linksReported: r.linksReported,
      hasInventory: r.hasInventory, agents, loose, worktrees, counts: c };
  });
  return { machines, counts, summary: counts.machines + ' machines, ' + counts.agents + ' agents: ' + counts.busy + ' busy, '
    + counts.wait + ' waiting, ' + counts.idle + ' idle, ' + counts.off + ' off; ' + counts.worktrees + ' worktrees, '
    + counts.orphans + ' orphaned' };
}

const STATUS_WORD = { wait: 'waiting', off: 'off' };
const entryText = e => e.kind === 'bay'
  ? e.repo + ' / ' + e.name + ', ' + e.label + ', ' + KIND_WORD[e.rank] + (e.missing ? ', missing' : '')
    + (!e.linksReported ? ', links not reported' : e.orphan ? ', no agent' : ', ' + e.linked.length + ' agents') + ', ' + ageText(e.ageS)
  : e.name + ' on ' + e.machineName + ', ' + (STATUS_WORD[e.status] || e.status) + ', ' + e.stage
    + (e.wtLabel ? ', on ' + e.wtLabel : e.mood === 'off' ? '' : ', no worktree link') + (e.failing ? ', tool failed' : '')
    + (e.stale ? ', stale' : '') + (e.inferred ? ', inferred, not in records' : '');
export function mirrorHTML(model) {
  return model.entries.map(e => '<li><button type="button" data-board-key="' + esc(e.key)
    + '" aria-haspopup="dialog">' + esc(entryText(e)) + '</button></li>').join('');
}

// PW4b: planets are the main checkouts, every worktree with an agent and the three newest with none; the rest are
// grouped into one "+N idle worktrees" label, so a machine with forty folders never becomes a cloud of circles.
export const IDLE_PLANETS = 3;
const newest = (a, b) => (a.ageS ?? Infinity) - (b.ageS ?? Infinity) || a.order - b.order;
// Systems order: the star's own moons, then each planet from the inside out followed by its moons, the grouped
// worktrees (newest first), then off agents.
export function buildSystems(state, nowMs) {
  const m = viewModel(state, nowMs);
  for (const x of m.machines) {
    const idle = x.worktrees.filter(w => !w.linked.length && w.rank !== 0).sort(newest), shown = new Set(idle.slice(0, IDLE_PLANETS));
    x.planetWts = x.worktrees.filter(w => w.linked.length || w.rank === 0 || shown.has(w));
    x.grouped = idle.slice(IDLE_PLANETS);
  }
  m.entries = m.machines.flatMap(x => [...x.loose, ...x.planetWts.flatMap(w => [w, ...w.linked]), ...x.grouped,
    ...x.agents.filter(a => a.mood === 'off')]);
  return m;
}

// ---------- the shared mount: one canvas, a live summary and a focusable mirror list ----------
// The model and layout are rebuilt only on new data, a resize or once a second (ages and fades); the frame loop
// only draws. Taps go through the shared tap guard, so a scroll never opens a card.
export function mountView(el, ctx, spec) {
  const doc = el.ownerDocument;
  el.setAttribute('aria-label', 'Pipeline ' + spec.name);
  const root = doc.createElement('section'); root.className = 'pw-board pw-' + spec.id;
  root.setAttribute('aria-label', 'Pipeline ' + spec.name + ': ' + spec.caption);
  root.innerHTML = '<canvas aria-hidden="true"></canvas><p class="pw-summary" data-board-summary aria-live="polite" aria-atomic="true"></p>'
    + '<ol class="pw-a11y" aria-label="' + esc(spec.name + ' cards: agents and worktrees') + '"></ol>';
  el.append(root);
  const canvas = root.querySelector('canvas'), mirror = root.querySelector('ol'), summary = root.querySelector('[data-board-summary]');
  let w = el.clientWidth || 0, h = el.clientHeight || 0, state = null, model = null, geometry = null, html = '';
  let builtAt = -Infinity, resized = true, destroyed = false;
  const tokens = new Map();
  const token = key => { if (!tokens.has(key)) tokens.set(key, { key }); return tokens.get(key); };
  const resolve = e => {
    const button = e.target?.closest?.('[data-board-key]');
    if (button && mirror.contains(button)) return token(button.dataset.boardKey);
    if (e.target !== canvas || !geometry) return null;
    const rect = canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) * w / (rect.width || w), y = (e.clientY - rect.top) * h / (rect.height || h);
    const entry = spec.hit(geometry, x, y);
    return entry ? token(entry.key) : null;
  };
  const taps = bindTapGuard(root, resolve);
  const open = (target, keyboard) => {
    const entry = model?.entries.find(x => x.key === target?.key);
    if (!entry) return;
    const ref = { ...entry.ref, ...(keyboard ? { kbd: true } : {}) };
    if (ctx.openInspector) ctx.openInspector(ref); else ctx.select?.(ref);
  };
  const click = e => { const target = resolve(e); if (target && taps.accept(e, target)) open(target, e.detail === 0); };
  const key = e => {
    if (!['Enter', ' '].includes(e.key) || !e.target.closest?.('[data-board-key]')) return;
    e.preventDefault(); open(resolve(e), true);
  };
  root.addEventListener('click', click); root.addEventListener('keydown', key);
  function rebuild(s, now) {
    state = s; builtAt = now; resized = false;
    model = spec.build(s, now); geometry = spec.layout(model, w, h, geometry);
    const active = mirror.contains(doc.activeElement) ? doc.activeElement.dataset.boardKey : null;
    const next = mirrorHTML(spec.order ? { entries: spec.order(model, geometry) } : model);
    if (html !== next) {
      html = next; mirror.innerHTML = next;
      if (active) [...mirror.querySelectorAll('[data-board-key]')].find(b => b.dataset.boardKey === active)?.focus({ preventScroll: true });
    }
    if (summary.textContent !== model.summary) summary.textContent = model.summary;
    const keys = new Set(model.entries.map(e => e.key));
    for (const k of tokens.keys()) if (!keys.has(k)) tokens.delete(k);
  }
  function render(s) {
    if (destroyed || !s) return;
    const now = ctx.now ? ctx.now() : Date.now(), reduced = !!ctx.reducedMotion?.();
    if (s !== state || !model || resized || !(now - builtAt < 1000)) rebuild(s, now);
    const dpr = ctx.dpr ? ctx.dpr() : 1, cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const g = canvas.getContext('2d');
    if (g && w > 0 && h > 0) { g.setTransform(dpr, 0, 0, dpr, 0, 0); spec.draw(g, model, geometry, now, reduced); }
    if (!doc.hidden && !reduced) ctx.invalidate?.('pulses');
  }
  return { render,
    resize(width, height) { w = Math.max(0, width || 0); h = Math.max(0, height || 0); resized = true; if (state) render(state); },
    destroy() { destroyed = true; taps.destroy(); tokens.clear(); root.removeEventListener('click', click); root.removeEventListener('keydown', key); root.remove(); },
    model: () => model, geometry: () => geometry, state: () => state };
}

// ---------- shared layout helpers ----------
export function legendRows(items, width) {
  const rows = [], gap = 12, max = width - 16;
  let row = [], x = 0;
  for (const [icon, text] of items) {
    const iw = 16 + textWidth(text);
    if (x + iw > max && row.length) { rows.push({ items: row, w: x - gap }); row = []; x = 0; }
    row.push({ icon, text, x }); x += iw + gap;
  }
  if (row.length) rows.push({ items: row, w: x - gap });
  for (const r of rows) { const ox = Math.max(8, (width - r.w) / 2); for (const it of r.items) it.x += ox; }
  return { rows, h: rows.length * 16 + 6 };
}
export const circleHitsBox = (cx, cy, r, b) => {
  const nx = cx < b.x ? b.x : cx > b.x + b.w ? b.x + b.w : cx, ny = cy < b.y ? b.y : cy > b.y + b.h ? b.y + b.h : cy;
  return (cx - nx) ** 2 + (cy - ny) ** 2 < r * r;
};
const boxesOverlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// ---------- Systems layout ----------
const TAU = Math.PI * 2, GOLD = 2.39996, PLANET_R = [5.6, 5, 4.4, 4], RING_ORDER = ['wait', 'idle', 'busy'];
const SYS_LEGEND = [['busy', 'busy'], ['wait', 'waiting'], ['idle', 'idle'], ['fail', 'tool fail'], ['orphan', 'orphan'],
  ['missing', 'missing'], ['off', 'off']];
const SPEED = { wait: 0, idle: 0.16, busy: 1.7 }, STAR_GAP = 6;
const LINE_H = 14;

// Moons in rings around a body: waiting innermost, then idle, busy outermost. A full ring keeps its last slots for nobody: +N.
function rings(list, base, mr, gap, phase) {
  const out = [];
  let k = 0, hidden = 0;
  for (const mood of RING_ORDER) {
    const members = list.filter(a => a.mood === mood);
    if (!members.length) continue;
    const rr = base + 2 + mr + k * gap, cap = Math.max(1, Math.floor(TAU * rr / (2 * mr + 1.5)));
    const shown = members.slice(0, cap); hidden += members.length - shown.length;
    const n = shown.length, step = mood === 'wait' ? Math.min(TAU / n, Math.max(0.75, (2 * mr + 1.5) / rr)) : TAU / n;
    shown.forEach((a, j) => out.push({ entry: a, mood, rr, r: mood === 'idle' ? mr * 0.85 : mr, speed: SPEED[mood],
      a0: mood === 'wait' ? -Math.PI / 2 + (j - (n - 1) / 2) * step : phase * (mood === 'busy' ? 1.3 : 0.7) + j * step }));
    k++;
  }
  return { moons: out, hidden, ext: k ? base + 2 + mr + (k - 1) * gap + mr + 1 : base + 1 };
}

function arrange(sq, counts, area, gap, minW) {
  const rects = [], rowMax = [];
  let i = 0, total = 0;
  for (const n of counts) { let mx = 0; for (let j = 0; j < n; j++) mx = Math.max(mx, sq[i + j]); rowMax.push(mx); total += mx; i += n; }
  const availH = area.h - gap * (counts.length - 1);
  let y = area.y; i = 0;
  counts.forEach((n, r) => {
    const rh = availH * rowMax[r] / total, availW = area.w - gap * (n - 1);
    let widths = sq.slice(i, i + n), sum = widths.reduce((a, b) => a + b, 0);
    widths = widths.map(v => availW * v / sum);
    // One pass keeps a quiet system at its minimum width; the busy ones share the rest.
    const small = widths.map(v => v < minW && availW >= minW * n);
    if (small.some(Boolean)) {
      const rest = availW - minW * small.filter(Boolean).length, big = sq.slice(i, i + n).reduce((a, v, j) => a + (small[j] ? 0 : v), 0);
      widths = widths.map((v, j) => small[j] ? minW : rest * sq[i + j] / big);
    }
    let x = area.x;
    for (let j = 0; j < n; j++) { rects.push({ x, y, w: widths[j], h: rh }); x += widths[j] + gap; }
    y += rh + gap; i += n;
  });
  return rects;
}

function layoutCell(m, rect, index, compact, reserveMore) {
  const { x, y, w, h } = rect, HDR = 18;
  const body = { x: x + 3, y: y + HDR + 1, w: w - 6, h: h - HDR - 4 };
  const s = Math.max(0.8, Math.min(1.8, Math.min(w, h * 1.3) / 230)), mr = Math.max(3, 3 * s), gap = 2 * mr + 2;
  const c = m.counts, live = c.busy + c.wait + c.idle, act = live ? (c.busy + c.wait) / live : 0;
  const sr = m.stale ? 5 * s : (5 + 4 * act) * s, cx = x + w / 2;
  // Unlinked agents orbit the star on visible rings, clear of its disc and glow core (never specks on the star).
  const star = rings(m.loose, sr + STAR_GAP, mr, gap, index * 0.9), core = star.ext + 1;
  const name = fitText(m.name.toUpperCase(), Math.min(body.w - 8, 180));
  const noteText = !m.hasInventory ? 'branch data not available' : !m.worktrees.length ? 'no worktrees'
    : !m.linksReported ? 'links not reported' : null;
  const note = noteText ? wrapText(noteText, body.w - 8) : null;
  const grouped = (m.grouped || []).length, groupText = grouped ? fitText('+' + grouped + (m.linksReported ? ' idle worktrees' : ' worktrees'), body.w - 8) : '';
  // R164-S1: the bottom "+N idle worktrees" row is kept free too, so the star's name never sits on it.
  const below = LINE_H + 1 + (note ? note.length * LINE_H : 0) + (groupText ? LINE_H : 0);
  const cy = Math.max(body.y + core + 1, Math.min(body.y + body.h / 2 - below / 2, body.y + body.h - core - below - 1));
  const nameBox = { x: cx - textWidth(name) / 2 - 3, y: cy + core + 1, w: textWidth(name) + 6, h: LINE_H, text: name };
  const noteW = note ? Math.max(...note.map(textWidth)) : 0;
  const noteBox = note ? { x: cx - noteW / 2 - 3, y: nameBox.y + LINE_H, w: noteW + 6, h: note.length * LINE_H, text: noteText, lines: note } : null;
  // The ring's "+N" (M1): moons a full ring or an unplaced planet could not show. Its place beside the outer ring is
  // kept free before the planets are placed.
  const ringBox = reserveMore ? { x: cx + core + 2, y: cy - LINE_H / 2, w: textWidth('+' + reserveMore) + 6, h: LINE_H } : null;
  // On a cell too short for that, the label takes the first body corner clear of the star, its name, note and "+N".
  let idleMore = null;
  for (const text of groupText ? [groupText, '+' + grouped] : []) {
    const lw = textWidth(text) + 6, xs = [body.x + 2, body.x + body.w - 2 - lw], ys = [body.y + body.h - LINE_H, body.y];
    for (const [bx, by] of [[xs[0], ys[0]], [xs[1], ys[0]], [xs[0], ys[1]], [xs[1], ys[1]]]) {
      const b = { x: bx, y: by, w: lw, h: LINE_H, text, n: grouped };
      if (!circleHitsBox(cx, cy, core, b) && ![nameBox, noteBox, ringBox].some(o => o && boxesOverlap(o, b))) { idleMore = b; break; }
    }
    if (idleMore) break;
  }
  const boxes = [nameBox, noteBox, idleMore, ringBox].filter(Boolean);
  const moons = star.moons.map(o => ({ kind: 'moon', ...o, cx, cy, x: 0, y: 0, planet: null }));
  const cell = { machine: m, x, y, w, h, body, star: { x: cx, y: cy, r: sr }, core, name: nameBox, note: noteBox, idleMore, ringMore: null,
    starRings: [...new Set(star.moons.map(o => o.rr))], planets: [], moons, more: 0, moonsMore: star.hidden, header: [], stamp: null, moreText: '', moreX: 0, mr };
  // Planets: orbit radii spaced by each planet's extent; each takes the golden-angle slot nearest it that is clear.
  const list = (m.planetWts || m.worktrees).map(wt => {
    const r = PLANET_R[wt.rank] * s, ring = rings(wt.linked, r, mr, gap, wt.order + index);
    return { wt, r, ring, ext: ring.ext };
  });
  if (list.length) {
    const eMax = Math.max(...list.map(p => p.ext));
    let ryO = Math.min(cy - body.y, body.y + body.h - cy) - eMax - 2, rxO = body.w / 2 - eMax - 2;
    if (rxO > ryO * 2.3) rxO = ryO * 2.3;
    if (ryO > rxO) ryO = rxO;
    const e0 = list[0].ext, nameHalf = nameBox.w / 2;
    const ryI = Math.min(core + e0 + 4, Math.max(ryO, 0)), rxI = Math.min(Math.max(core + e0 + 4, nameHalf + e0 + 4), Math.max(rxO, 0));
    let cum = 0; const us = [0];
    for (let k = 1; k < list.length; k++) { cum += list[k - 1].ext + list[k].ext; us.push(cum); }
    list.forEach((p, k) => {
      const u = list.length > 1 ? us[k] / cum : 0, rx = Math.max(rxI, rxI + u * (rxO - rxI)), ry = Math.max(ryI, ryI + u * (ryO - ryI));
      const t0 = -Math.PI / 2 + 0.9 + index * 0.9 + k * GOLD;
      for (let j = 0; j < 24; j++) {
        const th = t0 + (j % 2 ? 1 : -1) * Math.ceil(j / 2) * 0.26, px = cx + rx * Math.cos(th), py = cy + ry * Math.sin(th), e = p.ext;
        if (px - e < body.x || px + e > body.x + body.w || py - e < body.y || py + e > body.y + body.h) continue;
        if (Math.hypot(px - cx, py - cy) < e + core) continue;
        if (boxes.some(b => circleHitsBox(px, py, e, b))) continue;
        if (cell.planets.some(q => Math.hypot(px - q.x, py - q.y) < e + q.ext)) continue;
        const planet = { kind: 'planet', entry: p.wt, x: px, y: py, r: p.r, ext: e, rx, ry, label: null, hiddenMoons: p.ring.hidden,
          busy: p.wt.linked.some(a => a.mood === 'busy'), failing: p.wt.linked.some(a => a.failing) };
        cell.planets.push(planet);
        for (const o of p.ring.moons) moons.push({ kind: 'moon', ...o, cx: px, cy: py, x: 0, y: 0, planet });
        return;
      }
      cell.more++; cell.moonsMore += p.wt.linked.length;
    });
  }
  if (cell.moonsMore && ringBox) cell.ringMore = { ...ringBox, w: textWidth('+' + cell.moonsMore) + 6, n: cell.moonsMore, text: '+' + cell.moonsMore };
  for (const o of moons) { o.x = o.cx + o.rr * Math.cos(o.a0); o.y = o.cy + o.rr * Math.sin(o.a0); }
  placeLabels(cell, boxes, compact);
  // Header: counts on the left; the hidden-planet count and the stale stamp on the right.
  let right = x + w - 6;
  if (m.stale) { const sw = textWidth('STALE') + 10; cell.stamp = { x: right - sw, y: y + 3, w: sw, h: LINE_H }; right -= sw + 6; }
  if (cell.more) { cell.moreText = '+' + cell.more; right -= textWidth(cell.moreText); cell.moreX = right; right -= 6; }
  let hx = x + 8;
  for (const mood of MOODS) {
    if (!c[mood]) continue;
    const text = String(c[mood]), iw = 10 + textWidth(text);
    if (hx + iw > right) break;
    cell.header.push({ mood, text, x: hx }); hx += iw + 8;
  }
  return cell;
}
// Lays a cell out; when moons are left over (a full ring, an unplaced planet), again with room kept for their "+N".
function layoutCellWithMore(m, rect, index, compact) {
  const first = layoutCell(m, rect, index, compact, 0);
  return first.moonsMore ? layoutCell(m, rect, index, compact, Math.max(first.moonsMore, 99)) : first;
}

function placeLabels(cell, fixed, compact) {
  const { body, planets } = cell, placed = fixed.slice(), tight = Math.min(cell.w, cell.h) < 150;
  const maxW = Math.max(56, Math.min(170, cell.w * 0.44));
  const level = p => p.failing || p.entry.linked.some(a => a.mood === 'wait') ? 0 : p.busy ? 1 : p.entry.linked.length ? 2 : p.entry.orphan ? 3 : 4;
  const fits = (p, lines, strict) => {
    const lw = Math.max(...lines.map(textWidth)) + 6, lh = lines.length * LINE_H;
    if (lw > body.w || lh > body.h) return null;
    for (let c = 0; c < 8; c++) {
      const d = strict ? p.ext + 1 : p.r + 3, dd = d * 0.72;
      let x = [p.x + d, p.x - d - lw, p.x - lw / 2, p.x - lw / 2, p.x + dd, p.x - dd - lw, p.x + dd, p.x - dd - lw][c];
      let y = [p.y - lh / 2, p.y - lh / 2, p.y + d, p.y - d - lh, p.y + dd, p.y - dd - lh, p.y - dd - lh, p.y + dd][c];
      x = Math.max(body.x, Math.min(x, body.x + body.w - lw)); y = Math.max(body.y, Math.min(y, body.y + body.h - lh));
      const box = { x, y, w: lw, h: lh, lines };
      if (placed.some(b => boxesOverlap(b, box))) continue;
      if (circleHitsBox(cell.star.x, cell.star.y, cell.core, box)) continue;
      if (planets.some(q => circleHitsBox(q.x, q.y, strict ? q === p ? Math.max(q.ext - 0.5, q.r + 2) : q.ext : q.r + 2, box))) continue;
      return box;
    }
    return null;
  };
  for (let lvl = 0; lvl < 5; lvl++) for (const p of planets) {
    if (level(p) !== lvl || (lvl === 4 && (tight || compact))) continue;
    const w = p.entry, base = (w.missing ? '! ' : '') + w.label + (p.hiddenMoons ? ' +' + p.hiddenMoons : '');
    const tries = [];
    if (w.orphan) {
      const age = 'no agent · ' + ageText(w.ageS), first = fitText(base, maxW);
      if (first && !tight) tries.push([[first, fitText(age, Math.max(maxW, textWidth(age)))], true], [[first, age], false]);
      tries.push([[age], true], [[age], false]);
    } else {
      const first = fitText(base, maxW), short = fitText(base, Math.max(maxW * 0.6, textWidth(base.slice(0, 5)) + CH));
      if (first) tries.push([[first], true], [[first], false]);
      if (short && short !== first) tries.push([[short], false]);
    }
    for (const [lines, strict] of tries) {
      if (lines.some(l => !l)) continue;
      const box = fits(p, lines, strict);
      if (box) { p.label = box; placed.push(box); break; }
    }
  }
}

export function layoutSystems(model, width, height, prev) {
  const w = Math.max(0, width), h = Math.max(0, height), compact = w < 520, GAP = 6, TOP = 24;
  const legend = legendRows(SYS_LEGEND, w);
  const minW = compact ? 150 : 180, minH = compact ? 118 : 140, n = model.machines.length;
  const area = { x: 4, y: TOP, w: Math.max(0, w - 8), h: Math.max(0, h - TOP - legend.h - 2) };
  const maxCols = Math.max(1, Math.floor((area.w + GAP) / (minW + GAP)));
  let maxRows = Math.max(1, Math.floor((area.h + GAP) / (minH + GAP))), visible = n;
  if (n > maxCols * maxRows) { area.h = Math.max(0, area.h - 16); maxRows = Math.max(1, Math.floor((area.h + GAP) / (minH + GAP))); visible = maxCols * maxRows; }
  if (area.h < 60 || area.w < 60) visible = 0;
  const shown = model.machines.slice(0, visible);
  const weight = m => m.stale ? 1 : 1.2 + 0.25 * (m.planetWts || m.worktrees).length + m.counts.busy + 1.2 * m.counts.wait + 0.35 * m.counts.idle;
  let sq = shown.map(m => Math.sqrt(weight(m)));
  const top = Math.max(0, ...sq); sq = sq.map(v => Math.max(v, top * 0.5));
  const candidates = [];
  for (let r = 1; r <= Math.min(visible, maxRows); r++) {
    const counts = Array.from({ length: r }, (_, i) => Math.floor(visible / r) + (i < visible % r ? 1 : 0));
    if (counts[0] > maxCols) continue;
    const rects = arrange(sq, counts, area, GAP, minW);
    const score = rects.reduce((a, b, i) => a + sq[i] * Math.min(b.w, b.h * 1.8) - (b.w < minW - .01 || b.h < minH - .01 ? 400 : 0), 0);
    candidates.push({ rows: r, score, rects });
  }
  let pick = candidates.reduce((a, b) => !a || b.score > a.score ? b : a, null);
  // Hysteresis: the systems regroup only for a clear win, so a status flip never reshuffles the sky.
  const kept = prev && prev.width === w && prev.height === h && prev.visible === visible && prev.pick
    ? candidates.find(c => c.rows === prev.pick.rows) : null;
  if (kept && pick && pick.score <= kept.score * 1.12 + 1) pick = kept;
  const cells = pick ? shown.map((m, i) => layoutCellWithMore(m, pick.rects[i], i, compact)) : [];
  const waiting = model.counts.wait;
  const you = waiting ? waiting + (compact ? ' waiting on you' : waiting === 1 ? ' approval waiting on you' : ' approvals waiting on you')
    : 'no approvals waiting';
  const moreMachines = n - visible;
  return { width: w, height: h, compact, top: TOP, legend, cells, visible, moreMachines,
    moreText: moreMachines ? fitText('+' + moreMachines + ' machines · keyboard list has all', w - 16) : '',
    you: { text: fitText(you, w - 60), x: (w - textWidth(fitText(you, w - 60)) - 18) / 2, n: waiting },
    items: cells.flatMap(c => [...c.moons, ...c.planets]), pick: pick ? { rows: pick.rows } : null,
    candidates: candidates.map(({ rows, score }) => ({ rows, score })) };
}

export function hitSystems(G, x, y) {
  let best = null, score = 1;
  for (const c of G.cells) {
    if (x < c.x || x > c.x + c.w || y < c.y || y > c.y + c.h) continue;
    for (const o of c.moons) { const d = Math.hypot(x - o.x, y - o.y) / Math.max(11, o.r + 6); if (d < score) { score = d; best = o.entry; } }
    for (const p of c.planets) { const d = Math.hypot(x - p.x, y - p.y) / Math.max(11, p.r + 4); if (d < score) { score = d; best = p.entry; } }
    if (!best) for (const p of c.planets) if (p.label && x >= p.label.x && x <= p.label.x + p.label.w && y >= p.label.y && y <= p.label.y + p.label.h) return p.entry;
  }
  return best;
}

export const DASH = [3, 4], NO_DASH = [];
// ---- draw: no allocation below this line until "end draw": every string, list and colour comes from layout.
function disc(g, x, y, r) { g.beginPath(); g.arc(x, y, r, 0, TAU); }
function legendIcon(g, icon, x, y, color) {
  g.globalAlpha = 1; g.lineWidth = 1; g.setLineDash(NO_DASH);
  if (icon === 'busy') { g.fillStyle = color; disc(g, x, y, 3.2); g.fill(); }
  else if (icon === 'wait') { g.fillStyle = C.wait; disc(g, x, y, 3.2); g.fill(); }
  else if (icon === 'idle') { g.fillStyle = C.idle; disc(g, x, y, 2.8); g.fill(); }
  else if (icon === 'fail') { g.strokeStyle = C.failure; disc(g, x, y, 5); g.stroke(); g.fillStyle = C.failure; disc(g, x, y, 2.4); g.fill(); }
  else if (icon === 'orphan') { g.strokeStyle = C.cold; g.setLineDash(DASH); disc(g, x, y, 5); g.stroke(); g.setLineDash(NO_DASH); }
  else if (icon === 'missing') { g.font = BOLD; g.fillStyle = C.failure; g.textAlign = 'center'; g.fillText('!', x, y); g.textAlign = 'left'; }
  else { g.strokeStyle = C.dim; disc(g, x, y, 3.5); g.stroke(); }
}
export function drawLegend(g, legend, width, height, color) {
  const y0 = height - legend.h + 2;
  g.globalAlpha = 1; g.strokeStyle = C.edge; g.lineWidth = 1; g.beginPath(); g.moveTo(0, y0 - 1.5); g.lineTo(width, y0 - 1.5); g.stroke();
  g.textBaseline = 'middle';
  for (let r = 0; r < legend.rows.length; r++) {
    const row = legend.rows[r], y = y0 + 4 + r * 16 + 6;
    for (let k = 0; k < row.items.length; k++) {
      const it = row.items[k];
      legendIcon(g, it.icon, it.x + 6, y, color);
      g.globalAlpha = 1; g.font = FONT; g.fillStyle = C.dim; g.textAlign = 'left'; g.fillText(it.text, it.x + 16, y);
    }
  }
}
function drawMoon(g, o, color, stale, t, nowMs, reduced) {
  const a = o.a0 + o.speed * t, e = o.entry;
  o.x = o.cx + o.rr * Math.cos(a); o.y = o.cy + o.rr * Math.sin(a);
  const failAge = e.failAt === null ? -1 : nowMs - e.failAt, failing = failAge >= 0 && failAge < FAIL_MS;
  const flareAge = e.flareAt === null ? -1 : nowMs - e.flareAt;
  g.setLineDash(NO_DASH);
  if (o.mood === 'busy' && !reduced) {
    g.strokeStyle = color; g.lineWidth = o.r * 0.9; g.globalAlpha = stale ? 0.1 : 0.3;
    g.beginPath(); g.arc(o.cx, o.cy, o.rr, a - 0.9, a - 0.1); g.stroke();
  }
  if (o.mood === 'busy' && !stale) { g.globalAlpha = 0.18; g.fillStyle = color; disc(g, o.x, o.y, o.r * 2.4); g.fill(); }
  if (o.mood === 'wait') {
    const p = reduced ? 0.6 : 0.5 + 0.5 * Math.sin(t * 3 + o.a0);
    g.globalAlpha = 0.35 + 0.5 * p; g.strokeStyle = C.wait; g.lineWidth = 1.3;
    disc(g, o.x, o.y, o.r + 2.5 + p * 2.5); g.stroke();
  }
  g.globalAlpha = stale ? 0.5 : o.mood === 'idle' && !failing ? 0.8 : 1;
  g.fillStyle = failing ? C.failure : o.mood === 'busy' ? color : o.mood === 'wait' ? C.wait : C.idle;
  disc(g, o.x, o.y, o.r); g.fill();
  if (failing) {
    const left = 1 - failAge / FAIL_MS;
    g.strokeStyle = C.failure; g.lineWidth = 1.8; g.globalAlpha = reduced ? 0.9 : left;
    disc(g, o.x, o.y, o.r + 3 + (reduced ? 2 : (1 - left) * 6)); g.stroke();
  } else if (!stale && !reduced && flareAge >= 0 && flareAge < FLARE_MS) {
    const left = 1 - flareAge / FLARE_MS;
    g.strokeStyle = C.white; g.lineWidth = 1.2; g.globalAlpha = 0.9 * left;
    disc(g, o.x, o.y, o.r + 2 + (1 - left) * 10); g.stroke();
  }
  g.globalAlpha = 1;
}
export function drawSystems(g, model, G, nowMs, reduced) {
  const W = G.width, H = G.height, t = reduced ? 0 : nowMs / 1000;
  g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; g.setLineDash(NO_DASH); g.lineWidth = 1;
  g.clearRect(0, 0, W, H); g.fillStyle = C.back; g.fillRect(0, 0, W, H);
  g.textBaseline = 'middle'; g.textAlign = 'left'; g.font = FONT;
  for (let i = 0; i < G.cells.length; i++) {
    const c = G.cells[i], m = c.machine, color = m.color, stale = m.stale;
    g.globalAlpha = 1; g.fillStyle = C.panel; g.fillRect(c.x, c.y, c.w, c.h);
    g.strokeStyle = C.edge; g.lineWidth = 1; g.strokeRect(c.x + 0.5, c.y + 0.5, c.w - 1, c.h - 1);
    g.strokeStyle = color; g.globalAlpha = stale ? 0.35 : 0.7; g.lineWidth = 1.5; g.beginPath();
    g.moveTo(c.x + 1, c.y + 10); g.lineTo(c.x + 1, c.y + 1); g.lineTo(c.x + 10, c.y + 1);
    g.moveTo(c.x + c.w - 10, c.y + c.h - 1); g.lineTo(c.x + c.w - 1, c.y + c.h - 1); g.lineTo(c.x + c.w - 1, c.y + c.h - 10); g.stroke();
    // header counts: busy, waiting, idle, off
    g.font = FONT; g.lineWidth = 1.2;
    for (let k = 0; k < c.header.length; k++) {
      const it = c.header[k], hy = c.y + 10;
      g.globalAlpha = stale ? 0.7 : 1;
      disc(g, it.x + 3.5, hy, 3.5);
      if (it.mood === 'off') { g.strokeStyle = C.dim; g.stroke(); }
      else { g.fillStyle = it.mood === 'busy' ? color : it.mood === 'wait' ? C.wait : C.idle; g.fill(); }
      g.fillStyle = it.mood === 'off' ? C.dim : C.ink; g.fillText(it.text, it.x + 10, hy);
    }
    if (c.moreText) { g.globalAlpha = 1; g.fillStyle = C.dim; g.fillText(c.moreText, c.moreX, c.y + 10); }
    if (c.stamp) {
      g.globalAlpha = 0.9; g.strokeStyle = C.failure; g.lineWidth = 1; g.strokeRect(c.stamp.x + 0.5, c.stamp.y + 0.5, c.stamp.w - 1, c.stamp.h - 1);
      g.font = BOLD; g.fillStyle = C.failure; g.fillText('STALE', c.stamp.x + 5, c.stamp.y + c.stamp.h / 2); g.font = FONT;
    }
    // orbits
    g.lineWidth = 1;
    for (let k = 0; k < c.planets.length; k++) {
      const p = c.planets[k], orphan = p.entry.orphan;
      g.globalAlpha = stale ? 0.5 : p.busy ? 0.45 : 1;
      g.strokeStyle = p.busy && !stale ? color : orphan ? C.faint : C.orbit;
      g.setLineDash(orphan ? DASH : NO_DASH);
      g.beginPath(); g.ellipse(c.star.x, c.star.y, p.rx, p.ry, 0, 0, TAU); g.stroke();
    }
    g.setLineDash(NO_DASH);
    // the star's own moon rings: thin and visible, like the planets' orbits
    g.lineWidth = 1; g.strokeStyle = C.orbit; g.globalAlpha = stale ? 0.5 : 1;
    for (let k = 0; k < c.starRings.length; k++) { disc(g, c.star.x, c.star.y, c.starRings[k]); g.stroke(); }
    // star
    if (!stale) { g.globalAlpha = 0.12; g.fillStyle = color; disc(g, c.star.x, c.star.y, c.star.r * 3); g.fill(); }
    g.globalAlpha = stale ? 0.55 : 1; g.fillStyle = color; disc(g, c.star.x, c.star.y, c.star.r); g.fill();
    if (!stale) { g.fillStyle = C.white; g.globalAlpha = 0.85; disc(g, c.star.x, c.star.y, c.star.r * 0.45); g.fill(); }
    // planets
    for (let k = 0; k < c.planets.length; k++) {
      const p = c.planets[k], e = p.entry, orphan = e.orphan;
      if (p.busy && !stale) { g.globalAlpha = 0.16; g.fillStyle = color; disc(g, p.x, p.y, p.r * 3); g.fill(); }
      g.globalAlpha = stale ? 0.55 : 1;
      disc(g, p.x, p.y, p.r); g.fillStyle = orphan ? C.hollow : C.planet; g.fill();
      g.setLineDash(orphan ? DASH : NO_DASH); g.lineWidth = orphan ? 1 : 1.6;
      g.strokeStyle = e.missing || p.failing ? C.failure : orphan ? C.cold : color;
      g.globalAlpha = stale ? 0.5 : orphan ? 0.7 : p.busy || e.linked.length ? 1 : 0.6;
      g.stroke(); g.setLineDash(NO_DASH);
      if (e.rank === 0) { g.globalAlpha = stale ? 0.35 : 0.6; g.strokeStyle = color; g.lineWidth = 1; g.beginPath(); g.ellipse(p.x, p.y, p.r * 1.9, p.r * 0.55, -0.35, 0, TAU); g.stroke(); }
    }
    for (let k = 0; k < c.moons.length; k++) drawMoon(g, c.moons[k], color, stale, t, nowMs, reduced);
    // star name and note, on a dark backing
    g.globalAlpha = 1; g.fillStyle = C.back; g.fillRect(c.name.x, c.name.y, c.name.w, c.name.h);
    g.font = BOLD; g.textAlign = 'center'; g.globalAlpha = stale ? 0.7 : 1; g.fillStyle = color;
    g.fillText(c.name.text, c.star.x, c.name.y + c.name.h / 2);
    if (c.note) {
      g.font = FONT; g.globalAlpha = 1; g.fillStyle = C.dim;
      for (let j = 0; j < c.note.lines.length; j++) g.fillText(c.note.lines[j], c.star.x, c.note.y + LINE_H / 2 + j * LINE_H);
    }
    g.textAlign = 'left'; g.font = FONT;
    if (c.idleMore) { g.globalAlpha = stale ? 0.65 : 1; g.fillStyle = C.dim; g.fillText(c.idleMore.text, c.idleMore.x + 3, c.idleMore.y + LINE_H / 2); }
    if (c.ringMore) { g.globalAlpha = 1; g.fillStyle = C.back; g.fillRect(c.ringMore.x, c.ringMore.y, c.ringMore.w, c.ringMore.h);
      g.fillStyle = C.dim; g.fillText(c.ringMore.text, c.ringMore.x + 3, c.ringMore.y + LINE_H / 2); }
    // planet labels
    for (let k = 0; k < c.planets.length; k++) {
      const p = c.planets[k], l = p.label, e = p.entry;
      if (!l) continue;
      g.globalAlpha = 1; g.fillStyle = C.back; g.fillRect(l.x, l.y, l.w, l.h);
      g.globalAlpha = stale ? 0.65 : 1;
      for (let j = 0; j < l.lines.length; j++) {
        g.fillStyle = j ? C.cold : e.missing || p.failing ? C.failure : p.busy ? C.ink : e.orphan ? C.dim : C.dim;
        g.fillText(l.lines[j], l.x + 3, l.y + LINE_H / 2 + j * LINE_H);
      }
    }
  }
  // YOU: the approvals waiting anywhere
  const you = G.you, yx = you.x + 7, yy = 12, pulse = reduced ? 0.6 : 0.5 + 0.5 * Math.sin(t * 4);
  g.globalAlpha = 0.9; g.strokeStyle = C.edge; g.lineWidth = 1; g.beginPath(); g.moveTo(0, G.top - 2.5); g.lineTo(W, G.top - 2.5); g.stroke();
  if (you.n) { g.globalAlpha = 0.3 + 0.6 * (1 - pulse); g.strokeStyle = C.wait; g.lineWidth = 1.4; disc(g, yx, yy, 7 + pulse * 4); g.stroke(); }
  g.globalAlpha = 1; g.fillStyle = you.n ? C.wait : C.faint;
  g.beginPath(); g.moveTo(yx, yy - 6); g.lineTo(yx + 6, yy); g.lineTo(yx, yy + 6); g.lineTo(yx - 6, yy); g.closePath(); g.fill();
  g.font = FONT; g.fillStyle = you.n ? C.ink : C.dim; g.fillText(you.text, you.x + 18, yy);
  if (G.moreText) { g.fillStyle = C.dim; g.fillText(G.moreText, 8, H - G.legend.h - 9); }
  if (!G.cells.length && !G.moreMachines) { g.textAlign = 'center'; g.fillStyle = C.dim; g.fillText('No machines yet', W / 2, G.top + (H - G.top - G.legend.h) / 2); g.textAlign = 'left'; }
  drawLegend(g, G.legend, W, H, model.machines.length ? model.machines[0].color : C.dim);
  g.globalAlpha = 1;
}
// ---- end draw

export function mount(el, ctx) {
  return mountView(el, ctx, { id: 'systems', name: 'Systems', caption: 'machines as stars, worktrees as planets, agents as moons',
    build: buildSystems, layout: layoutSystems, draw: drawSystems, hit: hitSystems });
}
