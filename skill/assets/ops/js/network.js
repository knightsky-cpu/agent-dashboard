import { esc } from './fmt.js';
import { patchHTML } from './patch-html.js';
import { networkModel, number, rate, reading } from './telemetry-model.js';
import { panel, row } from './telemetry.js';
import { sceneSVG, sceneWells, positionSceneLabels, ribbonSVG, animateScene, createMotion, canvasSize, drawFabric } from './telemetry-draw.js';
const modes = ['lan', 'tailnet', 'both'];
const bool = value => value === true ? 'yes' : value === false ? 'no' : '—';
const lastSeen = seconds => {
  if (number(seconds) === null) return '—';
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString().split('T')[1].slice(0, 8) + ' UTC' : '—';
};
function trafficSVG(nodes) {
  const max = Math.max(1, ...nodes.flatMap(n => [number(n.peer?.rx_bps) || 0, number(n.peer?.tx_bps) || 0]));
  const width = Math.max(320, nodes.length * 95 + 40);
  let html = '<svg class="tn-traffic" viewBox="0 0 ' + width + ' 150" role="img" aria-label="Measured peer receive and transmit rates">';
  nodes.forEach((n, i) => {
    const x = 24 + i * (width - 40) / Math.max(1, nodes.length);
    for (const [key, cls, dx] of [['rx_bps', 'rx', 0], ['tx_bps', 'tx', 27]]) {
      const value = number(n.peer?.[key]), h = value === null ? null : value / max * 90, left = x + dx;
      if (h !== null) html += '<g class="tn-column ' + cls + '"><path d="M' + left + ' 118v-' + h.toFixed(2) + 'l8 -6h16v'
        + h.toFixed(2) + 'l-8 6Z"/><path class="tn-column-top" d="M' + left + ' ' + (118 - h).toFixed(2) + 'l8 -6h16l-8 6Z"/>'
        + '<title>' + esc((n.name || n.id) + ' ' + key + ': ' + rate(value)) + '</title></g>';
      else html += '<text x="' + left + '" y="100">—</text>';
    }
    html += '<text x="' + x + '" y="141">' + esc(n.name || n.id) + '</text>';
  });
  return html + '</svg>';
}
function peerHTML(n) {
  const p = n.peer;
  return '<article class="tn-peer"><div class="tn-peer-title"><b>' + esc(n.name || n.id) + '</b><span class="tn-path ' + n.path + '">'
    + esc(!p ? 'unknown' : p.online === false ? 'offline' : n.path === 'relay' ? p.relay || 'relay' : n.path) + '</span></div>'
    + row('Latency', reading(p?.ms, ' ms')) + row('↓ / ↑', rate(p?.rx_bps) + ' / ' + rate(p?.tx_bps))
    + row('Last seen', lastSeen(p?.last_seen))
    + row('Key expiry', number(p?.key_expiry_days) === null ? '—' : p.key_expiry_days + ' days') + row('Version', p?.version || '—') + '</article>';
}
export function networkHTML(state, mode = 'both', now = Date.now()) {
  const n = networkModel(state, now), t = n.tailnet;
  let h = '<canvas class="tn-fabric" aria-hidden="true"></canvas><div class="tn-content"><div class="pg-toolbar"><div class="tn-title"><h2>Network</h2>'
    + '<p class="pg-sub">Router / LAN / Tailnet</p></div><nav class="pg-switch" aria-label="Network layers">'
    + modes.map(m => '<button type="button" data-act="network-' + m + '" data-network-mode="' + m + '" aria-pressed="' + (m === mode) + '">'
      + { lan: 'LAN', tailnet: 'Tailnet', both: 'Both' }[m] + '</button>').join('') + '</nav></div>';
  if (!n.available) h += '<p class="pg-warn" role="status">Tailnet data unavailable</p>';
  else if (n.stale) h += '<p class="pg-warn" role="status">Stale tailnet reading</p>';
  h += '<div class="tn-layout"><div class="tn-map">' + sceneSVG(n, mode)
    + '<div class="tn-key"><span>━ LAN</span><span class="direct">⌒ Direct</span><span class="relay">⌒ Relay</span></div>'
    + '<p class="pg-sub">LAN placement requires a fresh router reading and a direct tailnet path to the hub.</p></div>'
    + panel('Throughput', '<div class="tn-throughput"><p><span>↓ Receive</span><b>' + esc(rate(n.rx)) + '</b></p><p><span>↑ Transmit</span><b>'
      + esc(rate(n.tx)) + '</b></p></div><p class="pg-sub">Configured peers · tailnet traffic</p>', 'tn-throughput-panel')
    + panel('Peers', n.nodes.length ? n.nodes.map(peerHTML).join('') : '<p class="pg-empty">No machines configured.</p>', 'tn-peers')
    + panel('Latency / jitter / loss', row('Latency · median RTT', reading(n.rtt, ' ms')) + row('Router · median', reading(n.routerMs, ' ms'))
      + row('Jitter · mean Δ RTT', reading(n.jitter, ' ms')) + row('Loss', '—') + '<p class="pg-sub">Loss has no measurement. Jitter uses consecutive measured polls.</p>', 'tn-latency')
    + panel('Latency history', '<p class="pg-sub">Last 60 s · measured RTT, ms · shared scale</p>' + ribbonSVG(n.latency, now / 1000), 'tn-history')
    + panel('Traffic', '<p class="pg-sub">3D columns · current rates · <span class="direct">↓ receive</span> / <span class="tn-tx">↑ transmit</span></p>'
      + trafficSVG(n.nodes), 'tn-traffic-panel');
  const warnings = Array.isArray(t?.health) ? t.health : [];
  const health = row('Funnel off', t?.funnel_off === false ? 'Funnel is on' : bool(t?.funnel_off))
    + row('Tailnet only', t?.serve_tailnet_only === false ? 'Not tailnet only' : bool(t?.serve_tailnet_only))
    + row('UDP', bool(t?.netcheck?.udp)) + row('NAT', t?.netcheck?.nat || '—')
    + (Array.isArray(t?.netcheck?.relays) ? t.netcheck.relays : []).filter(r => r && typeof r === 'object').map(r => row(r.label, reading(r.ms, ' ms'))).join('')
    + (warnings.length ? '<ul class="tn-warnings">' + warnings.map(w => '<li>' + esc(w) + '</li>').join('') + '</ul>' : '<p class="pg-sub">'
      + (n.available ? 'No reported health warnings' : 'Health unavailable') + '</p>');
  h += panel('Tailnet health', health, 'tn-health' + (t?.funnel_off === false || t?.serve_tailnet_only === false || warnings.length ? ' pg-warn' : ''));
  return h + '</div></div>';
}
export function mount(el, ctx = {}) {
  const doc = el.ownerDocument, win = doc.defaultView;
  let state = null, mode = 'both';
  const now = () => ctx.now?.() ?? Date.now();
  el.classList.add('pg-network');
  const motion = createMotion({ doc, win, reducedMotion: () => !!ctx.reducedMotion?.(), draw(time, reduced) {
    animateScene(el, time, reduced);
    const canvas = el.querySelector('.tn-fabric'), size = canvasSize(canvas, win?.innerWidth || 800, win?.innerHeight || 600, ctx.dpr?.());
    if (!size) return;
    const scene = el.querySelector('.tn-scene'), rect = scene?.getBoundingClientRect();
    const wells = sceneWells(networkModel(state, now()).nodes, rect, size.w, size.h);
    drawFabric(size.ctx, size.w, size.h, wells, time, reduced);
  } });
  const render = () => { if (state) { patchHTML(el, networkHTML(state, mode, now())); positionSceneLabels(el); motion.redraw(); } };
  const click = e => {
    const b = e.target.closest('[data-network-mode]');
    if (!b || !el.contains(b) || !modes.includes(b.dataset.networkMode)) return;
    mode = b.dataset.networkMode; render();
  };
  el.addEventListener('click', click);
  // Scroll moves the scene relative to the fixed fabric. In reduced motion this
  // only repositions the static wells, without introducing ripples or particles.
  const redraw = () => motion.redraw();
  win?.addEventListener?.('scroll', redraw, { passive: true });
  return { render(s, dirty) {
    const first = state === null; state = s;
    if (first || !(dirty instanceof Set) || ['machines', 'hosts', 'ui'].some(k => dirty.has(k))) render();
  }, resize() { positionSceneLabels(el); redraw(); }, destroy() {
    motion.destroy(); win?.removeEventListener?.('scroll', redraw); el.removeEventListener('click', click); el.classList.remove('pg-network'); el.innerHTML = '';
  } };
}
