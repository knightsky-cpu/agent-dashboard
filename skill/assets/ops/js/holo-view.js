// Holo Space: machine clouds and observed delegate/message links from hook metadata.
import { bindTapGuard } from './tap.js';
import { esc, hex } from './fmt.js';
import { layoutHolo, foldHoloEvidence, positionHolo } from './holo-layout.js';
import { camera, cameraMatrix, orbit, inertia, flyTo, project, hitTest } from './holo-math.js';
import { activityHTML } from './ring-view.js';
import { inspectorHTML, lockCardScroll, bindOutsideCard, bindCardViewport } from './inspector.js';

const TAU = Math.PI * 2;
const memories = new WeakMap(); // One graph per document; transient, never persisted.
const hm = ms => {
  if (!Number.isFinite(ms)) return 'time unknown';
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
};
const staleText = m => m.stale ? 'stale since ' + hm(m.staleSince) : '';
const prefix = n => n.provenance === 'inferred' ? '≈ ' : '';
const refOf = n => ({ type: n.provenance === 'inferred' ? 'unrecorded' : 'agent', machine: n.machine, name: n.name });
const controls = [['left', 'Orbit left', '←'], ['right', 'Orbit right', '→'], ['up', 'Orbit up', '↑'],
  ['down', 'Orbit down', '↓'], ['in', 'Zoom in', '+'], ['out', 'Zoom out', '−'], ['reset', 'Reset view', 'Reset view']];

// Canvas-only light: identity and the page clock own its phase, never a render
// or a placement slot. The secondary wave softens the regular breathing rhythm.
export function haloFor(node, at, reduced = false) {
  if (!node.active) return { radius: 1.55, alpha: .26 };
  let hash = 2166136261;
  for (const c of node.id) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
  const period = 1800 + (hash >>> 0) % 1201;
  const phase = (Math.imul(hash ^ (hash >>> 16), 2246822519) >>> 0) / 4294967296 * TAU;
  const angle = at / period * TAU + phase;
  const wave = reduced ? .5 : .5 + .38 * Math.sin(angle) + .12 * Math.sin(angle * 1.73 + phase);
  return { radius: 1.55 + .4 * wave, alpha: .45 + .35 * wave };
}

// CPU footprints are fitted once in world space by layoutHolo; perspective alone
// changes their screen size. Never recompute a fit from camera-dependent gaps.
export function projectNodes(scene, cam, viewport) {
  return scene.nodes.flatMap(node => {
    const p = project(node.position, cam, viewport);
    return p ? [{ ...p, id: node.id, node, radius: node.radius * p.scale }] : [];
  }).sort((a, b) => b.depth - a.depth);
}

// Disc geometry and minimum target sizes share the same front-first picker.
export function pickNode(nodes, point, minimum = 22) {
  const hits = nodes.filter(n => hitTest([n], point, Math.max(minimum, n.radius || 0)));
  return hits.sort((a, b) => a.depth - b.depth
    || Math.hypot(a.x - point.x, a.y - point.y) - Math.hypot(b.x - point.x, b.y - point.y))[0] || null;
}

// Fit the orbital scene with a margin. Labels fit separately.
export function fitOverview(scene, cam, view) {
  if (!scene?.clusters.length || !view.width || !view.height) return camera(cam);
  // Fit the swept orbital volume once, so the camera stays fixed while moons
  // and machines travel. Reserve the unknown-age shell (118), so later idle
  // growth never requires a camera refit. Core and clouds stay in view.
  const occupied = [{ position: scene.core?.position ?? [0, 0, 0], radius: 30 }];
  for (const item of [
    ...scene.clusters.map(m => ({ distance: m.orbitRadius ?? Math.hypot(m.centre[0], m.centre[2]), height: 0, radius: 8 })),
    ...scene.nodes.map(n => ({ distance: (scene.byMachine[n.machine].orbitRadius ?? 0) + Math.max(118, n.distance), height: n.position[1], radius: n.radius + 8 })),
  ]) for (let i = 0; i < 32; i++) occupied.push({
    position: [Math.cos(i * TAU / 32) * item.distance, item.height, Math.sin(i * TAU / 32) * item.distance], radius: item.radius,
  });
  const matrix = cameraMatrix(cam), tangent = Math.tan(Math.PI / 6);
  const points = occupied.map(p => ({ xyz: [0, 3, 6].map(k => p.position.reduce((n, v, i) => n + v * matrix[k + i], 0)), radius: p.radius }));
  // Intersect each point's permitted camera-target interval. Solving in camera
  // space centres the perspective silhouette, rather than the world-space box.
  const bounds = (axis, slope) => [
    Math.max(...points.map(p => p.xyz[axis] + p.radius + slope * (p.xyz[2] + p.radius))),
    Math.min(...points.map(p => p.xyz[axis] - p.radius - slope * (p.xyz[2] + p.radius))),
  ];
  const sx = tangent * view.width / view.height * .9, sy = tangent * .86;
  const [left, right] = bounds(0, sx);
  // Reserve the top-left HUD's 74px height in the occupied fit, keeping plates
  // near the far cloud clear of it as the overview rotates.
  const topMargin = Math.min(view.height * .35, Math.max(74, view.height * .07));
  const upper = tangent * (1 - 2 * topMargin / view.height);
  const top = Math.max(...points.map(p => p.xyz[1] + p.radius + upper * (p.xyz[2] + p.radius)));
  const bottom = Math.min(...points.map(p => p.xyz[1] - p.radius - sy * (p.xyz[2] + p.radius)));
  const z = (Math.min(...points.map(p => p.xyz[2])) + Math.max(...points.map(p => p.xyz[2]))) / 2;
  const radius = Math.max(150, (left - right) / (2 * sx) - z, (top - bottom) / (upper + sy) - z);
  const target = [(left + right) / 2, (top + bottom + (sy - upper) * (radius + z)) / 2, z];
  const pan = [0, 1, 2].map(i => target.reduce((n, v, k) => n + v * matrix[k * 3 + i], 0));
  return camera({ ...cam, pan, radius });
}

