// Small SVG/canvas drawings, with explicit gaps and no external graphics dependency.
import { esc, hex } from './fmt.js';
import { number, reading } from './telemetry-model.js';
const f = n => Number(n).toFixed(2);
export function ribbonSVG(lanes, now, gap = 20) {
  let h = '<div class="pg-history" role="group" aria-label="Measured history over the last 60 seconds">';
  lanes.forEach((lane, i) => {
    const y = 52, max = lane.max || Math.max(1, ...lane.points.map(p => p.value || 0));
    const x = ts => 8 + (ts - now + 60) / 60 * 590;
    const valueY = v => y - Math.min(1, v / max) * 40;
    h += '<div class="pg-ribbon-row pg-lane lane-' + (i % 4) + '"><div class="pg-ribbon-label"><b>' + esc(lane.label)
      + '</b><span>' + esc(lane.unit || '') + '</span></div><div class="pg-ribbon-plot">'
      + '<svg class="pg-ribbons" viewBox="0 0 628 64" preserveAspectRatio="none" role="img" aria-label="' + esc(lane.label)
      + '"><path class="pg-floor" d="M8 ' + y + 'L598 ' + y + 'l18 -12H26Z"/>';
    let groups = [], group = [], prior = null;
    for (const p of lane.points) {
      if (number(p.value) === null || (prior !== null && p.ts - prior > gap)) { if (group.length) groups.push(group); group = []; }
      if (number(p.value) !== null) group.push(p);
      prior = p.ts;
    }
    if (group.length) groups.push(group);
    for (const g of groups) {
      const top = g.map(p => f(x(p.ts)) + ',' + f(valueY(p.value)));
      const side = [...g].reverse().map(p => f(x(p.ts) + 10) + ',' + f(valueY(p.value) - 8));
      h += '<g data-ribbon="' + esc(lane.id) + '"><polygon class="pg-ribbon-face" points="' + [...top, ...side].join(' ') + '"/>'
        + '<polyline class="pg-ribbon-edge" points="' + top.join(' ') + '"/>'
        + g.map(p => '<circle cx="' + f(x(p.ts)) + '" cy="' + f(valueY(p.value)) + '" r="2"><title>'
          + esc(lane.label + ': ' + reading(p.value, ' ' + (lane.unit || ''))) + '</title></circle>').join('') + '</g>';
    }
    h += '</svg>' + (!groups.length ? '<span class="pg-ribbon-empty">no readings</span>' : '') + '</div></div>';
  });
  return h + '<div class="pg-time-axis"><span>−60 s</span><span>now</span></div></div>';
}
export function sceneNodes(nodes) {
  return nodes.map((m, i) => {
    const a = -Math.PI / 2 + i / Math.max(1, nodes.length) * Math.PI * 2;
    return { ...m, x: .5 + Math.cos(a) * .36, y: .5 + Math.sin(a) * .32 };
  });
}
export function sceneSVG(model, mode = 'both') {
  const nodes = sceneNodes(model.nodes);
  let h = '<div class="tn-scene-wrap"><svg class="tn-scene" viewBox="0 0 800 420" role="img" aria-label="Router and configured machines: LAN lines and tailnet paths">';
  h += '<defs><radialGradient id="tn-router-glow-fill"><stop offset="0" stop-color="#00e5ff" stop-opacity=".22"/>'
    + '<stop offset="1" stop-color="#00e5ff" stop-opacity="0"/></radialGradient></defs>'
    + '<ellipse class="tn-router-glow" data-anim="rx ry" cx="400" cy="210" rx="150" ry="90" fill="url(#tn-router-glow-fill)"/>'
    + [0, 1, 2].map(i => '<ellipse class="tn-ring" data-anim="rx ry visibility" cx="400" cy="210" rx="' + (12 + i * 70) + '" ry="'
      + (12 + i * 70) * .55 + '" fill="none" stroke="#7ff2ff" stroke-opacity=".5" stroke-width="1.2" vector-effect="non-scaling-stroke" visibility="hidden"/>').join('');
  const edge = (x, y, rx, ry, towardX, towardY) => {
    const dx = towardX - x, dy = towardY - y, length = Math.hypot(dx / rx, dy / ry) || 1;
    return f(x + dx / length) + ' ' + f(y + dy / length);
  };
  for (const n of nodes) {
    const x = n.x * 800, y = n.y * 420 - 5;
    if (mode !== 'tailnet' && n.lan) h += '<path class="tn-lan" data-lan="' + esc(n.id) + '" d="M'
      + edge(400, 210, 48, 20, x, y) + 'L' + edge(x, y, 44, 34, 400, 210) + '"/>';
    if (mode !== 'lan' && n.path !== 'none') {
      const cx = (400 + x) / 2 + 36, cy = Math.min(210, y) - 65;
      h += '<path class="tn-arc ' + n.path + '" data-anim="stroke-dashoffset" d="M' + edge(400, 210, 48, 20, cx, cy) + 'Q'
        + f(cx) + ' ' + f(cy) + ' ' + edge(x, y, 44, 34, cx, cy) + '"/>';
    }
  }
  // Match the machine faces' 2:1 projection: twice the width, half the extrusion.
  // Antennas sit on the rear edge; steady lights need no additional motion work.
  h += '<g class="tn-router" transform="translate(400 210)">'
    + '<line class="tn-router-antenna" x1="-18" y1="-47" x2="-26" y2="-79"/>'
    + '<line class="tn-router-antenna" x1="48" y1="-14" x2="56" y2="-46"/>'
    + '<circle class="tn-router-tip" cx="-26" cy="-79" r="2.5"/><circle class="tn-router-tip" cx="56" cy="-46" r="2.5"/>'
    + '<polygon class="tn-block-left" points="-60,-38 30,7 30,20 -60,-25"/>'
    + '<polygon class="tn-block-right" points="30,7 60,-8 60,5 30,20"/>'
    + '<polygon class="tn-block-top" points="-30,-53 60,-8 30,7 -60,-38"/>'
    + [-43, -31, -19, -7, 5].map(x => '<circle class="tn-router-light" cx="' + x + '" cy="' + (x * .5 - 1.5) + '" r="2"/>').join('')
    + '</g>';
  for (const [i, n] of nodes.entries()) {
    const color = hex(n.color, i);
    h += '<g class="tn-machine ' + (n.peer?.online === false ? 'offline' : '') + '" transform="translate('
      + f(n.x * 800) + ' ' + f(n.y * 420) + ')"><ellipse class="tn-ground" cy="21" rx="44" ry="14" fill="' + color + '"/>'
      + '<polygon class="tn-block-left" points="-30,-18 0,-3 0,23 -30,8" stroke="' + color + '"/>'
      + '<polygon class="tn-block-right" points="0,-3 30,-18 30,8 0,23" stroke="' + color + '"/>'
      + '<polygon class="tn-block-top" points="0,-33 30,-18 0,-3 -30,-18" fill="' + color + '"/>'
      + '<path class="tn-block-stripes" d="M-25 -10L-4 1M-25 -3L-4 8M-25 4L-4 15" stroke="' + color + '"/></g>';
  }
  const label = (x, y, name, caption, cls = '', edge = 20) => '<div class="tn-label ' + cls + '" data-label-x="' + (x * 100)
    + '" data-label-y="' + (y * 100) + '" data-label-edge="' + edge + '"><b>' + esc(name) + '</b><span>' + esc(caption) + '</span></div>';
  h += '</svg>' + label(.5, .5, 'ROUTER', reading(model.routerMs, ' ms'));
  for (const n of nodes) h += label(n.x, n.y, n.name || n.id,
    n.peer?.online === false ? 'offline' : n.path === 'relay' ? n.peer.relay || 'relay' : n.path === 'direct' ? 'direct' : 'no path',
    n.y < .5 ? 'tn-label-above' : '', n.y < .5 ? -33 : 23);
  return h + '</div>';
}
export function positionSceneLabels(root) {
  // CSSOM keeps generated markup free of inline styles under the page's CSP.
  for (const label of root.querySelectorAll('.tn-label')) {
    const wrap = label.closest('.tn-scene-wrap'), box = wrap?.getBoundingClientRect();
    const scene = wrap?.querySelector('.tn-scene')?.getBoundingClientRect();
    if (box && scene?.width && scene?.height) {
      // Project the block edge through the same xMidYMid meet transform as the SVG.
      // Keep only the small text clearance in CSS pixels as the scene shrinks.
      const scale = Math.min(scene.width / 800, scene.height / 420);
      const x = Number(label.getAttribute('data-label-x')) / 100 * 800;
      const y = Number(label.getAttribute('data-label-y')) / 100 * 420;
      const edge = Number(label.getAttribute('data-label-edge'));
      label.style.setProperty('left', f(scene.left - box.left + (scene.width - 800 * scale) / 2 + x * scale) + 'px');
      label.style.setProperty('top', f(scene.top - box.top + (scene.height - 420 * scale) / 2 + (y + edge) * scale + (edge < 0 ? -6 : 6)) + 'px');
      continue;
    }
    label.style.setProperty('left', Number(label.getAttribute('data-label-x')) + '%');
    label.style.setProperty('top', Number(label.getAttribute('data-label-y')) + '%');
  }
}
export function animateScene(root, time, reduced) {
  for (const path of root.querySelectorAll('.tn-arc')) path.setAttribute('stroke-dashoffset', String(reduced ? 0 : -Math.floor(time * 8)));
  // Keep the former canvas effects in CSS pixels as the SVG scales or letterboxes.
  const rect = root.querySelector('.tn-scene')?.getBoundingClientRect?.();
  const scale = rect?.width && rect?.height ? Math.min(rect.width / 800, rect.height / 420) : 1;
  const glow = root.querySelector('.tn-router-glow');
  glow?.setAttribute('rx', f(150 / scale)); glow?.setAttribute('ry', f(90 / scale));
  for (const [i, ring] of root.querySelectorAll('.tn-ring').entries()) {
    ring.setAttribute('visibility', reduced ? 'hidden' : 'visible');
    if (reduced) continue;
    const radius = ((time * 26 + i * 70) % 210) + 12;
    ring.setAttribute('rx', f(radius / scale)); ring.setAttribute('ry', f(radius * .55 / scale));
  }
}
export function drawWave(ctx, width, height, data, time, reduced) {
  ctx.clearRect(0, 0, width, height);
  if (reduced || (number(data?.rx_bps) === null && number(data?.tx_bps) === null)) return;
  const bands = [['rx_bps', '#00e5ff', 1], ['tx_bps', '#ff2bd6', -1]];
  for (const [key, color, direction] of bands) {
    if (!(number(data?.[key]) > 0)) continue;
    ctx.fillStyle = color;
    for (let row = 0; row < 7; row++) for (let i = 0; i < 44; i++) {
      const x = (((i / 44 + time * .035 * direction) % 1 + 1) % 1) * width;
      const y = height / 2 + Math.sin(x / width * Math.PI * 4 + time * direction) * (10 + row * 2) + (row - 3) * 6;
      ctx.globalAlpha = .15 + row / 14; ctx.beginPath(); ctx.arc(x, y, 1.1, 0, Math.PI * 2); ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}
export function canvasSize(canvas, width, height, dpr = 1) {
  const ratio = Math.max(1, Math.min(1.5, dpr || 1));
  if (!canvas) return null;
  const ctx = canvas.getContext?.('2d'); if (!ctx) return null;
  const w = Math.max(1, width), h = Math.max(1, height);
  if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
    canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
  }
  // Use the actual rounded backing dimensions, so the CSS box maps each drawing
  // unit back to one CSS pixel on both axes, including fractional layout sizes.
  ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0);
  return { ctx, w, h };
}
// Timers, visibility and media changes share one 200 ms drawing gate. A reduced
// motion page draws on demand only; a hidden page holds no animation timer.
export function createMotion({ doc, win, draw, reducedMotion = () => false }) {
  let timer = null, last = -Infinity, dead = false;
  const clock = () => win?.performance?.now?.() ?? Date.now();
  const clear = () => { if (timer !== null) win.clearTimeout(timer); timer = null; };
  const schedule = ms => { if (timer === null && win?.setTimeout) timer = win.setTimeout(() => { timer = null; redraw(); }, ms); };
  function redraw() {
    if (dead || doc.hidden) return;
    const time = clock(), wait = 200 - (time - last);
    if (wait > 0) { schedule(wait); return; }
    clear(); last = time;
    const reduced = !!reducedMotion(); draw(time / 1000, reduced);
    if (!reduced) schedule(200);
  }
  const visible = () => { clear(); if (!doc.hidden) redraw(); };
  const media = win?.matchMedia?.('(prefers-reduced-motion: reduce)');
  media?.addEventListener?.('change', visible);
  doc.addEventListener('visibilitychange', visible);
  redraw();
  return { redraw, destroy() { dead = true; clear(); doc.removeEventListener('visibilitychange', visible); media?.removeEventListener?.('change', visible); } };
}
