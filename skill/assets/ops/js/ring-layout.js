// Ring layout for the mission graph (contract §4). Pure: no DOM, no canvas; text width comes from an injected measure().

const TAU = Math.PI * 2;

// Angle difference normalised into [-PI, PI).
export function wrapPi(d) {
  d = (d + Math.PI) % TAU;
  if (d < 0) d += TAU;
  return d - Math.PI;
}

export const GAP = 0.9; // between machine arcs, in agent slots
export const MIN_ARC = 1.6; // smallest machine arc (empty or one agent), in agent slots

// machines: [{id, ids: [agent id, ...]}] in ring order. One slot per agent; the first arc is centred at the top (-PI/2)
// and the rest follow clockwise. Returns {list: [{id, ids, a0, a1, mid}], unit, ang: {agent id: angle}}.
// Unlike the prototype, slots are centred inside an arc wider than its agents (n < MIN_ARC), and the first arc is
// centred by its drawn width, so an empty or one-agent first machine still sits at the top.
// Duplicate agent ids (across machines or within one): the first occurrence in ring order wins; later ones are dropped
// from their machine's ids, so every agent has exactly one slot and nodeAngles yields unique ids. A machine left
// empty this way still gets MIN_ARC.
// ang has a null prototype, so ids such as "__proto__" or "constructor" are ordinary own keys and an absent id reads
// as undefined rather than an inherited member.
export function allocRing(machines) {
  const seen = new Set();
  const list = (Array.isArray(machines) ? machines : []).map((m) => ({
    id: m && m.id,
    ids: (m && Array.isArray(m.ids) ? m.ids : []).filter((id) => !seen.has(id) && seen.add(id)),
  }));
  const ang = Object.create(null);
  if (!list.length) return { list, unit: 0, ang };
  const span = (g) => Math.max(g.ids.length, MIN_ARC);
  const unit = TAU / list.reduce((s, g) => s + span(g) + GAP, 0);
  let a = -Math.PI / 2 - (span(list[0]) * unit) / 2;
  for (const g of list) {
    const n = span(g), pad = (n - g.ids.length) / 2;
    g.a0 = a;
    g.a1 = a + n * unit;
    g.mid = (g.a0 + g.a1) / 2;
    g.ids.forEach((id, k) => { ang[id] = a + (pad + k + 0.5) * unit; });
    a = g.a1 + GAP * unit;
  }
  return { list, unit, ang };
}

// Agents in ring order (clockwise from the top), which is also the keyboard order around the ring.
export function nodeAngles(ring) {
  return ring.list.flatMap((g) => g.ids.map((id) => ({ id, machine: g.id, a: ring.ang[id] })));
}

// Radii for a node ring of radius R. u: rem scale (rem/16, times the large-view zoom); tf: small-label scale below a
// desktop; big: the large view, where agent names run radially outside the ring.
// ns node size, Rb bezel, Rp port numbers, Rn names, ti0/tlen inner activity ticks, Rc chord radius.
export function geo(R, o = {}) {
  const u = o.u || 1, tf = o.tf || 1, big = !!o.big;
  const ns = Math.max(4.2 * u, Math.min(8 * u, R * 0.034)), Rb = R + ns + 5 * u, ti0 = R - ns - 5 * u;
  const tlen = Math.max(10 * u, Math.min(24 * u, R * 0.1));
  return { ns, Rb, Rp: Rb + 9.5 * u * tf, Rn: Rb + (big ? 31 : 8) * u, ti0, tlen, Rc: ti0 - tlen - 6 * u };
}

// Fits the ring into a W x H stage. The outermost text (machine labels, or radial names in the big view) depends on R,
// so R is solved by a short fixed-point iteration, as in the prototype. measure(text) -> px is only called in the big view.
// Non-finite, missing or negative sizes count as 0 (R then floors at 44u); a non-finite or non-positive u or tf counts as 1.
const size = (v) => { v = Number(v); return Number.isFinite(v) && v > 0 ? v : 0; };
const scale = (v) => { v = Number(v); return Number.isFinite(v) && v > 0 ? v : 1; };
export function fitRing(W, H, o = {}) {
  o = o || {};
  W = size(W); H = size(H);
  const u = scale(o.u), tf = scale(o.tf), big = !!o.big, pad = 6 * u, half = Math.min(W, H) / 2;
  const width = (t) => { const w = o.measure ? Number(o.measure(t)) : 0; return Number.isFinite(w) && w > 0 ? w : 0; };
  const maxName = big ? (o.names || []).reduce((m, t) => Math.max(m, width(t)), 0) : 0;
  const labR = (q) => (big ? q.Rb + 11 * u * tf : q.Rp + 12 * u * tf);
  const outer = (q) => (big ? q.Rn + maxName + 4 * u : labR(q) + 17 * u * tf);
  let R = half - pad;
  for (let i = 0; i < 6; i++) R = half - pad - (outer(geo(R, { u, tf, big })) - R);
  R = Math.max(44 * u, R);
  const q = geo(R, { u, tf, big }), lab1 = labR(q);
  return { W, H, u, tf, big, cx: W / 2, cy: H / 2, R, ...q, lab1, lab2: lab1 + 11.5 * u * tf };
}

// A chord from angle a1 (sender) to a2 as a quadratic Bezier sampled in n steps on g.Rc around (g.cx, g.cy). It bends
// the short way round; the control point pulls towards the centre more for nodes further apart.
export function chordPts(a1, a2, g, n = 44) {
  const d = wrapPi(a2 - a1), am = a1 + d / 2, k = 0.74 * Math.pow(1 - Math.abs(d) / Math.PI, 1.25), { cx, cy, Rc } = g;
  const p0 = [cx + Math.cos(a1) * Rc, cy + Math.sin(a1) * Rc], p2 = [cx + Math.cos(a2) * Rc, cy + Math.sin(a2) * Rc];
  const q = [cx + Math.cos(am) * Rc * k, cy + Math.sin(am) * Rc * k];
  const o = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, v = 1 - t;
    o.push([v * v * p0[0] + 2 * v * t * q[0] + t * t * p2[0], v * v * p0[1] + 2 * v * t * q[1] + t * t * p2[1]]);
  }
  return o;
}
