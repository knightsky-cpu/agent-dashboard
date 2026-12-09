// PW4 / PW4b Circuit: git-first, as the workshop drew it. The MAIN bus runs along the top edge with the operator card at
// the top right. Machines are boards in a grid (one column on the outer screen, two on the Duo's inner screen, up to four
// on a desktop), busiest first, each as tall as its content. Each worktree with agents (and the main checkout) is a trace
// forking off the bus with a 45° jog; its branch sits on the trace at the left and the chip lists the repo and folder,
// then one row per agent (LED, role letter, name, current tool or waiting or idle). Unlinked agents share one "no
// worktree" chip; worktrees with no agent are at most three dashed rows, newest first, then "+N idle worktrees".
// Same live data as the Board. Only names, kinds, statuses, tool names and counts.
import { buildBoard, ageText } from './board.js';
import { bindTapGuard } from './tap.js';
import { esc } from './fmt.js';

const KIND_RANK = Object.freeze({ main: 0, linked: 1, clone: 2 });
// The collector reports main, linked and clone; anything else counts as a temporary worktree.
const rankOf = kind => typeof kind === 'string' && Object.hasOwn(KIND_RANK, kind) ? KIND_RANK[kind] : 3;
const KIND_WORD = ['main checkout', 'lane worktree', 'clone', 'temporary worktree'];
const FAIL_MS = 20000;
const C = Object.freeze({ ink: '#e8ecff', dim: '#8d96bf', edge: '#1c2340', faint: '#3a4268',
  idle: '#5d678f', wait: '#ffbd55', failure: '#ff5a6e', back: '#0b0b0b', white: '#ffffff', review: '#ffd21f' });
// Layout measures text with the advance of an 11px monospace character, so no canvas is needed to lay out.
const CH = 6.7;
const FONT = '11px ui-monospace, Menlo, monospace', BOLD = '700 11px ui-monospace, Menlo, monospace';
const textWidth = s => s.length * CH;
function fitText(s, maxW) {
  const str = s == null ? '' : String(s);
  if (textWidth(str) <= maxW) return str;
  const n = Math.floor(maxW / CH) - 1;
  return n >= 1 ? str.slice(0, n) + '…' : '';
}
// A short note may take two lines on a narrow cell rather than lose its words.
function wrapText(s, maxW) {
  if (textWidth(s) <= maxW) return [s];
  const cut = s.lastIndexOf(' ', Math.floor(maxW / CH));
  return cut > 0 ? [s.slice(0, cut), fitText(s.slice(cut + 1), maxW)] : [fitText(s, maxW)];
}
const finite = x => typeof x === 'number' && Number.isFinite(x);
const moodOf = status => status === 'busy' ? 'busy' : status === 'wait' ? 'wait' : status === 'off' ? 'off' : 'idle';
const MOODS = ['busy', 'wait', 'idle', 'off'];

// ---------- the Circuit model: the Board's rows regrouped by worktree link ----------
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

