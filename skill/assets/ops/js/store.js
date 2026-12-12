// The page state and its pure reducer (docs/p4-design.md §6). Never mutates its inputs;
// `now` arrives in the action and the status functions arrive in `deps`.
import { matchProcs } from './match.js';
import { waitDur } from './fmt.js';
import { LIVE_MS } from './feed.js';

// Only an observed hand-off travels between identifiers.
export const PACKET_KINDS = Object.freeze(['message.send']);
// SP2 uses the same ingestion-minute activity metric as the hub's SP1 rollups.
export const ACTIVITY_KINDS = Object.freeze(['tool.start', 'tool.end', 'turn.start', 'turn.end', 'turn.stop',
  'subagent.start', 'subagent.stop', 'message.send', 'approval.wait', 'task.create', 'task.done',
  'session.start', 'session.end', 'handoff', 'compaction']);

const STATUS = { busy: 'busy', review: 'in review', wait: 'waiting', idle: 'idle', check: 'check', off: 'not running' };

export const initial = () => ({
  machines: [],
  presenceMachines: [], // Machines page only; never an agent/host inventory
  network: null,
  deploy: null, // hub's expected collector fingerprint, from /snapshot only
  vitals: {}, // wire host id -> newest 150 stored host.vitals envelopes
  tailnetHistory: [], // measured polls only; never interpolate missing readings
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
  activity: {}, // wire host id -> bounded [minute, count] rows, independent of log truncation
  activitySince: {}, // wire -> first received event's ingestion time, including history
  busySamples: {}, // wire -> bounded [minute, sum of busy groups, valid sample count] rows
  streamOffsets: {}, // wire -> snapshot clock offset for live event placement
  streamActivity: {}, // wire -> newest 600 [hub event time, kind, id] rows within 100 seconds
  streamArrivals: {}, // wire -> [hub event time, id, local receipt ms], bounded with the events
  hubOffsets: [], // last 32 live hub-minus-page clock readings, in receipt order (ms)
  hubOffset: 0, // median of hubOffsets; backfill and replay never estimate the clock
  pulses: [],
  breaks: [],
  sessions: {},
  claudeAccounts: {}, // machine id -> newest validated reading per source
  codexAccounts: {}, // machine id -> newest supported windows, independent of session lifetime
  snapshotLoaded: false,
  accountReadingAt: null, // newest account attempt observed, epoch seconds
  edges: [],
  awaiting: [],
  attention: [],
  handoffs: [], // newest 200 observed or inferred hand-offs, independent of the short activity log
  attentionClosers: [],
  attentionSeedIds: [], // Only open snapshot waits extend the hook replay window.
  presenceHostIds: [], // Former wire ids remain excluded after their mapping is dropped.
  hookAgents: {},
  tasks: [],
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

function buildPresence(rec) {
  return { id: rec.id, name: rec.name, color: rec.color, presence: rec.presence, agents: [] };
}

// A record can become presence-only while older snapshot/event state is held.
// Remove its former host associations before any agent view reads that state.
function excludePresence(state, phones) {
  if (!phones.length) return state;
  const ids = new Set(phones.map(m => m.id));
  const wires = new Set([...(state.presenceHostIds || []),
    ...Object.entries(state.hostMap).filter(([, id]) => ids.has(id)).map(([id]) => id)]);
  const belongs = x => ids.has(x.host) || ids.has(x.hostId) || wires.has(x.hostId);
  const map = (values, keep) => Object.fromEntries(Object.entries(values).filter(([k, v]) => keep(k, v)));
  const log = state.log.filter(e => !belongs(e));
  const attention = state.attention.filter(e => !ids.has(e.host_id) && !wires.has(e.host_id));
  const kept = new Set(attention.map(e => e.id));
  const attentionState = { ...state, log, attention,
    attentionSeedIds: state.attentionSeedIds.filter(id => kept.has(id)),
    attentionClosers: state.attentionClosers.filter(c => kept.has(c.wait_id)) };
  return { ...attentionState, presenceHostIds: [...wires],
    hosts: map(state.hosts, k => !ids.has(k)),
    hostMap: map(state.hostMap, (k, v) => !ids.has(v) && !ids.has(k)),
    unknown: map(state.unknown, k => !ids.has(k) && !wires.has(k)),
    vitals: map(state.vitals, k => !ids.has(k) && !wires.has(k)),
    claudeAccounts: map(state.claudeAccounts, k => !ids.has(k)),
    codexAccounts: map(state.codexAccounts, k => !ids.has(k)),
    log, pulses: state.pulses.filter(e => !belongs(e)), breaks: state.breaks.filter(e => !belongs(e)),
    activity: map(state.activity || {}, k => !wires.has(k) && !ids.has(k)),
    activitySince: map(state.activitySince || {}, k => !wires.has(k) && !ids.has(k)),
    busySamples: map(state.busySamples || {}, k => !wires.has(k) && !ids.has(k)),
    streamOffsets: map(state.streamOffsets || {}, k => !wires.has(k) && !ids.has(k)),
    streamActivity: map(state.streamActivity || {}, k => !wires.has(k) && !ids.has(k)),
    streamArrivals: map(state.streamArrivals || {}, k => !wires.has(k) && !ids.has(k)),
    sessions: map(state.sessions, (k, v) => !belongs(v)),
    ...replayHooks(log, state.lastId, retainedAttention(attentionState), attentionState.attentionClosers),
  };
}

function onLive(state, { body, now }, deps) {
  if (!isObj(body) || !Array.isArray(body.machines)) return state;
  const metrics = isObj(body.metrics) ? body.metrics : {};
  const { live, ...errors } = state.errors;
  const presenceMachines = body.machines.filter(m => isObj(m) && typeof m.id === 'string' && isObj(m.presence)).map(buildPresence);
  return {
    ...excludePresence(state, presenceMachines),
    machines: body.machines.filter(m => isObj(m) && typeof m.id === 'string' && !isObj(m.presence)).map(m => buildMachine(m, metrics, deps)),
    presenceMachines,
    network: body.network ?? null,
    tailnetHistory: tailnetSeries(state.tailnetHistory, body.network?.tailnet),
    source: body.source ?? null,
    updated: body.updated ?? null,
    liveAt: now,
    errors,
  };
}

const fin = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const idOk = v => typeof v === 'string' && v !== '';
// Snapshot vitals use the same flat stored envelopes as SSE/history. Merge by hub id;
// a snapshot requested before an SSE tick must not replace the newer tick.
function vitalsSeries(before, incoming) {
  const byId = new Map();
  for (const e of [...before, ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!isObj(e) || !Number.isInteger(e.id) || e.kind !== 'host.vitals' || fin(e.ts) === null || !isObj(e.data)) continue;
    if (!byId.has(e.id)) byId.set(e.id, e);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id).slice(-150);
}
function tailnetSeries(before, reading) {
  if (!isObj(reading) || fin(reading.at) === null) return [];
  if (before.some(p => p.at === reading.at)) return before;
  return [...before, reading].sort((a, b) => a.at - b.at).slice(-150);
}
// The machine a P1 host_id belongs to: only through the snapshot's machine_id, never by name.
const machineOf = (state, hostId) => { const m = own(state.hostMap, hostId); return idOk(m) ? m : null; };

// AI1 accounts_feed.clean_account_reading vocabulary. Rebuild at the page boundary;
// no free text or additional vendor fields enter the account model.
const ACCOUNT_PLANS = new Set(['free', 'pro', 'max', 'team', 'enterprise', 'ultra', 'plus', 'business', 'education', 'api']);
const ACCOUNT_ERRORS = new Set(['timeout', 'missing', 'exit', 'runner', 'too_large', 'unsupported', 'identity_unverified']);
const METER_GROUPS = new Set(['weekly', 'session', 'claude', 'codex', 'Gemini Models', 'Claude and GPT models']);
const METER_LABELS = new Set(['all', 'primary', 'secondary', 'Gemini', 'Claude and GPT', 'Sonnet', 'Opus', 'Haiku',
  'Model-A', 'Model-B', 'Claude Sonnet', 'Claude Opus', 'Claude Haiku', 'Fable', 'Claude Fable', 'Gemini Pro', 'Gemini Flash']);
const accountNumber = (v, high = 1e11) => fin(v) !== null && v >= 0 && v <= high;
function cleanClaudeReading(d, provider = 'claude') {
  if (!isObj(d) || d.provider !== provider || !(provider === 'claude' ? ['command', 'statusline'] : ['command']).includes(d.source)
    || !isObj(d.account) || !['signed_in', 'signed_out', 'unknown'].includes(d.account.state)
    || !accountNumber(d.attempt_at) || !(d.read_at === null || (accountNumber(d.read_at) && d.read_at <= d.attempt_at))
    || !Array.isArray(d.meters) || d.meters.length > 64 || (d.account.state === 'signed_out' && d.meters.length)
    || ('error' in d && !ACCOUNT_ERRORS.has(d.error))) return null;
  const account = { state: d.account.state }, meters = [];
  if (((provider === 'codex' && account.state === 'unknown') || (provider === 'claude' && account.state === 'signed_in'))
    && typeof d.account.fingerprint === 'string' && /^[0-9a-f]{16}$/.test(d.account.fingerprint)
    && d.account.fingerprint.length === 16) account.fingerprint = d.account.fingerprint;
  if (account.state === 'signed_in') {
    const mask = d.account.email_masked;
    if (typeof mask === 'string' && (mask === 'hidden' || /^[A-Za-z0-9]•••@[A-Za-z0-9]•••\.[A-Za-z]{2,12}$/.test(mask))) account.email_masked = mask;
    if (ACCOUNT_PLANS.has(d.account.plan)) account.plan = d.account.plan;
  }
  for (const r of d.meters) {
    if (!isObj(r) || !METER_GROUPS.has(r.group) || !METER_LABELS.has(r.label)
      || !(['5h', '7d', 'quota'].includes(r.window) || (Number.isInteger(r.window) && r.window >= 1 && r.window <= 525600))) return null;
    const row = { group: r.group, label: r.label, window: r.window };
    for (const [key, high] of [['used_percent', 100], ['resets_at', 1e11]]) {
      if (key in r) { if (!accountNumber(r[key], high)) return null; row[key] = r[key]; }
    }
    meters.push(row);
  }
  return { provider, source: d.source, account, meters, read_at: d.read_at, attempt_at: d.attempt_at,
    ...('error' in d ? { error: d.error } : {}) };
}
function keepClaudeReading(accounts, machine, data, source = data?.source) {
  if (machine === null) return accounts;
  const r = cleanClaudeReading(data);
  if (!r || r.source !== source) return accounts;
  const sources = own(accounts, machine) || {}, prev = own(sources, source);
  // A newer attempt can report a sign-out or failure without a successful read.
  if (prev && (prev.attempt_at > r.attempt_at
    || (prev.attempt_at === r.attempt_at && (prev.read_at ?? -Infinity) >= (r.read_at ?? -Infinity)))) return accounts;
  return { ...accounts, [machine]: { ...sources, [source]: r } };
}

const positive = v => fin(v) !== null && v > 0;
// Snapshot meters and passive turn limits share this small retained shape. No session
// identifiers, token counts, identity or vendor text belongs in the account reading.
function keepCodexReading(accounts, machine, rows, readAt, windowKey) {
  if (machine === null || !positive(readAt) || !Array.isArray(rows)) return accounts;
  const prev = own(accounts, machine);
  if (prev && prev.read_at >= readAt) return accounts;
  const reading = { read_at: readAt, ...(prev?.command ? { command: prev.command } : {}),
    ...(prev?.identity ? { identity: prev.identity } : {}) };
  for (const row of rows) {
    if (!isObj(row)) continue;
    const key = row[windowKey] === 10080 ? 'weekly' : row[windowKey] === 300 ? 'fiveHour' : null;
    if (!key) continue;
    const meter = {};
    if (accountNumber(row.used_percent, 100)) meter.used_percent = row.used_percent;
    if (positive(row.resets_at) && accountNumber(row.resets_at)) meter.resets_at = row.resets_at;
    reading[key] = meter;
  }
  return reading.weekly || reading.fiveHour ? { ...accounts, [machine]: reading } : accounts;
}

function keepCodexCommand(accounts, machine, data) {
  const r = cleanClaudeReading(data, 'codex');
  if (machine === null || !r) return accounts;
  const prev = own(accounts, machine), command = prev?.command;
  // History can restore good windows after the snapshot supplied a newer failed attempt.
  // Retain windows by read_at independently of the latest command attempt.
  const updated = keepCodexReading(accounts, machine, r.meters, r.read_at, 'window');
  const best = own(updated, machine);
  const latest = command && (command.attempt_at > r.attempt_at || (command.attempt_at === r.attempt_at
    && (command.read_at ?? -Infinity) >= (r.read_at ?? -Infinity))) ? command : r;
  const before = prev?.identity;
  const identity = r.account.fingerprint && (!before || r.attempt_at > before.attempt_at
    || (r.attempt_at === before.attempt_at && (r.read_at ?? -Infinity) > (before.read_at ?? -Infinity)))
    ? { fingerprint: r.account.fingerprint, attempt_at: r.attempt_at, read_at: r.read_at } : before;
  if (updated === accounts && latest === command && identity === before) return accounts;
  return { ...updated, [machine]: { ...best, ...(best !== prev ? { source: 'command' } : {}), command: latest,
    ...(identity ? { identity } : {}) } };
}

function accountAttempt(previous, data) {
  const r = cleanClaudeReading(data, data?.provider);
  return r && ['claude', 'codex', 'agy'].includes(r.provider)
    ? Math.max(previous ?? 0, r.attempt_at) : previous;
}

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
  let hostMap = {}, hosts = {}, unknown = {}, streamOffsets = {}, vitals = { ...base.vitals };
  const presenceHostIds = new Set(base.presenceHostIds || []);
  for (const [id, h] of Object.entries(body.hosts)) {
    if (!isObj(h)) continue;
    if ((base.presenceMachines || []).some(m => m.id === h.machine_id)) { presenceHostIds.add(id); continue; }
    presenceHostIds.delete(id);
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
      worktrees: isObj(h.worktrees) && Array.isArray(h.worktrees.repos) ? h.worktrees : null,
      collector: isObj(h.collector) ? h.collector : null,
      harness: isObj(h.harness) ? h.harness : {},
    };
    hostMap = { ...hostMap, [id]: machine };
    streamOffsets = { ...streamOffsets, [id]: fin(h.offset_s) };
    if (Array.isArray(h.vitals)) vitals = { ...vitals, [id]: vitalsSeries(own(vitals, id) || [], h.vitals) };
    if (machine !== null) hosts = { ...hosts, [machine]: entry };
    else unknown = { ...unknown, [id]: entry };
  }
  const { snapshot, ...errors } = base.errors;
  const same = Object.keys(hostMap).length === Object.keys(base.hostMap).length
    && Object.entries(hostMap).every(([k, v]) => own(base.hostMap, k) === v);
  const next = { ...base, hostMap, hosts, unknown, vitals, streamOffsets, deploy: isObj(body.deploy) ? body.deploy : null,
    presenceHostIds: [...presenceHostIds],
    storeId: storeId ?? base.storeId, errors, snapshotLoaded: true };
  let accounts = Object.fromEntries(Object.entries(base.claudeAccounts).filter(([id]) => Object.values(hostMap).includes(id)));
  let codexAccounts = Object.fromEntries(Object.entries(base.codexAccounts).filter(([id]) => Object.values(hostMap).includes(id)));
  for (const [id, h] of Object.entries(body.hosts)) {
    if (!isObj(h)) continue;
    const machine = machineOf(next, id);
    const readings = own(own(h.accounts, 'claude'), 'command');
    accounts = keepClaudeReading(accounts, machine, readings, 'command');
    accounts = keepClaudeReading(accounts, machine, own(own(h.accounts, 'claude'), 'statusline'), 'statusline');
    const codex = own(own(h.accounts, 'codex'), 'session');
    if (isObj(codex) && codex.provider === 'codex' && codex.source === 'session') {
      codexAccounts = keepCodexReading(codexAccounts, machine, codex.meters, codex.read_at, 'window');
    }
    codexAccounts = keepCodexCommand(codexAccounts, machine, own(own(h.accounts, 'codex'), 'command'));
    if (machine !== null) for (const provider of ['claude', 'codex', 'agy']) {
      for (const r of Object.values(own(h.accounts, provider) || {})) next.accountReadingAt = accountAttempt(next.accountReadingAt, r);
    }
  }
  next.claudeAccounts = accounts;
  next.codexAccounts = codexAccounts;
  if (Array.isArray(body.handoffs)) next.handoffs = keepHandoffs([
    ...(base.handoffs || []), ...body.handoffs,
  ]).filter(e => !presenceHost(next, e.host_id));
  if (Array.isArray(body.attention)) {
    const incoming = body.attention.map(cleanAttention).filter(e => e && !presenceHost(next, e.host_id));
    const newer = (base.attention || []).filter(e => e.id > body.last_id && !presenceHost(next, e.host_id));
    next.attention = [...new Map([...incoming, ...newer].map(e => [e.id, e])).values()]
      .sort((a, b) => b.ts_ingest - a.ts_ingest || b.id - a.id).slice(0, 200);
    const waits = new Map(next.attention.filter(e => e.kind === 'approval.wait').map(e => [e.id, e]));
    const closers = new Map();
    next.attentionSeedIds = incoming.map(e => e.id);
    for (const c of [...(base.attentionClosers || []), ...(Array.isArray(body.attention_closers) ? body.attention_closers : [])]) {
      if (validAttentionCloser(waits.get(c?.wait_id), c)
        && (!closers.has(c.wait_id) || closers.get(c.wait_id).closer_id < c.closer_id)) closers.set(c.wait_id, c);
    }
    // A polling reply can arrive after SSE has already delivered its closer.
    for (const wait of next.attention) for (const e of base.log) {
      if (attentionCloses(wait, e.kind, e.hostId, e.hook, e.id, e.ts, e.provenance)
        && (!closers.has(wait.id) || closers.get(wait.id).closer_id < e.id))
        closers.set(wait.id, { wait_id: wait.id, closer_id: e.id, closer_ts: e.ts });
    }
    next.attentionClosers = [...closers.values()];
  }
  Object.assign(next, replayHooks(next.log, next.lastId, retainedAttention(next), next.attentionClosers));
  return same ? next : rehome(next);
}

