// PV1: stage-flow drawing and an equivalent keyboard list. No feed or page sizing
// is owned here; all live facts arrive through the page's shared state and clock.
import { buildModel, inspectRef } from './pipeline.js';
import { hookMachines, traceEvents, traceTime, travellingTraces, TRACE_LIFE } from './store.js';
import { agentWorktree, worktreesOf } from './derive.js';
import { hostOf } from './views.js';
import { esc, hex } from './fmt.js';
import { bindTapGuard } from './tap.js';
import { patchHTML } from './patch-html.js';

export const STAGES = ['plan', 'build', 'review', 'merge'];
export function parseChainLabel(label) {
  const m = typeof label === 'string' && /^(plan|build|review|merge)-([a-z0-9-]{1,40})$/.exec(label);
  return m && m[0] === label ? { stage: m[1], lane: m[2] } : null;
}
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

function boardChains(state, rows, nowMs) {
  const machines = new Map(rows.map(r => [r.id, r])), chains = new Map();
  const events = [...new Map(array(state?.handoffs).filter(e => e && e.kind === 'handoff'
    && (e.provenance === 'observed' || (e.provenance === 'inferred' && e.data?.inferred === true)) && finite(e.ts_ingest)).map(e => [e.id, e])).values()]
    .sort((a, b) => a.ts_ingest - b.ts_ingest || a.id - b.id);
  for (const e of events) {
    const parsed = parseChainLabel(e.data?.label), d = e.data;
    const inferred = e.provenance === 'inferred' && d?.inferred === true;
    const fromMachine = d?.declared === true ? d.from : state.hostMap?.[e.host_id], machine = d?.to ?? state.hostMap?.[d?.to_host];
    // A lead-recorded hand-off is also recorded somewhere: that host has to be a machine here too.
    if (!parsed || !machines.has(fromMachine) || !machines.has(machine)
      || (d?.declared === true && !machines.has(state.hostMap?.[e.host_id]))) continue;
    // BC3: a chain key (inferred, from git) wins; an event without one joins the one open chain
    // of its lane name, or the one just finished unless it starts a build, else keeps its own.
    const named = [...chains.values()].filter(c => c.lane === parsed.lane), open = named.filter(c => !c.complete);
    const only = open.length ? open : parsed.stage === 'build' ? [] : named;
    const own = 'lane:' + parsed.lane;
    const key = d?.chain ? 'chain:' + d.chain : only.length === 1 ? only[0].key : own;
    // A step recorded before git showed it: the first keyed event takes that chain over.
    if (d?.chain && !open.some(c => c.key === key) && chains.get(own)?.complete === false) {
      chains.set(key, Object.assign(chains.get(own), { key, repo: d.repo })); chains.delete(own);
    }
    const previous = chains.get(key);
    const chain = (previous?.complete && parsed.stage === 'build' ? null : previous)
      || { key, lane: parsed.lane, repo: d?.chain ? d.repo : undefined, links: [], complete: false, mergeAt: null };
    const duplicate = chain.links.find(l => l.stage === parsed.stage && l.fromMachine === fromMachine
      && l.machine === machine && (l.inferred || inferred));
    if (duplicate) { duplicate.inferred ||= inferred; continue; }
    chain.links.push({ id: e.id, fromMachine, machine, fromStage: chain.links.at(-1)?.stage || 'plan',
      stage: parsed.stage, declared: d.declared === true, inferred, ts: e.ts_ingest,
      fromName: machines.get(fromMachine).name, machineName: machines.get(machine).name });
    if (parsed.stage === 'merge') { chain.complete = true; chain.mergeAt = e.ts_ingest * 1000; }
    chains.set(key, chain);
  }
  for (const c of chains.values()) {
    // A build that stays on one machine is hidden once the chain built on another machine.
    if (c.links.some(l => l.stage === 'build' && l.fromMachine !== l.machine))
      c.links = c.links.filter(l => !(l.stage === 'build' && l.fromMachine === l.machine));
    // A build always leaves the plan; later links follow the link before them in time.
    c.links.forEach((l, i) => { l.fromStage = i && !(l.stage === 'build' && c.links[i - 1].stage === 'build') ? c.links[i - 1].stage : 'plan'; });
  }
  return [...chains.values()].filter(c => !c.complete || nowMs < c.mergeAt + 120000);
}

