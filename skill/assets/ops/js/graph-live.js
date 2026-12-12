// Graph-page roster and lifetime. Pure, with bounded previous drawn state only.
// Card matching on the other pages deliberately keeps its prefix semantics.
import { foldHoloEvidence } from './holo-layout.js';
import { traceEvents, traceTime } from './store.js';

const list = v => Array.isArray(v) ? v : [];
const own = (o, k) => o && Object.hasOwn(o, k) ? o[k] : undefined;
const norm = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const activeStatus = s => s === 'busy' || s === 'wait' || s === 'review';
const sameNode = (prior, a) => prior?.machine === a.machine
  && (prior.name === a.name || a.hookKeys?.some(k => prior.hookKeys?.includes(k)));
const statuses = new Set(['busy', 'wait', 'review', 'idle', 'off', 'check']);
const IDLE = 60000, FADE = 1000;

// The liveStatus precedence, applied only to this graph's exact groups.
// Measured absence is distinct from unavailable or disabled matching.
function graphStatus(a, procs, hasProcs) {
  const recorded = Object.hasOwn(a, 'record') ? a.record : a.status;
  if (!hasProcs || a.match === false) return recorded;
  if (!procs.length) return a.kind === 'codex' ? 'idle' : 'off';
  const acts = procs.map(p => p.act).filter(Boolean);
  if (!acts.length) return a.kind === 'codex' ? recorded === 'review' ? 'review' : 'busy' : recorded;
  if (acts.includes('busy')) return recorded === 'review' ? 'review' : 'busy';
  if (acts.includes('wait')) return 'wait';
  return recorded === 'wait' ? 'wait' : 'idle';
}

function groups(state) {
  return list(state?.machines).filter(m => m && typeof m.id === 'string').map(m => {
    const sample = own(state?.hosts, m.id)?.sample;
    const hasProcs = Array.isArray(sample?.procs ?? m.metrics?.procs) || m.hasProcs === true;
    const procs = list(sample?.procs ?? m.metrics?.procs ?? [...new Set([
      ...list(m.agents).flatMap(a => list(a.procs)), ...list(m.unrecorded).flatMap(a => a.proc ? [a.proc] : []),
    ])]).filter(p => p && typeof p === 'object');
    const left = new Set(procs);
    const agents = list(m.agents).filter(a => a && typeof a === 'object').map(a => {
      const keys = a.match === false ? [] : [...list(a.match), ...(typeof a.match === 'string' ? [a.match] : []), a.name].map(norm).filter(k => k.length >= 3);
      const mine = procs.filter(p => left.has(p) && keys.includes(norm(p.label)));
      mine.forEach(p => left.delete(p));
      const status = graphStatus(a, mine, hasProcs);
      return { ...a, procs: mine, status, badge: status === a.status ? a.badge : null };
    });
    const unrecorded = [...left].map(p => ({ name: String(p.label || ''), tool: p.tool, proc: p,
      status: statuses.has(p.act) ? p.act : null, provenance: 'inferred' }));
    const sessions = new Map();
    for (const e of list(state?.log)) {
      const k = e?.joinKey;
      if (e?.provenance !== 'observed' || !String(e.kind).startsWith('session.') || own(state?.hostMap, k?.hostId) !== m.id || e.host !== m.id) continue;
      const key = k?.sessionId ? JSON.stringify([k.hostId, k.harness, k.sessionId, ''])
        : k?.harness === 'claude' && Number.isFinite(k.pid) ? JSON.stringify([k.hostId, k.harness, 'pid', k.pid]) : null;
      if (key && !sessions.has(key)) sessions.set(key, { key, hostId: k.hostId, harness: k.harness, pid: k.pid ?? null, firstId: e.id, sessionOnly: true });
    }
    for (const h of [...Object.values(state?.hookAgents || {}), ...sessions.values()]) {
      if (own(state?.hostMap, h.hostId) !== m.id) continue;
      const candidates = [...agents, ...unrecorded].filter(a => a.hookKeys?.includes(h.key) || (h.pid != null &&
        ((a.proc ? [a.proc] : a.procs).some(p => list(p.pids).includes(h.pid)) || a.hookPids?.includes(h.pid))));
      let a = candidates.length === 1 ? candidates[0] : null;
      if (!a) {
        a = { id: h.key, name: h.harness + (h.agentId ? ' agent ' + h.agentId : ' hook') + ' #' + h.firstId,
          kind: h.harness === 'claude' ? 'agent' : h.harness, provenance: 'observed', procs: [], status: null,
          badge: { text: 'observed hook identifier' }, hookOnly: true };
        agents.push(a);
      }
      a.hookKeys = [...(a.hookKeys || []), h.key];
      if (a.hookOnly && h.pid != null) a.hookPids = [...new Set([...(a.hookPids || []), h.pid])];
      if (h.sessionOnly) continue;
      a.hooks = [...(a.hooks || []), h]; a.hook = h;
      a.hookTasks = list(state.tasks).filter(t => a.hookKeys.includes(t.agent));
      if (h.wait) { a.status = 'wait'; a.badge = { text: 'Waiting for approval' }; }
    }
    return { ...m, agents, unrecorded };
  });
}

