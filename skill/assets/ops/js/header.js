// Header: "N agents", the feed pill, counters, data age and the accounts chip slot (contract §5).
// /ops gets the full header; focused views get a one-line status strip with no navigation.
import { esc as escDefault, ago, withKey } from './fmt.js';
import { counters, emptyText } from './derive.js';
import { LIVE_MS } from './feed.js';
import { AREAS } from './tiers.js';
import { mountTokenMeter, tokenMeterHTML } from './accounts-panel.js';
import { mount as mountInbox } from './inbox.js';

export const PILLS = Object.freeze({
  live: Object.freeze({ id: 'live', label: 'Live', title: `Events stream from the collector; machines poll every ${LIVE_MS / 1000} s.` }),
  snapshot: Object.freeze({ id: 'snapshot', label: 'Snapshot', title: `Polling /live.json every ${LIVE_MS / 1000} s; the event feed has not answered yet.` }),
  off: Object.freeze({ id: 'off', label: 'Collector off', title: emptyText.collectorOff }),
  stale: Object.freeze({ id: 'stale', label: 'Stale', title: 'No fresh data from the server for a while.' }),
});
const STALE_MS = 45000; // Keep the existing server freshness grace period.

export function pill(state, nowMs) {
  const s = state || {};
  if (!Number.isFinite(s.liveAt) || nowMs - s.liveAt > STALE_MS) return PILLS.stale;
  if (s.collector === true) return PILLS.live;
  if (s.collector === false) return PILLS.off;
  return PILLS.snapshot;
}

// The age of the machine readings: `updated` (the server's sample time), else when the page received them.
export function ageText(state, nowMs) {
  const s = state || {};
  const t = typeof s.updated === 'string' ? Date.parse(s.updated) : NaN;
  const at = Number.isFinite(t) ? t : Number.isFinite(s.liveAt) ? s.liveAt : NaN;
  if (!Number.isFinite(at)) return 'no data yet';
  return 'updated ' + ago(Math.max(0, Math.round((nowMs - at) / 1000)));
}

const pad2 = n => String(n).padStart(2, '0');
export const clock = ms => { const d = new Date(ms); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()); };

const staleHosts = s => Object.values((s && s.hosts) || {}).filter(h => h && h.stale).length;
const staleText = n => (n ? n + (n === 1 ? ' host stale' : ' hosts stale') : '');
const phrase = s => (s && s.network && typeof s.network.phrase === 'string' && s.network.phrase) || '';

// Every value the header shows, so render() can update text without rebuilding (the accounts chip lives inside).
export function parts(state, nowMs) {
  const c = counters(state);
  const p = pill(state, nowMs);
  return { pill: p, recorded: c.all - c.notInRecords, c, clock: clock(nowMs), age: ageText(state, nowMs),
    stale: staleText(staleHosts(state)), phrase: phrase(state) };
}

const COUNTERS = [
  ['all', 'agents', 't-all', 'Every agent and unrecorded process'],
  ['busy', 'busy', 't-busy', null],
  ['review', 'review', 't-rev', null],
  ['wait', 'waiting', 't-wait', null],
  ['idle', 'idle', 't-idle', null],
  ['off', 'not running', 't-off', null],
  ['check', 'check', 't-chk', null],
  ['other', 'other', 't-oth', 'Not in records, or a status the page does not know'],
];

const pillHTML = (p, e) => '<span class="pill p-' + p.id + '" data-hk="pill" title="' + e(p.title) + '">' + e(p.label) + '</span>';
const tokenSlot = () => '<span class="token-meter-slot">' + tokenMeterHTML() + '</span>';
const inboxSlot = () => '<span class="inbox-slot"></span>';