export function buildBoard(state, nowMs, reduced = false) {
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
        harness: c.harness, ageS: null, lane: null,
        stage: c.role === 'approval' ? 'you' : c.role, tag: tagOf(c), status: waiting ? 'wait' : c.status,
        color: m.color, stale: m.stale, inferred: c.inferred, hookKeys: c.hookKeys || [], ref: inspectRef(c),
        wt: agentWorktree(state, source, a, c.notInRecords),
        waitS: since.length ? Math.max(0, now - Math.min(...since)) : null,
        tool: array(c.hooks).map(h => h.currentTool).filter(Boolean).at(-1) || null, flash: false,
        // Retained observed tool metadata; shared model consumers still use these fields.
        flareAt: null, failAt: null };
    });
    const bays = worktreesOf(state, m.id).map(w => ({ ...w, kind: 'bay', worktreeKind: w.kind, key: 'bay:' + m.id + ':' + w.id,
      label: w.branch || (w.detached ? '@' + w.detached : w.name),
      linksReported, orphan: linksReported && w.kind !== 'main' && !w.agents.length,
      ageS: finite(w.head_mtime) ? Math.max(0, now - w.head_mtime) : null,
      ref: { type: 'worktree', machine: m.id, id: w.id } }));
    for (const p of all) p.lane = bays.find(b => b.id === p.wt)?.name || null;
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
    let fresh = false; // one pass over the pulses: a flash under 650 ms old, and the newest flare time
    for (const x of array(state.pulses)) if (x?.id === e.id) {
      if (nowMs - x.at >= 0 && nowMs - x.at < 650) fresh = true;
      if (finite(x.at) && (p.flareAt === null || x.at > p.flareAt)) p.flareAt = x.at;
    }
    if (fresh) { p.flash = !p.stale; p.tool = e.hook?.tool_name || p.tool; }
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
    reviews: pods.filter(p => p.stage === 'review' && p.status !== 'off').length,
    bays: rows.reduce((n, r) => n + r.bays.length, 0) };
  // Age is time since the first retained observation of this exact agent, never a guessed process age.
  for (const p of pods) {
    const times = array(state?.log).filter(e => e?.provenance === 'observed' && e.host === p.machine
      && p.hookKeys.includes(e.joinKey?.hookKey)).map(eventTime).filter(finite);
    p.ageS = times.length ? Math.max(0, now - Math.min(...times)) : null;
  }
  const traces = traceEvents(state, pods), byId = Object.fromEntries(pods.map(p => [p.id, p]));
  for (const e of array(state?.log)) if (traces[e?.id]) traces[e.id].observedAt = traceTime(state, e, nowMs);
  const handoffs = travellingTraces(state, { traceEvents: traces, byId }, nowMs, reduced)
    .filter(t => t.type === 'handoff' && t.fromMachine !== t.machine);
  const chains = boardChains(state, rows, nowMs);
  return { rows, tiles, entries, counts, handoffs, chains, summary: counts.agents + ' agents, ' + counts.busy + ' busy, '
    + counts.waiting + ' waiting, ' + counts.reviews + ' at review' };
}

const C = { ink: '#e8ecff', dim: '#8d96bf', edge: '#1c2340', panel: '#0a0d1c', faint: '#3a4268',
  red: '#ff3b5c', cyan: '#00e5ff', white: '#ffffff' };
const stageName = stage => stage === 'you' ? 'approval' : stage;
const allAgents = model => model.rows.flatMap(r => r.all);
const isActive = p => ['busy', 'review', 'wait', 'check'].includes(p.status);
const splitAgents = agents => ({ active: agents.filter(isActive), idleOff: agents.filter(p => !isActive(p)) });
const activeFirst = agents => { const { active, idleOff } = splitAgents(agents); return active.concat(idleOff); };
export function boardCard(model, key) {
  if (!model || !key) return null;
  const row = model.rows.find(r => key === 'machine:' + r.id || STAGES.some(s => key === 'node:' + r.id + ':' + s));
  if (row) {
    const stage = STAGES.find(s => key === 'node:' + row.id + ':' + s);
    const { active, idleOff } = splitAgents(row.all);
    return { key, title: row.name + (stage ? ' · ' + stage : ''), color: row.color,
      sub: stage ? 'Agents at ' + stage : active.length + ' active · ' + idleOff.length + ' idle/off' + (row.stale ? ' · stale' : ''),
      agents: stage ? row.pods.filter(p => p.stage === stage) : activeFirst(row.all) };
  }
  const agents = allAgents(model);
  if (key === 'reviews' || key === 'blocked' || key === 'flow') return {
    key, title: key === 'reviews' ? 'Reviews' : key === 'blocked' ? 'Blocked' : 'Flow', color: key === 'blocked' ? C.red : C.cyan,
    sub: key === 'reviews' ? 'Agents at review' : key === 'blocked' ? 'Waiting agents' : 'All agents',
    agents: activeFirst(agents.filter(p => key === 'flow' || (key === 'reviews' ? p.stage === 'review' && p.status !== 'off' : p.status === 'wait'))),
  };
  const agent = agents.find(p => p.key === key);
  return agent ? { key, title: agent.name, sub: agent.machineName, color: agent.color, agents: [agent] } : null;
}
export function boardCardHTML(card, expanded = false) {
  const split = card.agents.length > 1;
  const { active, idleOff } = split ? splitAgents(card.agents) : { active: card.agents, idleOff: [] };
  const rows = agents => agents.map(p => '<li' + (p.status === 'wait' ? ' class="blocked"' : '') + '>'
      + '<span class="pv-role">' + esc(stageName(p.stage)) + '</span><span class="pv-agent"><b>' + esc(p.name) + '</b> · '
      + esc(p.lane || 'no worktree link') + ' · ' + esc(p.harness) + (p.tool ? ' · ' + esc(p.tool) : '')
      + ' · ' + esc(p.status) + (p.stale ? ' · stale' : '') + (p.inferred ? ' · inferred, not in records' : '')
      + '<button type="button" data-board-inspect="' + esc(p.key) + '">Inspect agent</button></span>'
      + '<span class="pv-age">' + esc(ageText(p.ageS)) + '</span></li>').join('');
  return '<h2 id="pv-card-title">' + esc(card.title) + '</h2><p class="pv-sub">' + esc(card.sub) + '</p><ul>'
    + (active.length ? rows(active) : '<li class="pv-empty">' + (idleOff.length ? 'No active agents' : 'No agents at this stage') + '</li>') + '</ul>'
    + (idleOff.length ? '<button type="button" data-board-off-toggle data-anim="aria-expanded" aria-expanded="' + expanded + '">'
      + (expanded ? 'Hide idle/off' : 'Show ' + idleOff.length + ' idle/off') + '</button><ul data-board-off aria-label="Idle/Off" data-anim="hidden"'
      + (expanded ? '' : ' hidden') + '>' + rows(idleOff) + '</ul>' : '');
}
export function paintBoardCard(content, expanded) {
  const toggle = content.querySelector('[data-board-off-toggle]'), off = content.querySelector('[data-board-off]');
  if (toggle) toggle.setAttribute('aria-expanded', String(expanded));
  if (off) off.hidden = !expanded;
}
const agentLabel = p => p.name + ' on ' + p.machineName + ', ' + stageName(p.stage) + ', ' + p.status
  + ', ' + (p.lane || 'no worktree link') + ', ' + p.harness + ', ' + ageText(p.ageS)
  + (p.stale ? ', stale' : '') + (p.inferred ? ', inferred, not in records' : '');