// Replay only allow-listed metadata from the newest 400 hub ids, matching the
// feed backfill even when quiet samples/heartbeats occupy most ids. This history
// window is also the lifetime of hook state: losing a start loses its link/wait.
export const HOOK_KINDS = Object.freeze(['tool.start', 'tool.end', 'subagent.start', 'subagent.stop',
  'message.send', 'approval.wait', 'task.create', 'task.done', 'turn.stop']);
const CLOSE_WAIT = new Set([...HOOK_KINDS.filter(k => k !== 'approval.wait'), 'session.end']);
const scope = (host, harness, session, agent = '') => JSON.stringify([host, harness, session, agent]);
// A child named by its own session and an explicit parent is that session's root.
const actorId = d => d.parent && d.agent_id === d.session_id ? '' : d.agent_id || '';
const strings = (d, keys) => Object.fromEntries(keys.filter(k => idOk(own(d, k))).map(k => [k, d[k].slice(0, 200)]));
function hookData(kind, d) {
  if (![...HOOK_KINDS, 'session.end', 'turn.start', 'turn.end'].includes(kind)
    || !['claude', 'codex', 'agy'].includes(d.harness) || !idOk(d.session_id)) return null;
  const lab = strings(d.lab, ['agent_id', 'role', 'task_id', 'parent']);
  return { ...strings(d, ['harness', 'session_id', 'agent_id', 'parent', 'tool_name', 'tool_use_id', 'recipient', 'task_id']),
    ...(Number.isInteger(d.hook_pid) && d.hook_pid > 0 ? { hook_pid: d.hook_pid } : {}),
    ...(typeof d.ok === 'boolean' ? { ok: d.ok } : {}),
    ...(Object.keys(lab).length ? { lab } : {}) };
}
function cleanAttention(e) {
  if (!isObj(e) || !Number.isInteger(e.id) || !idOk(e.host_id) || fin(e.ts_ingest) === null
    || !['approval.wait', 'task.done', 'session.end', 'turn.stop'].includes(e.kind)
    || (e.kind === 'turn.stop' && e.data?.ok !== false)) return null;
  const data = hookData(e.kind, e.data || {});
  if (!data) return null;
  // Display only the hub's structured kind fields, never arbitrary event text.
  if (typeof data.tool_name === 'string' && !/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(data.tool_name)) delete data.tool_name;
  if (typeof e.data.error_type === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(e.data.error_type)) data.error_type = e.data.error_type;
  return { id: e.id, kind: e.kind, host_id: e.host_id, ts: fin(e.ts), ts_ingest: e.ts_ingest,
    provenance: e.provenance, data };
}
function retainedAttention(state) {
  const ids = new Set(state.attentionSeedIds || []);
  return (state.attention || []).filter(e => ids.has(e.id) && e.kind === 'approval.wait' && e.provenance === 'observed'
    && !(state.attentionClosers || []).some(c => validAttentionCloser(e, c))
    && !state.log.some(c => attentionCloses(e, c.kind, c.hostId, c.hook, c.id, c.ts, c.provenance)));
}
function presenceHost(state, hostId) {
  return (state.presenceHostIds || []).includes(hostId) || (state.presenceMachines || []).some(m => m.id === hostId);
}
function validAttentionCloser(wait, c) {
  return wait && Number.isInteger(c?.closer_id) && c.wait_id === wait.id && c.closer_id > wait.id
    && fin(c.closer_ts) !== null && fin(wait.ts) !== null && c.closer_ts >= wait.ts;
}
// One scope rule for live replay and attention (snapshot merge and inbox state).
// Session ends close all actors; child lifecycle events also close the parent root.
function closesScope(wait, kind, hostId, data) {
  if (!data || !CLOSE_WAIT.has(kind) || wait.host_id !== hostId || wait.data.harness !== data.harness) return false;
  const sameSession = wait.data.session_id === data.session_id;
  return (sameSession && (kind === 'session.end' || actorId(wait.data) === actorId(data)))
    || (kind.startsWith('subagent.') && data.agent_id && !actorId(wait.data)
      && wait.data.session_id === (data.parent || data.session_id));
}
function attentionCloses(wait, kind, hostId, data, id, ts, provenance) {
  return provenance === 'observed' && wait.kind === 'approval.wait' && id > wait.id
    && (fin(wait.ts) === null || fin(ts) === null || ts >= wait.ts)
    && closesScope(wait, kind, hostId, data);
}
function replayHooks(log, lastId, attention = [], attentionClosers = []) {
  const retained = new Set(attention.map(e => e.id));
  log = [...new Map([...attention.map(e => ({ ...e, hostId: e.host_id, hook: e.data })), ...log]
    .map(e => [e.id, e])).values()].sort((a, b) => a.id - b.id);
  const closed = new Set(attentionClosers.filter(c => validAttentionCloser(
    log.find(e => e.id === c.wait_id && e.kind === 'approval.wait'), c)).map(c => c.wait_id));
  const agents = new Map(), edges = new Map(), tasks = new Map();
  // Terminal ids belong to this replay/window only. A late start cannot undo
  // an end already received for that identifier, regardless of arrival order.
  const endedTools = new Map(), endedDelegates = new Set(), endedSessions = new Set();
  const closers = new Map(), waits = new Map();
  const later = (a, b) => !b || (fin(a.ts) !== null && fin(b.ts) !== null && a.ts !== b.ts ? a.ts > b.ts : a.id > b.id);
  const closeWait = (a, e) => {
    if (later(e, closers.get(a.key))) closers.set(a.key, e);
    const target = { host_id: a.hostId, data: { harness: a.harness, session_id: a.sessionId, agent_id: a.agentId } };
    if (closesScope(target, e.kind, e.hostId, e.hook) && later(e, waits.get(a.key))) a.wait = null;
  };
  const agent = (e, d, session = d.session_id, id = actorId(d)) => {
    const key = scope(e.hostId, d.harness, session, id);
    if (!agents.has(key)) agents.set(key, { key, hostId: e.hostId, harness: d.harness, sessionId: session, agentId: id || null,
      firstId: e.id, pid: null, currentTool: null, openTools: {}, openToolOrder: [], lastToolOk: null, lastTurnResult: null, wait: null, lab: null });
    return agents.get(key);
  };
  const link = (e, type, from, to) => {
    if (from.key === to.key) return;
    const key = JSON.stringify([type, from.key, to.key]), prior = edges.get(key);
    edges.set(key, { key, type, from: from.key, to: to.key, provenance: 'observed',
      first: prior ? prior.first : fin(e.ts), last: fin(e.ts), firstId: prior?.firstId ?? e.id, lastId: e.id });
  };
  for (const e of log) {
    if (e.id <= lastId - LOG_MAX && !retained.has(e.id)) continue;
    if (e.kind === 'approval.wait' && closed.has(e.id)) continue;
    const d = e.hook;
    if (!d || e.provenance !== 'observed') continue;
    // P1 telemetry alone does not create a hook agent. It can update an existing one.
    const key = scope(e.hostId, d.harness, d.session_id, actorId(d));
    const sessionKey = scope(e.hostId, d.harness, d.session_id);
    if (e.kind === 'session.end') {
      endedSessions.add(sessionKey);
      for (const b of agents.values()) if (b.hostId === e.hostId && b.harness === d.harness && b.sessionId === d.session_id) {
        closeWait(b, e); b.openTools = {}; b.openToolOrder = []; b.currentTool = null;
      }
    }
    if (!HOOK_KINDS.includes(e.kind) && !agents.has(key)) continue;
    const a = agent(e, d);
    // Subagent events identify the child; an absent parent denotes the enclosing
    // session. Its hook pid belongs to that session, never to the child.
    // agy children have their own session root (no actor id on later hooks).
    // Clear an earlier pid too when the subagent evidence arrives out of order.
    if (e.kind.startsWith('subagent.') && d.agent_id) { a.subagent = true; a.pid = null; }
    if (!a.agentId && !a.subagent && Number.isInteger(d.hook_pid) && !e.kind.startsWith('subagent.')) a.pid = d.hook_pid;
    if (d.lab) a.lab = { ...d.lab }; // declared only; never used to join or draw edges
    if (e.kind === 'approval.wait' && !endedSessions.has(sessionKey) && later(e, closers.get(key)) && later(e, waits.get(key))) {
      a.wait = { key, tool: d.tool_name || null, since: a.wait ? a.wait.since : fin(e.ts_ingest) ?? fin(e.ts), id: e.id };
      waits.set(key, e);
    } else if (CLOSE_WAIT.has(e.kind)) closeWait(a, e);
    if (e.kind === 'tool.start' && d.tool_use_id && d.tool_name) {
      if (!endedSessions.has(sessionKey) && !endedTools.get(key)?.has(d.tool_use_id)) {
        // Integer-like ids enumerate before other object keys, regardless of start order.
        if (!own(a.openTools, d.tool_use_id)) a.openToolOrder.push(d.tool_use_id);
        a.openTools = { ...a.openTools, [d.tool_use_id]: d.tool_name };
      }
      if (d.harness === 'codex') a.lastTurnResult = 'unknown';
    }
    if (e.kind === 'tool.end') {
      if (!endedTools.has(key)) endedTools.set(key, new Set());
      endedTools.get(key).add(d.tool_use_id);
      const { [d.tool_use_id]: ended, ...rest } = a.openTools;
      a.openTools = rest;
      a.openToolOrder = a.openToolOrder.filter(id => id !== d.tool_use_id);
      a.lastToolOk = typeof d.ok === 'boolean' ? d.ok : null;
    }
    a.currentTool = own(a.openTools, a.openToolOrder.at(-1)) ?? null;
    if (e.kind === 'turn.start' && d.harness === 'codex') a.lastTurnResult = 'unknown';
    if (e.kind === 'turn.stop') a.lastTurnResult = typeof d.ok === 'boolean' ? d.ok : 'unknown';
    if (d.harness === 'codex' && a.lastTurnResult === null) a.lastTurnResult = 'unknown';
    if (e.kind.startsWith('subagent.') && d.agent_id) {
      const parent = agent(e, d, d.parent || d.session_id, '');
      if (!d.parent && Number.isInteger(d.hook_pid)) parent.pid = d.hook_pid;
      closeWait(parent, e);
      if (e.kind === 'subagent.start') {
        if (!endedDelegates.has(a.key)) link(e, 'delegate', parent, a);
      } else {
        endedDelegates.add(a.key);
        for (const [k, edge] of edges) if (edge.type === 'delegate' && edge.to === a.key) edges.delete(k);
      }
    }
    if (e.kind === 'message.send' && d.recipient) {
      const recipient = agent(e, d, d.session_id, d.recipient === d.session_id ? '' : d.recipient);
      link(e, 'message', a, recipient);
    }
    if ((e.kind === 'task.create' || e.kind === 'task.done') && d.task_id) {
      const k = scope(e.hostId, d.harness, d.session_id, d.task_id), prev = tasks.get(k);
      tasks.set(k, { key: k, id: d.task_id, agent: a.key, done: prev?.done || e.kind === 'task.done',
        first: prev ? prev.first : fin(e.ts), last: fin(e.ts) });
    }
  }
  return { hookAgents: Object.fromEntries(agents), edges: [...edges.values()],
    awaiting: [...agents.values()].flatMap(a => a.wait ? [a.wait] : []), tasks: [...tasks.values()] };
}

