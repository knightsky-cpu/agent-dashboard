// Pure scene model from store state. Positions are world-space [x,y,z]; +y is up.
import { hex } from './fmt.js';
import { norm, style } from './provenance.js';
import { hookMachines, hookEdges, travellingTraces } from './store.js';
import { matchProcs } from './match.js';

const TAU = Math.PI * 2;
// Measured age sets distance for every status, including not running: 18 at
// zero age, logarithmic growth to 100 at ten minutes, then capped at 100.
// Missing clocks also use the unknown shell; status affects rendering only.
// Missing evidence occupies its own shell beyond the measured idle cap (100).
// This is not an age measurement; render as "no observed activity".
const UNOBSERVED_DISTANCE = 118;
const HEIGHT = Object.freeze({ plan: 88, build: 44, review: 0, merge: -44, human: -88 });
const BAND = Object.freeze({ coord: 'plan', plan: 'plan', build: 'build', codex: 'build',
  agy: 'review', verify: 'review', review: 'review', merge: 'merge', human: 'human' });
const own = (o, k) => o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;
const list = v => Array.isArray(v) ? v : [];
const number = v => typeof v === 'number' && Number.isFinite(v);
const text = v => typeof v === 'string' ? v : '';

// An id-derived preferred angle never depends on roster length or iteration order.
// It is a visual placement, not a claim of a relationship between agents.
function angle(id) {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return (hash >>> 0) / 4294967296 * TAU;
}

