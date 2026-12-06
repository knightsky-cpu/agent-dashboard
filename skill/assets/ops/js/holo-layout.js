// Pure scene model from store state. Positions are world-space [x,y,z]; +y is up.
import { hex } from './fmt.js';
import { norm, style } from './provenance.js';

const TAU = Math.PI * 2;
const HEIGHT = Object.freeze({ plan: 88, build: 44, review: 0, merge: -44, human: -88 });
const BAND = Object.freeze({ coord: 'plan', plan: 'plan', build: 'build', codex: 'build',
  agy: 'review', verify: 'review', review: 'review', merge: 'merge', human: 'human' });
const own = (o, k) => o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;
const list = v => Array.isArray(v) ? v : [];
const number = v => typeof v === 'number' && Number.isFinite(v);
const text = v => typeof v === 'string' ? v : '';

// An id-derived angular slot never depends on roster length or iteration order.
// It is a visual placement, not a claim of a relationship between agents.
function angle(id) {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return (hash >>> 0) / 4294967296 * TAU;
}

function cpuOf(procs) {
  const values = procs.map(p => p && p.cpu).filter(v => number(v) && v >= 0);
  return values.length ? values.reduce((s, v) => s + v, 0) : null;
}

// Explicit ids are supported; today's store agents have names only. Tuple encoding
// prevents delimiter collisions across machines, recorded names and inferred tools.
function nodeOf(a, cluster, inferred) {
  const name = text(a.name), kind = text(a.kind || a.tool), stage = own(BAND, kind) || 'build';
  const id = text(a.id) || JSON.stringify([cluster.id, inferred ? 'inferred' : 'agent', ...(inferred ? [text(a.tool)] : []), name]);
  const provenance = inferred ? 'inferred' : norm(a.provenance);
  const cpu = cpuOf(inferred ? (a.proc ? [a.proc] : []) : list(a.procs));
  const slot = angle(id), distance = 100;
  return { id, machine: cluster.id, name, kind, stage, slot, distance,
    position: [cluster.centre[0] + Math.cos(slot) * distance, HEIGHT[stage], cluster.centre[2] + Math.sin(slot) * distance],
    cpu, size: 4 + 9 * Math.sqrt(Math.min(cpu ?? 0, 400) / 400), status: text(a.status) || null,
    provenance, appearance: style(provenance), lastObserved: null };
}

// Fresh output each time, no retained mutable cache or DOM dependency. byMachine
// and byId have null prototypes, including for __proto__ and constructor ids.
export function layoutHolo(state, now) {
  const clusters = [], nodes = [], byMachine = Object.create(null), byId = Object.create(null);
  const machines = list(state?.machines).filter(m => m && typeof m.id === 'string');
  for (const m of machines) {
    if (own(byMachine, m.id)) continue;
    const a = clusters.length * TAU / machines.length, flags = own(state?.hosts, m.id);
    const cluster = { id: m.id, name: text(m.name) || m.id, color: hex(m.color, clusters.length),
      centre: [330 * Math.sin(a), 0, -330 * Math.cos(a)], radius: 150,
      stale: own(flags, 'stale') === true, staleSince: number(own(flags, 'staleSinceMs')) ? flags.staleSinceMs : null };
    clusters.push(cluster); byMachine[m.id] = cluster;
    for (const [agents, inferred] of [[list(m.agents), false], [list(m.unrecorded), true]]) {
      for (const agent of agents) {
        if (!agent || typeof agent !== 'object') continue;
        const node = nodeOf(agent, cluster, inferred);
        if (own(byId, node.id)) continue; // first occurrence wins, like allocRing
        nodes.push(node); byId[node.id] = node;
      }
    }
  }
  // The log intentionally has no agent id. A live pulse is the store's existing
  // exact join (currently Claude session events only); never parse log text or
  // guess a Codex card from a session. Backfill has no pulses and never animates.
  const byName = new Map();
  for (const node of nodes) {
    const key = JSON.stringify([node.machine, node.name]);
    byName.set(key, byName.has(key) ? null : node);
  }
  const events = new Map(list(state?.log).map(e => [e.id, e]));
  const seen = new Set(), pending = [];
  for (const pulse of list(state?.pulses)) {
    const event = events.get(pulse.id);
    if (!event || event.provenance !== 'observed' || event.host !== pulse.host || event.kind !== pulse.kind) continue;
    const node = byName.get(JSON.stringify([pulse.host, pulse.agent]));
    if (!node || node.provenance === 'inferred') continue;
    const cluster = byMachine[node.machine];
    const seconds = number(event.ts_ingest) ? event.ts_ingest : event.ts;
    const time = number(seconds) ? seconds * 1000 : null;
    if (cluster.stale && cluster.staleSince !== null && time !== null && time > cluster.staleSince) continue;
    if (time !== null) node.lastObserved = Math.max(node.lastObserved ?? -Infinity, time);
    if (!cluster.stale && number(now) && number(pulse.at) && now >= pulse.at && now - pulse.at < 5000 && !seen.has(pulse.id)) {
      pending.push({ id: pulse.id, node: node.id, machine: node.machine, at: pulse.at });
      seen.add(pulse.id);
    }
  }
  for (const node of nodes) {
    const cluster = byMachine[node.machine], clock = cluster.stale ? cluster.staleSince : now;
    const age = number(clock) && node.lastObserved !== null ? Math.max(0, clock - node.lastObserved) : null;
    node.distance = node.status === 'off' ? 106 : age === null ? 100
      : 18 + 82 * Math.log1p(Math.min(age, 600000) / 5000) / Math.log(121);
    node.position = [cluster.centre[0] + Math.cos(node.slot) * node.distance, HEIGHT[node.stage],
      cluster.centre[2] + Math.sin(node.slot) * node.distance];
  }
  const comets = pending.map(c => ({ ...c, from: byMachine[c.machine].centre.slice(), to: byId[c.node].position.slice() }));
  return { clusters, nodes, byMachine, byId, comets };
}