// Enrich cards using exact observed pids, with no name or declared-identity join.
// Identifiers with no unambiguous process join get their own hook-only card.
// Existing inferred processes stay inferred even when hook metadata is attached.
export function hookMachines(state) {
  const machines = Array.isArray(state?.machines) ? state.machines : [];
  if (!Object.keys(state?.hookAgents || {}).length) return machines;
  return machines.map(m => {
    const agents = (m.agents || []).map(a => ({ ...a })), unrecorded = (m.unrecorded || []).map(a => ({ ...a }));
    const sample = own(own(state.hosts, m.id), 'sample');
    const matched = matchProcs({ agents }, Array.isArray(sample?.procs) ? sample.procs : []);
    for (const h of Object.values(state.hookAgents)) {
      if (machineOf(state, h.hostId) !== m.id) continue;
      const candidates = h.pid === null ? [] : [
        ...agents.filter(a => (matched.byAgent.get(a) || []).some(p => p.pids?.includes(h.pid))),
        ...unrecorded.filter(a => a.proc?.pids?.includes(h.pid)),
      ];
      let a = candidates.length === 1 ? candidates[0] : null;
      if (!a) {
        a = { id: h.key, name: h.harness + (h.agentId ? ' agent ' + h.agentId : ' hook') + ' #' + h.firstId,
          kind: h.harness === 'claude' ? 'agent' : h.harness, provenance: 'observed', procs: [], status: null,
          badge: { text: 'observed hook identifier' }, hookOnly: true };
        agents.push(a);
      }
      a.hookKeys = [...(a.hookKeys || []), h.key];
      // Multiple scopes on one process remain separately labelled in the details.
      a.hooks = [...(a.hooks || []), h]; a.hook = h;
      a.hookTasks = [...(a.hookTasks || []), ...(state.tasks || []).filter(t => t.agent === h.key)];
      if (h.wait) { a.status = 'wait'; a.badge = { text: 'Waiting for approval' }; }
    }
    return { ...m, agents, unrecorded };
  });
}
export function hookEdges(state, nodes) {
  const byKey = new Map();
  for (const n of nodes) for (const key of n.hookKeys || []) byKey.set(key, byKey.has(key) ? null : n);
  return (state?.edges || []).flatMap(e => {
    const from = byKey.get(e.from), to = byKey.get(e.to);
    return from && to && from.id !== to.id ? [{ ...e, from: from.id, to: to.id }] : [];
  });
}
// Notes use the same endpoint and ambiguity guards as both graph renderers.
// These logical card ids need no canvas geometry or scene layout.
export function drawnHookEdges(state) {
  const nodes = hookMachines(state).flatMap(m => ['agents', 'unrecorded'].flatMap(group =>
    (m[group] || []).map(a => ({ id: JSON.stringify([m.id, group, a.name]), hookKeys: a.hookKeys }))));
  return hookEdges(state, nodes);
}
export function hookLines(a, nowMs) {
  return [...(a.hookTasks || []).map(t => 'Task id: ' + t.id + (t.done ? ' · done' : ' · created')), ...(a.hooks || (a.hook ? [a.hook] : [])).flatMap(h => [
    ...(h.currentTool ? ['Current tool: ' + h.currentTool] : []),
    ...(h.lastToolOk !== null ? ['Last tool outcome: ' + (h.lastToolOk ? 'ok' : 'failed')] : []),
    ...(h.wait ? ['Waiting for approval' + (h.wait.tool ? ': ' + h.wait.tool : '')
      + (Number.isFinite(nowMs) && h.wait.since !== null ? ' · ' + waitDur(Math.max(0, Math.floor((nowMs - h.wait.since * 1000) / 1000))) : ' · time unknown')] : []),
    ...(h.lastTurnResult !== null ? ['Last turn: ' + (h.lastTurnResult === true ? 'ok' : h.lastTurnResult === false ? 'failed' : 'unknown')] : []),
    ...(h.lab ? ['Declared lab: ' + Object.entries(h.lab).map(([k, v]) => k + '=' + v).join(', ')] : []),
  ])];
}

