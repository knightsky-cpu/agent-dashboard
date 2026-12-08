// PW3: a fixed drawing and an equivalent keyboard list. No feed or page sizing
// is owned here; all live facts arrive through the page's shared state and clock.
import { buildModel, inspectRef } from './pipeline.js';
import { hookMachines } from './store.js';
import { agentWorktree, worktreesOf } from './derive.js';
import { hostOf } from './views.js';
import { esc, hex, waitDur } from './fmt.js';
import { bindTapGuard } from './tap.js';

export const STAGES = ['plan', 'build', 'review', 'merge'];
const array = x => Array.isArray(x) ? x : [];
const finite = x => typeof x === 'number' && Number.isFinite(x);
const text = x => x == null ? '' : String(x);
const eventTime = e => finite(e.ts_ingest) ? e.ts_ingest : finite(e.ts) ? e.ts : null;
export const ageText = seconds => seconds === null ? 'age unknown' : seconds < 60 ? Math.floor(seconds) + 's'
  : seconds < 3600 ? Math.floor(seconds / 60) + 'm' : seconds < 86400 ? Math.floor(seconds / 3600) + 'h' : Math.floor(seconds / 86400) + 'd';
const tagOf = c => {
  if (c.role === 'approval') return 'YOU';
  const aliases = { coordinator: 'CRD', planning: 'PLN', builder: 'BLD', reviewer: 'REV', merger: 'MRG', lane: 'LN' };
  const match = /^(.*?)[- ]?(\d+)$/.exec(c.name), base = match ? match[1] : c.name;
  return ((Object.hasOwn(aliases, base.toLowerCase()) ? aliases[base.toLowerCase()] : base.replace(/[^a-z0-9]/gi, '').slice(0, 3).toUpperCase() || 'AGT')
    + (match ? match[2] : '')).slice(0, 6).padEnd(3, '_');
};