export function headerHTML(state, nowMs, opts) {
  const o = opts || {}, e = o.esc || escDefault;
  const v = parts(state, nowMs);
  const tot = COUNTERS.map(([k, label, cls, title]) =>
    '<div class="' + cls + (v.c[k] ? '' : ' z') + '"' + (title ? ' title="' + e(title) + '"' : '') + '><b data-t="' + k + '">' + v.c[k]
    + '</b><span>' + e(label) + '</span></div>').join('');
  const links = AREAS.map(a => '<a href="' + e(a === 'network' || a === 'accounts' ? withKey('/view/machines#' + a, o.search) : withKey('/view/' + a, o.search)) + '">' + e(a) + '</a>').join('');
  return '<div class="ttlblk">' + tokenSlot() + '<h1><span class="h-a" data-hk="title">' + v.recorded + ' agents</span><span class="h-l" data-hk="phrase">'
    + (v.phrase ? ' on ' + e(v.phrase) : '') + '</span></h1>'
    + '<div class="sub1">' + pillHTML(v.pill, e) + '<span class="clock" data-hk="clock">' + v.clock + '</span>'
    + '<span class="age" data-hk="age">' + e(v.age) + '</span><span class="stl" data-hk="stale">' + e(v.stale) + '</span></div></div>'
    + '<div class="tot" data-hk="tot">' + tot + '</div>'
    // The accounts chip shares the right-hand column with the page label, so it never pushes the view links to a new row.
    + '<div class="opt"><span class="oh">' + inboxSlot() + '<span class="acct-slot" id="hdr-acct"></span><span class="on">Ops · Option D</span></span>'
    + '<span class="lk">' + links + '</span></div>';
}

// The focused views' header: one line, status only (no links to other views).
// opts.feed === false (/view/terminal loads no data): only the view name and the clock, no feed status.
export function stripHTML(state, nowMs, opts) {
  const o = opts || {}, e = o.esc || escDefault;
  if (o.feed === false) return tokenSlot() + '<span class="strip-t">' + e(o.view || '') + '</span><span class="clock" data-hk="clock">' + clock(nowMs) + '</span>' + inboxSlot();
  const v = parts(state, nowMs);
  return tokenSlot() + '<span class="strip-t">' + e(o.view || '') + '</span>' + pillHTML(v.pill, e)
    + '<span class="strip-n" data-hk="title">' + v.recorded + ' agents</span>'
    + '<span class="clock" data-hk="clock">' + v.clock + '</span><span class="age" data-hk="age">' + e(v.age) + '</span>'
    + '<span class="stl" data-hk="stale">' + e(v.stale) + '</span>' + inboxSlot();
}

// DOM: mount(el, ctx) -> {render, resize, destroy}. ctx adds {strip: boolean, search, onSlot(el), feed: boolean} to the contract ctx.
export function mount(el, ctx) {
  const strip = !!ctx.strip, e = ctx.esc || escDefault;
  el.classList.toggle('hdr', !strip);
  el.classList.toggle('hdr-strip', strip);
  el.innerHTML = strip ? stripHTML(null, ctx.now(), { esc: e, view: ctx.view, feed: ctx.feed }) : headerHTML(null, ctx.now(), { esc: e, search: ctx.search });
  const q = k => el.querySelector('[data-hk="' + k + '"]');
  const slot = el.querySelector('.token-meter-slot');
  const meter = slot ? mountTokenMeter(slot, ctx) : null;
  const inboxEl = el.querySelector('.inbox-slot');
  const inbox = inboxEl ? mountInbox(inboxEl, ctx) : null;
  const set = (k, text) => { const n = q(k); if (n && n.textContent !== text) n.textContent = text; };
  if (!strip && typeof ctx.onSlot === 'function') ctx.onSlot(el.querySelector('#hdr-acct'));
  let lastPill = '';
  return {
    render(state) {
      inbox?.render(state);
      const v = parts(state, ctx.now());
      set('title', v.recorded + ' agents');
      set('clock', v.clock);
      set('age', v.age);
      set('stale', v.stale);
      set('phrase', v.phrase ? ' on ' + v.phrase : '');
      if (v.pill.id !== lastPill) {
        const p = q('pill');
        if (p) { p.className = 'pill p-' + v.pill.id; p.textContent = v.pill.label; p.title = v.pill.title; }
        lastPill = v.pill.id;
      }
      if (!strip) {
        for (const [k] of COUNTERS) {
          const b = el.querySelector('[data-t="' + k + '"]');
          if (!b) continue;
          const t = String(v.c[k]);
          if (b.textContent !== t) b.textContent = t;
          b.parentNode.classList.toggle('z', !v.c[k]);
        }
      }
    },
    resize() {},
    destroy() { inbox?.destroy(); meter?.destroy(); el.innerHTML = ''; },
  };
}