const LOG_MAX = 400;
const BREAK_MAX = 100;
const PULSE_MS = 5000;
const NO_LOG = new Set(['heartbeat', 'host.sample', 'host.vitals']);
const PULSE = new Set(['proc.start', 'proc.exit', 'session.start', 'session.update', 'session.end',
  'turn.start', 'turn.end', 'compaction', 'gap', 'collector.reset', 'handoff', ...HOOK_KINDS]);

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
    case 'compaction': return ['manual', 'auto'].includes(d.trigger) ? str(d.harness) + ' compaction: ' + d.trigger : 'codex compaction: window ' + str(d.window_number);
    case 'adapter.unsupported': return str(d.adapter) + ' unsupported: ' + str(d.reason);
    case 'gap': return 'gap: host events ' + str(d.from_seq) + ' to ' + str(d.to_seq) + ' missing';
    case 'collector.reset': return 'collector reset: new epoch';
    default: return HOOK_KINDS.includes(kind) ? str(d.harness) + ' ' + kind : kind;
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
function onSession(sessions, hostId, host, kind, d, agent, ts, seenMs, provenance) {
  if (typeof d.session_id !== 'string' || !d.session_id) return sessions;
  if (kind === 'context.reading' && (d.harness !== 'claude' || fin(d.used_percent) === null
    || d.used_percent < 0 || d.used_percent > 100)) return sessions;
  const key = hostId + '|' + d.session_id;
  if (kind === 'session.end') {
    if (!own(sessions, key)) return sessions;
    const next = { ...sessions }; delete next[key]; return next;
  }
  const prev = own(sessions, key) || { host, hostId, harness: str(d.harness), sessionId: d.session_id, agent: null,
    status: null, ended: false, usage: null, usageTs: null, turns: 0, lastTurnMs: null, compactions: 0 };
  const next = { ...prev, lastSeenMs: Math.max(fin(prev.lastSeenMs) ?? -Infinity, seenMs ?? -Infinity) };
  if (kind === 'context.reading' && (!prev.context || (fin(ts) ?? -Infinity) >= (fin(prev.contextTs) ?? -Infinity))) {
    next.context = { used_percent: d.used_percent, estimate: provenance === 'inferred' };
    next.contextTs = fin(ts);
  }
  if (d.harness === 'claude' && kind !== 'context.reading') { next.agent = agent; next.status = str(d.status) || null; }
  if (kind === 'token.usage') { next.usage = d; next.usageTs = Number.isFinite(ts) ? ts : null; }
  if (kind === 'turn.end') { next.turns += 1; next.lastTurnMs = typeof d.duration_ms === 'number' ? d.duration_ms : null; }
  if (kind === 'compaction') next.compactions += 1;
  return { ...sessions, [key]: next };
}

