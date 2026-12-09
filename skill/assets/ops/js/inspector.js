// The inspector (prototype #insp): details for an agent, an unrecorded process, a machine or an event.
// All data text goes through esc and every colour through hex. The machine `host` field is never read.
import { esc as escDefault, hex as hexDefault, MB, pct } from './fmt.js';
import { norm, PROV } from './provenance.js';
import { hookMachines, hookLines, drawnHookEdges } from './store.js';
import { machineOf, hostOf } from './views.js';
import { worktreesOf } from './derive.js';

const KIND = { coord: 'Claude coordinator', merge: 'Claude merger', plan: 'Claude planning', build: 'Claude builder',
  codex: 'Codex lane', agy: 'agy first pass', verify: 'Claude review', agent: 'Agent', subagent: 'Claude subagent', human: 'Person' };
const HARN = { claude: 'Claude', codex: 'Codex', agy: 'agy', person: 'Person' };
const STC = { review: '#ffd21f', wait: '#ff7a2f', idle: '#5d678f', off: '#5d678f', check: '#6d7bd0' };

export const harnessOf = kind => (kind === 'codex' ? 'codex' : kind === 'agy' ? 'agy' : kind === 'human' ? 'person' : 'claude');

// The harness glyph: circle Claude, hexagon Codex, diamond agy, square person. Inferred nodes get a dashed orange outline.
export function shapeSVG(harness, fill, inferred) {
  const f = hexDefault(fill);
  const at = 'class="shp" fill="' + f + '" stroke="' + (inferred ? '#ff7a2f' : '#0b0b0b') + '" stroke-width="' + (inferred ? 1.3 : 1) + '"'
    + (inferred ? ' stroke-dasharray="2 1.4"' : '');
  let el;
  if (harness === 'codex') {
    const p = [0, 1, 2, 3, 4, 5].map(k => { const t = Math.PI / 3 * k + Math.PI / 6; return (5.8 * Math.cos(t)).toFixed(2) + ',' + (5.8 * Math.sin(t)).toFixed(2); }).join(' ');
    el = '<polygon points="' + p + '" ' + at + '/>';
  } else if (harness === 'agy') el = '<rect x="-4.1" y="-4.1" width="8.2" height="8.2" transform="rotate(45)" ' + at + '/>';
  else if (harness === 'person') el = '<rect x="-4.7" y="-4.7" width="9.4" height="9.4" ' + at + '/>';
  else el = '<circle r="5.2" ' + at + '/>';
  return '<svg class="sh" viewBox="-6.5 -6.5 13 13" aria-hidden="true">' + el + '</svg>';
}

export function sameRef(a, b) {
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === 'machine') return a.id === b.id;
  if (a.type === 'event') return a.id === b.id;
  if (a.type === 'worktree') return a.machine === b.machine && a.id === b.id;
  return a.machine === b.machine && a.name === b.name;
}

const pad2 = n => String(n).padStart(2, '0');
const hms = s => { const d = new Date(s * 1000); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()); };
const hm = s => { const d = new Date(s * 1000); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };
const num = v => typeof v === 'number' && Number.isFinite(v);

function ctxOf(state, deps) {
  const e = (deps && deps.esc) || escDefault, h = (deps && deps.hex) || hexDefault;
  const machines = Array.isArray(state && state.machines) ? hookMachines(state) : [];
  const colour = m => h(m.color, machines.indexOf(m));
  const row = (k, v) => '<div class="row"><span>' + e(k) + '</span><b>' + v + '</b></div>';
  return { e, h, machines, colour, row };
}

function provBlock(c, prov, reason) {
  const p = norm(prov), cls = p === 'inferred' ? 'dsh' : p === 'reported' ? 'decl' : 'obs';
  return '<h4>Provenance</h4><span class="pvb ' + cls + '">' + c.e(PROV[p].label) + '</span> <span class="pvt">'
    + c.e(PROV[p].text) + (reason ? ' ' + c.e(reason) : '') + '</span>';
}

function eventsBlock(c, state, host, title) {
  const log = Array.isArray(state.log) ? state.log : [];
  const evs = [];
  for (let i = log.length - 1; i >= 0 && evs.length < 8; i--) if (log[i] && machineOf(state, log[i].host) === host) evs.push(log[i]);
  return '<h4>' + c.e(title) + '</h4><ul class="evl">' + (evs.length ? evs.map(x => '<li><time>' + (num(x.ts) ? hms(x.ts) : '--:--:--')
    + '</time><span>#' + c.e(x.id) + ' ' + c.e(x.kind) + '</span><span class="dd">' + (norm(x.provenance) === 'inferred' ? '<span class="inf-t">≈ </span>' : '')
    + c.e(x.text) + '</span></li>').join('') : '<li><span>No recent events</span></li>') + '</ul>';
}