// If entry overlaps expiry, leave from the opacity attained at that deadline.
// Deriving it from the clocks also handles refreshes and skipped frames.
function opacityAt(born, leavingAt, now) {
  const entered = Math.min(1, Math.max(0, (Math.min(now, leavingAt) - born) / FADE));
  return entered * Math.max(0, 1 - Math.max(0, now - leavingAt) / FADE);
}

export function selectGraph(state, now, previous = null) {
  const reset = previous && ((state?.storeId != null && previous.storeId != null && state.storeId !== previous.storeId)
    || (Number.isFinite(state?.lastId) && state.lastId < previous.lastId));
  if (reset) previous = null;
  const machines = groups(state), candidates = [], used = new Set();
  for (const m of machines) for (const [name, inferred] of [['agents', false], ['unrecorded', true]]) {
    for (const a of m[name]) {
      const natural = a.id || JSON.stringify([m.id, inferred ? 'inferred' : 'agent', ...(inferred ? [String(a.tool || '')] : []), a.name]);
      a.machine = m.id;
      const exact = own(previous?.byId, natural);
      const prior = (sameNode(exact, a) ? exact : null) || Object.values(previous?.byId || {}).find(p =>
        p.machine === m.id && !used.has(p.id) && a.hookKeys?.some(k => p.hookKeys?.includes(k)));
      a.id = prior?.id ?? natural; a.machine = m.id; a.inferred = inferred;
      if (used.has(a.id)) continue;
      used.add(a.id); candidates.push(a);
    }
  }
  // A missing process is now idle. Keep its last drawing through the same grace
  // and fade, then forget it entirely; a removed machine never leaves ghosts.
  for (const p of Object.values(previous?.byId || {})) if (!used.has(p.id)) {
    const m = machines.find(m => m.id === p.machine);
    if (!m) continue;
    const a = { ...p, status: null, procs: [], proc: null, hookKeys: [] };
    m[a.inferred ? 'unrecorded' : 'agents'].push(a); candidates.push(a);
  }
  const evidence = foldHoloEvidence(state, now, previous, { machines, graph: true });
  // A delegate's first event explicitly observes both hook identities, even
  // before either process has been sampled. Hand-offs only join drawn nodes.
  const hookLinks = traceEvents(state, candidates, previous?.traceEvents);
  const log = new Map(list(state?.log).filter(Boolean).map(e => [e.id, e]));
  for (const link of Object.values(hookLinks)) {
    if (link.type === 'handoff') continue;
    link.observedAt = traceTime(state, log.get(link.id), now, link.observedAt);
    for (const id of new Set([link.fromNode, link.node])) {
      const observed = own(evidence.byId, id), a = candidates.find(a => a.id === id), host = own(state?.hosts, a?.machine);
      if (observed && (!host?.stale || (Number.isFinite(host.staleSinceMs) && link.observedAt <= host.staleSinceMs))) {
        observed.lastObserved = Math.max(observed.lastObserved ?? -Infinity, link.observedAt);
      }
    }
  }
  const byId = Object.create(null);
  let fading = false, nextAt = Infinity;
  for (const a of candidates) {
    const priorNode = own(previous?.byId, a.id), observed = own(evidence.byId, a.id);
    const prior = sameNode(priorNode, a) ? priorNode : null;
    const lastObserved = observed?.lastObserved ?? null;
    const eventActive = lastObserved !== null && now - lastObserved < IDLE;
    const statusActive = activeStatus(a.status);
    const active = statusActive || eventActive;
    if (!prior && !active) continue;
    // Status grace starts when the status stops, even while events are active.
    // Events supply their own deadline; they never start another idle grace.
    const idleSince = statusActive ? null : prior?.idleSince ?? (activeStatus(prior?.status) ? now : null);
    const leavingAt = statusActive ? Infinity : Math.max(idleSince === null ? -Infinity : idleSince + IDLE,
      lastObserved === null ? -Infinity : lastObserved + IDLE);
    if (now >= leavingAt + FADE) continue;
    const returning = active && prior?.phase === 'leaving';
    const currentOpacity = returning ? opacityAt(prior.born, prior.leavingAt, now) : 0;
    const born = !prior ? now : returning ? now - currentOpacity * FADE : prior.born;
    const phase = now >= leavingAt ? 'leaving' : now < born + FADE ? 'entering' : 'steady';
    const opacity = opacityAt(born, leavingAt, now);
    Object.assign(a, observed, { id: a.id, lastObserved, active, eventActive, idleSince, leavingAt, born, phase, opacity });
    byId[a.id] = a;
    fading ||= phase !== 'steady';
    nextAt = Math.min(nextAt, phase === 'leaving' ? leavingAt + FADE : eventActive && !statusActive ? lastObserved + IDLE : leavingAt,
      phase === 'entering' ? born + FADE : phase === 'leaving' ? leavingAt + FADE : Infinity);
  }
  const links = traceEvents(state, Object.values(byId), previous?.traceEvents);
  for (const link of Object.values(links)) {
    link.observedAt = traceTime(state, log.get(link.id), now, link.observedAt);
    // A hand-off observes the pair together. Evidence at or after either
    // host's stale boundary cannot refresh the other endpoint's clock.
    if (link.type === 'handoff' && [link.fromMachine, link.machine].some(machine => {
      const host = own(state?.hosts, machine);
      return host?.stale && (!Number.isFinite(host.staleSinceMs) || link.observedAt >= host.staleSinceMs);
    })) continue;
    for (const id of new Set([link.fromNode, link.node])) {
      const a = own(byId, id), host = own(state?.hosts, a?.machine);
      if (!a || (host?.stale && (!Number.isFinite(host.staleSinceMs) || link.observedAt > host.staleSinceMs))) continue;
      a.lastObserved = Math.max(a.lastObserved ?? -Infinity, link.observedAt);
      a.eventActive = now - a.lastObserved < IDLE;
      a.active = activeStatus(a.status) || a.eventActive;
      if (a.active && a.phase === 'leaving') a.born = now - a.opacity * FADE;
      a.leavingAt = Math.max(a.leavingAt, a.lastObserved + IDLE);
      a.phase = now >= a.leavingAt ? 'leaving' : now < a.born + FADE ? 'entering' : 'steady';
      a.opacity = opacityAt(a.born, a.leavingAt, now);
    }
  }
  // Link evidence may extend a deadline or reverse a fade. Recalculate the
  // shared page-clock wakeup after both endpoint clocks have been refreshed.
  fading = false; nextAt = Infinity;
  for (const a of Object.values(byId)) {
    fading ||= a.phase !== 'steady';
    nextAt = Math.min(nextAt, a.phase === 'leaving' ? a.leavingAt + FADE
      : a.eventActive && !activeStatus(a.status) ? a.lastObserved + IDLE : a.leavingAt,
      a.phase === 'entering' ? a.born + FADE : Infinity);
  }
  for (const m of machines) for (const key of ['agents', 'unrecorded']) m[key] = m[key].filter(a => byId[a.id] === a);
  const eventNodes = Object.fromEntries(Object.entries(evidence.eventNodes).filter(([, id]) => own(byId, id)));
  const priorOrder = list(previous?.order).filter(id => own(byId, id));
  const order = [...priorOrder, ...Object.keys(byId).filter(id => !priorOrder.includes(id))];
  return { machines, byId, order, eventNodes, traceEvents: links, clockCaps: evidence.clockCaps, fading, nextAt, storeId: state?.storeId, lastId: state?.lastId };
}