// Retain only the event's structured join data, never a snapshot-dependent card
// lookup. History and live events therefore keep identical evidence (F8).
function eventJoinKey(hostId, kind, d) {
  if (HOOK_KINDS.includes(kind) && idOk(d.session_id)) return { hostId, harness: d.harness,
    hookKey: scope(hostId, d.harness, d.session_id, actorId(d)),
    ...(kind === 'subagent.start' ? { parentKey: scope(hostId, d.harness, d.parent || d.session_id, '') } : {}),
    ...(kind === 'message.send' && idOk(d.recipient) ? { recipientKey: scope(hostId, d.harness, d.session_id, d.recipient === d.session_id ? '' : d.recipient) } : {}) };
  if (kind.startsWith('session.') && d.harness === 'claude' && fin(d.pid) !== null) {
    return { hostId, harness: 'claude', pid: d.pid };
  }
  if (d.harness === 'codex' && idOk(d.session_id)) return { hostId, harness: 'codex', sessionId: d.session_id };
  return null;
}

function handoffData(d, provenance = 'observed') {
  if (provenance === 'inferred') {
    // BC3: chain and repo arrive together or not at all.
    const tagged = isObj(d) && Object.keys(d).length === 5 && Object.hasOwn(d, 'chain') && Object.hasOwn(d, 'repo');
    return isObj(d) && (Object.keys(d).length === 3 || tagged)
    && d.inferred === true && typeof d.to_host === 'string'
    && /^[a-z0-9-]{1,32}$/.exec(d.to_host)?.[0] === d.to_host
    && typeof d.label === 'string' && /^[A-Za-z0-9 ._:-]{1,64}$/.exec(d.label)?.[0] === d.label
    && (!tagged || (typeof d.chain === 'string' && /^[0-9a-f]{12}$/.exec(d.chain)?.[0] === d.chain
      && typeof d.repo === 'string' && /^[A-Za-z0-9._ -]{1,64}$/.exec(d.repo)?.[0] === d.repo))
    ? { to_host: d.to_host, label: d.label, inferred: true, ...(tagged ? { chain: d.chain, repo: d.repo } : {}) } : null;
  }
  return isObj(d) && ['from_pid', 'from_tool', 'to', 'label'].every(k => Object.hasOwn(d, k))
    && Object.keys(d).every(k => ['from_pid', 'from_tool', 'to', 'label', 'from', 'declared'].includes(k))
    && (!Object.hasOwn(d, 'from') || (typeof d.from === 'string' && /^[a-z0-9-]{1,32}$/.test(d.from)))
    && (!Object.hasOwn(d, 'declared') || (d.declared === true && Object.hasOwn(d, 'from')))
    && Number.isInteger(d.from_pid) && d.from_pid > 0 && d.from_pid <= 2147483647
    && ['claude', 'codex', 'agy'].includes(d.from_tool) && typeof d.to === 'string' && /^[a-z0-9-]{1,32}$/.test(d.to)
    && typeof d.label === 'string' && /^[A-Za-z0-9 ._:-]{1,64}$/.test(d.label)
    ? { from_pid: d.from_pid, from_tool: d.from_tool, to: d.to, label: d.label,
      ...(Object.hasOwn(d, 'from') ? { from: d.from } : {}), ...(d.declared === true ? { declared: true } : {}) } : null;
}

