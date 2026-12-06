// Holo Space: free-floating machine clouds. No inter-agent links exist in P1.
import { esc, hex } from './fmt.js';
import { layoutHolo } from './holo-layout.js';
import { camera, cameraMatrix, orbit, inertia, flyTo, project, hitTest } from './holo-math.js';
import { inspectorHTML, lockCardScroll } from './inspector.js';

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

// Perspective can foreshorten gaps even when world-space footprints do not touch.
// Use a common additional screen scale per band, preserving CPU ratios. Never add
// a minimum pixel radius that would make a crowded near-core band overlap again.
export function projectNodes(scene, cam, viewport) {
  const out = scene.nodes.flatMap(node => {
    const p = project(node.position, cam, viewport);
    return p ? [{ ...p, id: node.id, node, radius: node.radius * p.scale }] : [];
  });
  const groups = new Map();
  for (const p of out) {
    const key = JSON.stringify([p.node.machine, p.node.stage]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  for (const group of groups.values()) {
    let fit = 1;
    for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
      const a = group[i], b = group[j], radii = a.radius + b.radius;
      if (radii > 0) fit = Math.min(fit, 0.9 * Math.hypot(a.x - b.x, a.y - b.y) / radii);
    }
    for (const p of group) p.radius *= fit;
  }
  return out.sort((a, b) => b.depth - a.depth);
}

export function mount(el, ctx) {
  const doc = el.ownerDocument, win = doc.defaultView;
  el.classList.add('hv-host');
  let mem = memories.get(doc);
  if (!mem) {
    mem = { scene: null, cam: camera(), focus: null, node: null, seen: 0, lastId: null, storeId: null, auto: true, order: false };
    memories.set(doc, mem);
  }
  el.innerHTML = '<div class="hv"><div class="hv-scene" tabindex="0" role="group" aria-label="Holo Space camera. Arrows orbit; plus and minus zoom; zero shows all; one to nine fly to machines; Enter opens an agent.">'
    + '<canvas aria-hidden="true"></canvas><i class="hv-br hv-tl" aria-hidden="true"></i><i class="hv-br hv-tr" aria-hidden="true"></i><i class="hv-br hv-bl" aria-hidden="true"></i><i class="hv-br hv-brt" aria-hidden="true"></i>'
    + '<output class="hv-camera" aria-live="off" aria-label="Camera position"></output><span class="hv-focus"></span></div>'
    + '<div class="hv-controls" role="group" aria-label="Camera controls">'
    + controls.map(([action, label, glyph]) => '<button type="button" data-action="' + action + '" aria-label="' + label + '">' + glyph + '</button>').join('')
    + '<button type="button" data-action="auto" aria-pressed="false">Auto rotate</button>'
    + '<button type="button" data-action="order" aria-pressed="false">Event order</button></div>'
    + '<p class="hv-caption"></p><div class="hv-machines" role="group" aria-label="Fly to a machine"></div>'
    + '<section class="hv-agents" aria-label="All agents"></section>'
    + '<section class="hv-key"><h3>Reading Holo Space</h3><p>↕ Stage from role or kind: plan, build, review, merge, person approval; role, not a live stage. ↔ Distance: time since last observed activity, capped at ten minutes. The outer shell means no observed activity. Size: CPU, or a floor with no sample; crowded bands scale together. Glow: status.</p>'
    + '<p>Busy is bright; waiting is orange; idle is dim; not running is a wireframe point. ≈ Dashed orange means inferred. Stale clouds are cold and still.</p>'
    + '<p>Drag to orbit. Pinch or engaged wheel to zoom. Two fingers or right drag to pan. Double-tap a cloud or choose its machine below to fly in. Reset view shows all. Tab reaches every agent name.</p></section>'
    + '<div class="hv-pop" hidden><div class="hv-backdrop"></div><section class="hv-dialog" role="dialog" aria-modal="true" aria-label="Agent details" tabindex="-1"><div class="hv-details"></div></section></div></div>';
  const q = s => el.querySelector(s), stage = q('.hv-scene'), cv = q('canvas'), paint = cv.getContext('2d');
  const bar = q('.hv-machines'), agents = q('.hv-agents'), output = q('.hv-camera'), focusOutput = q('.hv-focus');
  const pop = q('.hv-pop'), dialog = q('.hv-dialog'), details = q('.hv-details');
  let last = null, destroyed = false, visible = true, raf = 0, frameAt = null, lastLayout = 0, stillTimer = 0;
  let velocity = {}, flight = null, projected = [], popId = null, opener = null, unlock = null, domSig = '';
  let lastDrawAt = -Infinity, drawWanted = false;
  let width = 0, height = 0, dpr = 1, touched = false, pointers = new Map(), gesture = null, lastTap = null;
  const bindings = [], marks = new Map();
  let effects = [], previousEvent = null;
  const now = () => ctx.now ? ctx.now() : Date.now();
  const perf = () => win.performance ? win.performance.now() : now();
  const rm = () => !!(ctx.reducedMotion && ctx.reducedMotion());
  const active = () => !destroyed && visible && !doc.hidden && (!ctx.active || ctx.active());
  const on = (target, name, fn, opts) => { target.addEventListener(name, fn, opts); bindings.push(() => target.removeEventListener(name, fn, opts)); };
  const stop = () => { if (raf) win.cancelAnimationFrame(raf); raf = 0; frameAt = null; };
  const request = () => { if (!raf && active() && !rm()) raf = win.requestAnimationFrame(frame); };
  function measure() {
    const r = stage.getBoundingClientRect();
    width = Math.max(0, r.width); height = Math.max(0, r.height);
    dpr = Math.min(1.5, Math.max(1, ctx.dpr ? ctx.dpr() : win.devicePixelRatio || 1));
    cv.width = Math.round(width * dpr); cv.height = Math.round(height * dpr);
  }
  function layout() {
    if (!last) return;
    const storeId = last.storeId ?? null;
    if ((storeId !== null && mem.storeId !== null && storeId !== mem.storeId)
      || (Number.isFinite(last.lastId) && Number.isFinite(mem.lastId) && last.lastId < mem.lastId)) {
      mem.scene = null; mem.seen = 0; marks.clear(); effects = []; previousEvent = null;
    }
    mem.storeId = storeId; mem.lastId = last.lastId;
    mem.scene = layoutHolo(last, now(), mem.scene); lastLayout = now();
    if (mem.focus && !mem.scene.byMachine[mem.focus]) mem.focus = null;
    if (mem.node && !mem.scene.byId[mem.node]) mem.node = null;
    const valid = id => {
      const n = mem.scene.byId[id];
      return n && n.provenance !== 'inferred' && !mem.scene.byMachine[n.machine].stale;
    };
    effects = effects.filter(e => valid(e.node) && (!e.fromNode || valid(e.fromNode)) && now() - e.at < 2400);
    for (const [id, at] of marks) if (!valid(id) || now() - at >= 5000) marks.delete(id);
    if (previousEvent && (!valid(previousEvent.node) || now() - previousEvent.at >= 5000)) previousEvent = null;
    for (const comet of mem.scene.comets.slice().sort((a, b) => a.id - b.id)) {
      if (comet.id <= mem.seen) continue;
      mem.seen = comet.id;
      if (rm()) marks.set(comet.node, comet.at);
      else if (now() - comet.at < 2400) {
        effects.push({ ...comet, fromNode: mem.order ? previousEvent?.node : null, order: mem.order });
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
      const key = focus.node !== undefined ? 'node' : 'machine', value = focus[key];
      const restored = [...element.querySelectorAll('[data-' + key + ']')].find(b => b.dataset[key] === value);
      (restored || stage).focus({ preventScroll: true });
    }
  }
  function dom() {
    const scene = mem.scene;
    if (!scene) return;
    const sig = JSON.stringify([scene.clusters, scene.nodes.map(n => [n.id, n.name, n.status, n.cpu, n.observed, n.provenance]), mem.focus, rm(), mem.auto, mem.order]);
    if (sig !== domSig) {
      domSig = sig;
      replace(bar, '<button type="button" data-action="all" aria-pressed="' + (!mem.focus) + '">0 · All machines</button>'
        + scene.clusters.map((m, i) => '<button type="button" data-machine="' + esc(m.id) + '" data-color="' + hex(m.color) + '" aria-pressed="' + (mem.focus === m.id) + '"><b>'
          + esc((i < 9 ? i + 1 + ' · ' : '') + m.name) + '</b><span>' + esc(staleText(m) || scene.nodes.filter(n => n.machine === m.id).length + ' agents') + '</span></button>').join(''));
      for (const b of bar.querySelectorAll('[data-color]')) b.style.setProperty('--c', hex(b.dataset.color));
      agents.setAttribute('aria-label', mem.focus ? 'Agents on ' + scene.byMachine[mem.focus].name : 'All agents');
      const nodes = scene.nodes.filter(n => !mem.focus || n.machine === mem.focus);
      replace(agents, '<h3>' + esc(mem.focus ? scene.byMachine[mem.focus].name + ' · agents' : 'All agents') + '</h3>'
        + (nodes.length ? nodes.map(n => {
          const m = scene.byMachine[n.machine], inferred = n.provenance === 'inferred';
          return '<button type="button" class="hv-node' + (inferred ? ' hv-inferred' : '') + (m.stale ? ' hv-stale' : '') + '" data-node="' + esc(n.id)
            + '" aria-haspopup="dialog"><b>' + esc(prefix(n) + n.name) + '</b><span>'
            + esc(m.name + ' · ' + n.stage + ' · ' + (n.status === 'off' ? 'not running' : n.status || 'status unavailable')) + '</span><span>'
            + esc((n.cpu === null ? 'no sample' : n.cpu.toFixed(1) + '% CPU') + ' · ' + (n.observed ? 'observed activity' : 'no observed activity')
              + (m.stale ? ' · ' + staleText(m) : '') + (inferred ? ' · inferred, not in records' : '')) + '</span></button>';
        }).join('') : '<p>No agents in this view.</p>'));
      q('[data-action="auto"]').setAttribute('aria-pressed', String(mem.auto && !rm()));
      q('[data-action="auto"]').disabled = rm();
      q('[data-action="order"]').setAttribute('aria-pressed', String(mem.order));
      q('.hv-caption').textContent = mem.order
        ? 'Observed event order, not a message between agents. Ribbons fade after each event.'
        : 'Observed events send a comet from the machine core. No links between agents are recorded.';
    }
    const degrees = v => Math.round(v * 180 / Math.PI);
    output.textContent = 'CAM θ ' + String((degrees(mem.cam.azimuth) + 360) % 360).padStart(3, '0') + '° · φ '
      + (mem.cam.elevation >= 0 ? '+' : '−') + Math.abs(degrees(mem.cam.elevation)) + '° · R ' + Math.round(mem.cam.radius);
    focusOutput.textContent = mem.focus ? 'FOCUS · ' + scene.byMachine[mem.focus].name : 'ALL MACHINES';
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
  function draw() {
    if (!active() || !mem.scene || !paint || !width || !height) return;
    if (!rm() && perf() - lastDrawAt < 1000 / 60) { drawWanted = true; request(); return; }
    lastDrawAt = perf(); drawWanted = false;
    const scene = mem.scene, t = now(), view = viewport();
    paint.setTransform(dpr, 0, 0, dpr, 0, 0); paint.clearRect(0, 0, width, height);
    // Faint shared holographic floor; never rings or decks around a cluster.
    for (let i = -8; i <= 8; i++) {
      line(project([i * 90, -160, -720], mem.cam, view), project([i * 90, -160, 720], mem.cam, view), '#00e5ff', 0.09);
      line(project([-720, -160, i * 90], mem.cam, view), project([720, -160, i * 90], mem.cam, view), '#00e5ff', 0.09);
    }
    for (const m of scene.clusters) {
      const p = project(m.centre, mem.cam, view), col = m.stale ? '#7a83a8' : hex(m.color);
      paint.shadowColor = col; paint.shadowBlur = m.stale ? 0 : 10;
      circle(p, Math.max(1.5, (p?.scale || 0) * 5), col, true, m.stale ? 0.4 : 0.85);
      paint.shadowBlur = 0;
      const label = project([m.centre[0], 132, m.centre[2]], mem.cam, view);
      if (label) {
        paint.font = '600 13px system-ui'; paint.textAlign = 'center'; paint.globalAlpha = 1;
        paint.fillStyle = '#e8ecff'; paint.fillText(m.name, label.x, label.y, Math.max(40, width - 20));
        if (m.stale) { paint.font = '12px system-ui'; paint.fillText(staleText(m), label.x, label.y + 15, Math.max(40, width - 20)); }
      }
    }
    projected = projectNodes(scene, mem.cam, view);
    for (const p of projected) {
      const n = p.node, m = scene.byMachine[n.machine], inferred = n.provenance === 'inferred';
      const col = m.stale ? (inferred ? '#aa795d' : '#7a83a8') : inferred || n.status === 'wait' ? '#ff9a5c'
        : n.status === 'off' ? '#5d678f' : n.status === 'review' ? '#ffd21f' : hex(m.color);
      const fog = Math.max(0.25, Math.min(1, mem.cam.radius / p.depth));
      const breathe = n.status === 'busy' && !m.stale && !rm() ? 0.8 + 0.2 * Math.sin(t / 950) : 1;
      paint.lineWidth = 1; paint.shadowColor = col;
      paint.shadowBlur = m.stale || n.status === 'off' ? 0 : n.status === 'busy' ? 14 * breathe : 4;
      paint.setLineDash(inferred ? [3, 3] : []);
      circle(p, p.radius, col, !inferred && n.status !== 'off', fog * (m.stale || n.status === 'idle' ? 0.55 : breathe));
      if (inferred || n.status === 'off') circle(p, p.radius, col, false, fog);
      paint.setLineDash([]); paint.shadowBlur = 0;
      if (mem.node === n.id || mem.focus === n.machine) {
        paint.font = '13px system-ui'; paint.textAlign = 'left'; paint.fillStyle = '#e8ecff'; paint.globalAlpha = 1;
        paint.fillText(prefix(n) + n.name, Math.max(4, Math.min(width - 30, p.x + p.radius + 7)), Math.max(16, Math.min(height - 6, p.y)), width - 12);
      }
      if (marks.has(n.id) || mem.node === n.id) {
        paint.lineWidth = 1.5; circle(p, p.radius + 5, '#e8ecff', false);
      }
    }
    for (const e of effects) {
      const n = scene.byId[e.node], m = scene.byMachine[n.machine];
      const a = e.fromNode ? scene.byId[e.fromNode].position : m.centre, b = n.position;
      const age = t - e.at, progress = Math.min(1, Math.max(0, age / 800));
      if (e.order && !e.fromNode) continue;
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
    return drawWanted || !!flight || Math.abs(velocity.azimuth || 0) + Math.abs(velocity.elevation || 0) > 1e-7 || effects.length
      || (mem.auto && !touched && mem.scene?.clusters.some(m => !m.stale))
      || mem.scene?.nodes.some(n => n.status === 'busy' && !mem.scene.byMachine[n.machine].stale);
  }
  function frame(at) {
    raf = 0;
    if (!active() || rm()) { if (ctx.active && !ctx.active()) closeCard(false); stop(); return; }
    const dt = frameAt === null ? 1000 / 60 : at - frameAt;
    if (dt < 1000 / 60) { request(); return; }
    frameAt = at;
    if (flight) {
      const k = Math.min(1, (perf() - flight.at) / 900);
      mem.cam = flyTo(flight.from, flight.to, k); if (k >= 1) flight = null;
    } else if (!pointers.size) {
      const glide = inertia(mem.cam, velocity, Math.min(dt, 64)); mem.cam = glide.camera; velocity = glide.velocity;
      if (mem.auto && !touched && mem.scene?.clusters.some(m => !m.stale)) mem.cam = orbit(mem.cam, { azimuth: dt * 0.000035 });
    }
    if (now() - lastLayout >= 400 || effects.length) layout();
    draw(); if (animating()) request();
  }
  function refresh() { dom(); draw(); if (!rm() && animating()) request(); else stop(); }
  function interact() { touched = true; flight = null; velocity = {}; }
  function move(target) {
    interact();
    if (rm()) mem.cam = camera(target);
    else flight = { from: mem.cam, to: camera(target), at: perf() };
    refresh();
  }
  function fly(id) {
    const m = mem.scene?.byMachine[id]; if (!m) return;
    mem.focus = id; mem.node = mem.scene.nodes.find(n => n.machine === id)?.id || null;
    move({ ...mem.cam, pan: m.centre, elevation: 0.44, radius: 430 });
  }
  function overview(reset = false) {
    mem.focus = null; mem.node = null;
    const span = Math.max(330, ...(mem.scene?.clusters || []).map(m => Math.hypot(...m.centre)));
    move({ ...camera(), azimuth: reset ? camera().azimuth : mem.cam.azimuth, radius: Math.max(1120, span * 3), pan: [0, 0, 0] });
  }
  function action(name) {
    if (name === 'reset' || name === 'all') { overview(name === 'reset'); return; }
    if (name === 'auto') { mem.auto = !mem.auto; touched = false; refresh(); return; }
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
      (opener && el.contains(opener) ? opener : row || stage).focus({ preventScroll: true });
    }
    opener = null;
  }
  function cardHTML() {
    const node = mem.scene?.byId[popId];
    if (!node) { closeCard(); return; }
    const html = inspectorHTML(last, refOf(node), ctx);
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
  on(el, 'click', e => {
    const b = e.target.closest('button');
    if (b && el.contains(b)) {
      if (b.hasAttribute ? b.hasAttribute('data-close') : b.getAttribute('data-close') !== null) { closeCard(); return; }
      if (b.dataset.machine !== undefined) fly(b.dataset.machine);
      else if (b.dataset.node !== undefined) openCard(b.dataset.node, e.detail === 0, b);
      else if (b.dataset.action) action(b.dataset.action);
    } else if (e.target === q('.hv-backdrop')) closeCard();
  });
  on(agents, 'focusin', e => { if (e.target.dataset.node) { mem.node = e.target.dataset.node; refresh(); } });
  on(stage, 'keydown', e => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.repeat || e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    const actions = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', '+': 'in', '=': 'in', '-': 'out', '−': 'out' };
    if (actions[e.key]) action(actions[e.key]);
    else if (e.key === '0') overview();
    else if (/^[1-9]$/.test(e.key)) { const m = mem.scene?.clusters[Number(e.key) - 1]; if (m) fly(m.id); else return; }
    else if (e.key === 'Enter') { const n = mem.scene?.byId[mem.node] || mem.scene?.nodes.find(n => !mem.focus || n.machine === mem.focus); if (n) openCard(n.id, true); }
    else return;
    e.preventDefault();
  });
  // Modal keyboard ownership is checked before page shortcuts (LP8b).
  on(doc, 'keydown', e => {
    if (!popId) return;
    if (e.key === 'Escape') { e.preventDefault(); closeCard(); }
    else if (e.key === 'Tab') {
      const buttons = [...dialog.querySelectorAll('button')], first = buttons[0], end = buttons.at(-1);
      if (first && (e.shiftKey ? doc.activeElement === first || !dialog.contains(doc.activeElement) : doc.activeElement === end || !dialog.contains(doc.activeElement))) {
        e.preventDefault(); (e.shiftKey ? end : first).focus({ preventScroll: true });
      }
    }
    e.stopPropagation();
  }, true);
  const point = e => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  function pan(dx, dy) {
    const matrix = cameraMatrix(mem.cam), factor = mem.cam.radius / Math.max(1, height);
    mem.cam = orbit(mem.cam, { pan: [0, 1, 2].map(i => (-matrix[i] * dx + matrix[i + 3] * dy) * factor) });
  }
  on(cv, 'pointerdown', e => {
    interact(); stage.focus({ preventScroll: true });
    cv.setPointerCapture(e.pointerId); pointers.set(e.pointerId, point(e));
    if (pointers.size === 1) gesture = { pan: e.button === 2, moved: 0, multi: false, at: perf(), start: perf(), last: perf() };
    else {
      const [a, b] = [...pointers.values()];
      gesture.multi = true; gesture.pinch = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    }
  });
  on(cv, 'pointermove', e => {
    const old = pointers.get(e.pointerId); if (!old || !gesture) return;
    const p = point(e), dx = p.x - old.x, dy = p.y - old.y;
    pointers.set(e.pointerId, p); gesture.moved += Math.abs(dx) + Math.abs(dy);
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
  function endPointer(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (cv.hasPointerCapture?.(e.pointerId)) cv.releasePointerCapture(e.pointerId);
    if (e.type !== 'pointerup') velocity = {};
    if (!pointers.size && gesture) {
      if (e.type === 'pointerup' && !gesture.multi && gesture.moved < 8 && perf() - gesture.start < 450 && !gesture.pan) {
        velocity = {}; const p = point(e), at = perf();
        if (lastTap && at - lastTap.at < 330 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 34) {
          const clouds = mem.scene.clusters.flatMap(m => {
            const sc = project(m.centre, mem.cam, viewport()); return sc ? [{ ...sc, id: m.id, radius: m.radius * sc.scale }] : [];
          });
          const hit = clouds.filter(c => Math.hypot(c.x - p.x, c.y - p.y) <= Math.max(22, c.radius)).sort((a, b) => a.depth - b.depth)[0];
          if (hit) fly(hit.id); lastTap = null;
        } else {
          lastTap = { ...p, at }; const node = hitTest(projected, p, e.pointerType === 'mouse' ? 14 : 22);
          if (node) openCard(node.id);
        }
      } else if (gesture.pan || gesture.multi || perf() - gesture.last > 90) velocity = {};
      gesture = null;
    }
    refresh();
  }
  on(cv, 'pointerup', endPointer); on(cv, 'pointercancel', endPointer); on(cv, 'lostpointercapture', endPointer);
  on(cv, 'contextmenu', e => e.preventDefault());
  on(stage, 'wheel', e => {
    if (!e.ctrlKey && !stage.contains(doc.activeElement)) return;
    e.preventDefault(); interact();
    const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1;
    mem.cam = camera({ ...mem.cam, radius: mem.cam.radius * Math.exp(e.deltaY * factor * (e.ctrlKey ? 0.01 : 0.0013)) }); refresh();
  }, { passive: false });
  function render(state) {
    if (destroyed) return;
    last = state; layout(); measure(); dom();
    if (popId) cardHTML();
    if (rm()) { flight = null; velocity = {}; effects = []; stop(); }
    if (!active()) { if (ctx.active && !ctx.active()) closeCard(false); stop(); return; }
    refresh();
    win.clearTimeout(stillTimer);
    if (rm() && marks.size) {
      const end = Math.min(...marks.values()) + 5000;
      stillTimer = win.setTimeout(() => { stillTimer = 0; if (!destroyed) { layout(); refresh(); } }, Math.max(1, end - now()));
    }
  }
  on(doc, 'visibilitychange', () => { if (!active()) stop(); else if (last) render(last); });
  const ro = win.ResizeObserver ? new win.ResizeObserver(() => { measure(); refresh(); }) : null;
  const io = win.IntersectionObserver ? new win.IntersectionObserver(entries => {
    visible = entries.some(e => e.isIntersecting); if (!active()) stop(); else if (last) render(last);
  }) : null;
  ro?.observe(stage); io?.observe(stage);
  return {
    render,
    resize() { measure(); refresh(); },
    destroy() {
      closeCard(); destroyed = true; stop(); win.clearTimeout(stillTimer);
      for (const id of pointers.keys()) if (cv.hasPointerCapture?.(id)) cv.releasePointerCapture(id);
      pointers.clear(); ro?.disconnect(); io?.disconnect(); bindings.forEach(remove => remove()); el.classList.remove('hv-host'); el.innerHTML = '';
    },
  };
}
