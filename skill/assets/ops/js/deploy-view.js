// Read-only deployment compatibility from the mapped /snapshot state.
import { esc, ago } from './fmt.js';
import { hostOf } from './views.js';
import { patchHTML } from './patch-html.js';

const numeric = value => typeof value === 'string' && /^\d+(?:\.\d+)*$/.test(value);
const codeOK = value => typeof value === 'string' && /^[0-9a-f]{12}$/.test(value);
const harnesses = ['claude', 'codex', 'agy'];
const titles = { claude: 'Claude', codex: 'Codex', agy: 'agy' };
const own = (o, k) => o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : null;

// null means not comparable. Zero-padding makes 1, 1.0 and 1.0.0 equal.
export function compareVersions(a, b) {
  if (!numeric(a) || !numeric(b)) return null;
  const aa = a.split('.').map(BigInt), bb = b.split('.').map(BigInt);
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    const x = aa[i] ?? 0n, y = bb[i] ?? 0n;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const age = (ts, now) => Number.isFinite(ts) ? ago(Math.max(0, Math.floor(now / 1000 - ts))) : 'unknown';
function collectorStatus(code, expected) {
  if (code === '1') return { status: 'old', text: 'old collector' };
  if (!codeOK(code)) return { status: 'unknown', text: 'unknown' };
  if (!codeOK(expected)) return { status: 'unknown', text: 'unknown' };
  return code === expected ? { status: 'matches', text: 'matches' }
    : { status: 'differs', text: 'differs (' + code + ')' };
}

export function deployHTML(state, now = Date.now()) {
  const machines = [...(state?.machines || []), ...(state?.presenceMachines || [])];
  const rows = machines.map(m => ({ m, host: hostOf(state, m.id) }));
  const newest = {};
  for (const { host } of rows) for (const h of ['claude', 'codex']) {
    const v = own(host?.harness, h)?.version;
    if (numeric(v) && (newest[h] === undefined || compareVersions(v, newest[h]) > 0)) newest[h] = v;
  }
  const statuses = rows.map(({ host }) => collectorStatus(host?.collector?.code, state?.deploy?.collector_code));
  const differs = statuses.filter(s => s.status === 'differs').length;
  // Missing/legacy readings must never claim a complete matching rollout.
  const summary = rows.length && statuses.every(s => s.status === 'matches')
    ? 'All collectors match the hub' : differs + ' collectors differ';
  let html = '<div class="deploy-content"><p class="deploy-summary" role="status">' + summary + '</p>';
  if (!rows.length) return html + '<p class="pg-empty">No machines configured.</p></div>';
  html += '<div class="deploy-list">';
  rows.forEach(({ m, host }, i) => {
    const c = host?.collector, status = statuses[i];
    html += '<section class="deploy-row' + (host?.stale ? ' stale' : '') + '" data-deploy-machine="' + esc(m.id) + '">'
      + '<h3>' + esc(m.name || m.id) + '</h3><div class="deploy-collector"><span class="deploy-label">Collector</span>'
      + '<b class="deploy-' + status.status + '">' + status.text + '</b><small>'
      + (c ? esc(['Python ' + (c.python || '—'), c.os || '—', 'started ' + age(c.started_at, now)].join(' · ')) : '—')
      + '</small></div>';
    for (const h of harnesses) {
      // DV1's accepted session contract has no agy version reading.
      const reading = h === 'agy' ? null : own(host?.harness, h);
      const v = typeof reading?.version === 'string' && reading.version ? reading.version : null;
      const older = v !== null && compareVersions(v, newest[h]) === -1;
      html += '<div class="deploy-harness' + (older ? ' deploy-older' : '') + '" data-harness="' + h + '">'
        + '<span class="deploy-label">' + titles[h] + '</span><b>' + esc(v || '—') + '</b>'
        + (v ? '<small>seen ' + esc(age(reading.seen_at, now)) + '</small>' : '') + '</div>';
    }
    html += '</section>';
  });
  return html + '</div></div>';
}

export function mount(el, ctx = {}) {
  el.classList.add('pg-deploy');
  return {
    render(state) {
      // All attributes here belong to markup, with no painter or animation state.
      patchHTML(el, deployHTML(state, ctx.now?.() ?? Date.now()));
    },
    resize() {},
    destroy() { el.classList.remove('pg-deploy'); el.innerHTML = ''; },
  };
}