function keepHandoffs(events) {
  const clean = events.filter(e => isObj(e) && Number.isInteger(e.id) && e.id > 0 && e.kind === 'handoff'
    && ['observed', 'inferred'].includes(e.provenance) && typeof e.host_id === 'string' && fin(e.ts_ingest) !== null && handoffData(e.data, e.provenance))
    .map(e => ({ id: e.id, kind: e.kind, host_id: e.host_id, provenance: e.provenance,
      ts: fin(e.ts), ts_ingest: e.ts_ingest, data: handoffData(e.data, e.provenance) }));
  return [...new Map(clean.map(e => [e.id, e])).values()]
    .sort((a, b) => b.ts_ingest - a.ts_ingest || b.id - a.id).slice(0, 200);
}

// env is the P1 stored envelope (plus id and ts_ingest), from SSE data or a /history item.
function applyEvent(state, { id, kind, env }, now, animate) {
  if (!Number.isInteger(id) || id <= state.lastId || !isObj(env)) return state;
  kind = kindOk(env.kind) ? env.kind : kind;
  if (!kindOk(kind)) return state;
  const hostId = str(env.host_id);
  if (presenceHost(state, hostId)) return { ...state, lastId: id };
  const host = machineOf(state, hostId);
  const d = isObj(env.data) ? env.data : {};
  const next = { ...state, lastId: id };
  if (kind === 'handoff') next.handoffs = keepHandoffs([...(state.handoffs || []), { ...env, id, kind }]);
  const attention = cleanAttention({ ...env, id, kind });
  if (attention) next.attention = [attention, ...(state.attention || []).filter(e => e.id !== id)]
    .sort((a, b) => b.ts_ingest - a.ts_ingest || b.id - a.id).slice(0, 200);
  if (CLOSE_WAIT.has(kind)) {
    const closed = (next.attention || []).filter(w => attentionCloses(w, kind, hostId, d, id, env.ts, env.provenance));
    next.attentionClosers = [...(state.attentionClosers || []).filter(c => !closed.some(w => w.id === c.wait_id)),
      ...closed.map(w => ({ wait_id: w.id, closer_id: id, closer_ts: env.ts }))];
  }
  if (animate && fin(env.ts_ingest) !== null && fin(now) !== null) {
    const offset = env.ts_ingest * 1000 - now;
    if (fin(offset) !== null) {
      next.hubOffsets = [...(state.hubOffsets || []), offset].slice(-32);
      const sorted = [...next.hubOffsets].sort((a,b) => a-b), mid = Math.floor(sorted.length/2);
      next.hubOffset = sorted.length % 2 ? sorted[mid] : sorted[mid-1]/2 + sorted[mid]/2;
    }
  }
  if (host !== null && hostId && ACTIVITY_KINDS.includes(kind) && fin(env.ts_ingest) !== null) {
    const offset = fin(Object.hasOwn(state.streamOffsets || {}, hostId)
      ? state.streamOffsets[hostId] : own(own(state.hosts, host), 'offset')), source = fin(env.ts);
    const t = offset === null || source === null ? env.ts_ingest
      : Math.max(env.ts_ingest - 10, Math.min(env.ts_ingest, source + offset));
    const streamNow = fin(now) === null ? env.ts_ingest : (now + (next.hubOffset || 0)) / 1000;
    if (t >= streamNow - 100) {
      const rows = [...(own(state.streamActivity, hostId) || []).filter(r => r[2] !== id), [t, kind, id]]
        .filter(r => r[0] >= streamNow - 100).sort((a,b) => a[0]-b[0] || a[2]-b[2]).slice(-600);
      next.streamActivity = { ...(state.streamActivity || {}), [hostId]: rows };
      const ids = new Set(rows.map(r => r[2]));
      const arrivals = (own(state.streamArrivals, hostId) || []).filter(r => ids.has(r[1]));
      if (animate && fin(now) !== null && ids.has(id)) arrivals.push([t, id, now]);
      next.streamArrivals = { ...(state.streamArrivals || {}), [hostId]: arrivals };
    }
  }
  if (hostId && fin(env.ts_ingest) !== null) {
    if (own(state.activitySince, hostId) === undefined) next.activitySince = { ...(state.activitySince || {}), [hostId]: env.ts_ingest };
    const bucket = Math.floor(env.ts_ingest / 60) * 60;
    const cutoff = Math.floor((fin(now) ?? env.ts_ingest * 1000) / 60000) * 60 - 59 * 60;
    if (kind === 'host.sample' && Array.isArray(d.procs) && bucket >= cutoff) {
      const rows = new Map((own(state.busySamples, hostId) || []).map(([t, sum, n]) => [t, [sum, n]]));
      const [sum, n] = rows.get(bucket) || [0, 0];
      rows.set(bucket, [sum + d.procs.filter(p => p?.act === 'busy').length, n + 1]);
      next.busySamples = { ...(state.busySamples || {}), [hostId]: [...rows].filter(([t]) => t >= cutoff)
        .sort((a, b) => a[0] - b[0]).slice(-60).map(([t, [total, count]]) => [t, total, count]) };
    }
  }
  if (ACTIVITY_KINDS.includes(kind) && hostId && fin(env.ts_ingest) !== null) {
    const bucket = Math.floor(env.ts_ingest / 60) * 60;
    const cutoff = Math.floor((fin(now) ?? env.ts_ingest * 1000) / 60000) * 60 - 59 * 60;
    if (bucket >= cutoff) {
      const rows = new Map(own(state.activity, hostId) || []);
      rows.set(bucket, (rows.get(bucket) || 0) + 1);
      next.activity = { ...(state.activity || {}), [hostId]: [...rows].filter(([t]) => t >= cutoff)
        .sort((a, b) => a[0] - b[0]).slice(-60) };
    }
  }
  if (kind === 'token.usage' && d.harness === 'codex') {
    next.codexAccounts = keepCodexReading(state.codexAccounts, host,
      [own(d.rate_limits, 'primary'), own(d.rate_limits, 'secondary')],
      d.observed_at ?? env.ts, 'window_minutes');
  }
  if (kind === 'accounts.reading') return { ...next,
    claudeAccounts: keepClaudeReading(state.claudeAccounts, host, d),
    codexAccounts: keepCodexCommand(state.codexAccounts, host, d),
    accountReadingAt: host === null ? state.accountReadingAt : accountAttempt(state.accountReadingAt, d),
    ...(Object.keys(state.hookAgents || {}).length ? replayHooks(state.log, id, retainedAttention(next), next.attentionClosers) : {}) };
  if (kind === 'host.vitals') next.vitals = { ...state.vitals,
    [hostId]: vitalsSeries(own(state.vitals, hostId) || [], [{ ...env, id, kind }]) };
  if (kind === 'host.sample') {
    if (host !== null) next.hosts = { ...state.hosts, [host]: { ...own(state.hosts, host), sample: d } };
    else next.unknown = { ...state.unknown, [hostId]: { hostId, machine: null, ...own(state.unknown, hostId), sample: d } };
  }
  if (!NO_LOG.has(kind)) {
    next.log = state.log.concat({ id, ts: env.ts, ts_ingest: fin(env.ts_ingest), host, hostId, kind,
      provenance: env.provenance, text: logText(kind, d), joinKey: eventJoinKey(hostId, kind, d),
      ...(kind === 'handoff' && handoffData(d, env.provenance) ? { handoff: handoffData(d, env.provenance) } : {}),
      ...(hookData(kind, d) ? { hook: hookData(kind, d) } : {}) }).slice(-LOG_MAX);
  }
  if (kind === 'gap' || kind === 'collector.reset') {
    next.breaks = state.breaks.concat({ id, host, hostId, kind, ts: env.ts, from_seq: d.from_seq ?? null, to_seq: d.to_seq ?? null }).slice(-BREAK_MAX);
  }
  const agent = kind.startsWith('session.') && d.harness === 'claude' ? joinPid(state, host, d.pid) : null;
  if (typeof d.session_id === 'string') next.sessions = onSession(state.sessions, hostId, host, kind, d, agent, env.ts, (fin(env.ts_ingest) ?? fin(env.ts)) !== null
    ? (fin(env.ts_ingest) ?? fin(env.ts)) * 1000 : fin(now), env.provenance);
  const flags = host !== null ? own(state.hosts, host) : own(state.unknown, hostId);
  // A pulse lights a machine (or a card on it): an unmapped host has nothing to light.
  if (animate && host !== null && own(flags, 'stale') !== true && env.provenance === 'observed' && PULSE.has(kind)) {
    const session = d.harness === 'codex' && typeof d.session_id === 'string' ? d.session_id : null;
    next.pulses = state.pulses.filter(p => now - p.at < PULSE_MS).concat({ id, kind, host, hostId, agent, session, at: now });
  }
  return next.log !== state.log || Object.keys(state.hookAgents || {}).length
    ? { ...next, ...replayHooks(next.log, next.lastId, retainedAttention(next), next.attentionClosers) } : next;
}