const overlaps = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
// Shared plate placement. Incumbents keep their slot while it is free. A new
// slot/visibility must be available for three draws; entry clearance provides
// hysteresis, while retained plates may use that clearance as the camera moves.
// If a slot is briefly blocked, hold the last free rectangle before relocating.
function placePlates(candidates, view, reserved, memory) {
  const placed = reserved.slice(), labels = [], initial = !memory?.size;
  const current = new Set(candidates.map(p => p.id));
  if (memory) for (const id of memory.keys()) if (!current.has(id)) memory.delete(id);
  const free = (r, gap = 0) => r.x >= 4 && r.y >= 4 && r.x + r.width <= view.width - 4 && r.y + r.height <= view.height - 4
    && !placed.some(p => overlaps({ x: r.x - gap, y: r.y - gap, width: r.width + gap * 2, height: r.height + gap * 2 }, p));
  // Give a newly shown plate a three-draw residence before other moving
  // labels can take its rectangle. A HUD/viewport collision still wins.
  const held = new Map();
  for (const c of candidates) {
    const prior = memory?.get(c.id);
    if (prior?.visible && prior.shown < 3 && free(prior.rect)) {
      held.set(c.id, prior.rect); placed.push(prior.rect);
    }
  }
  for (const candidate of candidates) {
    const prior = memory?.get(candidate.id), slots = candidate.slots;
    const old = prior && slots.find(r => r.slot === prior.slot);
    const desired = old && free(old) ? old : slots.find(r => free(r, prior ? 8 : 0));
    const stable = desired ? (desired.slot === prior?.pending ? prior.stable + 1 : 1) : 0;
    let chosen = held.get(candidate.id) || desired;
    const retained = prior?.visible && old && desired === old;
    if (!held.has(candidate.id) && memory && !initial && !retained && stable < 3) {
      chosen = prior?.visible && prior.rect && free(prior.rect) ? prior.rect : null;
    }
    if (memory) memory.set(candidate.id, {
      visible: !!chosen, shown: chosen ? (prior?.visible ? prior.shown + 1 : 1) : 0,
      stable: prior?.visible && !chosen ? 0 : stable, pending: desired?.slot,
      slot: chosen?.slot ?? prior?.slot, rect: chosen || prior?.rect,
    });
    // Pending slots reserve their space too: a lower-priority plate must not
    // occupy a slot just as its three-frame visibility decision completes.
    if (!held.has(candidate.id) && (chosen || desired)) placed.push(chosen || desired);
    if (!chosen) continue;
    const { slots: _, ...data } = candidate;
    labels.push({ ...data, ...chosen });
  }
  return labels;
}
const bounded = (x, y, width, height, view, slot) => ({
  x: Math.max(4, Math.min(view.width - width - 4, x)),
  y: Math.max(4, Math.min(view.height - height - 4, y)), width, height, slot,
});

// Agent labels obey selection/status priority; omitted names remain in the DOM.
export function placeLabels(points, view, focus, measure, reserved = [], memory = null) {
  const rank = Object.assign(Object.create(null), { busy: 0, review: 1, wait: 2, idle: 3, off: 4 });
  const candidates = points.filter(p => p.id === focus.node || p.node.machine === focus.focus)
    .sort((a, b) => Number(b.id === focus.node) - Number(a.id === focus.node)
      || (rank[a.node.status] ?? 3) - (rank[b.node.status] ?? 3) || String(a.id).localeCompare(String(b.id)))
    .map(p => {
      const text = prefix(p.node) + p.node.name, width = Math.min(view.width - 8, measure(text) + 14), height = 22;
      const slots = [-11, -35, 13, -59, 37].flatMap(dy => [1, -1].map(side => bounded(
        side === 1 ? p.x + p.radius + 7 : p.x - p.radius - 7 - width, p.y + dy, width, height, view, dy + ':' + side)));
      return { id: p.id, text, slots };
    });
  return placePlates(candidates, view, reserved, memory);
}

