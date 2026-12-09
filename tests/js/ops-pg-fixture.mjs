// Entirely invented readings using the shared machines/network contract.
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
export const NOW = 1800000060000;
export const vitals = (pct = 48) => ({ v: 1, cpu: { pct, cores: [10, 35, 70, 0], mhz: 3200 },
  mem: { used: 8 * 2 ** 30, total: 32 * 2 ** 30, pressure: 'normal', swap_used: 0, swap_total: 2 ** 30 },
  disk: { used: 120 * 2 ** 30, total: 512 * 2 ** 30, read_bps: 500000, write_bps: 100000 },
  net: { rx_bps: 2500000, tx_bps: 120000 }, temp: { cpu_c: 52, gpu_c: 47, fans_rpm: [1200] },
  gpu: { kind: 'nvidia', util_pct: 36, vram_used: 2 ** 30, vram_total: 8 * 2 ** 30 },
  power: { w: 56, source: 'gpu' }, battery: null, gw_ms: 2, uptime_s: 93784, load: [1.2, 1.4, 0.9] });
export const envelope = (id, ts, data = vitals(), host = 'wire-a') => ({ v: 1, id, kind: 'host.vitals', host_id: host,
  ts, ts_ingest: ts, provenance: 'observed', data });
export function fixture() {
  let s = initial();
  s = reduce(s, { type: 'live', now: NOW, body: { machines: [
    { id: 'alpha', name: 'Alpha', color: '#00e5ff' }, { id: 'beta', name: 'Beta', color: '#ff2bd6' },
    { id: 'gamma', name: 'Gamma', color: '#a6ff00' }], network: { tailnet: {
    at: NOW / 1000, funnel_off: true, serve_tailnet_only: true, health: [],
    netcheck: { udp: true, nat: 'easy', relays: [{ label: 'Relay 1', ms: 23 }] }, peers: [
      { machine: 'alpha', online: true, last_seen: NOW / 1000, path: 'direct', relay: null, ms: 4, rx_bps: 2000, tx_bps: 1000, key_expiry_days: 30, version: '1.2' },
      { machine: 'beta', online: true, last_seen: NOW / 1000, path: 'relay', relay: 'Relay 1', ms: 28, rx_bps: 3000, tx_bps: 4000, key_expiry_days: null, version: null },
      { machine: 'gamma', online: false, last_seen: NOW / 1000 - 600, path: 'none', relay: null, ms: null, rx_bps: 0, tx_bps: 0, key_expiry_days: 2, version: '1.2' },
    ] } } } }, {});
  return reduce(s, { type: 'snapshot', now: NOW, body: { store_id: 'fixture-store', last_id: 100,
    hosts: { 'wire-a': { machine_id: 'alpha', stale: false, vitals: Array.from({ length: 7 }, (_, i) => envelope(i + 1, NOW / 1000 - 60 + i * 10, vitals(30 + i * 5))) },
      'wire-b': { machine_id: 'beta', stale: false, vitals: [envelope(80, NOW / 1000, { v: 1, gw_ms: 8 }, 'wire-b')] } } } }, {});
}
