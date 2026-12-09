// Per-area mounting and the render-loop plumbing main.js uses (contract §5, §7).
// No DOM access of its own: elements, imports, stylesheets and frames are injected, so Node can test it.
import { withKey, hex, esc } from './fmt.js';

// The dirty keys render() receives (contract §5).
export const DIRTY = Object.freeze(['machines', 'agents', 'log', 'pulses', 'hosts', 'ui']);

export const DPR_CAP = 1.5;
export const dprOf = r => (Number.isFinite(r) && r > 0 ? Math.min(DPR_CAP, r) : 1);

// css: the module's own stylesheet, linked once it loads; null for shell modules styled by chrome.css.
const R = (id, module, opts, css = module) => Object.freeze({ id, module, css, opts: opts ? Object.freeze(opts) : null });

// header: 'full' on /ops; a status strip in focused views, with RL1's reciprocal links.
// fit: the legacy area marker; terminal and runlog use the viewport frame.
// scroll: other data views grow with their content; /ops keeps its own frame.
// feed: whether the page starts the (one) data feed; events: whether that feed opens /events (F10: the hub
// caps SSE clients, so only views that draw the stream hold one). A feed with events:false backfills
// history on the snapshot cycle for passive accounts usage; /view/terminal starts no feed at all.
const PLANS = {
  __proto__: null,
  ops: { header: 'full', fit: null, legend: true, inspector: true, feed: true, events: true,
    regions: [R('machines', 'machines'), R('pipeline', 'pipeline'), R('panels', 'panels'), R('dock', 'dock')] },
  machines: { header: 'strip', fit: 'machines', legend: false, inspector: true, feed: true, events: true,
    regions: [R('machines', 'machines-view', null, 'telemetry')] },
  network: { header: 'strip', fit: 'network', legend: false, inspector: false, feed: true, events: true,
    regions: [R('area', 'network')] },
  pipeline: { header: 'strip', fit: 'pipeline', legend: false, inspector: true, feed: true, events: true,
    regions: [R('pipeline', 'pipeline')] },
  runlog: { header: 'strip', fit: 'runlog', legend: false, inspector: true, feed: true, events: true,
    regions: [R('panels', 'panels', { only: ['log'], fill: true })] },
  graph: { header: 'strip', fit: 'graph', legend: false, inspector: true, feed: true, events: true,
    regions: [R('dock', 'dock', { fill: true })] },
  terminal: { header: 'strip', fit: 'terminal', legend: false, inspector: false, feed: false, events: false,
    regions: [R('area', 'terminal-view', null, null)] },
  accounts: { header: 'strip', fit: 'accounts', legend: false, inspector: false, feed: true, events: false,
    regions: [R('area', 'accounts-slot', null, null)] },
};

export function planFor(view) {
  const v = typeof view === 'string' && PLANS[view] ? view : 'ops';
  const p = PLANS[v];
  return Object.freeze({ view: v, header: p.header, fit: p.fit, legend: p.legend, inspector: p.inspector,
    scroll: v !== 'ops' && v !== 'pipeline' && v !== 'terminal' && v !== 'runlog', feed: p.feed, events: p.events, regions: Object.freeze(p.regions.slice()) });
}

// PW4: the Pipeline's drawn views, chosen by the URL hash (#board, #systems or #circuit). Board is the default.
export const PIPELINE_VIEWS = Object.freeze(['board', 'systems', 'circuit']);
const VIEW_NAMES = Object.freeze({ board: 'Board', systems: 'Systems', circuit: 'Circuit' });
export function pipelineViewOf(hash) {
  const v = typeof hash === 'string' && hash[0] === '#' ? hash.slice(1) : '';
  return PIPELINE_VIEWS.includes(v) ? v : 'board';
}
// The switch links are same-document fragments: choosing one fires hashchange, never a reload.
export function markPipelineView(root, view) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const v = pipelineViewOf('#' + view);
  for (const a of root.querySelectorAll('[data-pipeline-view]')) {
    if (a.dataset.pipelineView === v) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
}

