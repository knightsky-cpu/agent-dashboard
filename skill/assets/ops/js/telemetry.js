import { esc } from './fmt.js';
import { patchHTML } from './patch-html.js';
import { TERMINAL_ORIGIN, originOf } from './terminal-view.js';
import { telemetryModel, performanceLanes, number, percent, bytes, rate, reading, uptime } from './telemetry-model.js';
import { ribbonSVG, canvasSize, drawWave, createMotion } from './telemetry-draw.js';
export function btopHref(origin, machine) {
  const base = originOf(origin);
  return base && typeof machine === 'string' && machine ? base + '#open=' + encodeURIComponent(machine) + '&run=btop' : null;
}
export const panel = (title, body, cls = '') => '<section class="pg-panel ' + cls + '"><h3>' + esc(title) + '</h3>' + body + '</section>';
export const row = (label, value) => '<div class="pg-row"><span>' + esc(label) + '</span><b>' + esc(value) + '</b></div>';
function gauge(label, value, extra, cls) {
  return '<section class="pg-gauge ' + cls + '"><svg viewBox="0 0 120 112" role="img" aria-label="' + esc(label + ': ' + reading(value, '%', 0))
    + '"><circle class="g-track" cx="60" cy="58" r="44" pathLength="100" stroke-dasharray="75 100" transform="rotate(135 60 58)"/>'
    + (value !== null ? '<circle class="g-value" cx="60" cy="58" r="44" pathLength="100" stroke-dasharray="' + (value * .75).toFixed(2)
      + ' 100" transform="rotate(135 60 58)"/>' : '') + '<text x="60" y="64" text-anchor="middle">' + esc(reading(value, '%', 0))
    + '</text><text class="g-label" x="60" y="91" text-anchor="middle">' + esc(label) + '</text></svg><p>' + esc(extra) + '</p></section>';
}
export function telemetryHTML(state, machine, now, origin = TERMINAL_ORIGIN) {
  const machines = state?.machines || [];
  if (!machines.length) return '<p class="pg-empty">No machines configured.</p>';
  const chosen = machines.find(m => m.id === machine) || machines[0];
  const m = telemetryModel(state, chosen.id, now), d = m.data, href = btopHref(origin, chosen.id);
  const tabs = machines.map(n => '<button type="button" data-act="machine-' + esc(n.id) + '" data-machine-tab="' + esc(n.id)
    + '" aria-pressed="' + (n.id === chosen.id) + '">' + esc(n.name || n.id) + '</button>').join('');
  let h = '<div class="pg-toolbar"><nav class="pg-switch pg-machine-tabs" aria-label="Machine">' + tabs + '</nav>'
    + (href ? '<a class="pg-btop" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">btop ↗</a>'
      : '<button type="button" class="pg-btop" disabled title="Terminal origin is not configured">btop ↗</button>') + '</div>'
    + '<div class="pg-telemetry-head"><h2>' + esc(chosen.name || chosen.id) + '<span> / telemetry</span></h2><p class="pg-age' + (m.stale ? ' pg-warn' : '') + '">'
    + (m.at === null ? 'No vitals received' : (m.stale ? 'Stale · last reading ' : 'Reading ') + Math.floor(m.age) + ' s ago') + '</p></div>'
    + '<div class="pg-gauges">' + gauge('CPU', m.cpu, reading(d.cpu?.mhz, ' MHz', 0), 'lane-0')
    + gauge('GPU', m.gpu, number(d.gpu?.vram_used) !== null ? bytes(d.gpu.vram_used) + ' / ' + bytes(d.gpu.vram_total) : 'no GPU reading', 'lane-1')
    + gauge('Memory', m.mem, bytes(d.mem?.used) + ' / ' + bytes(d.mem?.total), 'lane-2') + '</div><div class="pg-telemetry-grid">';
  h += panel('Performance', '<p class="pg-sub">Last 60 s · CPU / GPU: % · disk I/O: read + write, independent scale</p>'
    + ribbonSVG(performanceLanes(state, chosen.id, now), now / 1000, 6), 'pg-performance');
  h += panel('Network flow', '<div class="pg-flow-rates"><span>↓ <b>' + esc(rate(d.net?.rx_bps)) + '</b></span><span>↑ <b>' + esc(rate(d.net?.tx_bps))
    + '</b></span></div><canvas class="pg-wave" aria-hidden="true"></canvas><p class="pg-router">' + esc(reading(d.gw_ms)) + ' ms to router</p>', 'pg-flow');
  const fans = Array.isArray(d.temp?.fans_rpm) ? d.temp.fans_rpm.filter(n => number(n) !== null) : [];
  const sensor = number(d.temp?.cpu_c) !== null || number(d.temp?.gpu_c) !== null || fans.length;
  h += panel('Thermal', sensor ? row('CPU', reading(d.temp?.cpu_c, '°C')) + row('GPU', reading(d.temp?.gpu_c, '°C'))
    + row('Fans', fans.length ? fans.map(n => reading(n, '', 0)).join(' / ') + ' RPM' : '—') : '<p class="pg-empty">no sensor access</p>');
  h += panel('Storage', row('Root used', bytes(d.disk?.used) + ' / ' + bytes(d.disk?.total)) + row('Capacity', reading(m.disk, '%'))
    + row('Read', rate(d.disk?.read_bps)) + row('Write', rate(d.disk?.write_bps)));
  const sources = { gpu: 'GPU board', package: 'Package', battery: 'Battery discharge' };
  const source = Object.prototype.hasOwnProperty.call(sources, d.power?.source) ? sources[d.power.source] : null;
  h += panel('Power', number(d.power?.w) === null ? '<p class="pg-empty">no power reading</p>'
    : '<p class="pg-big">' + esc(reading(d.power.w, ' W')) + '</p><p class="pg-sub">' + esc(source || 'Source unknown') + '</p>');
  const cores = Array.isArray(d.cpu?.cores) ? d.cpu.cores : [];
  h += panel('Per-core load', cores.length ? '<div class="pg-cores">' + cores.map((p, i) => '<div><span>' + (i + 1) + '</span><meter min="0" max="100"'
    + (percent(p) !== null ? ' value="' + p + '"' : '') + ' aria-label="Core ' + (i + 1) + '"></meter><b>' + esc(reading(percent(p), '%', 0)) + '</b></div>').join('')
    + '</div>' : '<p class="pg-empty">—</p>');
  h += panel('System health', row('Memory pressure', ['normal', 'warn', 'critical'].includes(d.mem?.pressure) ? d.mem.pressure : '—')
    + row('Swap', bytes(d.mem?.swap_used) + ' / ' + bytes(d.mem?.swap_total))
    + row('Load averages', Array.isArray(d.load) && d.load.length === 3 ? d.load.map(n => reading(n, '', 2)).join(' / ') : '—')
    + row('Uptime', uptime(d.uptime_s)) + row('Battery', d.battery ? reading(percent(d.battery.pct), '%', 0)
      + (d.battery.charging === true ? ' · charging' : d.battery.charging === false ? ' · discharging' : '') : '—'), 'pg-health');
  return h + '</div>';
}
export function mount(el, ctx = {}) {
  const doc = el.ownerDocument, win = doc.defaultView;
  let state = null, machine = null;
  const now = () => ctx.now?.() ?? Date.now();
  el.classList.add('pg-telemetry');
  const motion = createMotion({ doc, win, reducedMotion: () => !!ctx.reducedMotion?.(), draw(time, reduced) {
    const canvas = el.querySelector('.pg-wave');
    const box = canvas?.getBoundingClientRect?.();
    const size = canvasSize(canvas, box?.width || canvas?.clientWidth || 480, box?.height || canvas?.clientHeight || 110, ctx.dpr?.());
    const m = telemetryModel(state, machine, now());
    if (size) drawWave(size.ctx, size.w, size.h, m.stale ? null : m.data.net, time, reduced);
  } });
  function render() {
    if (!state) return;
    if (!state.machines?.some(m => m.id === machine)) machine = state.machines?.[0]?.id ?? null;
    patchHTML(el, telemetryHTML(state, machine, now())); motion.redraw();
  }
  const click = e => {
    const button = e.target.closest('[data-machine-tab]');
    if (!button || !el.contains(button)) return;
    machine = button.dataset.machineTab; render();
  };
  el.addEventListener('click', click);
  return { render(s, dirty) {
    const first = state === null; state = s;
    if (first || !(dirty instanceof Set) || ['machines', 'hosts', 'ui'].some(k => dirty.has(k))) render();
  }, resize() { motion.redraw(); }, destroy() {
    motion.destroy(); el.removeEventListener('click', click); el.classList.remove('pg-telemetry'); el.innerHTML = '';
  } };
}
