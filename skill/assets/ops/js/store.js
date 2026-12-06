// The page state and its pure reducer (docs/p4-design.md §6). Never mutates its inputs;
// `now` arrives in the action and the status functions arrive in `deps`.
import { matchProcs } from './match.js';

// Nothing travels along an edge in P1.
export const PACKET_KINDS = Object.freeze([]);

const STATUS = { busy: 'busy', review: 'in review', wait: 'waiting', idle: 'idle', check: 'check', off: 'not running' };

export const initial = () => ({
  machines: [],
  network: null,
  source: null,
  updated: null,
  liveAt: null,
  // P1 host_id -> machine id (or null), only ever from /snapshot machine_id (P1 §7).
  hostMap: {},
  // Host flags keyed by machine id; hosts that map to no machine sit in `unknown`, keyed by host_id.
  hosts: {},
  unknown: {},
  storeId: null,
  lastId: 0,
  log: [],
  pulses: [],
  breaks: [],
  sessions: {},
  edges: [],
  awaiting: [],
  collector: null,
  notice: null,
  errors: {},
});

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// Maps keyed by data ids (hosts, sessions, metrics) are read through own properties only and
// written through computed keys or spread, which define own properties: "__proto__" or
// "constructor" from the wire stays a plain entry and never reaches a prototype.
const own = (o, k) => (isObj(o) && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const kindOk = k => typeof k === 'string' && k !== '';

function buildMachine(rec, metrics, deps) {
  // Look up by id only: `taken` sits beside the machine ids in `metrics`.
  const x = isObj(own(metrics, rec.id)) ? own(metrics, rec.id) : null;
  const hasProcs = !!x && Array.isArray(x.procs);
  const agents = Array.isArray(rec.agents) ? rec.agents.filter(isObj) : [];
  const r = matchProcs({ agents }, hasProcs ? x.procs : []);
  const { host, collector, agents: _a, ...fields } = rec;
  return {
    ...fields,
    metrics: x,
    hasProcs,
    agents: agents.map(a => {
      const ps = r.byAgent.has(a) ? r.byAgent.get(a) : [];
      const status = deps.liveStatus(a, ps, hasProcs);
      const basis = deps.liveBasis(a, ps, hasProcs);
      return {
        name: a.name, kind: a.kind, kindLabel: a.kindLabel, title: a.title, desc: a.desc, match: a.match,
        record: a.status, status, basis, badge: deps.badgeParts(STATUS[status] || status, basis),
        procs: ps, provenance: 'reported',
      };
    }),
    unrecorded: r.rest.map(p => ({ name: p.label, tool: p.tool, proc: p, provenance: 'inferred' })),
  };
}

function onLive(state, { body, now }, deps) {
  if (!isObj(body) || !Array.isArray(body.machines)) return state;
  const metrics = isObj(body.metrics) ? body.metrics : {};
  const { live, ...errors } = state.errors;
  return {
    ...state,
    machines: body.machines.filter(m => isObj(m) && typeof m.id === 'string').map(m => buildMachine(m, metrics, deps)),
    network: body.network ?? null,
    source: body.source ?? null,
    updated: body.updated ?? null,
    liveAt: now,
    errors,
  };
}

const fin = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const idOk = v => typeof v === 'string' && v !== '';
// The machine a P1 host_id belongs to: only through the snapshot's machine_id, never by name.
const machineOf = (state, hostId) => { const m = own(state.hostMap, hostId); return idOk(m) ? m : null; };

// Point every host-tagged entry at the machine its hostId maps to now.
function rehome(state) {
  const at = x => {
    const host = machineOf(state, x.hostId);
    return host === x.host ? x : { ...x, host };
  };
  let sessions = {};
  for (const [k, v] of Object.entries(state.sessions)) sessions = { ...sessions, [k]: at(v) };
  return { ...state, log: state.log.map(at), breaks: state.breaks.map(at), pulses: state.pulses.map(at), sessions };
}

// /snapshot (P1 §7) sets the host flags and the host -> machine map. It never touches the history.
// A new store_id, or a last_id below the ids already seen (`seen`, from the feed when its request
// left; else the store's lastId), means the hub's ids restarted: reset first, then apply.
function onSnapshot(state, { body, seen }) {
  if (!isObj(body) || !isObj(body.hosts)) return state;
  const storeId = idOk(body.store_id) ? body.store_id : null;
  const mark = Number.isInteger(seen) ? seen : state.lastId;
  const restarted = (state.storeId !== null && storeId !== null && storeId !== state.storeId)
    || (Number.isInteger(body.last_id) && body.last_id < mark);
  const base = restarted ? onReset(state) : state;
  let hostMap = {}, hosts = {}, unknown = {};
  for (const [id, h] of Object.entries(body.hosts)) {
    if (!isObj(h)) continue;
    const machine = idOk(h.machine_id) ? h.machine_id : null;
    const since = fin(h.stale_since);   // epoch seconds (float) or null
    const entry = {
      hostId: id, machine,
      stale: h.stale === true,
      staleSince: since,
      staleSinceMs: since === null ? null : since * 1000,
      sampleFresh: h.sample_fresh === true,
      offset: fin(h.offset_s),
      lastSeq: Number.isInteger(h.last_seq) ? h.last_seq : null,
      sample: isObj(h.latest_sample) ? h.latest_sample : null,
    };
    hostMap = { ...hostMap, [id]: machine };
    if (machine !== null) hosts = { ...hosts, [machine]: entry };
    else unknown = { ...unknown, [id]: entry };
  }
  const { snapshot, ...errors } = base.errors;
  const same = Object.keys(hostMap).length === Object.keys(base.hostMap).length
    && Object.entries(hostMap).every(([k, v]) => own(base.hostMap, k) === v);
  const next = { ...base, hostMap, hosts, unknown, storeId: storeId ?? base.storeId, errors };
  return same ? next : rehome(next);
}

const LOG_MAX = 400;
const BREAK_MAX = 100;
const PULSE_MS = 5000;
const NO_LOG = new Set(['heartbeat', 'host.sample']);
const PULSE = new Set(['proc.start', 'proc.exit', 'session.start', 'session.update', 'session.end',
  'turn.start', 'turn.end', 'compaction', 'gap', 'collector.reset']);

const str = v => (v === undefined || v === null ? '' : String(v));
const list = (...xs) => xs.map(str).filter(Boolean).join(', ');

// Only data fields, never session ids.
function logText(kind, d) {
  const verb = kind.split('.')[1] || kind;
  switch (kind) {
    case 'collector.start': return 'collector start: ' + list(d.version && 'v' + d.version, d.os);
    case 'proc.start': case 'proc.exit':
      return str(d.tool) + ' ' + str(d.label) + (kind === 'proc.start' ? ' started' : ' exited') + ' (pid ' + str(d.pid) + ')';
    case 'session.start': case 'session.update': case 'session.end':
      return str(d.harness) + ' session ' + verb + (d.harness === 'claude' ? ': ' + list(d.name || d.kind, d.status) : '');
    case 'turn.start': case 'turn.end':
      return 'codex turn ' + verb + ': ' + list(d.turn_id, typeof d.duration_ms === 'number' && Math.round(d.duration_ms / 1000) + ' s');
    case 'token.usage': return 'codex tokens: ' + (typeof d.total_tokens === 'number' ? d.total_tokens + ' total' : 'no total');
    case 'compaction': return 'codex compaction: window ' + str(d.window_number);
    case 'adapter.unsupported': return str(d.adapter) + ' unsupported: ' + str(d.reason);
    case 'gap': return 'gap: host events ' + str(d.from_seq) + ' to ' + str(d.to_seq) + ' missing';
    case 'collector.reset': return 'collector reset: new epoch';
    default: return kind;
  }
}

// The card whose matched proc group (in the host's latest sample) holds this Claude pid, else null.
function joinPid(state, host, pid) {
  if (host === null) return null;
  const m = state.machines.find(x => x.id === host);
  const sample = own(own(state.hosts, host), 'sample');
  if (!m || !sample || !Array.isArray(sample.procs) || typeof pid !== 'number') return null;
  const { byAgent } = matchProcs(m, sample.procs);
  for (const [a, ps] of byAgent) {
    if (ps && ps.some(p => Array.isArray(p.pids) && p.pids.includes(pid))) return a.name;
  }
  return null;
}

// Sessions are keyed <host_id>|<session_id>; `host` is the machine (null when unmapped).
function onSession(sessions, hostId, host, kind, d, agent, ts) {
  if (typeof d.session_id !== 'string' || !d.session_id) return sessions;
  const key = hostId + '|' + d.session_id;
  const prev = own(sessions, key) || { host, hostId, harness: str(d.harness), sessionId: d.session_id, agent: null,
    status: null, ended: false, usage: null, usageTs: null, turns: 0, lastTurnMs: null, compactions: 0 };
  const next = { ...prev };
  if (d.harness === 'claude') { next.agent = agent; next.status = str(d.status) || null; }
  if (kind === 'session.end') next.ended = true;
  if (kind === 'token.usage') { next.usage = d; next.usageTs = Number.isFinite(ts) ? ts : null; }
  if (kind === 'turn.end') { next.turns += 1; next.lastTurnMs = typeof d.duration_ms === 'number' ? d.duration_ms : null; }
  if (kind === 'compaction') next.compactions += 1;
  return { ...sessions, [key]: next };
}

// Retain only the event's structured join data, never a snapshot-dependent card
// lookup. History and live events therefore keep identical evidence (F8).
function eventJoinKey(hostId, kind, d) {
  if (kind.startsWith('session.') && d.harness === 'claude' && fin(d.pid) !== null) {
    return { hostId, harness: 'claude', pid: d.pid };
  }
  if (d.harness === 'codex' && idOk(d.session_id)) return { hostId, harness: 'codex', sessionId: d.session_id };
  return null;
}

// env is the P1 stored envelope (plus id and ts_ingest), from SSE data or a /history item.
function applyEvent(state, { id, kind, env }, now, animate) {
  if (!Number.isInteger(id) || id <= state.lastId || !isObj(env)) return state;
  kind = kindOk(env.kind) ? env.kind : kind;
  if (!kindOk(kind)) return state;
  const hostId = str(env.host_id);
  const host = machineOf(state, hostId);
  const d = isObj(env.data) ? env.data : {};
  const next = { ...state, lastId: id };
  if (kind === 'host.sample') {
    if (host !== null) next.hosts = { ...state.hosts, [host]: { ...own(state.hosts, host), sample: d } };
    else next.unknown = { ...state.unknown, [hostId]: { hostId, machine: null, ...own(state.unknown, hostId), sample: d } };
  }
  if (!NO_LOG.has(kind)) {
    next.log = state.log.concat({ id, ts: env.ts, ts_ingest: fin(env.ts_ingest), host, hostId, kind,
      provenance: env.provenance, text: logText(kind, d), joinKey: eventJoinKey(hostId, kind, d) }).slice(-LOG_MAX);
  }
  if (kind === 'gap' || kind === 'collector.reset') {
    next.breaks = state.breaks.concat({ id, host, hostId, kind, ts: env.ts, from_seq: d.from_seq ?? null, to_seq: d.to_seq ?? null }).slice(-BREAK_MAX);
  }
  const agent = kind.startsWith('session.') && d.harness === 'claude' ? joinPid(state, host, d.pid) : null;
  if (typeof d.session_id === 'string') next.sessions = onSession(state.sessions, hostId, host, kind, d, agent, env.ts);
  const flags = host !== null ? own(state.hosts, host) : own(state.unknown, hostId);
  // A pulse lights a machine (or a card on it): an unmapped host has nothing to light.
  if (animate && host !== null && own(flags, 'stale') !== true && env.provenance === 'observed' && PULSE.has(kind)) {
    const session = d.harness === 'codex' && typeof d.session_id === 'string' ? d.session_id : null;
    next.pulses = state.pulses.filter(p => now - p.at < PULSE_MS).concat({ id, kind, host, hostId, agent, session, at: now });
  }
  return next;
}

// /history items are flat P1 envelopes (plus id and ts_ingest); the older {id, kind, env} wrapper
// is still accepted. Heartbeats are skipped (they only move lastId): a backfill can hold thousands.
function onHistory(state, { body, now }) {
  if (!isObj(body) || !Array.isArray(body.events)) return state;
  const evs = body.events.filter(e => isObj(e) && Number.isInteger(e.id))
    .map(e => (isObj(e.env) ? e : { id: e.id, kind: e.kind, env: e }))
    .sort((a, b) => a.id - b.id);
  const { history, ...errors } = state.errors;
  // History is backfill: it fills the log and markers but never animates.
  return evs.reduce((s, e) => {
    if (e.env.kind === 'heartbeat' || (!kindOk(e.env.kind) && e.kind === 'heartbeat')) {
      return e.id > s.lastId ? { ...s, lastId: e.id } : s;
    }
    return applyEvent(s, e, now, false);
  }, { ...state, errors });
}

const OFF = 'Event feed not enabled yet: showing 15-second snapshots';

// Records from /live.json and the collector flag do not come from the event feed, so they survive.
// The hub identity and host mapping go too: the next /snapshot brings them back.
function onReset(state) {
  const { machines, network, source, updated, liveAt, collector, notice } = state;
  return { ...initial(), machines, network, source, updated, liveAt, collector, notice };
}

export function reduce(state, action, deps) {
  switch (action && action.type) {
    case 'live': return onLive(state, action, deps);
    case 'snapshot': return onSnapshot(state, action);
    case 'history': return onHistory(state, action);
    case 'event': return applyEvent(state, action, action.now, true);
    case 'reset': return onReset(state);
    case 'collector': return { ...state, collector: !!action.on, notice: action.on ? null : OFF };
    case 'error': return { ...state, errors: { ...state.errors, [str(action.what)]: action.now } };
    default: return state;
  }
}