const latestPulse = (state, test) => {
  const ps = Array.isArray(state.pulses) ? state.pulses : [];
  for (let i = ps.length - 1; i >= 0; i--) if (test(ps[i])) return ps[i];
  return null;
};
const sourceLine = (c, id, kind) => (id == null ? '' : '<div class="src"><b>source event #' + c.e(id) + '</b>' + (kind ? ' · ' + c.e(kind) : '') + '</div>');
const hookBlock = (c, a, deps) => hookLines(a, typeof deps?.now === 'function' ? deps.now() : deps?.now).map(line => c.row('Hook metadata', c.e(line))).join('')
  + c.row('Hook state', 'Older state is outside the history window.');
const linksBlock = (c, state, m, a, group = 'agents') => {
  const drawn = drawnHookEdges(state), id = JSON.stringify([m.id, group, a.name]);
  const edges = drawn.filter(e => e.from === id || e.to === id);
  return '<h4>Observed links</h4><div class="gl">' + (edges.length ? edges.map(e => c.e(e.type + ' · observed')).join('<br>') : (drawn.length ? 'No observed links for this identifier in the retained history window' : 'No observed links in this history window')) + '. Older state is outside the history window.</div>';
};
const head = (c, glyph, name, badge, cls) => '<div class="ih">' + glyph + '<h2>' + c.e(name) + '</h2>' + (badge || '')
  + '<button type="button" class="x" data-close aria-label="Close inspector">×</button></div>' + (cls ? '<div class="ik">' + cls + '</div>' : '');

function agentHTML(c, state, m, a, ref, deps) {
  const col = a.status === 'busy' ? c.colour(m) : c.h(STC[a.status] || '#5d678f');
  const basis = a.basis && typeof a.basis === 'object' ? a.basis : { basis: a.provenance, reason: null };
  const inf = norm(basis.basis) === 'inferred';
  const badge = a.badge && typeof a.badge === 'object' ? a.badge : { text: a.status, title: null };
  const ps = Array.isArray(a.procs) ? a.procs : [];
  const cpu = ps.reduce((t, p) => t + (num(p.cpu) ? p.cpu : 0), 0), rss = ps.reduce((t, p) => t + (num(p.rss) ? p.rss : 0), 0);
  const n = ps.reduce((t, p) => t + (num(p.procs) ? p.procs : num(p.n) ? p.n : 1), 0);
  const harness = harnessOf(a.kind);
  const pulse = ref.eventId != null ? { id: ref.eventId } : latestPulse(state, p => p && machineOf(state, p.host) === m.id && p.agent === a.name);
  return head(c, shapeSVG(harness, col, inf), a.name,
    '<span class="s-' + c.e(a.status) + '" data-c="' + col + '"><span class="st' + (inf ? ' inf-b' : '') + '"' + (badge.title ? ' title="' + c.e(badge.title) + '"' : '') + '>'
      + c.e(badge.text) + '</span></span>',
    c.e(a.kindLabel || KIND[a.kind] || a.kind || 'agent') + (a.hookOnly ? ' · observed hook identifier; no recorded role' : ' · role from the record, not a live stage'))
    + sourceLine(c, pulse && pulse.id, pulse && pulse.kind)
    + c.row('Machine', '<i class="dot" data-bg="' + c.colour(m) + '"></i>' + c.e(m.name || m.id) + (m.os ? ' · ' + c.e(m.os) : ''))
    + c.row('Harness', c.e(HARN[harness]))
    + hookBlock(c, a, deps)
    + c.row('Task', c.e(a.title || 'none recorded'))
    + (a.desc ? c.row('Notes', c.e(a.desc)) : '')
    + c.row('Process', harness === 'person' ? 'none (a person)' : ps.length ? c.e(Math.round(cpu) + '% CPU · ' + MB(rss) + ' · ' + n + ' processes')
      : 'no matching process')
    + c.row('Model', 'not reported') + c.row('Worktree', 'See the worktree groups in Agent Activity')
    + '<h4>Context window</h4><div class="gl">' + (harness === 'person' ? 'not applicable' : harness === 'agy' ? 'agy does not report context' : 'See Accounts: Context per session') + '</div>'
    + provBlock(c, basis.basis, basis.reason)
    + (a.hookOnly ? '' : '<div class="pvt">Record: reported, from the coordinator records.</div>')
    + linksBlock(c, state, m, a)
    + eventsBlock(c, state, m.id, 'Last 8 events on ' + (m.name || m.id));
}

