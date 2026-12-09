import { LIVE_MS } from './feed.js';
import { hookMachines } from './store.js';
import { matchProcs } from './match.js';
import { contexts as accountContexts } from './accounts-model.js';
// Pure selectors for the Option D page (contract §4). No DOM.
// Agents come from the store shape, state.machines[{id, agents[], unrecorded[]}], where
// unrecorded entries are the "not in records" nodes; or, flat, state.agents[{status, machine, notInRecords?}].
// Codex usage comes from the store's state.sessions ({host, harness, sessionId, usage}), usage being
// the latest token.usage data. Log entries: [{ts, ts_ingest, kind, host}], both in epoch seconds
// (ts is the host clock, ts_ingest the hub's; P1 §3 and §7).
export const emptyText = Object.freeze({
  events: 'No recent events',
  p2: 'not reported',
  collectorOff: `Event feed not enabled yet: showing ${LIVE_MS / 1000}-second snapshots`,
  noCodex: 'No Codex sessions yet',
});

const STATUSES = ['busy', 'review', 'wait', 'idle', 'check', 'off'];
const list = (x) => (Array.isArray(x) ? x : x && typeof x === 'object' ? Object.values(x) : []);

const hostFor = (state, id) => Object.hasOwn(state?.hosts || {}, id) ? state.hosts[id] : null;

// Worktree identity comes only from the process groups, never names of branches,
// declared hook identities or another machine's inventory. Every group must agree.
export function agentWorktree(state, machine, agent, unrecorded = false) {
  if (agent.hookOnly) return null;
  const sample = hostFor(state, machine.id)?.sample;
  const ps = Array.isArray(sample?.procs) ? sample.procs : null;
  const groups = ps ? unrecorded
    ? matchProcs(machine, ps).rest.filter(p => p.label === agent.name && p.tool === agent.tool)
    : matchProcs(machine, ps).byAgent.get(agent) || []
    : unrecorded ? [agent.proc].filter(Boolean) : agent.procs || [];
  const ids = groups.map(p => p.wt);
  return ids.length && ids.every(id => typeof id === 'string' && /^[a-f0-9]{12}$/.test(id) && id === ids[0]) ? ids[0] : null;
}

export function worktreesOf(state, machineId) {
  const inventory = hostFor(state, machineId)?.worktrees;
  const machine = hookMachines(state).find(m => m.id === machineId);
  const agents = machine ? ['agents', 'unrecorded'].flatMap(group => (machine[group] || []).map(a => ({
    type: group === 'agents' ? 'agent' : 'unrecorded', machine: machineId, name: a.name,
    wt: agentWorktree(state, machine, a, group === 'unrecorded'),
  }))) : [];
  return (Array.isArray(inventory?.repos) ? inventory.repos : []).flatMap(repo =>
    (Array.isArray(repo?.worktrees) ? repo.worktrees : []).filter(w => w && typeof w.id === 'string').map(w => ({
      id: w.id, repo: repo.repo, name: w.name, kind: w.kind, branch: w.branch, detached: w.detached,
      missing: w.missing === true, head_mtime: w.head_mtime, machine: machineId,
      agents: agents.filter(a => a.wt === w.id).map(({ wt, ...ref }) => ref),
    })));
}

function agentsOf(state) {
  if (!state || !Array.isArray(state.machines)) return list(state && state.agents);
  const out = [];
  for (const m of hookMachines(state)) {
    for (const a of list(m.agents)) out.push({ ...a, machine: m.id });
    for (const a of list(m.unrecorded)) out.push({ ...a, machine: m.id, notInRecords: true });
  }
  const covered = new Set(out.flatMap(a => a.hookKeys || []));
  for (const w of state.awaiting || []) if (!covered.has(w.key)) out.push({ status: 'wait', machine: null });
  return out;
}

export function counters(state) {
  const agents = agentsOf(state);
  const out = { all: agents.length, notInRecords: 0, other: 0 };
  for (const s of STATUSES) out[s] = 0;
  // `other` takes unknown or missing statuses (the store's unrecorded nodes have none), so buckets sum to all.
  for (const a of agents) {
    out[STATUSES.includes(a.status) ? a.status : 'other']++;
    if (a.notInRecords) out.notInRecords++;
  }
  return out;
}

// ser counts agents in review or wait; it is not a claim about a queue (no edges in P1).
export function dispatch(state) {
  const out = { par: 0, ser: 0, machines: [] };
  const by = new Map();
  const row = (id) => {
    let m = by.get(id);
    if (!m) by.set(id, (m = { machine: id, n: 0, par: 0, ser: 0 })), out.machines.push(m);
    return m;
  };
  if (state && Array.isArray(state.machines)) state.machines.forEach((m) => row(m.id));
  for (const a of agentsOf(state)) {
    const m = row(a.machine);
    m.n++;
    if (a.status === 'busy') m.par++, out.par++;
    else if (a.status === 'review' || a.status === 'wait') m.ser++, out.ser++;
  }
  return out;
}

const QUIET = new Set(['heartbeat', 'host.sample']);
const num = (v) => typeof v === 'number' && Number.isFinite(v);

// nowMs is epoch ms (Date.now(), the store's action now); log times are epoch seconds.
// Each event counts at ts_ingest (the hub clock, free of host clock offset), else at its host ts.
// Events ahead of now still count.
export function rate(log, nowMs, windowS = 60) {
  if (!Number.isFinite(nowMs) || !(windowS > 0)) return null;
  const from = nowMs / 1000 - windowS;
  let n = 0;
  for (const e of list(log)) {
    const t = e && num(e.ts_ingest) ? e.ts_ingest : e && e.ts;
    if (t >= from && !QUIET.has(e.kind)) n++;
  }
  return n ? (n * 60) / windowS : null;
}

const codexOf = (state) => list(state && state.sessions)
  .filter((s) => s && s.harness === 'codex' && s.usage && typeof s.usage === 'object')
  .map((s) => ({ id: s.sessionId, machine: s.host, total: s.usage.total_tokens, last: s.usage.last_input_tokens, ctx: s.usage.context_window }));
const notYet = (harness, label) => ({ harness, label, total: null, sessions: null, note: emptyText.p2 });

// Codex sessions hold their latest token.usage, so the total is a plain sum.
export function tokens(state) {
  const live = codexOf(state).filter((s) => num(s.total));
  const total = live.reduce((t, s) => t + s.total, 0);
  return [
    notYet('claude', 'Claude'),
    { harness: 'codex', label: 'Codex', total: live.length ? total : null, sessions: live.length, note: live.length ? null : emptyText.noCodex },
    notYet('agy', 'agy'),
  ];
}

// Codex context % is derived (newest turn's input / context window), so it always carries "≈ ".
// P1 input_tokens is the cumulative session total and would read 100% after a few turns, so only
// last_input_tokens is used; a session without it gets no row.
export function contexts(state) {
  const rows = [];
  for (const s of codexOf(state)) {
    if (!num(s.last) || !num(s.ctx) || s.ctx <= 0) continue;
    const pct = Math.min(100, Math.max(0, Math.round((s.last * 100) / s.ctx)));
    rows.push({ harness: 'codex', session: s.id, machine: s.machine, pct, text: '≈ ' + pct + '%' });
  }
  rows.sort((a, b) => b.pct - a.pct || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0));
  return [...rows, ...accountContexts(state).filter(r => r.provider !== 'codex').map(r => ({
    harness: r.provider, session: r.session, machine: r.machine, pct: r.percent, text: r.text, estimate: r.estimate,
  }))];
}