// Separate each machine/stage onto 64 angular slots (at least 2π/64 apart for
// the approved 50-agent scene). Larger bands get one slot per node. Reserve
// residents from the previous scene first so arrivals/removals never shift them
// within that capacity; first layouts and newcomers use sorted ids, then probe
// forward from their preferred hash slot. This is placement, not event evidence.
function spread(nodes, previous) {
  const groups = new Map();
  for (const node of nodes) {
    const key = JSON.stringify([node.machine, node.stage]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  const priorOf = node => {
    const prior = own(previous?.byId, node.id);
    return prior?.machine === node.machine && (prior.name === node.name || node.hookKeys?.some(k => prior.hookKeys?.includes(k))) && prior.stage === node.stage
      && number(prior.slot) ? prior : null;
  };
  for (const group of groups.values()) {
    const count = Math.max(64, group.length), step = TAU / count, used = new Set();
    group.sort((a, b) => Number(!!priorOf(b)) - Number(!!priorOf(a)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const node of group) {
      const preferred = priorOf(node)?.slot ?? node.slot;
      let slot = ((Math.round(preferred / step) % count) + count) % count;
      while (used.has(slot)) slot = (slot + 1) % count;
      used.add(slot);
      node.slot = slot * step;
    }
  }
}

function cpuOf(procs) {
  const values = procs.map(p => p && p.cpu).filter(v => number(v) && v >= 0);
  const total = values.length ? values.reduce((s, v) => s + v, 0) : null;
  return number(total) ? total : null;
}

// Explicit ids are supported; today's store agents have names only. Tuple encoding
// prevents delimiter collisions across machines, recorded names and inferred tools.
function identityOf(a, cluster, inferred) {
  const name = text(a.name);
  const id = text(a.id) || JSON.stringify([cluster.id, inferred ? 'inferred' : 'agent', ...(inferred ? [text(a.tool)] : []), name]);
  return { id, hookKeys: a.hookKeys, machine: cluster.id, name, provenance: inferred ? 'inferred' : norm(a.provenance), lastObserved: null };
}

function nodeOf(a, cluster, inferred) {
  const identity = identityOf(a, cluster, inferred), { id, provenance } = identity;
  const kind = text(a.kind || a.tool), stage = own(BAND, kind) || 'build';
  const cpu = cpuOf(inferred ? (a.proc ? [a.proc] : []) : list(a.procs));
  const slot = angle(id), distance = 100;
  return { ...identity, kind, stage, slot, distance,
    position: [cluster.centre[0] + Math.cos(slot) * distance, HEIGHT[stage], cluster.centre[2] + Math.sin(slot) * distance],
    cpu, size: 4 + 9 * Math.sqrt(Math.min(cpu ?? 0, 400) / 400), status: text(a.status) || null,
    provenance, appearance: style(provenance), lastObserved: null };
}

function observations(state, now, previous, machines, byMachine, nodes, graph = false) {
  // Resolve the event's structured key against today's mapping and matched sample,
  // exactly as pulse attribution does. Legacy Codex sessions have no card join;
  // the Graph selector can supply an explicit session-only identity. No log text
  // is parsed, and ambiguous names or pids never supply evidence for a node.
  const byName = new Map();
  for (const node of nodes) {
    if (!graph && node.provenance === 'inferred') continue;
    const key = JSON.stringify([node.machine, node.name]);
    byName.set(key, byName.has(key) ? null : node);
  }
  const events = new Map(list(state?.log).filter(e => e && typeof e === 'object').map(e => [e.id, e]));
  const receipts = new Map(list(state?.pulses).filter(p => p && number(p.at)).map(p => [p.id, p.at]));
  // Cap identity is event id plus its own timestamp, never the host offset.
  // Preserve them through missing samples, but bound memory to this log/epoch.
  const clockCaps = new Map([...(previous?.clockCaps || [])].filter(([id]) => events.has(id)));
  const joins = new Map(), attributed = new Map(), eventTimes = new Map();
  for (const event of events.values()) {
    const key = event.joinKey, host = own(state?.hostMap, key?.hostId);
    if (event.provenance !== 'observed' || typeof host !== 'string' || host !== event.host || !own(byMachine, host)) continue;
    const hookKey = key?.hookKey || (graph && key?.sessionId ? JSON.stringify([key.hostId, key.harness, key.sessionId, '']) : null);
    const hookNode = hookKey ? nodes.filter(n => (graph || n.provenance !== 'inferred') && n.hookKeys?.includes(hookKey)) : [];
    if (!hookKey && (key?.harness !== 'claude' || !number(key.pid) || !text(event.kind).startsWith('session.'))) continue;
    if (!hookKey && !joins.has(host)) {
      const m = machines.find(m => m.id === host), sample = own(own(state?.hosts, host), 'sample');
      if (graph) {
        const pids = new Map();
        for (const agent of [...list(m.agents), ...list(m.unrecorded)]) {
          const node = nodes.find(n => n.id === agent.id);
          for (const pid of new Set([...(agent.proc ? [agent.proc] : list(agent.procs)).flatMap(p => list(p.pids)), ...list(agent.hookPids)])) {
            pids.set(pid, pids.has(pid) ? null : node);
          }
        }
        joins.set(host, pids);
      } else {
        const { byAgent } = matchProcs({ agents: list(m.agents).filter(a => a && typeof a === 'object') },
          list(sample?.procs).filter(p => p && typeof p === 'object'));
        const pids = new Map();
        for (const [agent, procs] of byAgent) {
          const node = byName.get(JSON.stringify([host, agent.name]));
          for (const pid of new Set(list(procs).flatMap(p => list(p.pids)))) {
            pids.set(pid, pids.has(pid) ? null : node);
          }
        }
        joins.set(host, pids);
      }
    }
    const node = hookKey ? (hookNode.length === 1 ? hookNode[0] : null) : joins.get(host).get(key.pid);
    if (!node) continue; // no unique structured attribution
    // Observation sets age; offset is hub minus host seconds. Missing ts uses
    // ingest, and future observation clocks cap at receipt (ingest for history,
    // layout time as the last resort when neither is available).
    // Old backlog observations keep their age; only animation uses receipt.
    const cluster = byMachine[host], offset = own(own(state?.hosts, host), 'offset');
    const ingest = number(event.ts_ingest) ? event.ts_ingest * 1000 : null;
    const receipt = receipts.get(event.id) ?? ingest;
    const ms = number(event.ts) ? (event.ts + (number(offset) ? offset : 0)) * 1000 : ingest;
    // Remember a last-resort cap while this malformed event remains in the log;
    // recapping it at each new `now` would keep it reading as just observed.
    const stored = clockCaps.get(event.id);
    const sameCap = stored?.ts === event.ts ? stored?.at : null;
    const priorCap = receipt === null ? sameCap : null;
    const cap = number(priorCap) ? priorCap : receipt ?? (number(now) ? now : null);
    const time = number(ms) ? (number(cap) ? Math.min(ms, cap) : ms) : null;
    // Fresh receipt/ingest clocks supersede an old cap, including after id reuse.
    // Retain the same receipt ceiling even if an offset correction puts the
    // event below it for a frame, so pruning the pulse cannot advance its age.
    clockCaps.delete(event.id);
    if (ingest === null && number(time) && (number(priorCap) || time < ms || (number(sameCap) && receipt === sameCap))) clockCaps.set(event.id, { ts: event.ts, at: cap });
    eventTimes.set(event.id, time);
    if (cluster.stale && cluster.staleSince !== null && time !== null && time > cluster.staleSince) continue;
    attributed.set(event.id, node);
    if (time !== null) node.lastObserved = Math.max(node.lastObserved ?? -Infinity, time);
  }
  for (const node of nodes) {
    const cluster = byMachine[node.machine], prior = own(previous?.byId, node.id);
    const same = prior?.machine === node.machine && (prior.name === node.name || (graph && node.hookKeys?.some(k => prior.hookKeys?.includes(k))));
    // The stale boundary wins over persistence: evidence newer than that boundary
    // is inadmissible, even if this makes a previously observed node unknown.
    // Carried evidence is historical; roster/process changes do not re-resolve it.
    if (same && (graph || (node.provenance !== 'inferred' && prior.provenance !== 'inferred')) && number(prior.lastObserved)
      && (!cluster.stale || cluster.staleSince === null || prior.lastObserved <= cluster.staleSince)) {
      node.lastObserved = Math.max(node.lastObserved ?? -Infinity, prior.lastObserved);
    }
  }
  return { events, attributed, eventTimes, clockCaps };
}

// Evidence has no positions, slots, sizes, colours or animation. Its ageClock
// retains the last usable age clock, freezing it when a stale boundary is absent.
// This is clock bookkeeping only; no distance or geometry is computed hidden.
// It shares the scene's identity, attribution, clock-cap and historical carry
// rules, so observations survive the store evicting their log entries.
export function foldHoloEvidence(state, now, previous = null, { resetEvidence = false, machines: supplied = null, graph = false } = {}) {
  const machines = [], merged = new Map(), nodes = [], byId = Object.create(null), byMachine = Object.create(null);
  for (const m of supplied ?? hookMachines(state)) {
    if (!m || typeof m.id !== 'string') continue;
    let machine = merged.get(m.id);
    if (!machine) { machine = { id: m.id, agents: [], unrecorded: [] }; merged.set(m.id, machine); machines.push(machine); }
    machine.agents.push(...list(m.agents)); machine.unrecorded.push(...list(m.unrecorded));
  }
  for (const m of machines) {
    const flags = own(state?.hosts, m.id);
    const cluster = { id: m.id, stale: own(flags, 'stale') === true,
      staleSince: number(own(flags, 'staleSinceMs')) ? flags.staleSinceMs : null };
    byMachine[m.id] = cluster;
    for (const [agents, inferred] of [[m.agents, false], [m.unrecorded, true]]) for (const agent of agents) {
      if (!agent || typeof agent !== 'object') continue;
      const node = identityOf(agent, cluster, inferred);
      if (own(byId, node.id)) continue;
      nodes.push(node); byId[node.id] = node;
    }
  }
  const { clockCaps, attributed } = observations(state, now, resetEvidence ? null : previous, machines, byMachine, nodes, graph);
  for (const node of nodes) {
    const cluster = byMachine[node.machine], prior = resetEvidence ? null : own(previous?.byId, node.id);
    const same = prior?.machine === node.machine && prior.name === node.name && prior.lastObserved === node.lastObserved;
    const clock = cluster.stale ? cluster.staleSince ?? state?.liveAt : now;
    node.ageClock = node.lastObserved === null ? null
      : cluster.stale && cluster.staleSince === null && same && prior.ageClock !== undefined
      ? prior.ageClock : number(clock) ? clock : null;
  }
  return { byId, clockCaps, ...(graph ? { eventNodes: Object.fromEntries([...attributed].map(([id, n]) => [id, n.id])) } : {}) };
}

// Fresh output each time, no retained mutable cache or DOM dependency. byMachine
// and byId have null prototypes, including for __proto__ and constructor ids.
// Pass the preceding scene to retain angular slots and observed times after log
// eviction, and freeze already-placed nodes when staleSince is absent. First
// renders use liveAt as the last known clock, else unknown age. Removed agents
// leave no cache behind; no prior evidence creates a new animation.
// Explicit evidence is already in the current epoch (folded while hidden).
// resetEvidence still discards the previous scene's evidence and stale freeze.
export function layoutHolo(state, now, previous = null, { resetEvidence = false, evidence = null, selection = null, reducedMotion = false, orbitTime = 0 } = {}) {
  const clusters = [], nodes = [], byMachine = Object.create(null), byId = Object.create(null);
  const merged = new Map();
  for (const m of (selection?.machines ?? hookMachines(state)).filter(m => m && typeof m.id === 'string')) {
    const prior = merged.get(m.id);
    merged.set(m.id, prior ? { ...prior, agents: prior.agents.concat(list(m.agents)),
      unrecorded: prior.unrecorded.concat(list(m.unrecorded)) }
      : { id: m.id, name: m.name, color: m.color, agents: list(m.agents), unrecorded: list(m.unrecorded) });
  }
  const machines = [...merged.values()];
  for (const m of machines) {
    const a = clusters.length * TAU / machines.length, flags = own(state?.hosts, m.id);
    // Keep neighbouring unknown-age shells plus the maximum CPU footprint apart.
    const orbitRadius = Math.max(330, 286 / (2 * Math.sin(Math.PI / Math.max(2, machines.length))));
    const cluster = { id: m.id, name: text(m.name) || m.id, color: hex(m.color, clusters.length).toLowerCase() === '#ffd27a' ? '#ff9f43' : hex(m.color, clusters.length),
      orbitRadius, orbitPhase: a,
      centre: [orbitRadius * Math.sin(a), 0, -orbitRadius * Math.cos(a)], radius: 150,
      stale: own(flags, 'stale') === true, staleSince: number(own(flags, 'staleSinceMs')) ? flags.staleSinceMs : null };
    clusters.push(cluster); byMachine[m.id] = cluster;
    for (const [agents, inferred] of [[list(m.agents), false], [list(m.unrecorded), true]]) {
      for (const agent of agents) {
        if (!agent || typeof agent !== 'object') continue;
        const node = nodeOf(agent, cluster, inferred);
        if (selection) Object.assign(node, { active: agent.active, phase: agent.phase, opacity: agent.opacity });
        if (own(byId, node.id)) continue; // first occurrence wins, like allocRing
        nodes.push(node); byId[node.id] = node;
      }
    }
  }
  const { events, attributed, eventTimes, clockCaps } = observations(state, now,
    selection ?? evidence ?? (resetEvidence ? null : previous), machines, byMachine, nodes, !!selection);
  const seen = new Set(), pending = [];
  for (const pulse of list(state?.pulses)) {
    if (!pulse || typeof pulse !== 'object') continue;
    const event = events.get(pulse.id);
    if (!event || event.host !== pulse.host || event.kind !== pulse.kind) continue;
    const node = attributed.get(event.id);
    if (!node || (!selection && !event.joinKey?.hookKey && node.name !== pulse.agent)) continue;
    const cluster = byMachine[node.machine];
    const at = eventTimes.get(event.id);
    if (!cluster.stale && number(now) && number(at) && pulse.at >= at && pulse.at - at <= 15000
      && number(pulse.at) && now >= pulse.at && now - pulse.at < 5000 && !seen.has(pulse.id)) {
      pending.push({ id: pulse.id, node: node.id, machine: node.machine, at: pulse.at });
      seen.add(pulse.id);
    }
  }
  spread(nodes, previous);
  for (const node of nodes) {
    const cluster = byMachine[node.machine], folded = own(evidence?.byId, node.id);
    // A separate fold can hold a newer frozen clock. The preceding scene's
    // clock alone must not bypass resetEvidence's one-layout freeze invalidation.
    const foldedClock = evidence !== previous && folded?.machine === node.machine && folded.name === node.name
      && folded.lastObserved === node.lastObserved && number(folded.ageClock);
    const clock = cluster.stale && cluster.staleSince === null && foldedClock
      ? folded.ageClock : cluster.stale ? cluster.staleSince ?? state?.liveAt : now;
    const prior = own(previous?.byId, node.id);
    // A store reset keeps the previous placement, but never its evidence or freeze.
    const same = !resetEvidence && prior?.machine === node.machine && prior.name === node.name;
    const age = number(clock) && node.lastObserved !== null ? Math.max(0, clock - node.lastObserved) : null;
    node.observed = node.lastObserved !== null;
    node.ageClock = node.observed && number(clock) ? clock : null;
    node.distance = age === null ? UNOBSERVED_DISTANCE
      : 18 + 82 * Math.log1p(Math.min(age, 600000) / 5000) / Math.log(121);
    // A pre-hide scene cannot overwrite a newer folded observation or age.
    if (cluster.stale && cluster.staleSince === null && same && prior.observed === node.observed
      && prior.lastObserved === node.lastObserved && (!foldedClock || folded.ageClock === prior.ageClock) && number(prior.distance)) {
      node.distance = number(prior.ageDistance) ? prior.ageDistance : prior.distance;
      node.ageClock = prior.ageClock !== undefined ? prior.ageClock : node.ageClock;
    }
    node.ageDistance = node.distance; // freeze the measured channel, before planet clearance
    node.position = [cluster.centre[0] + Math.cos(node.slot) * node.distance, HEIGHT[node.stage],
      cluster.centre[2] + Math.sin(node.slot) * node.distance];
  }
  // Slot angles and age distances retain their meaning. A common footprint scale
  // per machine/stage keeps CPU ratios while fitting solid nodes into the actual
  // world-space gaps, including the narrow inner shell at 50 agents. A conservative
  // quarter-gap budget also leaves room for foreshortening at the default fly-in
  // elevation. This scale never depends on the camera. Edge-on 3D occlusion is
  // resolved front-first, not by changing the CPU channel as the camera turns.
  // The renderer projects radius, with no pixel floor that undoes separation.
  const groups = new Map();
  for (const node of nodes) {
    const key = JSON.stringify([node.machine, node.stage]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  for (const group of groups.values()) {
    let fit = 1;
    for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
      const a = group[i], b = group[j];
      const gap = Math.hypot(...a.position.map((v, k) => v - b.position[k]));
      fit = Math.min(fit, 0.25 * gap / (a.size + b.size));
    }
    for (const node of group) node.radius = node.size * fit;
  }
  // Planets use the fitted solid CPU footprints, never a camera/pixel minimum.
  // Preserve the age channel outside a small clearance floor for each moon.
  for (const cluster of clusters) {
    const moons = nodes.filter(n => n.machine === cluster.id);
    cluster.planetRadius = 1.6 * Math.max(4, ...moons.map(n => n.radius));
    for (const node of moons) node.distance = Math.max(node.distance, cluster.planetRadius + node.radius + 4);
  }
  const edges = hookEdges(state, nodes);
  const comets = pending.flatMap(c => {
    if (selection?.traceEvents?.[c.id]) return [];
    const join = events.get(c.id)?.joinKey;
    const handoff = edges.find(e => e.type === 'message' && e.key === JSON.stringify(['message', join?.hookKey, join?.recipientKey]));
    if (events.get(c.id)?.kind === 'message.send') {
      if (!handoff) return [];
      const from = byId[handoff.from], to = byId[handoff.to];
      if (from.provenance === 'inferred' || to.provenance === 'inferred' || byMachine[from.machine].stale || byMachine[to.machine].stale) return [];
      return [{ ...c, type: 'message', fromNode: from.id, node: to.id, from: from.position.slice(), to: to.position.slice() }];
    }
    return [{ ...c, from: byMachine[c.machine].centre.slice(), to: byId[c.node].position.slice() }];
  });
  const traces = travellingTraces(state, selection, now, reducedMotion).map(t => ({ ...t,
    from: (byId[t.fromNode]?.position ?? byMachine[t.fromMachine].centre).slice(),
    to: (byId[t.node]?.position ?? byMachine[t.machine].centre).slice() }));
  const scene = { core: { position: [0, 0, 0], color: '#ffd27a', name: 'Lab core' },
    clusters, nodes, byMachine, byId, comets, traces, edges, clockCaps, orbitTime };
  for (const node of nodes) {
    const prior = own(previous?.byId, node.id);
    const same = prior?.machine === node.machine && (prior.name === node.name || node.hookKeys?.some(k => prior.hookKeys?.includes(k)));
    node.orbitAngle = same && number(prior.orbitAngle) ? prior.orbitAngle : node.slot + orbitTime * moonSpeed(node.distance);
    if (same && number(previous.orbitTime)) node.orbitAngle += (orbitTime - previous.orbitTime) * moonSpeed(node.distance);
  }
  return positionHolo(scene, orbitTime);
}

const moonSpeed = distance => .00055 * Math.sqrt(18 / distance);
// Painter-owned scene geometry. The view supplies an elapsed *visible orbit*
// clock, independent of the camera and activity clock. Integrate moon phases so
// a changed idle distance changes speed without jumping the angle on refresh.
export function positionHolo(scene, orbitTime) {
  const dt = orbitTime - scene.orbitTime;
  for (const m of scene.clusters) {
    const a = m.orbitPhase + orbitTime * TAU / 90000;
    m.centre = [m.orbitRadius * Math.sin(a), 0, -m.orbitRadius * Math.cos(a)];
  }
  for (const n of scene.nodes) {
    n.orbitAngle += dt * moonSpeed(n.distance);
    const m = scene.byMachine[n.machine];
    n.position = [m.centre[0] + Math.cos(n.orbitAngle) * n.distance, HEIGHT[n.stage],
      m.centre[2] + Math.sin(n.orbitAngle) * n.distance];
  }
  scene.orbitTime = orbitTime;
  for (const e of [...scene.comets, ...scene.traces]) {
    e.from = (scene.byId[e.fromNode]?.position ?? scene.byMachine[e.fromMachine ?? e.machine].centre).slice();
    e.to = (scene.byId[e.node]?.position ?? scene.byMachine[e.machine].centre).slice();
  }
  return scene;
}