export function mount(el, ctx) {
  const doc = el.ownerDocument, win = doc.defaultView;
  el.classList.add('hv-host');
  let mem = memories.get(doc);
  if (!mem) {
    mem = { scene: null, evidence: null, resetEvidence: false, cam: camera(), focus: null, node: null, seen: 0, lastId: null, storeId: null, orbit: true, orbitTime: 0, axis: true, order: false, links: true, fit: true, fitKey: null };
    memories.set(doc, mem);
  }
  el.innerHTML = '<div class="hv"><div class="hv-scene" tabindex="0" role="group" aria-label="Holo Space camera. Arrows orbit; plus and minus zoom; zero shows all; one to nine fly to machines; Enter opens an agent.">'
    + '<canvas aria-hidden="true"></canvas><i class="hv-br hv-tl" aria-hidden="true"></i><i class="hv-br hv-tr" aria-hidden="true"></i><i class="hv-br hv-bl" aria-hidden="true"></i><i class="hv-br hv-brt" aria-hidden="true"></i>'
    + '<div class="hv-agent-keys" role="group" aria-label="All agents"></div>'
    + '<output class="hv-camera" aria-live="off" aria-label="Camera position"></output><span class="hv-focus"></span>'
    + '<div class="hv-axis" aria-label="Position axes"><span>↕ STAGE</span><span>↔ IDLE TIME</span></div></div>'
    + '<div class="hv-controls" role="group" aria-label="Camera controls">'
    + controls.map(([action, label, glyph]) => '<button type="button" data-action="' + action + '" aria-label="' + label + '">' + glyph + '</button>').join('')
    + '<button type="button" data-action="orbit" aria-pressed="false">Orbit</button>'
    + '<button type="button" data-action="axis" aria-pressed="true">Show axis</button>'
    + '<button type="button" data-action="order" aria-pressed="false">Event order</button><span class="hv-links"></span></div>'
    + '<p class="hv-caption"></p><div class="hv-machines" role="group" aria-label="Fly to a machine"></div>'
    + '<section class="hv-info" aria-label="Busy and waiting agents"></section>'
    + '<section class="hv-key"><h3>Reading Holo Space</h3><p>↕ Stage from role or kind: plan, build, review, merge, person approval; role, not a live stage. ↔ Distance: time since last observed activity, capped at ten minutes. The outer shell means no observed activity. Size: CPU, or a floor with no sample; crowded bands scale together. Glow: status.</p>'
    + '<p>Busy is bright; waiting is orange; idle is dim; not running is a wireframe point. ≈ Dashed orange means inferred. Stale clouds are cold; their activity distance is frozen.</p>'
    + '<p>Drag to orbit. Pinch or engaged wheel to zoom. Two fingers or right drag to pan. Double-tap a cloud or choose its machine below to fly in. Reset view shows all. Tab reaches every agent name.</p></section>'
    + '<div class="hv-pop" hidden><div class="hv-backdrop"></div><section class="hv-dialog" role="dialog" aria-modal="true" aria-label="Agent details" tabindex="-1"><div class="hv-details"></div></section></div></div>';
  const q = s => el.querySelector(s), stage = q('.hv-scene'), cv = q('canvas'), paint = cv.getContext('2d');
  const bar = q('.hv-machines'), agents = q('.hv-agent-keys'), output = q('.hv-camera'), focusOutput = q('.hv-focus');
  const pop = q('.hv-pop'), dialog = q('.hv-dialog'), details = q('.hv-details');
  // A viewport layer escapes the graph's scrolling/clipping and stacking contexts.
  doc.body.append(pop);
  let last = null, destroyed = false, visible = true, raf = 0, frameAt = null, lastLayout = 0, stillTimer = 0, tapTimer = 0;
  let velocity = {}, flight = null, projected = [], popId = null, opener = null, unlock = null, domSig = '';
  let lastDrawAt = -Infinity, drawWanted = false;
  let width = 0, height = 0, dpr = 1, pointers = new Map(), gesture = null, lastTap = null, absorbedTap = null;
  const bindings = [bindCardViewport(doc)], marks = new Map(), nameSlots = new Map();
  let effects = [], previousEvent = null;
  const labelsSettling = () => width > 0 && height > 0 && [...nameSlots.values()].some(p =>
    (p.pending !== undefined && p.stable < 3) || (p.visible && p.shown < 3));
  const now = () => ctx.now ? ctx.now() : Date.now();
  const perf = () => win.performance ? win.performance.now() : now();
  const rm = () => !!(ctx.reducedMotion && ctx.reducedMotion());
  const displayed = () => !destroyed && !doc.hidden && (!ctx.active || ctx.active());
  const active = () => visible && displayed();
  const on = (target, name, fn, opts) => { target.addEventListener(name, fn, opts); bindings.push(() => target.removeEventListener(name, fn, opts)); };
  const stop = () => { if (raf) win.cancelAnimationFrame(raf); raf = 0; frameAt = null; };
  const request = () => { if (!raf && active() && !rm()) raf = win.requestAnimationFrame(frame); };
  function measure() {
    if (!active()) return;
    let r = stage.getBoundingClientRect();
    // Recover the scene's top at the start of its reading flow. Scrolling must
    // not grow the orbit surface back over the page's touch-scroll space.
    const fixed = ctx.view === 'ops' || ctx.dockState?.() === 'max';
    const top = Math.max(0, r.top + (el.scrollTop || 0) + (fixed ? 0 : win.scrollY || 0)
      - (win.visualViewport?.offsetTop || 0));
    const clearance = top + 'px';
    if (stage.style.getPropertyValue('--hv-scene-top') !== clearance) {
      stage.style.setProperty('--hv-scene-top', clearance);
      r = stage.getBoundingClientRect();
    }
    width = Math.max(0, r.width); height = Math.max(0, r.height);
    dpr = Math.min(1.5, Math.max(1, ctx.dpr ? ctx.dpr() : win.devicePixelRatio || 1));
    const w = Math.round(width * dpr), h = Math.round(height * dpr);
    if (cv.width !== w) { cv.width = w; lastDrawAt = -Infinity; }
    if (cv.height !== h) { cv.height = h; lastDrawAt = -Infinity; }
    const key = JSON.stringify([width, height, mem.scene?.clusters.map(m => [m.id, m.orbitRadius]), mem.scene?.nodes.map(n => [n.id, n.machine, n.stage])]);
    if (mem.fit && mem.fitKey !== key && mem.scene) {
      mem.cam = fitOverview(mem.scene, mem.cam, { width, height }); mem.fitKey = key;
    }
  }
  function syncEpoch() {
    const storeId = last.storeId ?? null;
    const resetEvidence = (storeId !== null && mem.storeId !== null && storeId !== mem.storeId)
      || (Number.isFinite(last.lastId) && Number.isFinite(mem.lastId) && last.lastId < mem.lastId);
    if (resetEvidence) {
      mem.seen = 0; marks.clear(); effects = []; previousEvent = null;
      mem.evidence = null; mem.resetEvidence = true;
    }
    mem.storeId = storeId; mem.lastId = last.lastId;
  }
  function layout() {
    if (!last || !displayed()) return;
    syncEpoch();
    const focusedCentre = mem.scene?.byMachine[mem.focus]?.centre;
    mem.scene = layoutHolo(last, now(), mem.scene, { resetEvidence: !!mem.resetEvidence, evidence: mem.evidence, selection: ctx.liveGraph?.(), reducedMotion: rm(), orbitTime: mem.orbitTime }); lastLayout = now();
    follow(focusedCentre, mem.scene.byMachine[mem.focus]?.centre);
    mem.evidence = mem.scene; mem.resetEvidence = false;
    if (mem.focus && !mem.scene.byMachine[mem.focus]) mem.focus = null;
    if (mem.node && !mem.scene.byId[mem.node]) mem.node = null;
    const valid = id => {
      const n = mem.scene.byId[id];
      return n && (ctx.liveGraph?.() || n.provenance !== 'inferred') && !mem.scene.byMachine[n.machine].stale;
    };
    effects = effects.filter(e => e.kind !== 'trace' && valid(e.node) && (!e.fromNode || valid(e.fromNode)) && now() - e.at < 2400);
    // Link traces are derived from their single receipt clock. Re-layout never
    // restarts them, including core endpoints and reduced-motion still marks.
    effects.push(...mem.scene.traces);
    for (const [id, at] of marks) if (!valid(id) || now() - at >= 5000) marks.delete(id);
    if (previousEvent && (!valid(previousEvent.node) || now() - previousEvent.at >= 5000)) previousEvent = null;
    for (const comet of mem.scene.comets.slice().sort((a, b) => a.id - b.id)) {
      if (comet.id <= mem.seen) continue;
      mem.seen = comet.id;
      if (rm()) marks.set(comet.node, comet.at);
      else if (now() - comet.at < 2400) {
        const fromNode = comet.fromNode || (mem.order && previousEvent?.node !== comet.node ? previousEvent?.node : null);
        effects.push({ ...comet, fromNode: fromNode || null });
      }
      previousEvent = comet;
    }
    effects = effects.slice(-50);
  }
  function replace(element, html) {
    if (element.innerHTML === html) return;
    const focus = element.contains(doc.activeElement) ? { ...doc.activeElement.dataset } : null;
    element.innerHTML = html;
    if (focus) {
      const key = focus.go !== undefined ? 'go' : focus.node !== undefined ? 'node' : focus.machine !== undefined ? 'machine' : 'action', value = focus[key];
      const restored = [...element.querySelectorAll('[data-' + key + ']')].find(b => b.dataset[key] === value);
      (restored || stage).focus({ preventScroll: true });
    }
  }
  function dom() {
    const scene = mem.scene;
    if (!scene) return;
    const model = ctx.graph ? ctx.graph() : { agents: [] };
    const sig = JSON.stringify([model.agents.map(({ opacity, phase, ...a }) => a), mem.node, scene.clusters.map(({ centre, ...m }) => m), scene.nodes.map(n => [n.id, n.name, n.stage, n.machine, n.status, n.cpu, n.observed, n.provenance]), mem.focus, rm(), orbiting(), mem.axis, mem.order, mem.links, scene.edges]);
    if (sig !== domSig) {
      domSig = sig;
      replace(bar, '<button type="button" data-action="all" aria-pressed="' + (!mem.focus) + '">0 · All machines</button>'
        + scene.clusters.map((m, i) => '<button type="button" data-machine="' + esc(m.id) + '" data-color="' + hex(m.color) + '" aria-pressed="' + (mem.focus === m.id) + '"><b>'
          + esc(i < 9 ? i + 1 + ' · ' : '') + '<bdi>' + esc(m.name) + '</bdi>' + '</b><span>' + esc(staleText(m) || (c => c + (c === 1 ? ' agent' : ' agents'))(scene.nodes.filter(n => n.machine === m.id).length)) + '</span></button>').join(''));
      for (const b of bar.querySelectorAll('[data-color]')) b.style.setProperty('--c', hex(b.dataset.color));
      agents.setAttribute('aria-label', mem.focus ? 'Agents on ' + scene.byMachine[mem.focus].name : 'All agents');
      const nodes = scene.nodes.filter(n => !mem.focus || n.machine === mem.focus);
      replace(agents, nodes.map(n => {
        const m = scene.byMachine[n.machine], inferred = n.provenance === 'inferred';
        return '<button type="button" class="hv-node" data-node="' + esc(n.id) + '" aria-haspopup="dialog">'
          + esc(prefix(n)) + '<bdi>' + esc(n.name) + '</bdi> · <bdi>' + esc(m.name) + '</bdi>'
          + esc(' · ' + n.stage + ' · ' + (n.status === 'off' ? 'not running' : n.status || 'status unavailable')
            + ' · ' + (n.cpu === null ? 'no sample' : n.cpu.toFixed(1) + '% CPU') + ' · ' + (n.observed ? 'observed activity' : 'no observed activity')
            + (m.stale ? ' · ' + staleText(m) : '') + (inferred ? ' · inferred, not in records' : '')) + '</button>';
      }).join(''));
      const activity = model.agents.flatMap(a => {
        const n = nodes.find(n => n.machine === a.machine && n.name === a.name && refOf(n).type === a.ref.type);
        return n ? [{ ...a, id: n.id }] : [];
      });
      const info = q('.hv-info');
      replace(info, activityHTML(activity, mem.node));
      for (const b of info.querySelectorAll('[data-cc]')) b.style.setProperty('--cc', hex(b.dataset.cc));
      q('[data-action="orbit"]').setAttribute('aria-pressed', String(orbiting()));
      q('[data-action="orbit"]').disabled = rm();
      q('[data-action="axis"]').setAttribute('aria-pressed', String(mem.axis));
      q('[data-action="order"]').setAttribute('aria-pressed', String(mem.order));
      replace(q('.hv-links'), scene.edges.length ? '<button type="button" data-links data-action="links" aria-pressed="' + (mem.links !== false) + '">Links</button>' : '');
      q('.hv-caption').textContent = (scene.edges.length
        ? 'Observed delegate links (cyan) and message hand-offs (amber). ' + (rm() ? 'Static highlights.' : 'Hand-offs send comets between their endpoints.') + ' Links cover the retained history window only; a missing start draws no edge.'
        : rm()
        ? 'Observed events receive a static highlight. No links between agents are recorded.'
        : 'Observed events send a comet from the machine core. No links between agents are recorded.')
        + (mem.order ? ' Observed event order, not a message between agents. Ribbons fade after each event.' : '')
        + ' Older state is outside the history window.';
    }
    for (const b of [...agents.querySelectorAll('[data-node]'), ...q('.hv-info').querySelectorAll('[data-go]')]) {
      const n = scene.byId[b.dataset.node || b.dataset.go];
      if (n?.opacity !== undefined) b.style.opacity = String(rm() ? 1 : n.opacity);
    }
    const degrees = v => Math.round(v * 180 / Math.PI);
    output.textContent = 'CAM θ ' + String((degrees(mem.cam.azimuth) + 360) % 360).padStart(3, '0') + '° · φ '
      + (mem.cam.elevation >= 0 ? '+' : '−') + Math.abs(degrees(mem.cam.elevation)) + '° · R ' + Math.round(mem.cam.radius);
    replace(focusOutput, mem.focus ? 'FOCUS · <bdi>' + esc(scene.byMachine[mem.focus].name) + '</bdi>' : 'ALL MACHINES');
  }
  const viewport = () => ({ width, height });
  function line(a, b, color, alpha = 1, weight = 1) {
    if (!a || !b) return;
    paint.strokeStyle = hex(color); paint.lineWidth = weight; paint.globalAlpha = alpha;
    paint.beginPath(); paint.moveTo(a.x, a.y); paint.lineTo(b.x, b.y); paint.stroke();
  }
  function circle(p, radius, color, fill, alpha = 1) {
    if (!p || radius <= 0) return;
    paint.globalAlpha = alpha; paint.strokeStyle = paint.fillStyle = hex(color);
    paint.beginPath(); paint.arc(p.x, p.y, radius, 0, TAU); if (fill) paint.fill(); else paint.stroke();
  }
  function follow(before, after) {
    if (!before || !after) return;
    const shift = after.map((v, i) => v - before[i]);
    mem.cam = orbit(mem.cam, { pan: shift });
    if (flight) for (const key of ['from', 'to']) flight[key] = orbit(flight[key], { pan: shift });
  }
  function draw(at = lastDrawAt) {
    if (!active() || !mem.scene || !paint || !width || !height) return;
    if (!rm() && Number.isFinite(lastDrawAt) && at - lastDrawAt < 15) { drawWanted = true; request(); return; }
    // Retain fractional frame budget at intermediate refresh rates. After a
    // pause, advance whole budgets rather than attempting to replay old frames.
    const step = 1000 / 60;
    if (!rm()) lastDrawAt = Number.isFinite(at) && Number.isFinite(lastDrawAt)
      ? lastDrawAt + Math.max(1, Math.floor((at - lastDrawAt + step - 15) / step)) * step
      : Number.isFinite(at) ? at : 0;
    drawWanted = false;
    const scene = mem.scene, t = now(), view = viewport(), reserved = [
      { x: 0, y: 0, width: Math.min(width, 330), height: 74 },
      { x: 0, y: height - 66, width: 158, height: 66 },
    ];
    // Advance geometry before projecting labels, picks, edges and traces. A
    // focused camera follows the cloud by translation, preserving manual offset.
    const before = scene.byMachine[mem.focus]?.centre;
    positionHolo(scene, mem.orbitTime);
    const after = scene.byMachine[mem.focus]?.centre;
    follow(before, after);
    paint.setTransform(dpr, 0, 0, dpr, 0, 0); paint.clearRect(0, 0, width, height);
    // Faint shared holographic floor; never rings or decks around a cluster.
    for (let i = -8; i <= 8; i++) {
      line(project([i * 90, -160, -720], mem.cam, view), project([i * 90, -160, 720], mem.cam, view), '#00e5ff', 0.09);
      line(project([-720, -160, i * 90], mem.cam, view), project([720, -160, i * 90], mem.cam, view), '#00e5ff', 0.09);
    }
    const core = project(scene.core.position, mem.cam, view);
    // Anchor names share the core's style and reserve their actual canvas text
    // bounds before agent labels are placed. No DOM attributes are animated.
    const anchorName = (p, radius, name, color, alpha = 1) => {
      const y = p.y + radius + 18;
      paint.font = '13px system-ui'; paint.textAlign = 'center'; paint.fillStyle = color; paint.globalAlpha = alpha;
      paint.fillText(name, p.x, y);
      const width = paint.measureText(name).width + 8;
      reserved.push({ x: p.x - width / 2, y: y - 14, width, height: 20 });
      paint.textAlign = 'left';
    };
    if (mem.axis) {
      const top = project([0, 230, 0], mem.cam, view), bottom = project([0, -160, 0], mem.cam, view);
      if (top && bottom) {
        const beam = paint.createLinearGradient(top.x, top.y, bottom.x, bottom.y);
        beam.addColorStop(0, '#ffd27a00'); beam.addColorStop(.5, '#ffd27a59'); beam.addColorStop(1, '#ffd27a00');
        paint.strokeStyle = beam; paint.globalAlpha = 1; paint.lineWidth = 1.4;
        paint.beginPath(); paint.moveTo(top.x, top.y); paint.lineTo(bottom.x, bottom.y); paint.stroke();
      }
    }
    if (core) {
      const radius = 9 * core.scale, glow = radius * 3.2;
      const light = paint.createRadialGradient(core.x, core.y, radius * .3, core.x, core.y, glow);
      light.addColorStop(0, '#ffd27a80'); light.addColorStop(1, '#ffd27a00');
      paint.fillStyle = light; paint.globalAlpha = 1; paint.fillRect(core.x - glow, core.y - glow, glow * 2, glow * 2);
      circle(core, radius, scene.core.color, true);
      anchorName(core, radius, scene.core.name, '#ffe5b5');
    }

    if (mem.links !== false) for (const edge of scene.edges) {
      const from = scene.byId[edge.from], to = scene.byId[edge.to];
      const stale = scene.byMachine[from.machine].stale || scene.byMachine[to.machine].stale;
      line(project(from.position, mem.cam, view), project(to.position, mem.cam, view),
        edge.type === 'delegate' ? '#00e5ff' : '#ffb454', stale ? .2 : .65, edge.type === 'delegate' ? 2.2 : 1.2);
    }
    projected = projectNodes(scene, mem.cam, view);
    // Keep the agent-only projection for every existing gesture and picker.
    // Only the painter merges planets into the same back-to-front disc order.
    const planets = scene.clusters.flatMap(m => {
      const p = project(m.centre, mem.cam, view);
      return p ? [{ ...p, planet: m, radius: m.planetRadius * p.scale }] : [];
    });
    for (const p of [...projected, ...planets].sort((a, b) => b.depth - a.depth)) {
      if (p.planet) {
        const m = p.planet, col = m.stale ? '#7a83a8' : hex(m.color), glow = p.radius * 3.2;
        const light = paint.createRadialGradient(p.x, p.y, p.radius * .3, p.x, p.y, glow);
        const rgb = col.length === 4 ? '#' + [...col.slice(1)].map(c => c + c).join('') : col;
        light.addColorStop(0, rgb + '80'); light.addColorStop(1, rgb + '00');
        paint.fillStyle = light; paint.globalAlpha = m.stale ? .4 : 1;
        paint.fillRect(p.x - glow, p.y - glow, glow * 2, glow * 2);
        circle(p, p.radius, col, true, m.stale ? .4 : 1);
        anchorName(p, p.radius, m.name, hex(m.color), m.stale ? .4 : 1);
        continue;
      }
      const n = p.node, m = scene.byMachine[n.machine], inferred = n.provenance === 'inferred';
      const col = m.stale ? (inferred ? '#aa795d' : '#7a83a8') : inferred || n.status === 'wait' ? '#ff9a5c'
        : n.status === 'off' ? '#5d678f' : n.status === 'review' ? '#ffd21f' : hex(m.color);
      const fog = Math.max(0.25, Math.min(1, mem.cam.radius / p.depth));
      const breathe = n.status === 'busy' && !m.stale && !rm() ? .5 + .5 * Math.sin(t / 950 + n.slot) : .5;
      paint.lineWidth = 1; paint.shadowColor = col;
      paint.shadowBlur = 0;
      if (!m.stale && (n.active !== undefined || (!inferred && n.status !== 'off'))) {
        // Soft light can overlap; the CPU-encoded solid footprint never breathes.
        const halo = n.active !== undefined ? haloFor(n, t, rm()) : null;
        const lightRadius = Math.max(2.5, n.size * p.scale);
        const glow = halo ? p.radius * halo.radius : lightRadius * (n.status === 'busy' ? 5.4 + 1.6 * breathe : n.status === 'idle' ? 3.6 : 4.6);
        const gradient = paint.createRadialGradient(p.x, p.y, 0, p.x, p.y, glow);
        const rgb = col.length === 4 ? '#' + [...col.slice(1)].map(c => c + c).join('') : col;
        gradient.addColorStop(0, rgb + 'c0'); gradient.addColorStop(.2, rgb + '60'); gradient.addColorStop(1, rgb + '00');
        paint.fillStyle = gradient; paint.globalAlpha = (rm() ? 1 : n.opacity ?? 1) * fog * (halo ? halo.alpha : n.status === 'busy' ? .55 + .35 * breathe : n.status === 'idle' ? .26 : .65);
        paint.fillRect(p.x - glow, p.y - glow, glow * 2, glow * 2);
      }
      paint.setLineDash(inferred ? [3, 3] : []);
      circle(p, p.radius, col, !inferred && n.status !== 'off', (rm() ? 1 : n.opacity ?? 1) * fog * (m.stale || n.status === 'idle' ? 0.55 : 1));
      paint.setLineDash([]); paint.shadowBlur = 0;
      if (marks.has(n.id) || mem.node === n.id) {
        paint.lineWidth = 1.5; circle(p, p.radius + 5, '#e8ecff', false, rm() ? 1 : n.opacity ?? 1);
      }
    }
    paint.font = '13px system-ui'; paint.textAlign = 'left';
    const focused = scene.byMachine[mem.focus];
    if (focused) {
      const matrix = cameraMatrix(mem.cam);
      const captions = [[88, 'PLAN'], [44, 'BUILD'], [0, 'REVIEW'], [-44, 'MERGE'], [-88, 'PERSON']].flatMap(([y, text]) => {
        const p = project([focused.centre[0] + matrix[0] * 142, y, focused.centre[2] + matrix[2] * 142], mem.cam, view);
        return p ? [{ ...p, text }] : [];
      }).sort((a, b) => a.y - b.y);
      let bottom = 76;
      for (let i = 0; i < captions.length; i++) {
        const p = captions[i];
        const r = { x: Math.max(4, Math.min(width - 72, p.x)), y: Math.max(bottom, Math.min(height - (captions.length - i) * 24 - 6, p.y - 11)), width: 68, height: 20 };
        paint.globalAlpha = 1; paint.strokeStyle = '#05070f'; paint.lineWidth = 3; paint.lineJoin = 'round';
        paint.strokeText(p.text, r.x + 4, r.y + 14);
        paint.fillStyle = '#c9d0f0'; paint.fillText(p.text, r.x + 4, r.y + 14);
        reserved.push(r); bottom = r.y + 24;
      }
    }
    paint.font = '13px system-ui'; paint.textAlign = 'left';
    const labels = placeLabels(projected, view, mem, text => paint.measureText(text).width, reserved, rm() ? null : nameSlots);
    for (const label of labels) {
      paint.globalAlpha = rm() ? 1 : scene.byId[label.id]?.opacity ?? 1; paint.strokeStyle = '#05070f'; paint.lineWidth = 3; paint.lineJoin = 'round';
      paint.strokeText(label.text, label.x + 7, label.y + 15, label.width - 14);
      paint.fillStyle = '#e8ecff'; paint.fillText(label.text, label.x + 7, label.y + 15, label.width - 14);
    }
    for (const e of effects) {
      if (e.kind === 'trace') {
        const a = scene.byId[e.fromNode]?.position ?? scene.byMachine[e.fromMachine]?.centre;
        const b = scene.byId[e.node]?.position ?? scene.byMachine[e.machine]?.centre;
        if (!a || !b || (e.type !== 'handoff' && mem.links === false)) continue;
        const k = rm() ? 1 : Math.max(0, Math.min(1, (t - e.at) / 1250));
        const fade = rm() ? .8 : Math.max(0, 1 - k);
        const point = p => project(a.map((v, i) => v + (b[i] - v) * p + (i === 1 ? 80 * p * (1 - p) : 0)), mem.cam, view);
        for (let i = 1; i <= 12; i++) {
          const start = Math.max(0, k - .25), p = start + (k - start) * i / 12;
          line(point(start + (k - start) * (i - 1) / 12), point(p), '#ffb454', fade * i / 12, 1.7);
        }
        circle(point(k), 2.5, '#ffb454', true, fade);
        continue;
      }
      if (e.type === 'message' && mem.links === false) continue;
      const n = scene.byId[e.node], m = scene.byMachine[n.machine];
      const a = e.fromNode ? scene.byId[e.fromNode].position : m.centre, b = n.position;
      const age = t - e.at, progress = Math.min(1, Math.max(0, age / 800));
      const point = k => project(a.map((v, i) => v + (b[i] - v) * k + (i === 1 ? 80 * k * (1 - k) : 0)), mem.cam, view);
      const fade = Math.max(0, 1 - age / 2400);
      for (let i = 1; i <= 14; i++) {
        const k = progress * i / 14, prev = progress * (i - 1) / 14;
        line(point(prev), point(k), hex(m.color), fade * i / 14, 1.5);
      }
      if (age < 800) { paint.shadowColor = hex(m.color); paint.shadowBlur = 12; circle(point(progress), 2.5, '#e8ecff', true, fade); paint.shadowBlur = 0; }
    }
    paint.globalAlpha = 1; dom();
  }
  function animating() {
    if (!width || !height) return false;
    return drawWanted || labelsSettling() || !!flight || Math.abs(velocity.azimuth || 0) + Math.abs(velocity.elevation || 0) > 1e-7 || effects.length
      || (orbiting() && mem.scene?.clusters.length)
      || mem.scene?.nodes.some(n => (n.active ?? (n.status === 'busy')) && !mem.scene.byMachine[n.machine].stale);
  }
  function frame(at) {
    raf = 0;
    if (!active() || rm()) { if (ctx.active && !ctx.active()) closeCard(false); stop(); return; }
    const dt = frameAt === null ? 1000 / 60 : at - frameAt;
    if (at - lastDrawAt < 15) { request(); return; }
    frameAt = at;
    if (orbiting()) mem.orbitTime += dt;
    if (flight) {
      const k = Math.min(1, (perf() - flight.at) / 900);
      mem.cam = flyTo(flight.from, flight.to, k); if (k >= 1) flight = null;
    } else if (!pointers.size) {
      const glide = inertia(mem.cam, velocity, Math.min(dt, 64)); mem.cam = glide.camera; velocity = glide.velocity;
    }
    if (now() - lastLayout >= 400 || effects.length) layout();
    draw(at); if (animating()) request();
  }
  function refresh() {
    if (!displayed()) { stop(); return; }
    if (!active()) { dom(); stop(); return; }
    dom(); draw(); if (!rm() && animating()) request(); else stop();
  }
  function interact() { mem.fit = false; flight = null; velocity = {}; }
  const orbiting = () => mem.orbit && !rm();
  function move(target, overview = false) {
    interact();
    if (rm()) mem.cam = camera(target);
    else flight = { from: mem.cam, to: camera(target), at: perf(), overview };
    refresh();
  }
  function fly(id) {
    cancelTap();
    const m = mem.scene?.byMachine[id]; if (!m) return;
    mem.focus = id; mem.node = mem.scene.nodes.find(n => n.machine === id)?.id || null;
    move({ ...mem.cam, pan: m.centre, elevation: 0.44, radius: 430 });
  }
  function overview(reset = false) {
    cancelTap();
    mem.focus = null; mem.node = null;
    move(fitOverview(mem.scene, { ...camera(), azimuth: reset ? camera().azimuth : mem.cam.azimuth }, viewport()), true);
    mem.fit = true; mem.fitKey = null;
  }
  function action(name) {
    cancelTap();
    if (name === 'reset' || name === 'all') { overview(name === 'reset'); return; }
    if (name === 'orbit') {
      if (!rm()) mem.orbit = !mem.orbit;
      refresh(); return;
    }
    if (name === 'axis') { mem.axis = !mem.axis; refresh(); return; }
    if (name === 'links' && mem.scene?.edges.length) { mem.links = mem.links === false; refresh(); return; }
    if (name === 'order') { mem.order = !mem.order; effects = []; previousEvent = null; refresh(); return; }
    const delta = { left: { azimuth: 0.26 }, right: { azimuth: -0.26 }, up: { elevation: 0.16 }, down: { elevation: -0.16 },
      in: { radius: -mem.cam.radius * 0.2 }, out: { radius: mem.cam.radius * 0.25 } }[name];
    if (delta) { interact(); mem.cam = orbit(mem.cam, delta); refresh(); }
  }
  function closeCard(returnFocus = true) {
    if (!popId) return;
    const id = popId; popId = null; pop.hidden = true; details.innerHTML = '';
    if (unlock) { unlock(); unlock = null; }
    if (returnFocus) {
      const row = [...agents.querySelectorAll('[data-node]')].find(b => b.dataset.node === id);
      const chip = opener?.dataset.go !== undefined
        ? [...q('.hv-info').querySelectorAll('[data-go]')].find(b => b.dataset.go === id) : null;
      (opener && el.contains(opener) ? opener : chip || row || stage).focus({ preventScroll: true });
    }
    opener = null;
  }
  function cardHTML() {
    const node = mem.scene?.byId[popId];
    if (!node) { closeCard(); return; }
    const selection = ctx.liveGraph?.();
    const source = selection ? { ...last, machines: selection.machines, hookAgents: {} } : last;
    // Isolate the untrusted header name locally; shared inspector changes belong
    // to lane P. The renderer already escapes every header field.
    const html = inspectorHTML(source, refOf(node), ctx)?.replace(/(<h2>)([\s\S]*?)(<\/h2>)/, '$1<bdi>$2</bdi>$3');
    if (!html) { closeCard(); return; }
    if (details.innerHTML !== html) {
      const closeFocused = details.contains(doc.activeElement), top = dialog.scrollTop;
      details.innerHTML = html;
      for (const b of details.querySelectorAll('[data-c]')) b.style.setProperty('--c', hex(b.dataset.c));
      for (const b of details.querySelectorAll('[data-bg]')) b.style.backgroundColor = hex(b.dataset.bg);
      dialog.scrollTop = top;
      if (closeFocused) details.querySelector('[data-close]')?.focus({ preventScroll: true });
    }
  }
  function openCard(id, keyboard = false, origin = stage) {
    cancelTap();
    const node = mem.scene?.byId[id]; if (!node) return;
    mem.node = id;
    const ref = refOf(node), comet = mem.scene.comets.filter(e => e.node === id).at(-1);
    if (comet) ref.eventId = comet.id;
    if (keyboard) ref.kbd = true;
    if (ctx.view === 'ops' && win.innerWidth > 1180) {
      if (ctx.openInspector) ctx.openInspector(ref); else if (ctx.select) ctx.select(ref);
      refresh(); return;
    }
    closeCard(false); popId = id; opener = origin;
    unlock = lockCardScroll(doc); pop.hidden = false; cardHTML(); dialog.scrollTop = 0; dialog.scrollLeft = 0;
    details.querySelector('[data-close]')?.focus({ preventScroll: true }); refresh();
  }
  const taps = bindTapGuard(el, '[data-go],[data-node]');
  bindings.push(() => taps.destroy());
  on(el, 'click', e => {
    const b = e.target.closest('button');
    if (b && el.contains(b)) {
      if (b.hasAttribute ? b.hasAttribute('data-close') : b.getAttribute('data-close') !== null) { closeCard(); return; }
      if (b.dataset.machine !== undefined) fly(b.dataset.machine);
      else if (b.dataset.go !== undefined) { if (taps.accept(e, b)) openCard(b.dataset.go, e.detail === 0, b); }
      else if (b.dataset.node !== undefined) { if (taps.accept(e, b)) openCard(b.dataset.node, e.detail === 0, b); }
      else if (b.dataset.action) action(b.dataset.action);
    }
  });
  on(pop, 'click', e => { if (e.target.closest('[data-close]')) closeCard(); });
  // Window capture gives this upper card priority over the shared inspector
  // beneath it, regardless of their mount order, and blocks page controls.
  bindings.push(bindOutsideCard(dialog, () => !!popId, closeCard, win));
  on(agents, 'focusin', e => { if (e.target.dataset.node) { mem.node = e.target.dataset.node; refresh(); } });
  on(stage, 'keydown', e => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.repeat || e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    const actions = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', '+': 'in', '=': 'in', '-': 'out', '−': 'out' };
    if (Object.hasOwn(actions, e.key)) action(actions[e.key]);
    else if (e.key === '0') overview();
    else if (/^[1-9]$/.test(e.key)) { const m = mem.scene?.clusters[Number(e.key) - 1]; if (m) fly(m.id); else return; }
    else if (e.key === 'Enter' || e.key === ' ') { const n = mem.scene?.byId[mem.node] || mem.scene?.nodes.find(n => !mem.focus || n.machine === mem.focus); if (n) openCard(n.id, true, e.target.closest('[data-node]') || stage); }
    else return;
    e.preventDefault();
  });
  // Window capture precedes document capture regardless of mount order, so an
  // open Holo card consumes Escape before the pipeline can clear its role.
  on(win, 'keydown', e => {
    if (e.key === 'Escape') cancelTap();
    if (!popId) return;
    if (e.key === 'Escape') { e.preventDefault(); closeCard(); }
    else if (e.key === 'Tab') {
      const buttons = [...dialog.querySelectorAll('button')], first = buttons[0], end = buttons.at(-1);
      const outside = doc.activeElement === dialog || !dialog.contains(doc.activeElement);
      if (first && (outside || (e.shiftKey ? doc.activeElement === first : doc.activeElement === end))) {
        e.preventDefault(); (e.shiftKey ? end : first).focus({ preventScroll: true });
      }
    }
    e.stopImmediatePropagation();
  }, true);
  const point = e => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  function pan(dx, dy) {
    const matrix = cameraMatrix(mem.cam), factor = mem.cam.radius / Math.max(1, height);
    mem.cam = orbit(mem.cam, { pan: [0, 1, 2].map(i => (-matrix[i] * dx + matrix[i + 3] * dy) * factor) });
  }
  const plotTaps = bindTapGuard(cv, e => e.target === cv
    ? pickNode(projected, point(e), e.pointerType === 'mouse' ? 14 : 22)?.id || cv : null);
  bindings.push(() => plotTaps.destroy());
  on(doc, 'scroll', e => { if (e.target === doc || e.target === win || e.target?.contains?.(cv)) cancelTap(); }, true);
  on(cv, 'pointerdown', e => {
    const p = point(e);
    const primary = e.isPrimary !== false && (e.button === undefined || e.button === 0);
    if (!primary || (lastTap && (perf() - lastTap.at >= 330 || Math.hypot(p.x - lastTap.x, p.y - lastTap.y) >= 34))) cancelTap();
    // The second press owns the decision until release, even across the timer's
    // original deadline. Movement/cancel still discards both pending clicks.
    const double = primary && !!lastTap;
    if (double) { win.clearTimeout(tapTimer); tapTimer = 0; }
    // A third stationary press belongs to the completed double press. A drag
    // still takes control, but a tap must not abort its flight or open a card.
    const absorb = primary && !!absorbedTap && perf() - absorbedTap.at < 330
      && Math.hypot(p.x - absorbedTap.x, p.y - absorbedTap.y) < 34;
    if (!absorb) { absorbedTap = null; interact(); }
    stage.focus({ preventScroll: true });
    cv.setPointerCapture(e.pointerId); pointers.set(e.pointerId, point(e));
    if (pointers.size === 1) gesture = { primary: primary && !absorb, double, absorb, pan: e.button === 2, origin: p, moved: 0, multi: false, at: perf(), start: perf(), last: perf() };
    else {
      const [a, b] = [...pointers.values()];
      cancelTap(); gesture.multi = true; gesture.pinch = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    }
  });
  on(cv, 'pointermove', e => {
    const old = pointers.get(e.pointerId); if (!old || !gesture) return;
    const p = point(e), dx = p.x - old.x, dy = p.y - old.y;
    pointers.set(e.pointerId, p); gesture.moved = Math.max(gesture.moved, Math.hypot(p.x - gesture.origin.x, p.y - gesture.origin.y));
    if (e.buttons !== undefined && e.buttons !== 1 && !gesture.pan) cancelTap();
    if (gesture.absorb && gesture.moved < 10) return;
    if (gesture.moved >= 10) { if (gesture.absorb) { gesture.absorb = false; interact(); } cancelTap(); }
    const dt = Math.max(8, perf() - gesture.last); gesture.last = perf();
    if (pointers.size > 1) {
      const [a, b] = [...pointers.values()], distance = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      mem.cam = camera({ ...mem.cam, radius: mem.cam.radius * gesture.pinch / distance }); gesture.pinch = distance;
      pan(dx / 2, dy / 2); velocity = {};
    } else if (gesture.pan || gesture.multi) { pan(dx, dy); velocity = {}; }
    else {
      const azimuth = -dx * 0.0065, elevation = dy * 0.0065;
      mem.cam = orbit(mem.cam, { azimuth, elevation });
      velocity = rm() ? {} : { azimuth: azimuth / dt, elevation: elevation / dt };
    }
    refresh();
  });
  function cancelTap() {
    win.clearTimeout(tapTimer); tapTimer = 0; lastTap = null; absorbedTap = null;
    if (gesture) gesture.primary = false;
  }
  function endPointer(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (cv.hasPointerCapture?.(e.pointerId)) cv.releasePointerCapture(e.pointerId);
    if (e.type !== 'pointerup') { velocity = {}; cancelTap(); }
    if (!pointers.size && gesture) {
      if (e.type === 'pointerup' && gesture.primary && !gesture.multi && gesture.moved < 10 && !gesture.pan && plotTaps.accept(e)) {
        velocity = {}; const p = point(e), at = perf();
        if (gesture.double && lastTap && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 34) {
          cancelTap();
          const clouds = (mem.scene?.clusters || []).flatMap(m => {
            const sc = project(m.centre, mem.cam, viewport()); return sc ? [{ ...sc, id: m.id, radius: m.radius * sc.scale }] : [];
          });
          const hit = clouds.filter(c => Math.hypot(c.x - p.x, c.y - p.y) <= Math.max(22, c.radius)).sort((a, b) => a.depth - b.depth)[0];
          if (hit) { fly(hit.id); absorbedTap = { ...p, at }; } lastTap = null;
        } else {
          cancelTap();
          const node = pickNode(projected, p, e.pointerType === 'mouse' ? 14 : 22);
          // Both pointer types wait: an immediate mouse card would cover the
          // canvas and intercept the second click of a double-click.
          lastTap = { ...p, at };
          tapTimer = win.setTimeout(() => {
            tapTimer = 0; lastTap = null;
            if (!destroyed && active() && node) openCard(node.id);
          }, 330);
        }
      } else if (gesture.pan || gesture.multi || perf() - gesture.last > 90) velocity = {};
      gesture = null;
    }
    refresh();
  }
  on(cv, 'pointerup', endPointer); on(cv, 'pointercancel', endPointer); on(cv, 'lostpointercapture', endPointer);
  on(cv, 'contextmenu', e => { e.preventDefault(); cancelTap(); });
  on(doc, 'pointerdown', e => { if (e.target !== cv) cancelTap(); }, true);
  on(stage, 'wheel', e => {
    if (!e.ctrlKey && !stage.contains(doc.activeElement)) return;
    e.preventDefault(); cancelTap(); interact();
    const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1;
    mem.cam = camera({ ...mem.cam, radius: mem.cam.radius * Math.exp(e.deltaY * factor * (e.ctrlKey ? 0.01 : 0.0013)) }); refresh();
  }, { passive: false });
  function render(state) {
    if (destroyed) return;
    last = state;
    if (!displayed()) {
      if (last) {
        syncEpoch();
        mem.evidence = ctx.liveGraph?.() ?? foldHoloEvidence(last, now(), mem.evidence);
      }
      cancelTap();
      if (ctx.active && !ctx.active()) closeCard(false);
      stop(); win.clearTimeout(stillTimer); stillTimer = 0; return;
    }
    layout(); dom();
    if (popId) cardHTML();
    // Intersection observes only the stage. The roster and card below it can
    // still be on screen, so keep their DOM current without canvas work.
    if (!active()) { cancelTap(); stop(); win.clearTimeout(stillTimer); stillTimer = 0; return; }
    measure();
    if (rm()) { flight = null; velocity = {}; effects = effects.filter(e => e.kind === 'trace'); stop(); }
    refresh();
    scheduleMarks();
  }
  function scheduleMarks() {
    win.clearTimeout(stillTimer); stillTimer = 0;
    if (active() && rm() && (marks.size || effects.some(e => e.kind === 'trace'))) {
      const end = Math.min(...[...marks.values()].map(at => at + 5000),
        ...effects.filter(e => e.kind === 'trace').map(e => e.at + 1300));
      stillTimer = win.setTimeout(() => {
        stillTimer = 0; if (active()) { layout(); refresh(); scheduleMarks(); }
      }, Math.max(1, end - now()));
    }
  }
  on(doc, 'visibilitychange', () => {
    if (!displayed()) { stop(); cancelTap(); win.clearTimeout(stillTimer); stillTimer = 0; }
    else if (last) render(last);
  });
  const ro = win.ResizeObserver ? new win.ResizeObserver(() => { measure(); refresh(); }) : null;
  const io = win.IntersectionObserver ? new win.IntersectionObserver(entries => {
    visible = entries.at(-1)?.isIntersecting ?? visible;
    if (!active()) { stop(); cancelTap(); win.clearTimeout(stillTimer); stillTimer = 0; }
    else if (last) render(last);
  }) : null;
  ro?.observe(stage); io?.observe(stage);
  return {
    render,
    resize() { if (destroyed) return; measure(); refresh(); },
    destroy() {
      closeCard(); destroyed = true; stop(); win.clearTimeout(stillTimer); cancelTap();
      for (const id of pointers.keys()) if (cv.hasPointerCapture?.(id)) cv.releasePointerCapture(id);
      pointers.clear(); ro?.disconnect(); io?.disconnect(); bindings.forEach(remove => remove()); pop.remove(); el.classList.remove('hv-host'); el.innerHTML = '';
    },
  };
}