export function buildBoard(state, nowMs) {
  const base = buildModel(state), machines = hookMachines(state), now = nowMs / 1000;
  const entries = [], tiles = [];
  const rows = base.machines.map(m => {
    const source = machines.find(x => x.id === m.id);
    // Absence is an older collector, not evidence that every worktree is idle.
    const linksReported = array(hostOf(state, m.id)?.sample?.procs).some(p => p && Object.hasOwn(p, 'wt'));
    const all = base.ports.filter(c => c.machine === m.id).map(c => {
      const a = source[c.notInRecords ? 'unrecorded' : 'agents'].find(x => x.name === c.name);
      const waits = array(c.hooks).filter(h => h.wait), since = waits.map(h => h.wait.since).filter(finite);
      const waiting = c.status === 'wait' || c.status === 'waiting' || waits.length > 0;
      return { kind: 'pod', key: 'pod:' + c.id, id: c.id, name: c.name, machine: m.id, machineName: m.name,
        stage: c.role === 'approval' ? 'you' : c.role, tag: tagOf(c), status: waiting ? 'wait' : c.status,
        color: m.color, stale: m.stale, inferred: c.inferred, hookKeys: c.hookKeys || [], ref: inspectRef(c),
        wt: agentWorktree(state, source, a, c.notInRecords),
        waitS: since.length ? Math.max(0, now - Math.min(...since)) : null,
        tool: array(c.hooks).map(h => h.currentTool).filter(Boolean).at(-1) || null, flash: false,
        // PW4: the latest observed tool pulse (page ms) and failed tool (event ms), for Systems and Circuit.
        flareAt: null, failAt: null };
    });
    const bays = worktreesOf(state, m.id).map(w => ({ ...w, kind: 'bay', worktreeKind: w.kind, key: 'bay:' + m.id + ':' + w.id,
      label: w.branch || (w.detached ? '@' + w.detached : w.name),
      linksReported, orphan: linksReported && w.kind !== 'main' && !w.agents.length,
      ageS: finite(w.head_mtime) ? Math.max(0, now - w.head_mtime) : null,
      ref: { type: 'worktree', machine: m.id, id: w.id } }));
    for (const p of all) if (p.status === 'wait') tiles.push({ ...p, kind: 'wait', key: 'wait:' + p.id });
    return { ...m, all, pods: all.filter(p => p.status !== 'off'), off: all.filter(p => p.status === 'off').length,
      bays, linksReported, hasInventory: Array.isArray(hostOf(state, m.id)?.worktrees?.repos) };
  });
  const pods = rows.flatMap(r => r.all);
  const byHook = new Map();
  for (const p of pods) for (const k of p.hookKeys) byHook.set(k, byHook.has(k) ? null : p);
  for (const e of array(state?.log)) {
    if (!e || !['tool.start', 'tool.end'].includes(e.kind) || e.provenance !== 'observed') continue;
    const p = byHook.get(e.joinKey?.hookKey);
    if (!p || e.host !== p.machine) continue;
    const t = eventTime(e), age = t === null ? null : Math.max(0, now - t);
    if (array(state.pulses).some(x => x.id === e.id && nowMs - x.at >= 0 && nowMs - x.at < 650)) {
      p.flash = !p.stale; p.tool = e.hook?.tool_name || p.tool;
    }
    for (const x of array(state.pulses)) if (x?.id === e.id && finite(x.at) && (p.flareAt === null || x.at > p.flareAt)) p.flareAt = x.at;
    if (e.kind === 'tool.end' && e.hook?.ok === false && t !== null && (p.failAt === null || t * 1000 > p.failAt)) p.failAt = t * 1000;
    if (e.kind === 'tool.end' && e.hook?.ok === false && age !== null && age < 20) tiles.push({
      kind: 'failure', key: 'failure:' + e.id, name: p.name, machine: p.machine, machineName: p.machineName,
      tool: text(e.hook.tool_name) || 'Tool', opacity: 1 - age / 20, ref: { ...p.ref, eventId: e.id },
    });
  }
  tiles.sort((a, b) => (a.kind === 'wait' ? 0 : 1) - (b.kind === 'wait' ? 0 : 1) || (b.waitS ?? -1) - (a.waitS ?? -1));
  entries.push(...tiles);
  for (const r of rows) entries.push(...r.all, ...r.bays);
  const counts = { agents: pods.length, busy: pods.filter(p => p.status === 'busy').length,
    waiting: tiles.filter(t => t.kind === 'wait').length, failures: tiles.filter(t => t.kind === 'failure').length,
    bays: rows.reduce((n, r) => n + r.bays.length, 0) };
  return { rows, tiles, entries, counts, summary: counts.agents + ' agents, ' + counts.busy + ' busy, ' + counts.waiting
    + ' waiting, ' + counts.failures + ' recent tool failures, ' + counts.bays + ' worktrees' };
}

const entryLabel = e => e.kind === 'bay' ? e.repo + ' / ' + e.name + ', ' + e.label + (e.missing ? ', missing' : '')
  + (!e.linksReported ? ', links not reported' : e.orphan ? ', dry dock' : '') + ', ' + ageText(e.ageS)
  : e.name + ' on ' + e.machineName + (e.kind === 'failure' ? ', ' + e.tool + ' failed' : ', ' + e.status
    + (e.kind === 'wait' ? ', approval, ' + (e.waitS === null ? 'time unknown' : waitDur(Math.floor(e.waitS))) : ', ' + e.stage))
    + (e.stale ? ', stale' : '') + (e.inferred ? ', inferred, not in records' : '');
export function accessibleHTML(model) {
  return model.entries.map(e => '<li><button type="button" data-board-key="' + esc(e.key)
    + '" aria-haspopup="dialog">' + esc(entryLabel(e)) + '</button></li>').join('');
}