// ---------- the canvas mount: one canvas, a live summary and a focusable mirror list ----------
// The model and layout are rebuilt only on new data, a resize or once a second (ages and fades); the frame loop
// only draws. Taps go through the shared tap guard, so a scroll never opens a card.
function mountView(el, ctx, spec) {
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

// ---------- legend layout ----------
function legendRows(items, width) {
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
const DASH = [3, 4], NO_DASH = [];

const HDR = 22, ROW0 = 4, BOT = 6, SGAP = 8, CGAP = 8, LINE_H = 14, TITLE_H = 20, MIN_COL = 300, MAX_COLS = 4, PITCH = 22;
const PACKET_MS = 700, ARRIVE_MS = 500, MARGIN = 2, IDLE_GAP = 3;
// The top strip (MAIN, origin/main and the operator card); tighter on the outer screen.
const STRIP = { wide: { bus: 46, top: 54, op: 38, tags: 19 }, compact: { bus: 40, top: 46, op: 32, tags: 17 } };
// Density levels per board, roomiest first: agent row height, gap between chips, idle rows shown, rows per chip, idle row
// height. The last level is the reference's compact chip: one line, agents as LED cells on it.
const LV = [
  { row: 22, gap: 6, idle: 3, cap: Infinity, pad: 22 },
  { row: 20, gap: 4, idle: 3, cap: Infinity, pad: 20 },
  { row: 20, gap: 4, idle: 2, cap: Infinity, pad: 20 },
  { row: 18, gap: 3, idle: 1, cap: Infinity, pad: 18 },
  { row: 18, gap: 3, idle: 1, cap: 6, pad: 18 },
  { row: 18, gap: 3, idle: 0, cap: 3, pad: 18 },
  { row: 18, gap: 2, idle: 0, cap: 0, pad: 18, inline: true },
];
const INLINE = LV.length - 1;
const LETTER = { plan: 'P', build: 'B', review: 'R', merge: 'M', you: 'Y' };
const K = Object.freeze({ board: '#0a0d19', chip: '#0e1329', quiet: '#2a3358', bus: '#c8f7ff', cyan: '#00e5ff',
  pad: '#07090f', padEdge: '#4a5480', amberDark: '#2a1606', offLamp: '#2a1a10' });
const MAIN_FONT = '700 12px ui-monospace, Menlo, monospace', OP_FONT = '700 11px ui-monospace, Menlo, monospace';
const CIRCUIT_LEGEND = [['busy', 'busy'], ['wait', 'waiting'], ['idle', 'idle'], ['packet', 'tool'], ['fail', 'tool fail'],
  ['pad', 'no agent'], ['missing', 'missing'], ['off', 'off: counted']];

const hot = w => w.linked.some(a => a.mood !== 'idle');
const newest = (a, b) => (a.ageS ?? Infinity) - (b.ageS ?? Infinity) || a.order - b.order;
const weightOf = x => x.stale ? -1000 + x.counts.busy + x.counts.wait + x.counts.idle
  : x.counts.busy * 2 + x.counts.wait * 3 + x.counts.idle * 0.3;

// Circuit order, per machine: each chip (main first) followed by its agents, the loose agents, the idle worktrees
// (newest first, grouped ones included), then off agents.
export function buildCircuit(state, nowMs) {
  const m = viewModel(state, nowMs);
  for (const x of m.machines) {
    x.chips = x.worktrees.filter(w => w.linked.length || w.rank === 0);
    x.idle = x.worktrees.filter(w => !x.chips.includes(w)).sort(newest);
  }
  m.entries = m.machines.flatMap(x => [...x.chips.flatMap(w => [w, ...w.linked]), ...x.loose, ...x.idle, ...x.agents.filter(a => a.mood === 'off')]);
  m.waiting = m.machines.flatMap(x => x.agents.filter(a => a.mood === 'wait'));
  return m;
}

const noteOf = x => !x.hasInventory ? 'branch data not available' : !x.worktrees.length ? 'no worktrees'
  : !x.linksReported ? 'links not reported' : null;
const chipH = (n, lv) => lv.inline ? 22 : n ? TITLE_H + 3 + n * lv.row + 3 : TITLE_H + 2;

function rightOf(a) {
  if (a.mood === 'busy') return a.tool ? fitText(a.tool, 60) : 'busy';
  return a.mood === 'wait' ? 'waiting' : 'idle';
}
// One chip: a worktree with its agents, or the loose chip. Rows past the level's cap end in "+N agents".
function chipGeom(kind, w, agents, colX, y, cw, lv, wide) {
  const sx = colX + 10, chipR = colX + cw - 6, labelW = Math.max(70, Math.min(150, Math.round(cw * 0.3)));
  const n = agents.length, top = wide ? 0 : 14, chip = { x: wide ? sx + 16 + labelW + 6 : sx + 12, y: y + top + 1, w: 0, h: 0 };
  chip.w = chipR - chip.x;
  // Inline: as many LED cells as fit at the chip's right end, the last one "+N" when they do not all fit.
  const cells = Math.max(1, Math.floor((chip.w - 14 - 56) / PITCH));
  const slots = lv.inline ? Math.min(n, cells) : Math.min(n, lv.cap), shown = slots < n ? Math.max(0, slots - 1) : n;
  chip.h = chipH(slots, lv);
  const cy = chip.y + (lv.inline ? chip.h : TITLE_H) / 2, jog = kind === 'chip' && w.rank !== 0 ? 8 : 0;
  const branch = kind === 'chip' ? (w.missing ? '! ' : '') + (w.rank === 0 ? 'main' : w.label) : '';
  const label = branch ? fitText(branch, wide ? labelW : chip.w - 4) : '';
  const lx0 = chip.x + chip.w - 4 - (shown + (shown < n ? 1 : 0)) * PITCH;
  const room = (lv.inline ? lx0 - 4 - chip.x : chip.w) - 18, titleA = kind === 'chip' ? fitText(w.repo, room) : fitText('no worktree', room);
  const rest = room - textWidth(titleA), tail = kind === 'chip' && w.name !== w.repo ? ' · ' + w.name : '';
  const titleB = tail && rest >= textWidth(' · ab…') ? fitText(tail, rest) : '';
  const y0 = chip.y + TITLE_H + 3, rows = agents.slice(0, shown).map((a, i) => {
    if (lv.inline) {
      const lx = lx0 + i * PITCH;
      return { kind: 'led', entry: a, x: lx, y: chip.y, w: PITCH, h: chip.h, cx: lx + 6, cy, letter: LETTER[a.stage] || 'B',
        letterX: lx + 12, nameX: lx + PITCH, name: '', right: '', rightX: lx + PITCH };
    }
    const ry = y0 + i * lv.row, right = rightOf(a), rightX = chip.x + chip.w - 8, nameX = chip.x + 32;
    return { kind: 'led', entry: a, x: chip.x, y: ry, w: chip.w, h: lv.row, cx: chip.x + 12, cy: ry + lv.row / 2,
      letter: LETTER[a.stage] || 'B', letterX: chip.x + 20, nameX, name: fitText(a.name, rightX - textWidth(right) - 8 - nameX), right, rightX };
  });
  const more = n - shown, rowsMore = !more ? null : lv.inline ? { n: more, text: '+' + more, x: lx0 + shown * PITCH + 2, cy }
    : { n: more, text: '+' + more + ' agents', x: chip.x + 32, cy: y0 + shown * lv.row + lv.row / 2 };
  return { kind, entry: w, x: colX, y, w: cw, h: top + chip.h + 2, sx, jog, cy, tapY: cy - jog, chip, label, inline: !!lv.inline,
    labelX: wide ? sx + 16 : chip.x + 2, labelY: wide ? cy - 7 : y + 7, titleA, titleB, titleBX: chip.x + 9 + textWidth(titleA), titleY: cy,
    rows, rowsMore, hot: kind === 'chip' && hot(w), pathLen: 0, sepY: lv.inline ? -1 : chip.y + TITLE_H + 1 };
}
function idleText(w, room) {
  const base = (w.missing ? '! ' : '') + w.label, suffix = (w.orphan ? 'no agent · ' : '') + ageText(w.ageS), full = base + ' · ' + suffix;
  if (textWidth(full) <= room) return full;
  if (textWidth(suffix) + 40 <= room) return fitText(base, room - textWidth(' · ' + suffix)) + ' · ' + suffix;
  return fitText(full, room);
}

const activity = agents => agents.reduce((n, a) => n + (a.mood === 'busy' ? 2 : a.mood === 'wait' ? 3 : 0.3), 0);
// Which chips (worktrees, and 'loose') fit in `room`, most active first; an empty main checkout comes last.
function choose(x, lv, cw, wide, room) {
  const cands = [...x.chips.map(w => [w, w.linked]), ...(x.loose.length ? [['loose', x.loose]] : [])]
    .map(([key, agents], i) => ({ key, i, score: activity(agents), h: chipGeom(key === 'loose' ? 'loose' : 'chip', key === 'loose' ? null : key, agents, 0, 0, cw, lv, wide).h + lv.gap }))
    .sort((a, b) => b.score - a.score || a.i - b.i);
  const out = new Set();
  for (const c of cands) if (c.h <= room) { out.add(c.key); room -= c.h; }
  return out;
}
// Places one board. budget limits its height (overflow): blocks that do not fit are counted in the header as "+N more".
function placeBoard(x, colX, y, cw, lv, wide, budget) {
  const s = { machine: x, x: colX, y, w: cw, h: 0, hdr: HDR, chips: [], loose: null, idle: [], idleMore: null, note: null, more: 0,
    moreText: '', moreX: 0, stamp: null, name: '', nameX: colX + 32, stats: '', statsX: 0 };
  const limit = y + budget - BOT;
  let yy = y + HDR + ROW0, full = false;
  const fits = h => { if (!full && yy + h <= limit) return true; full = true; return false; };
  const note = noteOf(x);
  if (note) {
    const lines = wrapText(note, cw - 30), h = lines.length * LINE_H;
    if (fits(h)) { s.note = { x: colX + 22, y: yy, w: cw - 28, h, lines }; yy += h + 2; }
  }
  // With a budget (overflow), the most active chips are chosen first; the chosen ones are still drawn in kind order.
  const chosen = budget === Infinity ? null : choose(x, lv, cw, wide, limit - yy);
  for (const w of x.chips) {
    if (chosen && !chosen.has(w)) { s.more++; continue; }
    const c = chipGeom('chip', w, w.linked, colX, yy, cw, lv, wide);
    if (!fits(c.h)) { s.more++; continue; }
    s.chips.push(c); yy += c.h + lv.gap;
  }
  // R164-C1: the loose chip comes before the idle rows; when it is left out it is counted in "+N more", and the idle
  // rows never take its place.
  let looseLost = false;
  if (x.loose.length) {
    const c = !chosen || chosen.has('loose') ? chipGeom('loose', null, x.loose, colX, yy, cw, lv, wide) : null;
    if (c && fits(c.h)) { s.loose = c; yy += c.h + lv.gap; } else { s.more++; looseLost = true; full = true; }
  }
  const known = x.linksReported, rowX = colX + 22, rowW = cw - 28;
  const shown = x.idle.length > lv.idle + 1 ? lv.idle : x.idle.length;
  for (const w of x.idle.slice(0, shown)) {
    if (looseLost || !fits(lv.pad)) { s.more++; continue; }
    s.idle.push({ kind: 'pad', entry: w, x: rowX, y: yy, w: rowW, h: lv.pad, cy: yy + lv.pad / 2, orphan: w.orphan, text: idleText(w, rowW - 14) });
    yy += lv.pad + IDLE_GAP;
  }
  const rest = x.idle.length - shown;
  if (rest) {
    if (!looseLost && fits(lv.pad)) {
      s.idleMore = { kind: 'padmore', x: rowX, y: yy, w: rowW, h: lv.pad, cy: yy + lv.pad / 2, n: rest,
        text: fitText('+' + rest + (known ? ' idle worktrees' : ' worktrees'), rowW - 14) };
      yy += lv.pad + IDLE_GAP;
    } else s.more += rest;
  }
  const blocks = [...s.chips, ...(s.loose ? [s.loose] : []), ...s.idle, ...(s.idleMore ? [s.idleMore] : []), ...(s.note ? [s.note] : [])];
  s.h = Math.max(HDR, ...blocks.map(b => b.y + b.h - y)) + BOT;
  // Header: the name, then the counts; the stale stamp and the hidden count on the right.
  s.name = fitText(x.name.toUpperCase(), Math.max(40, cw * 0.4));
  let right = colX + cw - 6;
  if (x.stale) { const sw = textWidth('STALE') + 10; s.stamp = { x: right - sw, y: y + (HDR - LINE_H) / 2, w: sw, h: LINE_H }; right -= sw + 6; }
  if (s.more) { s.moreText = '+' + s.more + ' more'; s.moreX = right - textWidth(s.moreText); right = s.moreX - 6; }
  s.statsX = s.nameX + textWidth(s.name) + 8;
  const c = x.counts, room = right - s.statsX;
  const parts = [c.busy && c.busy + ' busy', c.wait && c.wait + ' wait', c.idle && c.idle + ' idle', c.off && c.off + ' off'].filter(Boolean);
  let stats = parts.join(' · ');
  for (const alt of [c.busy + 'b ' + c.wait + 'w ' + c.idle + 'i · ' + c.off + ' off', c.busy + 'b ' + c.wait + 'w ' + c.idle + 'i', c.busy + 'b ' + c.wait + 'w']) {
    if (textWidth(stats) <= room) break;
    stats = alt;
  }
  s.stats = room > 0 ? fitText(stats, room) : '';
  return s;
}

function operator(model, W, strip) {
  const w = W >= 560 ? Math.min(500, Math.round(W * 0.44)) : W - 12 - 66, x = W - 6 - w, list = model.waiting;
  const op = { x, y: 4, w, h: strip.op, lit: list.length > 0, title: '', sub: '', tags: [], more: null, titleY: 0, subY: 0, lampY: 0 };
  op.titleY = op.y + (strip.tags - 9); op.subY = op.y + strip.tags + 7; op.lampY = op.y + strip.op / 2;
  const maxX = x + w - 8, tx = x + 30;
  op.title = fitText(op.lit ? 'AWAITING OPERATOR · ' + list.length : 'OPERATOR · CLEAR', maxX - tx);
  op.sub = op.lit ? '' : fitText('no approval waits', maxX - tx);
  let cx = tx;
  for (let i = 0; i < list.length; i++) {
    const restW = i < list.length - 1 ? textWidth('+' + (list.length - i)) + 12 : 0;
    let text = list[i].name, tw = textWidth(text) + 10;
    if (cx + tw + restW > maxX) {
      if (i === 0) { text = fitText(list[i].name, maxX - cx - restW - 10); tw = textWidth(text) + 10; }
      else { op.more = { x: cx, y: op.y + strip.tags, w: restW - 4, h: 14, text: '+' + (list.length - i) }; break; }
    }
    if (!text) { op.more = { x: cx, y: op.y + strip.tags, w: restW - 4, h: 14, text: '+' + (list.length - i) }; break; }
    op.tags.push({ kind: 'tag', entry: list[i], x: cx, y: op.y + strip.tags, w: tw, h: 14, text }); cx += tw + 4;
  }
  return op;
}

// Busiest first, but the order holds: a board moves ahead of its neighbour only when clearly busier.
function boardOrder(xs, prev) {
  const byId = new Map(xs.map(x => [x.id, x])), wt = id => weightOf(byId.get(id));
  const fresh = xs.map((x, i) => [x.id, i]).sort((a, b) => wt(b[0]) - wt(a[0]) || a[1] - b[1]).map(([id]) => id);
  if (!prev?.order) return fresh;
  const order = [...prev.order.filter(id => byId.has(id)), ...fresh.filter(id => !prev.order.includes(id))];
  for (let moved = true, guard = 0; moved && guard < order.length * order.length; guard++) {
    moved = false;
    for (let i = 1; i < order.length; i++) {
      if (wt(order[i]) > wt(order[i - 1]) + MARGIN) { [order[i - 1], order[i]] = [order[i], order[i - 1]]; moved = true; }
    }
  }
  return order;
}

// Boards go, in order, to the shortest column. Returns the column heights (with gaps) and each board's column.
function masonry(heights, cols) {
  const ys = Array(cols).fill(0), at = heights.map(h => { const k = ys.indexOf(Math.min(...ys)); ys[k] += h + SGAP; return k; });
  return { max: Math.max(0, ...ys) - SGAP, at };
}

export function layoutCircuit(model, width, height, prev) {
  const W = Math.max(0, width), H = Math.max(0, height), compact = W < 520, legend = legendRows(CIRCUIT_LEGEND, W);
  const strip = compact ? STRIP.compact : STRIP.wide, TOP = strip.top;
  const n = model.machines.length, byId = new Map(model.machines.map(x => [x.id, x]));
  const order = boardOrder(model.machines, prev), xs = order.map(id => byId.get(id));
  const cols = Math.max(1, Math.min(n || 1, MAX_COLS, compact ? 1 : Math.floor((W - 12 + CGAP) / (MIN_COL + CGAP))));
  const cw = (W - 12 - CGAP * (cols - 1)) / cols, wide = cw >= MIN_COL, colX = k => 6 + k * (cw + CGAP);
  let avail = H - TOP - legend.h - 2;
  const sections = [];
  let moreMachines = 0;
  // Every board starts at the compact chip; then, busiest first, each takes the roomiest level that still fits.
  const need = xs.map(x => LV.map(lv => placeBoard(x, 0, 0, cw, lv, wide, Infinity).h));
  const levels = xs.map(() => INLINE), fitsAll = () => masonry(levels.map((li, i) => need[i][li]), cols).max <= avail;
  const fits = n > 0 && fitsAll();
  if (fits) for (let i = 0; i < n; i++) for (let li = 0; li < INLINE; li++) {
    levels[i] = li;
    if (fitsAll()) break;
    levels[i] = INLINE;
  }
  if (fits) {
    const { at } = masonry(levels.map((li, i) => need[i][li]), cols), ys = Array(cols).fill(TOP);
    xs.forEach((x, i) => { const k = at[i], s = placeBoard(x, colX(k), ys[k], cw, LV[levels[i]], wide, Infinity); s.level = levels[i]; sections.push(s); ys[k] += s.h + SGAP; });
  } else if (n) {
    // Overflow: boards fill the columns in turn, busiest first; each keeps at least its header (name and counts) and
    // whatever does not fit becomes "+N more" on the board, or "+N machines".
    const R = HDR + BOT + SGAP;
    if (xs.some((_, i) => Math.ceil((i + 1) / cols) * R - SGAP > avail)) avail -= 16;
    for (let k = 0; k < cols; k++) {
      const mine = xs.filter((_, i) => i % cols === k), keep = Math.max(0, Math.min(mine.length, Math.floor((avail + SGAP) / R)));
      moreMachines += mine.length - keep;
      let y = TOP;
      mine.slice(0, keep).forEach((x, j) => {
        // A fair share of what is left; room a board does not use flows on to the boards after it.
        const left = TOP + avail - y, s = placeBoard(x, colX(k), y, cw, LV[INLINE], wide, Math.max(R - SGAP, left / (keep - j) - SGAP));
        s.level = INLINE; sections.push(s); y += s.h + SGAP;
      });
    }
  }
  // One spine per column, from the bus to its last tap.
  const columns = [];
  for (let k = 0; k < cols; k++) {
    const mine = sections.filter(s => s.x === colX(k));
    if (!mine.length) continue;
    let bottom = TOP;
    for (const s of mine) {
      bottom = Math.max(bottom, s.y + s.hdr / 2);
      for (const c of [...s.chips, ...(s.loose ? [s.loose] : [])]) bottom = Math.max(bottom, c.tapY);
      for (const r of [...s.idle, ...(s.idleMore ? [s.idleMore] : [])]) bottom = Math.max(bottom, r.cy);
    }
    columns.push({ x: colX(k) + 10, top: strip.bus, bottom });
  }
  for (const s of sections) for (const c of s.chips) c.pathLen = (c.tapY - strip.bus) + c.jog * Math.SQRT2 + (c.chip.x - c.sx - c.jog);
  const op = operator(model, W, strip);
  const items = [...op.tags, ...sections.flatMap(s => [...[...s.chips, ...(s.loose ? [s.loose] : [])].flatMap(c => [...c.rows, c]), ...s.idle])];
  return { width: W, height: H, compact, legend, busY: strip.bus, topY: TOP, bot: BOT, top: { op, origin: fitText('origin/main', op.x - 16) }, sections, columns, items,
    moreMachines, moreText: moreMachines ? fitText('+' + moreMachines + ' machines · keyboard list has all', W - 16) : '',
    order, cols };
}

export function hitCircuit(G, x, y) {
  const op = G.top.op;
  if (y >= op.y + 12 && y <= op.y + op.h + 4) for (const t of op.tags) if (x >= t.x - 2 && x <= t.x + t.w + 2) return t.entry;
  for (const s of G.sections) {
    if (x < s.x || x > s.x + s.w || y < s.y || y > s.y + s.h) continue;
    for (const c of [...s.chips, ...(s.loose ? [s.loose] : [])]) {
      if (y < c.y - 1 || y > c.y + c.h + 1) continue;
      for (const r of c.rows) if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return r.entry;
      if (c.kind === 'chip' && x >= c.x + 14) return c.entry;
    }
    for (const p of s.idle) if (x >= p.x - 2 && x <= p.x + p.w + 2 && y >= p.y - 1 && y <= p.y + p.h + 1) return p.entry;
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
function drawRowLed(g, l, color, t, nowMs, reduced, stale) {
  const a = l.entry, fa = failAge(a, nowMs), failing = fa >= 0 && fa < FAIL_MS, mood = a.mood;
  g.setLineDash(NO_DASH);
  if (failing) {
    g.globalAlpha = reduced ? 0.9 : 1 - fa / FAIL_MS; g.strokeStyle = C.failure; g.lineWidth = 1.5;
    g.beginPath(); g.arc(l.cx, l.cy, 6, 0, 6.283185307179586); g.stroke();
    g.globalAlpha = 1; g.fillStyle = C.failure; dot(g, l.cx, l.cy, 3.6);
  } else if (mood === 'busy') {
    g.globalAlpha = stale ? 0.1 : reduced ? 0.25 : 0.2 + 0.08 * Math.sin(t * 3 + l.cy * 0.07); g.fillStyle = color; dot(g, l.cx, l.cy, 8);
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
  g.globalAlpha = stale ? 0.7 : 1; g.font = BOLD; g.fillStyle = failing ? C.failure : mood === 'busy' ? C.ink : mood === 'wait' ? C.wait : C.dim;
  g.fillText(l.letter, l.letterX, l.cy);
  g.font = FONT; g.fillStyle = mood === 'idle' ? C.dim : C.ink;
  if (l.name) g.fillText(l.name, l.nameX, l.cy);
  if (l.right) {
    g.textAlign = 'right'; g.fillStyle = failing ? C.failure : mood === 'busy' ? color : mood === 'wait' ? C.wait : C.faint;
    g.fillText(l.right, l.rightX, l.cy); g.textAlign = 'left';
  }
}
function drawChip(g, r, color, stale, t, nowMs, reduced) {
  const c = r.chip, loose = r.kind === 'loose', lit = r.hot;
  g.lineCap = 'round'; g.lineJoin = 'round'; g.setLineDash(loose ? DASH : NO_DASH);
  if (lit) { g.strokeStyle = color; g.globalAlpha = 0.18; g.lineWidth = 5; g.beginPath(); g.moveTo(r.sx, r.tapY); if (r.jog) g.lineTo(r.sx + r.jog, r.cy); g.lineTo(c.x, r.cy); g.stroke(); }
  g.globalAlpha = lit ? 0.95 : 0.9; g.strokeStyle = lit ? color : C.faint; g.lineWidth = lit ? 2 : 1;
  g.beginPath(); g.moveTo(r.sx, r.tapY); if (r.jog) g.lineTo(r.sx + r.jog, r.cy); g.lineTo(c.x, r.cy); g.stroke();
  g.setLineDash(NO_DASH);
  g.globalAlpha = 1; g.fillStyle = lit ? color : C.faint; dot(g, r.sx, r.tapY, lit ? 2.6 : 2);
  g.font = FONT;
  if (r.label) { g.fillStyle = r.entry.missing ? C.failure : lit ? color : C.dim; g.fillText(r.label, r.labelX, r.labelY); }
  g.fillStyle = K.chip; box(g, c.x, c.y, c.w, c.h, 3); g.fill();
  g.setLineDash(loose ? DASH : NO_DASH); g.lineWidth = 1;
  g.strokeStyle = !loose && r.entry.missing ? C.failure : lit ? color : K.quiet; g.globalAlpha = lit ? 0.75 : 1; g.stroke(); g.setLineDash(NO_DASH);
  // A failed tool on this chip: a red outline that fades.
  let worst = -1;
  for (let i = 0; i < r.rows.length; i++) {
    const fa = failAge(r.rows[i].entry, nowMs);
    if (fa >= 0 && fa < FAIL_MS && (worst < 0 || fa < worst)) worst = fa;
  }
  if (worst >= 0) { g.globalAlpha = reduced ? 0.9 : 1 - worst / FAIL_MS; g.strokeStyle = C.failure; g.lineWidth = 2; box(g, c.x, c.y, c.w, c.h, 3); g.stroke(); }
  if (!loose) {
    g.globalAlpha = lit ? 0.5 : 0.9; g.fillStyle = lit ? color : K.quiet; g.beginPath();
    for (let px = c.x + 8; px < c.x + c.w - 8; px += 8) { g.rect(px, c.y - 2, 3, 2); g.rect(px, c.y + c.h, 3, 2); }
    g.fill();
  }
  g.globalAlpha = stale ? 0.7 : 1;
  g.font = BOLD; g.fillStyle = loose ? C.dim : lit ? C.ink : C.dim; g.fillText(r.titleA, c.x + 9, r.titleY);
  if (r.titleB) { g.font = FONT; g.fillStyle = C.dim; g.fillText(r.titleB, r.titleBX, r.titleY); }
  if (r.sepY > 0 && (r.rows.length || r.rowsMore)) { g.globalAlpha = 0.3; g.fillStyle = loose ? C.faint : color; g.fillRect(c.x + 6, r.sepY, c.w - 12, 1); }
  for (let i = 0; i < r.rows.length; i++) drawRowLed(g, r.rows[i], color, t, nowMs, reduced, stale);
  if (r.rowsMore) { g.globalAlpha = 1; g.font = FONT; g.fillStyle = C.dim; g.fillText(r.rowsMore.text, r.rowsMore.x, r.rowsMore.cy); }
  g.globalAlpha = 1;
}
function drawIdle(g, s, p, more) {
  g.globalAlpha = s.machine.stale ? 0.55 : 1;
  g.strokeStyle = C.faint; g.lineWidth = 1; g.setLineDash(DASH); seg(g, s.x + 10, p.cy, p.x, p.cy); g.setLineDash(NO_DASH);
  g.fillStyle = K.pad; box(g, p.x, p.y, p.w, p.h, 3); g.fill();
  g.setLineDash(more || p.orphan ? DASH : NO_DASH);
  g.strokeStyle = !more && p.entry.missing ? C.failure : more ? C.faint : p.orphan ? K.padEdge : K.quiet; g.lineWidth = 1; g.stroke();
  g.setLineDash(NO_DASH); g.font = FONT; g.fillStyle = !more && p.entry.missing ? C.failure : C.dim; g.fillText(p.text, p.x + 7, p.cy);
}
function drawSection(g, s, t, nowMs, reduced) {
  const m = s.machine, color = m.color, st = m.stale;
  g.setLineDash(NO_DASH); g.lineWidth = 1;
  g.globalAlpha = st ? 0.6 : 1; g.fillStyle = K.board; box(g, s.x, s.y, s.w, s.h, 5); g.fill();
  g.globalAlpha = st ? 0.25 : 0.4; g.strokeStyle = color; g.stroke();
  g.globalAlpha = st ? 0.05 : 0.1; g.fillStyle = color; g.fillRect(s.x + 1, s.y + 1, s.w - 2, s.hdr - 1);
  g.globalAlpha = st ? 0.2 : 0.35; g.fillRect(s.x + 1, s.y + s.hdr, s.w - 2, 1);
  g.globalAlpha = st ? 0.7 : 1; g.fillStyle = color; g.fillRect(s.x + 20, s.y + s.hdr / 2 - 4, 8, 8);
  g.font = BOLD; g.fillText(s.name, s.nameX, s.y + s.hdr / 2);
  g.font = FONT; g.fillStyle = C.dim; if (s.stats) g.fillText(s.stats, s.statsX, s.y + s.hdr / 2);
  g.globalAlpha = 1;
  if (s.moreText) g.fillText(s.moreText, s.moreX, s.y + s.hdr / 2);
  if (s.stamp) {
    g.strokeStyle = C.failure; g.lineWidth = 1.5; g.strokeRect(s.stamp.x + 0.5, s.stamp.y + 0.5, s.stamp.w - 1, s.stamp.h - 1);
    g.font = BOLD; g.fillStyle = C.failure; g.fillText('STALE', s.stamp.x + 5, s.stamp.y + s.stamp.h / 2);
  }
  if (s.note) { g.font = FONT; g.fillStyle = C.dim; for (let j = 0; j < s.note.lines.length; j++) g.fillText(s.note.lines[j], s.note.x, s.note.y + LINE_H / 2 + j * LINE_H); }
  g.globalAlpha = st ? 0.55 : 1;
  for (let i = 0; i < s.chips.length; i++) drawChip(g, s.chips[i], color, st, t, nowMs, reduced);
  if (s.loose) drawChip(g, s.loose, color, st, t, nowMs, reduced);
  for (let i = 0; i < s.idle.length; i++) drawIdle(g, s, s.idle[i], false);
  if (s.idleMore) drawIdle(g, s, s.idleMore, true);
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
  // spines: each column's drop from the MAIN bus, behind the boards' traces
  g.lineCap = 'round';
  for (let i = 0; i < G.columns.length; i++) {
    const c = G.columns[i];
    g.globalAlpha = 0.16; g.strokeStyle = K.cyan; g.lineWidth = 6; seg(g, c.x, c.top, c.x, c.bottom);
    g.globalAlpha = 1; g.strokeStyle = K.bus; g.lineWidth = 2.2; seg(g, c.x, c.top, c.x, c.bottom);
  }
  for (let i = 0; i < G.sections.length; i++) drawSection(g, G.sections[i], t, nowMs, reduced);
  for (let i = 0; i < G.columns.length; i++) {
    const c = G.columns[i];
    g.globalAlpha = 0.9; g.strokeStyle = K.bus; g.lineWidth = 2.2; seg(g, c.x, c.top, c.x, c.bottom);
    if (!reduced) { g.setLineDash(DASH); g.lineDashOffset = -t * 70; g.strokeStyle = C.white; g.globalAlpha = 0.5; seg(g, c.x, c.top, c.x, c.bottom); g.setLineDash(NO_DASH); g.lineDashOffset = 0; }
    g.globalAlpha = 1; g.fillStyle = K.bus; dot(g, c.x, busY, 4);
  }
  // MAIN along the top edge
  g.globalAlpha = 1; g.font = MAIN_FONT; g.fillStyle = K.bus; g.fillText('MAIN', 8, busY - 30);
  if (G.top.origin) { g.font = FONT; g.fillStyle = C.dim; g.fillText(G.top.origin, 8, busY - 14); }
  g.globalAlpha = 0.2; g.strokeStyle = K.cyan; g.lineWidth = 8; seg(g, 6, busY, W - 6, busY);
  g.globalAlpha = 1; g.strokeStyle = K.bus; g.lineWidth = 3; seg(g, 6, busY, W - 6, busY);
  if (!reduced) { g.setLineDash(DASH); g.lineDashOffset = -t * 90; g.strokeStyle = C.white; g.globalAlpha = 0.7; seg(g, 6, busY, W - 6, busY); g.setLineDash(NO_DASH); g.lineDashOffset = 0; }
  // the operator: approvals waiting anywhere
  const p = reduced ? 1 : 0.55 + 0.45 * (0.5 + 0.5 * Math.sin(t * 4));
  if (op.lit) {
    g.globalAlpha = 0.12 + 0.12 * p; g.fillStyle = C.wait; box(g, op.x, op.y, op.w, op.h, 5); g.fill();
    g.globalAlpha = 1; g.strokeStyle = C.wait; g.lineWidth = 1.5; g.stroke();
    g.fillStyle = C.wait; dot(g, op.x + 16, op.lampY, 6);
    g.font = OP_FONT; g.fillText(op.title, op.x + 30, op.titleY);
    for (let i = 0; i < op.tags.length; i++) {
      const tg = op.tags[i];
      g.fillStyle = K.amberDark; box(g, tg.x, tg.y, tg.w, tg.h, 3); g.fill(); g.strokeStyle = C.review; g.lineWidth = 1; g.stroke();
      g.font = FONT; g.fillStyle = C.review; g.fillText(tg.text, tg.x + 5, tg.y + tg.h / 2);
    }
    if (op.more) { g.font = FONT; g.fillStyle = C.dim; g.fillText(op.more.text, op.more.x + 5, op.more.y + op.more.h / 2); }
  } else {
    g.globalAlpha = 1; g.fillStyle = '#080a12'; box(g, op.x, op.y, op.w, op.h, 5); g.fill(); g.strokeStyle = C.edge; g.lineWidth = 1; g.stroke();
    g.fillStyle = K.offLamp; dot(g, op.x + 16, op.lampY, 6);
    g.font = OP_FONT; g.fillStyle = C.dim; g.fillText(op.title, op.x + 30, op.titleY);
    g.font = FONT; g.fillStyle = C.faint; g.fillText(op.sub, op.x + 30, op.subY);
  }
  // packets: each tool event runs from the bus down the spine and along the trace to its row
  if (!reduced) for (let i = 0; i < G.sections.length; i++) {
    const s = G.sections[i];
    if (s.machine.stale) continue;
    for (let j = 0; j < s.chips.length; j++) {
      const r = s.chips[j];
      for (let k = 0; k < r.rows.length; k++) {
        const a = r.rows[k].entry, age = a.flareAt === null ? -1 : nowMs - a.flareAt;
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
  if (!G.sections.length && !G.moreMachines) { g.font = FONT; g.textAlign = 'center'; g.fillStyle = C.dim; g.fillText('No machines yet', W / 2, G.topY + (H - G.topY - G.legend.h) / 2); g.textAlign = 'left'; }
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

// R164 n2: the keyboard list follows the boards as drawn (busiest first); within a board, the model's order.
export function mirrorOrder(model, G) {
  const rank = new Map((G?.order || []).map((id, i) => [id, i]));
  return model.entries.map((e, i) => [e, i]).sort((a, b) => (rank.get(a[0].machine) ?? 1e9) - (rank.get(b[0].machine) ?? 1e9) || a[1] - b[1]).map(([e]) => e);
}
export function mount(el, ctx) {
  return mountView(el, ctx, { id: 'circuit', name: 'Circuit', caption: 'main bus, worktree chips, agent rows',
    build: buildCircuit, layout: layoutCircuit, draw: drawCircuit, hit: hitCircuit, order: mirrorOrder });
}