export function accessibleHTML(model) {
  const button = (key, label) => '<li><button type="button" data-board-key="' + esc(key) + '" aria-haspopup="dialog">' + esc(label) + '</button></li>';
  const shared = new Set(array(model.chains).map(c => c.lane).filter((lane, i, all) => all.indexOf(lane) !== all.lastIndexOf(lane)));
  return model.rows.map(r => {
    const { active, idleOff } = splitAgents(r.all);
    return button('machine:' + r.id, r.name + ', ' + active.length + ' active, ' + idleOff.length + ' idle/off')
    + STAGES.map(s => button('node:' + r.id + ':' + s, r.name + ', ' + s + ', ' + r.pods.filter(p => p.stage === s).length + ' agents')).join('')
    + r.all.map(p => button(p.key, agentLabel(p))).join('');
  }).join('')
    + button('flow', 'Flow ' + model.counts.busy + ' / ' + model.counts.agents)
    + button('reviews', 'Reviews ' + model.counts.reviews) + button('blocked', 'Blocked ' + model.counts.waiting)
    + array(model.chains).map(c => {
      // A missing observed connection is a separator, never an invented arrow.
      let route = '', previous = null;
      for (const l of c.links) {
        if (!previous || previous.machine !== l.fromMachine) route += (route ? '; ' : '') + l.fromName + ' ' + l.fromStage;
        route += ' → ' + l.machineName + ' ' + l.stage; previous = l;
      }
      return '<li tabindex="0" data-board-chain="' + esc(c.lane) + '">'
        + esc('Chain ' + c.lane + (c.repo && shared.has(c.lane) ? ' (' + c.repo + ')' : '') + ': ' + route + (c.complete ? ' (complete)' : ' (incomplete)')) + '</li>';
    }).join('');
}