// Capacity is determined by the viewport, never feed volume. A full last slot
// becomes +N. Hidden entries remain available in the focusable mirror list.
function slots(entries, rect, wanted, kind, items) {
  if (!entries.length || rect.w < 18 || rect.h < 18) return [];
  const count = Math.max(1, Math.floor((rect.w + 4) / (wanted + 4)));
  const n = Math.min(count, entries.length), width = Math.min(kind === 'pod' ? wanted : kind === 'tile' ? 220 : 160, (rect.w - (n - 1) * 4) / n);
  const out = [];
  for (let i = 0; i < n; i++) {
    const more = i === n - 1 && entries.length > n;
    const item = { x: rect.x + i * (width + 4), y: rect.y, w: width, h: rect.h,
      kind: more ? 'more' : kind, n: more ? entries.length - i : 0, entry: more ? null : entries[i] };
    items.push(item); out.push(item);
  }
  return out;
}
export function layoutBoard(model, width, height) {
  const w = Math.max(0, width), h = Math.max(0, height), compact = w < 520, pad = compact ? 6 : 8;
  const rail = { x: pad, y: pad, w: Math.max(0, w - pad * 2), h: compact ? 50 : 56 };
  const items = [], rows = [], links = [], headY = rail.y + rail.h + 6, start = headY + (compact ? 0 : 20);
  const bottom = h - 24, minimum = compact ? 64 : 76, gap = 4;
  let capacity = Math.max(0, Math.floor((bottom - start + gap) / (minimum + gap)));
  if (model.rows.length > capacity) capacity = Math.max(0, Math.floor((bottom - 18 - start + gap) / (minimum + gap)));
  const visible = model.rows.slice(0, capacity), moreMachines = model.rows.length - visible.length;
  const rowH = visible.length ? (bottom - start - (moreMachines ? 18 : 0) - gap * (visible.length - 1)) / visible.length : 0;
  const side = w >= 1100 ? 132 : 0;
  const gridX = pad + side, gridW = Math.max(0, w - 2 * pad - side);
  slots(model.tiles, { x: rail.x + (compact ? 48 : 88), y: rail.y + 5, w: rail.w - (compact ? 54 : 94), h: rail.h - 10 }, compact ? 94 : 165, 'tile', items);
  visible.forEach((row, i) => {
    const r = { x: pad, y: start + i * (rowH + gap), w: w - pad * 2, h: rowH, row, cells: [], counts: {} };
    const podY = r.y + (side ? 7 : compact ? 20 : 24), bayY = r.y + r.h - 24;
    const cellX = compact ? pad + 6 : gridX + 6, cellW = (w - pad - 6 - cellX) / 4;
    for (const [j, stage] of STAGES.entries()) {
      const candidates = row.pods.filter(p => p.stage === stage);
      r.counts[stage] = candidates.length;
      const cell = { x: cellX + j * cellW, y: podY, w: Math.max(0, cellW - 4), h: compact ? 18 : 22 };
      r.cells.push(cell);
      slots(candidates, cell, compact ? 20 : 48, 'pod', items);
    }
    slots(row.pods.filter(p => p.stage === 'you'), {
      x: side ? r.x + 78 : r.x + r.w - (compact ? 38 : 54), y: r.y + 1,
      w: compact ? 32 : 48, h: compact ? 18 : 22,
    }, compact ? 32 : 48, 'pod', items);
    const ordered = [...row.bays.filter(b => !b.orphan), ...row.bays.filter(b => b.orphan)];
    r.linkNote = row.bays.length && !row.linksReported ? { x: cellX, y: bayY, w: 124, h: 20 } : null;
    const bayX = cellX + (r.linkNote ? r.linkNote.w + 4 : 0);
    slots(ordered, { x: bayX, y: bayY, w: w - pad - 6 - bayX, h: 20 }, compact ? 98 : 128, 'bay', items);
    rows.push(r);
  });
  for (const pod of items.filter(x => x.kind === 'pod' && x.entry.wt)) {
    const bay = items.find(x => x.kind === 'bay' && x.entry.id === pod.entry.wt && x.entry.machine === pod.entry.machine);
    if (bay) links.push({ pod, bay });
  }
  return { width: w, height: h, compact, rail, rows, items, links, moreMachines, headY, gridX, gridW };
}

const C = { ink: '#e8ecff', dim: '#8d96bf', edge: '#1c2340', panel: '#0a0d1c', idle: '#5d678f',
  wait: '#ffbd55', failure: '#ff5a6e', cyan: '#00e5ff', well: '#080a14' };
