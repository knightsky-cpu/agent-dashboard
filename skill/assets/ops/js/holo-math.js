// Pure Holo Space math. Vectors are [x,y,z]; matrices are row-major 3 x 3.
// Absent operands are zero vectors, including absent matrix rows.
const operand = v => v ?? [0, 0, 0];
export const add = (a, b) => operand(a).map((v, i) => v + operand(b)[i]);
export const sub = (a, b) => operand(a).map((v, i) => v - operand(b)[i]);
export const scale = (a, k) => operand(a).map(v => v * (k ?? 0));
export const dot = (a, b) => operand(a).reduce((s, v, i) => s + v * operand(b)[i], 0);
export const cross = (a, b) => {
  a = operand(a); b = operand(b);
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
};
export const unit = a => {
  if (!Array.isArray(a)) return [0, 0, 0];
  const n = Math.hypot(...a);
  return n && Number.isFinite(n) ? scale(a, 1 / n) : [0, 0, 0];
};
export const transform = (m, p) => [dot(m?.slice(0, 3), p), dot(m?.slice(3, 6), p), dot(m?.slice(6, 9), p)];

const TAU = 2 * Math.PI;
const finite = (v, fallback = 0) => Number.isFinite(v) ? v : fallback;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const wrap = v => ((v + Math.PI) % TAU + TAU) % TAU - Math.PI;
const vec = p => [0, 1, 2].map(i => finite(p?.[i]));

// Angles in radians, radius in scene units. Pan is the world-space orbit target.
// Clamps stay short of pole singularities and keep the scene in front of the eye.
// Each pan axis is bounded to [-2600, 2600] world units (the maximum orbit radius).
export function camera(c = {}) {
  c = c ?? {};
  return { azimuth: wrap(finite(c.azimuth, 0.42)), elevation: clamp(finite(c.elevation, 0.44), -1.45, 1.45),
    radius: clamp(finite(c.radius, 1120), 150, 2600), pan: vec(c.pan).map(v => clamp(v, -2600, 2600)) };
}

// Delta pan is in world units; the renderer can use the matrix rows for screen-relative pan.
export function orbit(c, delta = {}) {
  c = camera(c);
  delta = delta ?? {};
  return camera({ azimuth: c.azimuth + finite(delta.azimuth), elevation: c.elevation + finite(delta.elevation),
    radius: c.radius + finite(delta.radius), pan: add(c.pan, vec(delta.pan)) });
}

// Rows are camera right, up and back; depth = radius - camera-space z.
export function cameraMatrix(c) {
  const { azimuth: a, elevation: e } = camera(c);
  const right = [Math.cos(a), 0, -Math.sin(a)];
  const back = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  return [...right, ...cross(back, right), ...back];
}

// Positive depth is sortable: smaller depths are closer. Null clips the near plane.
export function project(point, c, view) {
  if (!Array.isArray(point) || point.length !== 3 || !point.every(Number.isFinite)) return null;
  const { width, height } = view ?? {};
  if (![width, height].every(v => Number.isFinite(v) && v > 0)) return null;
  c = camera(c);
  const [x, y, z] = transform(cameraMatrix(c), sub(point, c.pan));
  const depth = c.radius - z, near = Math.max(0.001, finite(view.near, 1));
  if (![x, y, z, depth].every(Number.isFinite) || depth < near) return null;
  const fov = clamp(finite(view.fov, Math.PI / 3), 0.01, Math.PI - 0.01);
  const k = height / (2 * Math.tan(fov / 2) * depth);
  const result = { x: width / 2 + x * k, y: height / 2 - y * k, depth, scale: k };
  return Object.values(result).every(Number.isFinite) ? result : null;
}

// Velocity is radians/ms. Integrating exponential decay makes a split frame equivalent
// to a single frame, rather than applying one fixed decay factor per rendered frame.
export function inertia(c, velocity, dt) {
  c = camera(c);
  const v = { azimuth: finite(velocity?.azimuth), elevation: finite(velocity?.elevation) };
  dt = dt === Infinity ? Infinity : Math.max(0, finite(dt));
  if (!dt) return { camera: c, velocity: v };
  const decay = Math.exp(-0.006 * dt), travel = (1 - decay) / 0.006;
  const next = orbit(c, { azimuth: v.azimuth * travel, elevation: v.elevation * travel });
  const rest = x => Math.abs(x) < 1e-7 ? 0 : x;
  return { camera: next, velocity: { azimuth: rest(v.azimuth * decay),
    elevation: Math.abs(next.elevation) === 1.45 ? 0 : rest(v.elevation * decay) } };
}

// t is normalised progress, not wall time. Both ends have zero easing velocity.
export function flyTo(from, to, t) {
  from = camera(from); to = camera(to);
  t = t === Infinity ? 1 : clamp(finite(t), 0, 1);
  if (!t) return from;
  if (t === 1) return to;
  const k = t * t * (3 - 2 * t), mix = (a, b) => a + (b - a) * k;
  return camera({ azimuth: from.azimuth + wrap(to.azimuth - from.azimuth) * k,
    elevation: mix(from.elevation, to.elevation), radius: mix(from.radius, to.radius),
    pan: from.pan.map((v, i) => mix(v, to.pan[i])) });
}

// Projected nodes: {x,y,depth,...}. Do not sort the caller's array. Front-most
// wins over screen distance; equal-depth ties choose the nearer screen centre.
export function hitTest(nodes, point, radius = 22) {
  if (![point?.x, point?.y, radius].every(Number.isFinite) || radius < 0) return null;
  let best = null, bestDistance = Infinity;
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (![node?.x, node?.y, node?.depth].every(Number.isFinite) || node.depth <= 0) continue;
    const distance = Math.hypot(node.x - point.x, node.y - point.y);
    if (distance <= radius && (!best || node.depth < best.depth || (node.depth === best.depth && distance < bestDistance))) {
      best = node; bestDistance = distance;
    }
  }
  return best;
}