function unrecordedHTML(c, state, m, u, deps) {
  const p = u.proc && typeof u.proc === 'object' ? u.proc : {};
  return head(c, shapeSVG(harnessOf(p.tool === 'codex' ? 'codex' : p.tool === 'agy' ? 'agy' : 'build'), '#c9d0f0', true), u.name,
    '<span class="pvb dsh">≈ not in records</span>', 'a running process no record names')
    + c.row('Machine', '<i class="dot" data-bg="' + c.colour(m) + '"></i>' + c.e(m.name || m.id))
    + c.row('Tool', c.e(u.tool || p.tool || 'unknown'))
    + c.row('Process', c.e((num(p.cpu) ? Math.round(p.cpu) + '% CPU' : '? CPU') + (num(p.rss) ? ' · ' + MB(p.rss) : '') + (num(p.n) ? ' · ' + p.n + ' processes' : '')))
    + hookBlock(c, u, deps)
    + provBlock(c, 'inferred', 'The process is observed; that it is an agent is inferred.')
    + linksBlock(c, state, m, u, 'unrecorded');
}

function machineHTML(c, state, m) {
  const x = m.metrics && typeof m.metrics === 'object' ? m.metrics : null, sys = x && x.sys && typeof x.sys === 'object' ? x.sys : {};
  const host = hostOf(state, m.id);
  const pulse = latestPulse(state, p => p && machineOf(state, p.host) === m.id);
  const agents = Array.isArray(m.agents) ? m.agents : [];
  const stale = host && host.stale ? '<span class="stale-t">stale since ' + (num(host.staleSince) ? hm(host.staleSince) : '?') + '</span>' : '';
  return head(c, '<i class="dot big" data-bg="' + c.colour(m) + '"></i>', m.name || m.id, stale,
    c.e([m.os, m.role].filter(Boolean).join(' · ')))
    + sourceLine(c, pulse && pulse.id, pulse && pulse.kind)
    + c.row('Sample', x && x.ok ? 'answered' : 'did not answer')
    + (x && x.ok ? c.row('CPU', c.e(pct(sys.cpu_pct) + (num(x.cores) ? ' · ' + x.cores + ' cores' : '') + (Array.isArray(x.load) && num(x.load[0]) ? ' · load ' + x.load[0].toFixed(1) : '')))
      + c.row('Memory', c.e(pct(x.mem_used_pct) + (num(x.mem_total) ? ' of ' + MB(x.mem_total) : ''))) : '')
    + (host ? c.row('Collector', c.e(host.stale ? 'stale' : host.sampleFresh ? 'fresh sample' : 'no fresh sample')) : '')
    + c.row('Agents', agents.length ? c.e(agents.map(a => a.name).join(', ')) : 'none recorded')
    + provBlock(c, 'reported', 'Readings are observed from the latest sample.')
    + eventsBlock(c, state, m.id, 'Last 8 events');
}

function eventHTML(c, state, ev) {
  const mid = machineOf(state, ev.host), m = c.machines.find(x => x.id === mid);
  const inf = norm(ev.provenance) === 'inferred';
  return head(c, '<i class="dot big" data-bg="' + (m ? c.colour(m) : '#5d678f') + '"></i>', 'Event #' + ev.id, '', c.e(ev.kind))
    + sourceLine(c, ev.id, ev.kind)
    + c.row('Machine', c.e(m ? m.name || m.id : 'unknown machine'))
    + c.row('Time', num(ev.ts) ? hms(ev.ts) : '?')
    + c.row('Detail', (inf ? '<span class="inf-t">≈ </span>' : '') + c.e(ev.text))
    + provBlock(c, ev.provenance);
}

