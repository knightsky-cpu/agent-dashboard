// Small SVG/canvas drawings, with explicit gaps and no external graphics dependency.
import { esc } from './fmt.js';
import { number, reading } from './telemetry-model.js';
const f = n => Number(n).toFixed(2);
export function ribbonSVG(lanes, now, gap = 20) {
  const height = Math.max(140, lanes.length * 64 + 45);
  let h = '<svg class="pg-ribbons" viewBox="0 0 760 ' + height + '" role="img" aria-label="Measured history over the last 60 seconds">';
  lanes.forEach((lane, i) => {
    const y = 62 + i * 64, max = lane.max || Math.max(1, ...lane.points.map(p => p.value || 0));
    const x = ts => 132 + (ts - now + 60) / 60 * 590;
    const valueY = v => y - Math.min(1, v / max) * 40;
    h += '<g class="pg-lane lane-' + (i % 4) + '"><text x="8" y="' + (y - 20) + '">' + esc(lane.label)
      + '</text><text class="pg-axis" x="8" y="' + y + '">' + esc(lane.unit || '') + '</text>'
      + '<path class="pg-floor" d="M132 ' + y + 'L722 ' + y + 'l18 -12H150Z"/>';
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
    if (!groups.length) h += '<text class="pg-axis" x="360" y="' + (y - 10) + '">no readings</text>';
    h += '</g>';
  });
  return h + '<text class="pg-axis" x="132" y="' + (height - 6) + '">−60 s</text><text class="pg-axis" x="700" y="' + (height - 6) + '">now</text></svg>';
}
export function sceneNodes(nodes) {
  return nodes.map((m, i) => {
    const a = -Math.PI / 2 + i / Math.max(1, nodes.length) * Math.PI * 2;
    return { ...m, x: .5 + Math.cos(a) * .36, y: .5 + Math.sin(a) * .32 };
  });
}
export function sceneWells(nodes, rect, width, height) {
  const points = [{ x: .5, y: .5 }, ...sceneNodes(nodes)];
  if (!rect?.width || !rect?.height) return points;
  // Match the SVG's default xMidYMid meet projection, including any letterbox.
  const scale = Math.min(rect.width / 800, rect.height / 420);
  const left = rect.left + (rect.width - 800 * scale) / 2;
  const top = rect.top + (rect.height - 420 * scale) / 2;
  return points.map(p => ({ x: (left + p.x * 800 * scale) / width, y: (top + p.y * 420 * scale) / height }));
}
export function sceneSVG(model, mode = 'both') {
  const nodes = sceneNodes(model.nodes);
  let h = '<svg class="tn-scene" viewBox="0 0 800 420" role="img" aria-label="Router and configured machines: LAN lines and tailnet paths">';
  for (const n of nodes) {
    const x = n.x * 800, y = n.y * 420;
    if (mode !== 'tailnet' && n.lan) h += '<path class="tn-lan" data-lan="' + esc(n.id) + '" d="M400 210L' + f(x) + ' ' + f(y) + '"/>';
    if (mode !== 'lan' && n.path !== 'none') h += '<path class="tn-arc ' + n.path + '" d="M400 210Q'
      + f((400 + x) / 2 + 36) + ' ' + f(Math.min(210, y) - 65) + ' ' + f(x) + ' ' + f(y) + '"/>';
  }
  h += '<g class="tn-router" transform="translate(400 210)"><ellipse rx="48" ry="20"/><path d="M-22 0h44M-14 -5v-10M14 -5v-10"/>'
    + '<text y="40" text-anchor="middle">ROUTER</text><text class="tn-caption" y="57" text-anchor="middle">'
    + esc(reading(model.routerMs, ' ms')) + '</text></g>';
  for (const n of nodes) h += '<g class="tn-machine ' + (n.peer?.online === false ? 'offline' : '') + '" transform="translate('
    + f(n.x * 800) + ' ' + f(n.y * 420) + ')"><circle r="21"/><path d="M-10 -8h20v14h-20ZM-5 11h10M0 6v5"/>'
    + '<text y="38" text-anchor="middle">' + esc(n.name || n.id) + '</text><text class="tn-caption" y="55" text-anchor="middle">'
    + esc(n.peer?.online === false ? 'offline' : n.path === 'relay' ? n.peer.relay || 'relay' : n.path === 'direct' ? 'direct' : 'no path') + '</text></g>';
  return h + '</svg>';
}
export function animateScene(root, time, reduced) {
  for (const path of root.querySelectorAll('.tn-arc')) path.setAttribute('stroke-dashoffset', String(reduced ? 0 : -Math.floor(time * 8)));
}
// A projected, full-window mesh. Each well bends the same grid; motion adds ripples,
// never changes the telemetry or implies traffic when no reading exists.
export function fabricGrid(width, height, wells, time, reduced) {
  const w = Math.max(1, width), h = Math.max(1, height), cols = 32, rows = 24;
  const point = (col, row) => {
    const x = col / cols * w, y = row / rows * h;
    let dy = 0;
    for (const well of wells) {
      const d = Math.hypot((x / w - well.x) * 1.2, y / h - well.y);
      dy += 28 * Math.exp(-d * d * 90);
      if (!reduced) dy += Math.sin(d * 55 - time * 1.6) * 3 * Math.exp(-d * 5);
    }
    return { x, y: y + dy };
  };
  return [...Array.from({ length: rows + 1 }, (_, row) => Array.from({ length: cols + 1 }, (_, col) => point(col, row))),
    ...Array.from({ length: cols + 1 }, (_, col) => Array.from({ length: rows + 1 }, (_, row) => point(col, row)))];
}
export function drawFabric(ctx, width, height, wells, time, reduced) {
  ctx.clearRect(0, 0, width, height);
  ctx.lineWidth = .7; ctx.strokeStyle = '#21b7d732';
  for (const line of fabricGrid(width, height, wells, time, reduced)) {
    ctx.beginPath(); line.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.stroke();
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
      const x = ((i / 44 + time * .035 * direction + 2) % 1) * width;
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
  const w = Math.max(1, Math.round(width)), h = Math.max(1, Math.round(height));
  if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
    canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
  }
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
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