function podPath(g, b) {
  const cut = Math.min(6, b.w / 4);
  g.beginPath(); g.moveTo(b.x + cut, b.y); g.lineTo(b.x + b.w - cut, b.y);
  g.lineTo(b.x + b.w, b.y + b.h / 2); g.lineTo(b.x + b.w - cut, b.y + b.h);
  g.lineTo(b.x + cut, b.y + b.h); g.lineTo(b.x, b.y + b.h / 2); g.closePath();
}
// Measured truncation keeps long metadata inside its own cell. Canvas strings
// are plain text; no task, message, prompt or event detail is read here.
function label(g, string, x, y, width, color = C.dim, align = 'left', bold = false) {
  g.font = (bold ? '700 ' : '') + '11px ui-monospace, monospace';
  g.textAlign = align; g.textBaseline = 'middle'; g.fillStyle = color;
  let s = text(string);
  if (g.measureText(s).width > width) {
    while (s.length && g.measureText(s + '…').width > width) s = s.slice(0, -1);
    s = g.measureText('…').width <= width ? s + '…' : '';
  }
  if (s) g.fillText(s, x, y);
}
export function drawBoard(g, model, G, nowMs, reducedMotion) {
  const { width: W, height: H, rail: R, compact } = G, t = reducedMotion ? 0 : nowMs / 1000;
  g.clearRect(0, 0, W, H); g.globalAlpha = 1; g.lineWidth = 1; g.setLineDash([]);
  g.fillStyle = '#0b0b0b'; g.fillRect(0, 0, W, H);
  g.fillStyle = C.panel; g.fillRect(R.x, R.y, R.w, R.h);
  // Keep the full rail name visible even on the outer screen: use two lines.
  if (compact) {
    label(g, 'NEEDS', R.x + 3, R.y + 12, 44, C.wait, 'left', true);
    label(g, 'YOU ' + model.counts.waiting, R.x + 3, R.y + 32, 44, C.wait, 'left', true);
  } else {
    label(g, 'NEEDS YOU', R.x + 4, R.y + 13, 82, C.wait, 'left', true);
    label(g, String(model.counts.waiting).padStart(2, '0'), R.x + 6, R.y + 36, 74, C.ink, 'left', true);
  }
  if (!model.tiles.length) {
    const x = R.x + (compact ? 54 : 94), width = R.w - (compact ? 60 : 100);
    label(g, 'ALL CLEAR · no approvals or failures', x + width / 2, R.y + R.h / 2, width, C.dim, 'center');
    g.fillStyle = C.cyan; g.globalAlpha = .4;
    const sweep = reducedMotion ? x : x + ((t * .2) % 1) * Math.max(0, width - 18);
    g.fillRect(sweep, R.y + R.h - 6, reducedMotion ? width : Math.min(18, width), 1); g.globalAlpha = 1;
  }
  if (!compact) STAGES.forEach((stage, i) => label(g, stage.toUpperCase(), G.gridX + G.gridW * (i + .5) / 4, G.headY + 9, G.gridW / 4 - 8, C.dim, 'center', true));
  for (const r of G.rows) {
    const row = r.row; g.globalAlpha = row.stale ? .45 : 1;
    g.fillStyle = C.panel; g.fillRect(r.x, r.y, r.w, r.h);
    g.strokeStyle = C.edge; g.strokeRect(r.x + .5, r.y + .5, r.w - 1, r.h - 1);
    g.fillStyle = row.color; g.fillRect(r.x + 1, r.y + 4, 2, r.h - 8);
    const side = G.gridX > r.x, nameW = side ? row.pods.some(p => p.stage === 'you') ? 60 : 112 : compact ? 64 : 120;
    label(g, row.name, r.x + 7, r.y + 11, nameW, row.color, 'left', true);
    let x = r.x + (side ? 7 : compact ? 76 : 138), y = r.y + (side ? 32 : 11);
    if (compact) {
      for (const stage of STAGES) {
        label(g, stage[0].toUpperCase() + r.counts[stage], x, y, 32, C.dim); x += 34;
      }
    }
    if (row.off) { label(g, '+' + row.off + ' off', x, y, 60, C.dim); if (!side) x += 64; else y += 20; }
    if (row.stale) label(g, 'STALE', x, y, 52, C.failure, 'left', true);
    // Static dot grid, kept behind the pods and out of the bay strip.
    g.fillStyle = C.edge;
    for (let yy = r.y + 30; yy < r.y + r.h - 28; yy += 12)
      for (let xx = G.gridX + 8; xx < r.x + r.w - 6; xx += 12) g.fillRect(xx, yy, 1, 1);
    if (r.linkNote) label(g, 'links not reported', r.linkNote.x, r.linkNote.y + 10, r.linkNote.w);
    if (!row.bays.length) label(g, row.hasInventory ? 'no worktrees' : 'branch data not available', G.gridX + 7, r.y + r.h - 14, G.gridW - 16);
  }
  for (const { pod: p, bay: b } of G.links) {
    const x = p.x + p.w / 2, y = p.y + p.h, bx = b.x + b.w / 2;
    g.globalAlpha = p.entry.stale ? .15 : .4; g.strokeStyle = p.entry.status === 'wait' ? C.wait : p.entry.color;
    g.setLineDash(p.entry.status === 'idle' ? [2, 3] : []); g.beginPath(); g.moveTo(x, y);
    g.bezierCurveTo(x, y + 5, bx, b.y - 5, bx, b.y); g.stroke(); g.setLineDash([]);
  }
  for (const b of G.items) {
    const e = b.entry; g.globalAlpha = e?.stale ? .45 : 1;
    if (b.kind === 'more') {
      g.strokeStyle = C.idle; g.setLineDash([3, 3]); g.strokeRect(b.x + .5, b.y + .5, b.w - 1, b.h - 1); g.setLineDash([]);
      label(g, '+' + b.n, b.x + b.w / 2, b.y + b.h / 2, b.w - 4, C.ink, 'center', true); continue;
    }
    if (b.kind === 'pod') {
      const busy = e.status === 'busy', waiting = e.status === 'wait';
      const color = waiting ? C.wait : busy ? e.color : e.stage === 'you' ? C.ink : C.idle;
      podPath(g, b); g.fillStyle = C.well; g.fill();
      if (busy || waiting) {
        const alpha = g.globalAlpha; g.globalAlpha *= waiting ? .17 + .1 * Math.sin(t * 2.6) : !reducedMotion && e.flash ? .8 : .22;
        g.fillStyle = color; g.fill(); g.globalAlpha = alpha;
      }
      g.strokeStyle = color; g.setLineDash(e.inferred ? [2, 2] : []); g.stroke(); g.setLineDash([]);
      const tool = text(e.tool).slice(0, 1).toUpperCase();
      label(g, e.stage === 'you' ? compact ? 'Y' : 'YOU' : !reducedMotion && e.flash && tool ? tool : compact ? e.tag.slice(0, 1) : e.tag,
        b.x + b.w / 2, b.y + b.h / 2, b.w - 4, busy || waiting ? C.ink : C.dim, 'center', true);
    } else if (b.kind === 'bay') {
      g.fillStyle = C.well; g.fillRect(b.x, b.y, b.w, b.h);
      g.strokeStyle = e.orphan ? C.idle : C.edge;
      if (e.orphan) {
        g.save(); g.beginPath(); g.rect(b.x, b.y, b.w, b.h); g.clip(); g.globalAlpha *= .4;
        for (let x = b.x - b.h; x < b.x + b.w; x += 7) { g.beginPath(); g.moveTo(x, b.y + b.h); g.lineTo(x + b.h, b.y); g.stroke(); }
        g.restore(); g.setLineDash([3, 3]);
      }
      g.strokeRect(b.x + .5, b.y + .5, b.w - 1, b.h - 1); g.setLineDash([]);
      let name = (e.missing ? '! ' : '') + e.label;
      if (e.orphan) {
        label(g, 'DRY', b.x + 4, b.y + 10, 22, C.dim, 'left', true);
        label(g, ageText(e.ageS), b.x + b.w - 4, b.y + 10, 36, C.dim, 'right');
        label(g, name, b.x + 30, b.y + 10, b.w - 72, e.missing ? C.failure : C.dim);
      } else label(g, name, b.x + 6, b.y + 10, b.w - 12, e.missing ? C.failure : C.ink);
    } else if (b.kind === 'tile') {
      const waiting = e.kind === 'wait', color = waiting ? C.wait : C.failure;
      g.globalAlpha = waiting ? .65 + .3 * Math.sin(t * 3) : e.opacity;
      g.fillStyle = waiting ? '#211708' : '#210a10'; g.fillRect(b.x, b.y, b.w, b.h);
      g.strokeStyle = color; g.strokeRect(b.x + .5, b.y + .5, b.w - 1, b.h - 1);
      label(g, waiting ? e.name : e.tool + ' failed', b.x + 6, b.y + 12, b.w - 12, color, 'left', true);
      label(g, waiting ? e.machineName + ' · ' + (e.waitS === null ? 'waiting' : ageText(e.waitS)) : e.name + ' · ' + e.machineName,
        b.x + 6, b.y + b.h - 11, b.w - 12, C.dim);
    }
  }
  g.globalAlpha = 1;
  if (G.moreMachines) label(g, '+' + G.moreMachines + ' machines · keyboard list has all', 8, H - 31, W - 16, C.dim);
  label(g, model.rows.length ? 'busy · wait · idle · bay = worktree · DRY = orphan' : 'No machines yet', 8, H - 10, W - 16);
}