// ref: {type:'agent'|'unrecorded', machine, name, eventId?} | {type:'machine', id} | {type:'event', id}. null when not found.
export function inspectorHTML(state, ref, deps) {
  if (!state || !ref || typeof ref !== 'object') return null;
  const c = ctxOf(state, deps);
  if (ref.type === 'worktree') {
    const w = worktreesOf(state, ref.machine).find(w => w.id === ref.id);
    if (!w) return null;
    const now = typeof deps?.now === 'function' ? deps.now() : deps?.now;
    const age = num(now) && num(w.head_mtime) ? Math.max(0, now / 1000 - w.head_mtime) : null;
    const ageLabel = age === null ? 'age unknown' : age < 60 ? Math.floor(age) + 's' : age < 3600 ? Math.floor(age / 60) + 'm'
      : age < 86400 ? Math.floor(age / 3600) + 'h' : Math.floor(age / 86400) + 'd';
    return head(c, '', w.name, '', 'Worktree') + c.row('Repo', c.e(w.repo)) + c.row('Folder', c.e(w.name))
      + c.row(w.detached ? 'Detached' : 'Branch', c.e(w.detached ? '@' + w.detached : w.branch || 'unknown'))
      + c.row('Kind', c.e(w.kind)) + c.row('Missing', w.missing ? 'yes' : 'no')
      + c.row('Linked agents', w.agents.length ? c.e(w.agents.map(a => a.name).join(', ')) : 'none')
      + c.row('Age', c.e(ageLabel));
  }
  if (ref.type === 'event') {
    const ev = (Array.isArray(state.log) ? state.log : []).find(x => x.id === ref.id);
    return ev ? eventHTML(c, state, ev) : null;
  }
  const m = c.machines.find(x => x.id === (ref.type === 'machine' ? ref.id : ref.machine));
  if (!m) return null;
  if (ref.type === 'machine') return machineHTML(c, state, m);
  if (ref.type === 'agent') {
    const a = (Array.isArray(m.agents) ? m.agents : []).find(x => x.name === ref.name);
    return a ? agentHTML(c, state, m, a, ref, deps) : null;
  }
  if (ref.type === 'unrecorded') {
    const u = (Array.isArray(m.unrecorded) ? m.unrecorded : []).find(x => x.name === ref.name);
    return u ? unrecordedHTML(c, state, m, u, deps) : null;
  }
  return null;
}

// Shared by the sheet and pipeline pop-out. Keep the original page position until the
// last card closes, including when a pop-out is above an already open inspector.
const scrollLocks = new WeakMap();
export function lockCardScroll(doc) {
  const root = doc.documentElement, win = doc.defaultView;
  let lock = scrollLocks.get(doc);
  if (!lock) {
    lock = { x: win.scrollX || 0, y: win.scrollY || 0, count: 0 };
    scrollLocks.set(doc, lock);
    root.style.setProperty('--card-scroll-top', -lock.y + 'px');
    root.style.setProperty('--card-scroll-left', -lock.x + 'px');
    root.classList.add('card-open');
  }
  lock.count++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--lock.count) return;
    root.classList.remove('card-open');
    root.style.removeProperty('--card-scroll-top');
    root.style.removeProperty('--card-scroll-left');
    scrollLocks.delete(doc);
    win.scrollTo({ left: lock.x, top: lock.y, behavior: 'instant' });
  };
}

// iOS need not synthesize click on plain backdrops. Own an outside pointer
// gesture from press through release, and consume its later compatibility click.
// A scroll, cancellation, second finger or excursion of 8px disqualifies a tap.
export function bindOutsideCard(card, isOpen, close, target = card.ownerDocument) {
  let press = null, suppressClick = false;
  const consume = e => { e.preventDefault(); e.stopImmediatePropagation(); };
  const outside = e => !card.contains(e.target);
  const moved = e => Math.hypot(e.clientX - press.x, e.clientY - press.y) >= 8;
  const down = e => {
    suppressClick = false;
    if (!isOpen()) { press = null; return; }
    if (press) {
      press.cancelled = true;
      press.ids.add(e.pointerId);
      if (press.outside || outside(e)) consume(e);
      return;
    }
    if (e.button !== undefined && e.button !== 0) return;
    press = { ids: new Set([e.pointerId]), x: e.clientX, y: e.clientY, outside: outside(e), cancelled: false };
    if (press.outside) consume(e);
  };
  const move = e => {
    if (!press || !press.ids.has(e.pointerId)) return;
    if (moved(e)) press.cancelled = true;
    if (press.outside) consume(e);
  };
  const end = e => {
    if (!press || !press.ids.has(e.pointerId)) return;
    const tap = e.type === 'pointerup' && !press.cancelled && !moved(e) && press.outside && outside(e);
    suppressClick = press.outside || outside(e);
    if (press.outside || outside(e)) consume(e);
    press.ids.delete(e.pointerId);
    if (!press.ids.size) press = null;
    if (tap && isOpen()) close();
  };
  const scroll = () => { if (press) press.cancelled = true; };
  const click = e => {
    // Keyboard/assistive clicks have detail 0 and do not belong to a pointer.
    if (suppressClick && e.detail !== 0) { suppressClick = false; consume(e); return; }
    if (isOpen() && outside(e)) { consume(e); close(); }
  };
  const bindings = [['pointerdown', down], ['pointermove', move], ['pointerup', end],
    ['pointercancel', end], ['scroll', scroll], ['click', click]];
  const options = { capture: true, passive: false };
  for (const [name, handler] of bindings) target.addEventListener(name, handler, options);
  return () => { for (const [name, handler] of bindings) target.removeEventListener(name, handler, options); };
}