// /history items are flat P1 envelopes (plus id and ts_ingest); the older {id, kind, env} wrapper
// is still accepted. Heartbeats establish observation coverage without entering the log.
function onHistory(state, { body, now }) {
  if (!isObj(body) || !Array.isArray(body.events)) return state;
  const evs = body.events.filter(e => isObj(e) && Number.isInteger(e.id))
    .map(e => (isObj(e.env) ? e : { id: e.id, kind: e.kind, env: e }))
    .sort((a, b) => a.id - b.id);
  const { history, ...errors } = state.errors;
  // History is backfill: it fills the log and markers but never animates.
  return evs.reduce((s, e) => applyEvent(s, e, now, false), { ...state, errors });
}

const OFF = `Event feed not enabled yet: showing ${LIVE_MS / 1000}-second snapshots`;

// Records from /live.json and the collector flag do not come from the event feed, so they survive.
// The hub identity and host mapping go too: the next /snapshot brings them back.
function onReset(state) {
  const { machines, presenceMachines, presenceHostIds, network, tailnetHistory, source, updated, liveAt, collector, notice } = state;
  return { ...initial(), machines, presenceMachines, presenceHostIds, network, tailnetHistory, source, updated, liveAt, collector, notice };
}

function reduceAction(state, action, deps) {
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

// One lifetime rule for both usage consumers. Polls/errors expire quiet sessions even without SSE.
const SESSION_AGE_MS = 30 * 60 * 1000;
const SESSION_MAX = 500;
export function reduce(state, action, deps) {
  const next = reduceAction(state, action, deps);
  const now = fin(action && action.now);
  let bounded = next;
  if (now !== null) {
    for (const field of ['activity', 'busySamples', 'streamActivity', 'streamArrivals']) {
      const stream = field.startsWith('stream');
      const cutoff = stream ? (now + (next.hubOffset || 0)) / 1000 - 100 : Math.floor(now / 60000) * 60 - 59 * 60;
      let series = next[field];
      for (const [wire, rows] of Object.entries(series || {})) if (rows.some(([t]) => t < cutoff)) {
        if (series === next[field]) series = { ...series };
        const kept = rows.filter(([t]) => t >= cutoff);
        if (kept.length) series[wire] = kept; else delete series[wire];
      }
      if (series !== next[field]) bounded = { ...bounded, [field]: series };
    }
  }
  const entries = Object.entries(next.sessions || {});
  let kept = entries.filter(([, s]) => !s.ended && (now === null || !Number.isFinite(s.lastSeenMs)
    || now - s.lastSeenMs < SESSION_AGE_MS));
  // An explicit cap on top of the lifetime rule: keep the most recently seen (later entry wins a tie).
  if (kept.length > SESSION_MAX) kept = kept.map((e, i) => [e, i])
    .sort((a, b) => (fin(b[0][1].lastSeenMs) ?? -Infinity) - (fin(a[0][1].lastSeenMs) ?? -Infinity) || b[1] - a[1])
    .slice(0, SESSION_MAX).sort((a, b) => a[1] - b[1]).map(([e]) => e);
  return kept.length === entries.length ? bounded : { ...bounded, sessions: Object.fromEntries(kept) };
}

// Observed links only. Endpoints are fixed on first receipt, bounded by the log.
const traceList = v => Array.isArray(v) ? v : [];
const uniqueTraceNode = ns => ns.length === 1 ? ns[0].id : null;
const traceFinite = v => typeof v === 'number' && Number.isFinite(v);
export const TRACE_LIFE = 1250;

export function traceEvents(state, nodes, previous = null) {
  const machines = new Set(traceList(state?.machines).filter(m => m && typeof m.id === 'string').map(m => m.id)), out = Object.create(null);
  for (const e of traceList(state?.log)) {
    if (e?.provenance !== 'observed' || !['handoff', 'subagent.start', 'message.send'].includes(e.kind)) continue;
    const sourceMachine = own(state?.hostMap, e.hostId ?? e.joinKey?.hostId), d = e.handoff;
    if (!machines.has(sourceMachine) || sourceMachine !== e.host) continue;
    const fromMachine = e.kind === 'handoff' && d?.declared === true ? d.from : sourceMachine;
    const machine = e.kind === 'handoff' ? d?.to : fromMachine;
    if (!machines.has(fromMachine)) continue;
    if (!machines.has(machine)) continue;
    const old = own(previous, e.id);
    if (old && old.ts === e.ts && old.type === e.kind && old.fromMachine === fromMachine && old.machine === machine) {
      out[e.id] = { ...old }; continue;
    }
    let fromNode, node;
    if (e.kind === 'handoff') {
      fromNode = d.declared === true ? null : uniqueTraceNode(nodes.filter(n => n.machine === fromMachine &&
        [...traceList(n.hookPids), ...traceList(n.hooks).map(h => h.pid), ...(n.proc ? [n.proc] : traceList(n.procs)).flatMap(p => traceList(p.pids))].includes(d.from_pid)));
      node = uniqueTraceNode(nodes.filter(n => n.machine === machine && n.name === d.label));
    } else {
      const key = e.joinKey;
      const fromKey = e.kind === 'subagent.start' ? key?.parentKey : key?.hookKey;
      const toKey = e.kind === 'subagent.start' ? key?.hookKey : key?.recipientKey;
      fromNode = uniqueTraceNode(nodes.filter(n => n.machine === fromMachine && n.hookKeys?.includes(fromKey)));
      node = uniqueTraceNode(nodes.filter(n => n.machine === machine && n.hookKeys?.includes(toKey)));
      if (!fromNode || !node || fromNode === node) continue;
    }
    out[e.id] = { id: e.id, type: e.kind, ts: e.ts, sourceMachine, fromMachine, machine, fromNode, node };
  }
  return out;
}

// Host observation time sets the activity clock; receipt sets animation time.
export function traceTime(state, event, now, previousTime = null) {
  const offset = own(state?.hosts, event.host)?.offset;
  const ingest = traceFinite(event.ts_ingest) ? event.ts_ingest * 1000 : null;
  const receipt = traceList(state?.pulses).find(p => p?.id === event.id)?.at;
  const cap = traceFinite(receipt) ? receipt : ingest ?? previousTime ?? now;
  return Math.min(traceFinite(event.ts) ? (event.ts + (traceFinite(offset) ? offset : 0)) * 1000 : ingest ?? cap, cap);
}

export function travellingTraces(state, selection, now, reduced = false) {
  const seen = new Set(), out = [];
  for (const p of traceList(state?.pulses)) {
    const e = own(selection?.traceEvents, p?.id);
    if (!e || seen.has(p.id) || e.type !== p.kind || p.host !== (e.sourceMachine ?? e.fromMachine) || !traceFinite(p.at)) continue;
    seen.add(p.id);
    const age = now - p.at, life = reduced ? 1300 : TRACE_LIFE;
    if (age < 0 || age >= life || own(state?.hosts, e.fromMachine)?.stale || own(state?.hosts, e.machine)?.stale
      || !traceFinite(e.observedAt) || p.at - e.observedAt > 15000 || p.at < e.observedAt) continue;
    out.push({ ...e, kind: 'trace', eventId: p.id, at: p.at, k: reduced ? 1 : age / life, still: reduced,
      fromNode: own(selection?.byId, e.fromNode) ? e.fromNode : null, node: own(selection?.byId, e.node) ? e.node : null });
  }
  return out;
}