export function mount(el, ctx) {
  const doc = el.ownerDocument;
  el.setAttribute('aria-label', 'Pipeline Board');
  const root = doc.createElement('section'); root.className = 'pw-board';
  root.setAttribute('aria-label', 'Pipeline Board: machines by recorded role');
  root.innerHTML = '<canvas aria-hidden="true"></canvas><p class="pw-summary" data-board-summary aria-live="polite" aria-atomic="true"></p>'
    + '<ol class="pw-a11y" aria-label="Board cards: attention, agents and worktrees"></ol>';
  el.append(root);
  const canvas = root.querySelector('canvas'), mirror = root.querySelector('ol'), summary = root.querySelector('[data-board-summary]');
  let w = el.clientWidth || 0, h = el.clientHeight || 0, state = null, model = null, geometry = null, html = '', destroyed = false;
  const tokens = new Map();
  const token = key => { if (!tokens.has(key)) tokens.set(key, { key }); return tokens.get(key); };
  const resolve = e => {
    const button = e.target?.closest?.('[data-board-key]');
    if (button && mirror.contains(button)) return token(button.dataset.boardKey);
    if (e.target !== canvas || !geometry) return null;
    const rect = canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) * w / (rect.width || w), y = (e.clientY - rect.top) * h / (rect.height || h);
    const item = geometry.items.find(b => b.entry && x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
    return item ? token(item.entry.key) : null;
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
  function render(s) {
    if (destroyed || !s) return;
    state = s;
    const now = ctx.now ? ctx.now() : Date.now(), reduced = !!ctx.reducedMotion?.();
    model = buildBoard(s, now); geometry = layoutBoard(model, w, h);
    const active = mirror.contains(doc.activeElement) ? doc.activeElement.dataset.boardKey : null;
    const next = accessibleHTML(model);
    if (html !== next) {
      html = next; mirror.innerHTML = next;
      if (active) [...mirror.querySelectorAll('[data-board-key]')].find(b => b.dataset.boardKey === active)?.focus({ preventScroll: true });
    }
    if (summary.textContent !== model.summary) summary.textContent = model.summary;
    const keys = new Set(model.entries.map(e => e.key));
    for (const k of tokens.keys()) if (!keys.has(k)) tokens.delete(k);
    const dpr = ctx.dpr ? ctx.dpr() : 1;
    const cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const g = canvas.getContext('2d');
    if (g && w > 0 && h > 0) { g.setTransform(dpr, 0, 0, dpr, 0, 0); drawBoard(g, model, geometry, now, reduced); }
    if (!doc.hidden && !reduced) ctx.invalidate?.('pulses');
  }
  return { render,
    resize(width, height) { w = Math.max(0, width || 0); h = Math.max(0, height || 0); if (state) render(state); },
    destroy() { destroyed = true; taps.destroy(); tokens.clear(); root.removeEventListener('click', click); root.removeEventListener('keydown', key); root.remove(); },
  };
}