// Inspector and Holo share the visible viewport, including WebKit viewport shifts.
const cardViewports = new WeakMap();
export function bindCardViewport(doc) {
  let entry = cardViewports.get(doc);
  if (!entry) {
    const win = doc.defaultView, root = doc.documentElement;
    const header = doc.querySelector?.('#hdr');
    const update = () => {
      const view = win.visualViewport;
      const values = { '--card-vw': view?.width ?? win.innerWidth, '--card-vh': view?.height ?? win.innerHeight,
        '--card-vx': view?.offsetLeft ?? 0, '--card-vy': view?.offsetTop ?? 0,
        '--card-header-height': header?.getBoundingClientRect().height ?? 48 };
      for (const [key, value] of Object.entries(values)) if (Number.isFinite(value)) root.style.setProperty(key, value + 'px');
    };
    const observer = header && win.ResizeObserver ? new win.ResizeObserver(update) : null;
    observer?.observe(header);
    win.addEventListener('resize', update);
    win.visualViewport?.addEventListener('resize', update);
    win.visualViewport?.addEventListener('scroll', update);
    update();
    entry = { count: 0, destroy() {
      observer?.disconnect(); win.removeEventListener('resize', update);
      win.visualViewport?.removeEventListener('resize', update); win.visualViewport?.removeEventListener('scroll', update);
      for (const key of ['--card-vw', '--card-vh', '--card-vx', '--card-vy', '--card-header-height']) root.style.removeProperty(key);
    } };
    cardViewports.set(doc, entry);
  }
  entry.count++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--entry.count === 0) { entry.destroy(); cardViewports.delete(doc); }
  };
}

// DOM: el is #insp (role dialog). ctx.selected() is the open ref; ctx.openInspector(null) closes it.
export function mount(el, ctx) {
  const doc = el.ownerDocument, win = doc.defaultView;
  const unbindViewport = bindCardViewport(doc);
  el.setAttribute('role', 'dialog');
  el.setAttribute('tabindex', '-1');
  el.hidden = true;
  let shown = null;
  let unlock = null;
  const syncLock = () => {
    const sheet = !el.hidden && win.innerWidth < 900;
    el.setAttribute('aria-modal', String(sheet));
    if (sheet && !unlock) unlock = lockCardScroll(doc);
    else if (!sheet && unlock) { unlock(); unlock = null; }
  };
  win.addEventListener('resize', syncLock);
  const onClick = ev => { if (ev.target.closest('[data-close]')) ctx.openInspector(null); };
  el.addEventListener('click', onClick);
  const ownsOverlay = () => !el.hidden && el.getAttribute('aria-modal') === 'true'
    && ![...doc.querySelectorAll('[aria-modal="true"]')].some(other => {
      if (other === el) return false;
      for (let node = other; node; node = node.parentElement) if (node.hidden) return false;
      return true; // Pop-outs own their input above the inspector sheet.
    });
  const unbindOutside = bindOutsideCard(el, ownsOverlay, () => ctx.openInspector(null));
  return {
    render(state) {
      const ref = ctx.selected();
      const html = ref ? inspectorHTML(state, ref, { esc: ctx.esc, hex: ctx.hex, now: ctx.now }) : null;
      if (html == null) {
        if (!el.hidden) { el.hidden = true; el.innerHTML = ''; }
        shown = null;
        syncLock();
        return;
      }
      if (html !== shown) {
        const hadFocus = el.contains(doc.activeElement);
        const closeFocused = hadFocus && doc.activeElement === el.querySelector('[data-close]');
        el.innerHTML = html;
        shown = html;
        if (hadFocus) (closeFocused ? el.querySelector('[data-close]') || el : el).focus({ preventScroll: true });
      }
      el.setAttribute('aria-label', 'Inspector: ' + (ref.name || ref.id));
      if (el.hidden) {
        el.hidden = false;
        if (ref.kbd) { const b = el.querySelector('[data-close]'); if (b) b.focus({ preventScroll: true }); }
      }
      syncLock();
    },
    resize() {},
    destroy() {
      unbindOutside();
      unbindViewport();
      if (unlock) { unlock(); unlock = null; }
      el.removeAttribute('aria-modal');
      win.removeEventListener('resize', syncLock);
      el.removeEventListener('click', onClick); el.innerHTML = ''; el.hidden = true;
    },
  };
}