// Native same-origin navigation keeps the focused pages usable in the app and in a browser.
export function viewLinkHTML(view, withKey, current) {
  if (view === 'pipeline') {
    const on = pipelineViewOf('#' + current);
    return '<nav class="pw-views" aria-label="Pipeline view">' + PIPELINE_VIEWS.map(v => '<a class="view-peer" href="'
      + esc(withKey('/view/pipeline') + '#' + v) + '" data-pipeline-view="' + v + '"' + (v === on ? ' aria-current="page"' : '')
      + '>' + VIEW_NAMES[v] + '</a>').join('') + '<a class="view-peer" href="' + esc(withKey('/view/runlog')) + '">Run Log</a></nav>';
  }
  const dest = view === 'pipeline' ? ['runlog', 'Run Log'] : view === 'runlog' ? ['pipeline', 'Pipeline'] : null;
  return dest ? '<a class="view-peer" href="' + esc(withKey('/view/' + dest[0])) + '">' + dest[1] + '</a>' : '';
}

// Ring's page drawing height derives only from width. Holo owns its aspect ratio in CSS.
export function graphFrame(width, contentWidth, rem) {
  const positive = (v, fallback) => Number.isFinite(v) && v > 0 ? v : fallback;
  const w = positive(width, 320), r = positive(rem, 16);
  return { height: Math.max(20 * r, w * .65) };
}

// Which dirty keys a state change touches. Slices are compared by reference (the store never mutates).
// The collector flag and its notice drive the empty state on the bus, log and graph, so they mark log and pulses.
const SLICES = [
  ['machines', ['machines', 'agents']], ['updated', ['machines']], ['liveAt', ['machines']],
  ['network', ['machines']], ['sessions', ['agents']], ['log', ['log']], ['breaks', ['log', 'hosts']],
  ['pulses', ['pulses']], ['hosts', ['hosts']], ['errors', ['hosts']], ['collector', ['log', 'pulses', 'hosts']],
  ['notice', ['log', 'pulses']], ['edges', ['agents']], ['awaiting', ['agents']],
  ['unknown', ['hosts']], ['hostMap', ['hosts']],
  ['vitals', ['machines']], ['tailnetHistory', ['machines']],
];
export function dirtyOf(prev, next) {
  const out = new Set();
  if (prev === next || !prev || !next) return out;
  for (const [k, keys] of SLICES) if (prev[k] !== next[k]) keys.forEach(x => out.add(x));
  return out;
}

// One requestAnimationFrame at a time. Nothing is requested or drawn while the page is hidden:
// a frame that lands while hidden is dropped, and the next request() (on visibilitychange) asks again.
export function createLoop({ raf, isHidden, frame }) {
  let pending = false, errors = 0;
  const tick = t => {
    pending = false;
    if (isHidden()) return;
    try { frame(t); } catch (e) { errors++; }
  };
  return {
    request() {
      if (pending || isHidden()) return;
      pending = true;
      raf(tick);
    },
    pending: () => pending,
    errors: () => errors,
  };
}

export const sheetHref = (name, search) => withKey('/ops/assets/' + name + '.css', search);

const NOOP = Object.freeze({ render() {}, resize() {}, destroy() {} });
const note = (el, html) => { if (el) el.innerHTML = '<p class="mod-missing" role="note">' + html + '</p>'; };