export function layoutBoard(model, width, height) {
  const w = Math.max(0, width), h = Math.max(0, height), compact = w < 520;
  const pad = 8, left = w < 430 ? 100 : w < 600 ? 128 : 188, top = 54, bottom = Math.max(top, h - 64);
  const gridW = Math.max(0, w - left - pad), xs = STAGES.map((_, i) => left + gridW * (i + .5) / 4);
  const capacity = Math.max(0, Math.floor((bottom - top) / 50)), visible = model.rows.slice(0, capacity);
  const rowH = visible.length ? (bottom - top) / visible.length : 0, items = [];
  const rows = visible.map((row, i) => {
    const y = top + (i + .5) * rowH;
    const nodes = STAGES.map((stage, j) => {
      const agents = row.pods.filter(p => p.stage === stage);
      const node = { machine: row.id, stage, x: xs[j], y, agents, waiting: agents.some(p => p.status === 'wait') };
      items.push({ key: 'node:' + row.id + ':' + stage, kind: 'node', x: xs[j] - Math.min(22, gridW / 8), y: y - 22,
        w: Math.min(44, gridW / 4), h: 44 });
      return node;
    });
    const r = { row, x: pad, y: top + i * rowH, w: w - pad * 2, h: rowH, nodes,
      points: nodes.filter(n => n.agents.length), busy: row.pods.some(p => p.status === 'busy'),
      badges: [...new Set(row.all.map(p => p.tag[0]))].slice(0, 3) };
    items.push({ kind: 'machine', key: 'machine:' + row.id, x: pad, y: r.y + 3, w: Math.max(0, left - pad - 4), h: rowH - 6 });
    return r;
  });
  const singles = array(model.chains).flatMap(c => c.links.map(l => ({ ...l, lane: c.lane }))).flatMap(l => {
    const fromRow = rows.find(r => r.row.id === l.fromMachine), toRow = rows.find(r => r.row.id === l.machine);
    if (!fromRow || !toRow) return [];
    return [{ ...l, from: fromRow.nodes[STAGES.indexOf(l.fromStage)], to: toRow.nodes[STAGES.indexOf(l.stage)],
      color: fromRow.row.color, stale: fromRow.row.stale || toRow.row.stale }];
  });
  // BC3: links with the same two end points are drawn once.
  const chainLinks = [];
  for (const l of singles) {
    const same = chainLinks.find(d => d.from === l.from && d.to === l.to);
    if (!same) { chainLinks.push({ ...l, ids: [l.id], lanes: [l.lane] }); continue; }
    same.ids.push(l.id); if (!same.lanes.includes(l.lane)) same.lanes.push(l.lane);
    same.declared ||= l.declared; same.inferred ||= l.inferred; same.stale &&= l.stale;
  }
  // Labels keep clear of one another and of the machine lines with their dots.
  const placed = rows.map(r => ({ x0: left, x1: w, y0: r.y + r.h / 2 - 7, y1: r.y + r.h / 2 + 7 }));
  for (const l of chainLinks) {
    const more = n => l.lanes.length > n ? ' +' + (l.lanes.length - n) : '', first = l.lanes[0];
    const wording = [l.stage + ' ' + l.lanes.slice(0, 2).join(', ') + more(2), l.stage + ' ' + first + more(1),
      l.stage + ' ' + (first.length > 10 ? first.slice(0, 9) + '…' : first) + more(1)];
    l.text = wording[0]; l.labelAt = null;
    search: for (const words of wording) for (const t of [.5, .35, .65, .25, .75]) for (const dy of [-14, 14]) {
      const half = words.length * 6.2 / 2;
      const p = curveAt(l.from, l.to, t), box = { x0: p.x - half, x1: p.x + half, y0: p.y + dy - 6, y1: p.y + dy + 6 };
      if (box.x0 < left || box.x1 > w - 8 || box.y0 < top - 12 || box.y1 > bottom) continue;
      if (placed.some(o => box.x0 < o.x1 && o.x0 < box.x1 && box.y0 < o.y1 && o.y0 < box.y1)) continue;
      placed.push(box); l.text = words; l.labelAt = { x: p.x, y: p.y + dy }; break search;
    }
  }
  const handoffs = array(model.handoffs).flatMap(t => {
    const link = chainLinks.find(l => l.ids.includes(t.id));
    if (link) return [{ ...t, from: link.from, to: link.to, color: link.color }];
    const fromRow = rows.find(r => r.row.id === t.fromMachine), toRow = rows.find(r => r.row.id === t.machine);
    const from = fromRow?.points.at(-1);
    if (!from || !toRow) return [];
    const receiver = toRow.row.pods.find(p => p.id === t.node && STAGES.includes(p.stage));
    const next = Math.min(3, STAGES.indexOf(toRow.points.at(-1)?.stage) + 1);
    const to = toRow.nodes[receiver ? STAGES.indexOf(receiver.stage) : next];
    return [{ ...t, from, to, color: fromRow.row.color }];
  });
  const footerY = Math.max(0, h - 48), footerWidths = [w * .44, w * .28, w * .28];
  let x = 0;
  for (const [i, key] of ['flow', 'reviews', 'blocked'].entries()) {
    items.push({ kind: 'footer', key, x, y: footerY, w: footerWidths[i], h: Math.min(44, h) }); x += footerWidths[i];
  }
  return { width: w, height: h, compact, rows, items, handoffs, chainLinks, xs, left, top, bottom, footerY,
    moreMachines: model.rows.length - rows.length };
}
const pointOnLine = (points, f) => {
  if (points.length === 1) return points[0];
  const start = points[0], end = points.at(-1);
  return { x: start.x + (end.x - start.x) * f, y: start.y };
};
const curveAt = (a, b, t) => {
  const u = 1 - t, k = (b.x - a.x) / 2;
  return { x: u*u*u*a.x + 3*u*u*t*(a.x+k) + 3*u*t*t*(b.x-k) + t*t*t*b.x,
    y: u*u*u*a.y + 3*u*u*t*a.y + 3*u*t*t*b.y + t*t*t*b.y };
};
export function flowEffects(model, G, now, reduced) {
  const pulses = [];
  if (!reduced) for (const r of G.rows) if (r.busy && !r.row.stale && r.points.length) {
    for (let i = 0; i < 2; i++) {
      const f = ((now / 5000 + i / 2) % 1 + 1) % 1;
      const points = [{ x: G.left, y: r.points[0].y }, ...r.points];
      pulses.push({ machine: r.row.id, ...pointOnLine(points, f), color: r.row.color, f, points });
    }
  }
  const handoffs = G.handoffs.flatMap(t => {
    const k = reduced ? 1 : (now - t.at) / TRACE_LIFE;
    if (now < t.at || now - t.at >= (reduced ? 1300 : TRACE_LIFE)) return [];
    return [{ ...t, k, point: curveAt(t.from, t.to, Math.min(1, k / .8)), arrival: reduced ? .6 : Math.max(0, (k - .8) / .2) }];
  });
  return { pulses, handoffs };
}
function label(g, value, x, y, width, color = C.dim, align = 'left', size = 12, bold = false) {
  g.font = (bold ? '600 ' : '') + size + 'px ui-monospace, monospace';
  g.textAlign = align; g.textBaseline = 'middle'; g.fillStyle = color;
  let s = text(value);
  while (s.length && g.measureText(s).width > width) s = s.slice(0, -2) + (s.length > 1 ? '…' : '');
  if (s) g.fillText(s, x, y);
}
const dot = (g, x, y, r, fill = true) => { g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); if (fill) g.fill(); else g.stroke(); };
function path(g, points) {
  g.beginPath(); g.moveTo(points[0].x, points[0].y);
  for (const p of points.slice(1)) g.lineTo(p.x, p.y);
}
function curve(g, a, b) {
  const k = (b.x - a.x) / 2;
  g.beginPath(); g.moveTo(a.x, a.y); g.bezierCurveTo(a.x + k, a.y, b.x - k, b.y, b.x, b.y);
}
function stageIcon(g, stage, x, y) {
  g.save(); g.translate(x - 9, y - 9); g.strokeStyle = C.ink; g.lineWidth = 1.7; g.beginPath();
  if (stage === 'plan') { g.rect(3, 2, 12, 15); g.moveTo(6, 7); g.lineTo(12, 7); g.moveTo(6, 11); g.lineTo(10, 11); }
  else if (stage === 'build') { g.moveTo(5, 4); g.lineTo(0, 9); g.lineTo(5, 14); g.moveTo(13, 4); g.lineTo(18, 9); g.lineTo(13, 14); g.moveTo(11, 2); g.lineTo(7, 16); }
  else if (stage === 'review') { g.arc(7, 7, 5, 0, Math.PI*2); g.moveTo(11, 11); g.lineTo(17, 17); }
  else { g.moveTo(4, 3); g.lineTo(4, 15); g.moveTo(15, 5); g.bezierCurveTo(15, 11, 7, 9, 4, 15); }
  g.stroke(); if (stage === 'merge') { dot(g, 4, 2, 2, false); dot(g, 4, 16, 2, false); dot(g, 15, 3, 2, false); } g.restore();
}
export function drawBoard(g, model, G, now, reduced, history = [], selected = null) {
  const { width: W, height: H } = G;
  g.clearRect(0, 0, W, H); g.globalAlpha = 1; g.lineWidth = 1; g.lineCap = 'round'; g.setLineDash([]);
  g.fillStyle = '#0b0b0b'; g.fillRect(0, 0, W, H);
  g.fillStyle = C.panel; g.beginPath(); g.roundRect(1, 1, Math.max(0, W - 2), Math.max(0, H - 58), 12); g.fill();
  g.strokeStyle = C.edge; g.stroke();
  STAGES.forEach((s, i) => { stageIcon(g, s, G.xs[i], 17); label(g, s.toUpperCase(), G.xs[i], 39, (W - G.left - 8) / 4, C.dim, 'center', 11, true); });
  g.strokeStyle = C.edge; g.setLineDash([3, 5]);
  for (const x of G.xs) { g.beginPath(); g.moveTo(x, G.top); g.lineTo(x, G.bottom); g.stroke(); } g.setLineDash([]);
  for (const r of G.rows) {
    const row = r.row, focus = selected === 'machine:' + row.id || STAGES.some(s => selected === 'node:' + row.id + ':' + s);
    g.globalAlpha = row.stale ? .35 : 1;
    if (focus) { g.fillStyle = row.color; g.globalAlpha *= .1; g.beginPath(); g.roundRect(r.x, r.y + 3, G.left - 12, r.h - 6, 10); g.fill(); g.globalAlpha = row.stale ? .35 : 1; }
    g.fillStyle = row.color; dot(g, r.x + 12, r.y + r.h / 2 - 14, 4.5);
    label(g, row.name, r.x + 24, r.y + r.h / 2 - 14, G.left - r.x - 32, C.ink, 'left', 14, true);
    const { active, idleOff } = splitAgents(row.all);
    g.font = '12px ui-monospace, monospace';
    g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillStyle = C.dim;
    const count = active.length + ' · ' + idleOff.length + ' idle/off';
    g.fillText(g.measureText(count).width <= G.left - 24 ? count : active.length + ' active',
      r.x + 8, r.y + r.h / 2 + (r.h < 72 ? 0 : 6));
    r.badges.forEach((badge, j) => {
      const x = r.x + 8 + j * 24, y = r.y + r.h / 2 + (r.h < 72 ? 16 : 25);
      g.fillStyle = row.color; const alpha = g.globalAlpha; g.globalAlpha *= .14;
      g.beginPath(); g.roundRect(x, y - 8, 20, 17, 5); g.fill(); g.globalAlpha = alpha;
      g.strokeStyle = row.color; g.stroke(); label(g, badge, x + 10, y, 18, row.color, 'center', 11, true);
    });
    if (r.points.length) {
      const pts = [{ x: G.left, y: r.points[0].y }, ...r.points];
      path(g, pts); g.strokeStyle = row.color;
      if (r.busy) { g.globalAlpha *= .13; g.lineWidth = 9; g.stroke(); g.globalAlpha = row.stale ? .3 : .85; }
      else g.globalAlpha *= .3;
      g.lineWidth = r.busy ? 2 : 1; g.stroke();
    } else { // Idle machines retain a dim guide, with no occupied-stage dot or pulse.
      g.globalAlpha *= .25; g.strokeStyle = row.color; g.lineWidth = 1;
      path(g, [{ x: G.left, y: r.y + r.h / 2 }, { x: W - 10, y: r.y + r.h / 2 }]); g.stroke();
    }
    for (const n of r.nodes) {
      g.globalAlpha = row.stale ? .35 : 1; g.lineWidth = 1.6; g.fillStyle = C.panel; dot(g, n.x, n.y, 7);
      g.strokeStyle = n.waiting ? C.red : n.agents.length ? row.color : C.faint; dot(g, n.x, n.y, 7, false);
      if (n.agents.length) { g.fillStyle = n.waiting ? C.red : row.color; dot(g, n.x, n.y, n.waiting ? 3 : 2.4); }
      if (n.waiting) {
        const k = reduced ? .4 : (now / 1100) % 1; g.globalAlpha *= reduced ? .8 : (1 - k) * .95;
        g.strokeStyle = C.red; dot(g, n.x, n.y, 9 + k * 10, false);
      }
    }
  }
  for (const l of array(G.chainLinks)) {
    if (l.from.x === l.to.x && l.from.y === l.to.y) continue; // a link from a point to itself has no curve or arrowhead
    g.globalAlpha = l.stale ? .35 : .8; g.strokeStyle = l.color; g.lineWidth = 1.8;
    g.setLineDash(l.declared && !l.inferred ? [6, 4] : []); curve(g, l.from, l.to); g.stroke(); g.setLineDash([]);
    const near = curveAt(l.from, l.to, .96), angle = Math.atan2(l.to.y - near.y, l.to.x - near.x);
    g.fillStyle = l.color; g.beginPath(); g.moveTo(l.to.x, l.to.y);
    g.lineTo(l.to.x - 7 * Math.cos(angle - .45), l.to.y - 7 * Math.sin(angle - .45));
    g.lineTo(l.to.x - 7 * Math.cos(angle + .45), l.to.y - 7 * Math.sin(angle + .45)); g.closePath(); g.fill();
  }
  // Names last, each on a patch of the panel, so no curve cuts through the words.
  for (const l of array(G.chainLinks)) if (l.labelAt) {
    const wide = l.text.length * 6.2;
    g.globalAlpha = .88; g.fillStyle = C.panel; g.fillRect(l.labelAt.x - wide / 2 - 2, l.labelAt.y - 7, wide + 4, 14);
    g.globalAlpha = l.stale ? .35 : 1;
    label(g, l.text, l.labelAt.x, l.labelAt.y, wide, l.color, 'center', 10);
  }
  const effects = flowEffects(model, G, now, reduced);
  for (const t of effects.handoffs) {
    curve(g, t.from, t.to); g.strokeStyle = t.color; g.lineWidth = 9; g.globalAlpha = .13; g.stroke();
    g.lineWidth = 2; g.globalAlpha = .85; g.stroke();
    g.fillStyle = C.white; dot(g, t.point.x, t.point.y, 2.6);
    if (t.arrival) { g.strokeStyle = t.color; g.globalAlpha = 1 - t.arrival * .7; dot(g, t.to.x, t.to.y, 8 + t.arrival * 12, false); }
  }
  for (const p of effects.pulses) {
    g.globalAlpha = .22; g.fillStyle = p.color; dot(g, p.x, p.y, 6);
    g.fillStyle = C.white;
    for (let i = 7; i >= 1; i--) {
      const length = p.points.at(-1).x - p.points[0].x, f = p.f - i * 5 / (length || 1);
      if (f < 0) continue;
      const q = pointOnLine(p.points, f); g.globalAlpha = (1 - i / 8) * .45; dot(g, q.x, q.y, 1.8 - i * .12);
    }
    g.globalAlpha = 1; dot(g, p.x, p.y, 2.4);
  }
  g.globalAlpha = 1; g.lineWidth = 1; g.fillStyle = C.panel;
  g.beginPath(); g.roundRect(1, G.footerY, Math.max(0, W - 2), Math.min(44, H), 12); g.fill(); g.strokeStyle = C.edge; g.stroke();
  const labels = ['Flow ' + model.counts.busy + ' / ' + model.counts.agents, 'Reviews ' + model.counts.reviews, 'Blocked ' + model.counts.waiting];
  G.items.filter(i => i.kind === 'footer').forEach((b, i) => label(g, labels[i], b.x + b.w / 2, b.y + 22,
    b.w - 6 - (i === 0 ? 36 : 0), i === 2 && model.counts.waiting ? C.red : C.ink, 'center', G.compact ? 11 : 13));
  if (history.length) {
    const x = W * .44 - 38, y = G.footerY + 14, high = Math.max(1, ...history);
    g.beginPath(); history.forEach((v, i) => { const px = x + i * 32 / Math.max(1, history.length - 1), py = y + 14 - v / high * 12;
      if (i) g.lineTo(px, py); else g.moveTo(px, py); }); g.strokeStyle = C.cyan; g.lineWidth = 1.5; g.stroke();
  }
  if (G.moreMachines) label(g, '+' + G.moreMachines + ' machines · keyboard list has all', 8, G.footerY - 8, W - 16, C.dim, 'left', 11);
  if (!model.rows.length) label(g, 'No machines yet', W / 2, H / 2, W - 16, C.dim, 'center');
  g.globalAlpha = 1;
}

