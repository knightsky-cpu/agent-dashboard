// Pure projections of the shared vitals/tailnet contract. No legacy metrics fallbacks:
// an absent sensor is unknown, including on machines whose Overview has older metrics.
export const number = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const own = (o, k) => o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;
const ratio = (used, total) => number(used) !== null && number(total) > 0 ? number(used / total * 100) : null;
export const median = values => {
  const a = values.filter(v => number(v) !== null).sort((a, b) => a - b), i = Math.floor(a.length / 2);
  return !a.length ? null : a.length % 2 ? a[i] : a[i - 1] + (a[i] - a[i - 1]) / 2;
};
export function seriesFor(state, machine) {
  const host = own(state?.hosts, machine)?.hostId;
  return typeof host === 'string' && Array.isArray(own(state?.vitals, host))
    ? state.vitals[host].slice().sort((a, b) => a.ts - b.ts || a.id - b.id) : [];
}
export function vitalsModel(state, machine, now) {
  const series = seriesFor(state, machine), last = series.at(-1), data = last?.data || {};
  const age = last ? Math.max(0, now / 1000 - last.ts) : null;
  return { id: machine, data, series, at: last?.ts ?? null, age,
    stale: !last || age > 30 || own(state?.hosts, machine)?.stale === true,
    disk: ratio(data.disk?.used, data.disk?.total) };
}
export function networkModel(state, now) {
  const tailnet = state?.network?.tailnet, available = !!tailnet && Array.isArray(tailnet.peers);
  const machines = [...(state?.machines || []), ...(state?.presenceMachines || [])];
  const peers = available ? tailnet.peers : [];
  const nodes = machines.map(m => {
    const peer = peers.find(p => p?.machine === m.id) || null, vitals = vitalsModel(state, m.id, now);
    const gateway = vitals.stale ? null : number(vitals.data.gw_ms);
    return { ...m, peer, gateway, lan: gateway !== null && peer?.path === 'direct',
      path: ['direct', 'relay'].includes(peer?.path) ? peer.path : 'none' };
  });
  const history = (state?.tailnetHistory || []).filter(e => e.at >= now / 1000 - 60 && e.at <= now / 1000);
  const latency = nodes.map(m => ({ id: m.id, label: m.name || m.id, unit: 'ms',
    points: history.map(h => ({ ts: h.at, value: number((Array.isArray(h.peers) ? h.peers : []).find(p => p?.machine === m.id)?.ms) })) }));
  const latencyMax = Math.max(1, ...latency.flatMap(l => l.points.map(p => p.value ?? 0)));
  for (const lane of latency) lane.max = latencyMax;
  const changes = latency.flatMap(l => l.points.slice(1).flatMap((p, i) => p.value !== null && l.points[i].value !== null
    ? [Math.abs(p.value - l.points[i].value)] : []));
  const rates = key => {
    const readings = nodes.map(m => number(m.peer?.[key])).filter(v => v !== null);
    return readings.length ? readings.reduce((a, b) => a + b, 0) : null;
  };
  return { available, tailnet: available ? tailnet : null, nodes, latency,
    stale: available && (number(tailnet.at) === null || now / 1000 - tailnet.at > 60),
    routerMs: median(nodes.map(n => n.gateway)), rtt: median(nodes.map(n => number(n.peer?.ms))),
    jitter: changes.length ? changes.reduce((a, b) => a + b, 0) / changes.length : null,
    loss: null, rx: rates('rx_bps'), tx: rates('tx_bps') };
}
export function bytes(value) {
  if (number(value) === null) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const i = value > 0 ? Math.max(0, Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)))) : 0;
  return (value / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + units[i];
}
export const rate = value => number(value) === null ? '—' : bytes(value) + '/s';
export const reading = (value, unit = '', digits = 1) => number(value) === null ? '—' : value.toFixed(digits) + unit;