// Mounts each region of a plan by dynamic import. A failed import or a throwing mount leaves a small note
// in that region and a no-op handle, so one missing module never stops the page.
// io: {el(id) -> element|null, importer(name) -> Promise<module>, addSheet(name), ctx(region) -> ctx}
export async function mountRegions(plan, io) {
  const jobs = plan.regions.map(async r => {
    const el = io.el(r.id);
    if (!el) return null;
    let mod;
    try {
      mod = await io.importer(r.module);
      if (!mod || typeof mod.mount !== 'function') throw new Error('no mount');
    } catch (e) {
      note(el, 'module missing: ' + r.module + '.js');
      return { region: r, el, ...NOOP, missing: true };
    }
    try {
      if (r.css) io.addSheet(r.css);
      const h = mod.mount(el, io.ctx(r)) || {};
      return { region: r, el, missing: false,
        frame: typeof h.frame === 'function' ? h.frame.bind(h) : null,
        render: typeof h.render === 'function' ? h.render.bind(h) : NOOP.render,
        resize: typeof h.resize === 'function' ? h.resize.bind(h) : NOOP.resize,
        destroy: typeof h.destroy === 'function' ? h.destroy.bind(h) : NOOP.destroy };
    } catch (e) {
      note(el, r.module + '.js could not start (module missing or broken)');
      return { region: r, el, ...NOOP, missing: true };
    }
  });
  return (await Promise.all(jobs)).filter(Boolean);
}

// The page's one feed follows visibility: hidden -> feed.pause() (stream closed, polling stopped),
// visible -> feed.resume() and onVisible() (a full redraw). A page that starts hidden pauses at once.
// feed may be null (/view/terminal). Returns an unbind function.
export function bindVisibility(doc, feed, onVisible) {
  const call = fn => { if (feed && typeof feed[fn] === 'function') { try { feed[fn](); } catch (e) { /* ignore */ } } };
  const on = () => {
    if (doc.hidden) { call('pause'); return; }
    call('resume');
    if (typeof onVisible === 'function') onVisible();
  };
  doc.addEventListener('visibilitychange', on);
  if (doc.hidden) call('pause');
  return () => doc.removeEventListener('visibilitychange', on);
}

// CSP (style-src 'self', no 'unsafe-inline'): markup never carries style="". Modules write data-* hints and
// paint() applies them through the CSSOM. Colours always pass hex(); sizes are clamped 0-100 percent.
//   data-c / data-cc -> --c / --cc   data-bg -> background   data-w / data-h -> width / height (%)
export const PAINT_ATTRS = Object.freeze(['data-c', 'data-cc', 'data-bg', 'data-w', 'data-h']);
const PAINT_SEL = PAINT_ATTRS.map(a => '[' + a + ']').join(',');
const pctOf = v => { const n = Number(v); return (Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0) + '%'; };
function paintOne(n) {
  const d = n && n.dataset, st = n && n.style;
  if (!d || !st) return;
  if (d.c != null) st.setProperty('--c', hex(d.c));
  if (d.cc != null) st.setProperty('--cc', hex(d.cc));
  if (d.bg != null) st.background = hex(d.bg);
  if (d.w != null) st.width = pctOf(d.w);
  if (d.h != null) st.height = pctOf(d.h);
}
export function paint(root) {
  if (!root) return;
  paintOne(root);
  if (typeof root.querySelectorAll === 'function') for (const n of root.querySelectorAll(PAINT_SEL)) paintOne(n);
}

// host_id -> machine id is resolved by the store from /snapshot machine_id (F8): state.hosts is keyed by machine
// id, and every log entry, break, pulse and session carries `host` = its machine id, or null for a host with no
// mapping ("unknown machine"), plus `hostId`. DOM modules never map hosts themselves and never read /live.json's
// collector or host fields; these two helpers are the only way they look a machine's host up.
export function machineOf(state, host) {
  return typeof host === 'string' && host ? host : null;
}
export function hostOf(state, machineId) {
  const hosts = state && state.hosts;
  if (!hosts || typeof hosts !== 'object' || typeof machineId !== 'string') return null;
  const h = Object.prototype.hasOwnProperty.call(hosts, machineId) ? hosts[machineId] : null;
  return h && typeof h === 'object' ? h : null;
}