export function mount(el, ctx) {
  const doc = el.ownerDocument;
  el.setAttribute('aria-label', 'Pipeline Board');
  const root = doc.createElement('section'); root.className = 'pw-board'; root.setAttribute('aria-label', 'Pipeline Board: stage flow by machine');
  root.innerHTML = '<canvas aria-hidden="true" data-anim="width height style"></canvas>'
    + '<p class="pw-summary" data-board-summary aria-live="polite" aria-atomic="true"></p>'
    + '<ol class="pw-a11y" aria-label="Board machines, stages, agents and footer"></ol>'
    + '<section class="pv-card" role="dialog" aria-modal="true" aria-labelledby="pv-card-title" data-anim="style hidden" hidden>'
    + '<button type="button" class="pv-close" data-board-close aria-label="Close card">×</button><div data-board-card></div></section>';
  el.append(root);
  const canvas = root.querySelector('canvas'), mirror = root.querySelector('ol'), summary = root.querySelector('[data-board-summary]');
  const card = root.querySelector('.pv-card'), content = root.querySelector('[data-board-card]');
  let w = el.clientWidth || 0, h = el.clientHeight || 0, state = null, model = null, geometry = null, destroyed = false;
  let selected = null, returnKey = null, returnKeyboard = false, cardHTML = '', mirrorHTML = '', reading = null;
  let builtAt = -Infinity, resized = true;
  const history = [], tokens = new Map(), expandedCards = new Set();
  const token = key => { if (!tokens.has(key)) tokens.set(key, { key }); return tokens.get(key); };
  function resolve(e) {
    const button = e.target?.closest?.('[data-board-key], [data-board-inspect], [data-board-close], [data-board-off-toggle]');
    if (button && root.contains(button)) return token(button.dataset.boardKey || (button.dataset.boardInspect ? 'inspect:' + button.dataset.boardInspect
      : button.dataset.boardOffToggle !== undefined ? 'off' : 'close'));
    if (e.target !== canvas || !geometry) return null;
    const rect = canvas.getBoundingClientRect(), x = (e.clientX - rect.left) * w / (rect.width || w), y = (e.clientY - rect.top) * h / (rect.height || h);
    const item = geometry.items.find(b => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
    return item ? token(item.key) : null;
  }
  const taps = bindTapGuard(root, resolve);
  function close(restore = true) {
    selected = null; card.hidden = true; mirror.inert = false;
    if (restore && returnKeyboard && returnKey) [...mirror.querySelectorAll('[data-board-key]')].find(b => b.dataset.boardKey === returnKey)?.focus({ preventScroll: true });
    else if (card.contains(doc.activeElement)) doc.activeElement.blur?.();
    ctx.invalidate?.('ui');
  }
  function refreshCard() {
    const data = boardCard(model, selected);
    if (!data) { close(); return; }
    const expanded = expandedCards.has(data.key), next = boardCardHTML(data, expanded); if (next !== cardHTML) {
      const active = content.contains(doc.activeElement) ? doc.activeElement.dataset.boardInspect : null;
      const focusedToggle = content.contains(doc.activeElement) && doc.activeElement.dataset.boardOffToggle !== undefined;
      patchHTML(content, next); cardHTML = next;
      if (active) [...content.querySelectorAll('[data-board-inspect]')].find(b => b.dataset.boardInspect === active)?.focus({ preventScroll: true });
      if (focusedToggle) content.querySelector('[data-board-off-toggle]')?.focus({ preventScroll: true });
    }
    paintBoardCard(content, expanded);
    card.style.setProperty('--c', hex(data.color)); card.hidden = false; mirror.inert = true;
  }
  function open(target, keyboard) {
    const key = target?.key; if (!key) return;
    if (key === 'off' && selected) {
      if (expandedCards.has(selected)) expandedCards.delete(selected); else expandedCards.add(selected);
      refreshCard(); ctx.invalidate?.('ui'); return;
    }
    if (key === 'close') { close(); return; }
    if (key.startsWith('inspect:')) {
      const p = allAgents(model).find(p => p.key === key.slice(8)); if (!p) return;
      close(false); const ref = { ...p.ref, ...(keyboard ? { kbd: true } : {}) };
      if (ctx.openInspector) ctx.openInspector(ref); else ctx.select?.(ref); return;
    }
    if (!boardCard(model, key)) return;
    selected = key; returnKey = key; returnKeyboard = keyboard; refreshCard(); root.querySelector('[data-board-close]').focus({ preventScroll: true }); ctx.invalidate?.('ui');
  }
  const click = e => { const target = resolve(e); if (target && taps.accept(e, target)) open(target, e.detail === 0); };
  const keydown = e => {
    if (!card.hidden && e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (!card.hidden && e.key === 'Tab') {
      const buttons = [...card.querySelectorAll('button')].filter(b => !b.closest('[data-board-off]')?.hidden), index = buttons.indexOf(doc.activeElement);
      e.preventDefault(); buttons[(index + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus({ preventScroll: true }); return;
    }
    if (!['Enter', ' '].includes(e.key)) return;
    const target = resolve(e); if (target) { e.preventDefault(); open(target, true); }
  };
  root.addEventListener('click', click); root.addEventListener('keydown', keydown);
  function render(s) {
    if (destroyed || !s) return;
    const now = ctx.now ? ctx.now() : Date.now(), reduced = !!ctx.reducedMotion?.();
    if (s !== state || resized || now - builtAt >= 1000 || now < builtAt) {
      state = s; model = buildBoard(s, now, reduced); geometry = layoutBoard(model, w, h); builtAt = now; resized = false;
    }
    // Feed slices identify a new reading; the page calls render on every animation frame too.
    if (!reading || reading.machines !== s.machines || reading.hosts !== s.hosts || reading.hookAgents !== s.hookAgents || reading.storeId !== s.storeId) {
      if (reading && reading.storeId !== s.storeId) history.length = 0;
      history.push(model.counts.busy); if (history.length > 12) history.shift();
      reading = { machines: s.machines, hosts: s.hosts, hookAgents: s.hookAgents, storeId: s.storeId };
    }
    const active = mirror.contains(doc.activeElement) ? doc.activeElement.dataset.boardKey : null;
    const nextMirror = accessibleHTML(model);
    if (nextMirror !== mirrorHTML) { patchHTML(mirror, nextMirror); mirrorHTML = nextMirror; }
    if (active) [...mirror.querySelectorAll('[data-board-key]')].find(b => b.dataset.boardKey === active)?.focus({ preventScroll: true });
    if (summary.textContent !== model.summary) summary.textContent = model.summary;
    const keys = new Set(geometry.items.map(b => b.key).concat(allAgents(model).map(p => p.key), ['close', 'off']));
    for (const k of tokens.keys()) if (!keys.has(k) && !k.startsWith('inspect:')) tokens.delete(k);
    if (selected) refreshCard();
    const dpr = ctx.dpr ? ctx.dpr() : 1, cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const g = canvas.getContext('2d');
    if (g && w > 0 && h > 0) { g.setTransform(dpr, 0, 0, dpr, 0, 0); drawBoard(g, model, geometry, now, reduced, history, selected); }
    if (!doc.hidden && !reduced) ctx.invalidate?.('pulses');
  }
  return { render, geometry: () => geometry, model: () => model, history: () => history.slice(),
    resize(width, height) { w = Math.max(0, width || 0); h = Math.max(0, height || 0); resized = true; if (state) render(state); },
    destroy() { destroyed = true; taps.destroy(); tokens.clear(); root.removeEventListener('click', click); root.removeEventListener('keydown', keydown); root.remove(); },
  };
}
