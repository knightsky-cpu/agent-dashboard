// SP2: measured activity terrain. The projection, seven-thread ribbon, additive
// bloom and perspective floor follow the approved Spectrum prototype.
import { ACTIVITY_KINDS } from './store.js';
import { buildBoard, boardCard, boardCardHTML, paintBoardCard } from './board.js';
import { hostOf } from './views.js';
import { createRollupFeed } from './feed.js';
import { esc, hex } from './fmt.js';
import { patchHTML } from './patch-html.js';
import { bindTapGuard } from './tap.js';
export { ACTIVITY_KINDS };

const array = x => Array.isArray(x) ? x : [];
const finite = x => typeof x === 'number' && Number.isFinite(x);
const own = (o, k) => o && Object.hasOwn(o, k) ? o[k] : undefined;
const sessionModes = new WeakMap();
const clock = t => finite(t) ? new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'unknown';
export const busyPoints = busy => finite(busy) ? Math.min(8, Math.max(0, Math.round(busy))) : 0;
export const ridgeHeight = (events, max) => !finite(events) ? null : events < 3 ? .075
  : .075 + .925 * Math.min(1, events / Math.max(3, max));
export const LIVE_WAVE_FLOOR = 4;
export const LIVE_IDLE_AMPLITUDE = .04;
export const LIVE_IDLE_WAVELENGTH = 15;
export const waveKernel = dt => Math.abs(dt) >= 3 ? 0 : (1 + Math.cos(Math.PI * dt / 3)) / 2;
export const waveValue = (events, at) => events.reduce((sum, e) => sum + waveKernel(at-e[0]), 0);
export const liveWaveHeight = (value, peak) => .075 + .925 * Math.min(1, value / Math.max(LIVE_WAVE_FLOOR, peak));

// Between support boundaries a sum of raised cosines is one sinusoid plus a
// constant. Check its maximum and both ends, rather than quantizing the peak.
function wavePeak(events, first, last) {
  if (last < first) return 0;
  const w = Math.PI/3, edges = [];
  let n = 0, a = 0, b = 0, peak = 0;
  const change = (x, sign) => { n += sign; a += sign*Math.cos(w*x); b += sign*Math.sin(w*x); };
  for (const [at] of events) {
    const x = at-first;
    if (x-3 <= 0 && x+3 > 0) change(x,1);
    if (x-3 > 0 && x-3 < last-first) edges.push([x-3,x,1]);
    if (x+3 > 0 && x+3 < last-first) edges.push([x+3,x,-1]);
  }
  edges.sort((a,b) => a[0]-b[0]); edges.push([last-first,0,0]);
  let left = 0;
  for (const [right, x, sign] of edges) {
    const value = t => (n + a*Math.cos(w*t) + b*Math.sin(w*t))/2;
    peak = Math.max(peak, value(left), value(right));
    const phase = Math.atan2(b,a)/w, top = phase + 6*Math.ceil((left-phase)/6);
    if (top <= right) peak = Math.max(peak,(n+Math.hypot(a,b))/2);
    change(x,sign); left = right;
  }
  return peak;
}

export function buildLiveSpectrum(state, nowMs) {
  const board = buildBoard(state, nowMs), current = Math.floor(nowMs/1000), now = nowMs/1000, first = now-90;
  const rows = board.rows.map(row => {
    const host = hostOf(state, row.id), stale = host?.stale === true;
    const stop = stale ? finite(host.staleSince) ? host.staleSince : -Infinity : Infinity;
    const wires = Object.entries(state.hostMap || {}).filter(([, m]) => m === row.id).map(([wire]) => wire);
    const seen = new Set(), arrivals = new Map();
    const events = wires.flatMap(wire => {
      for (const [, id, receipt] of array(own(state.streamArrivals, wire))) arrivals.set(id,receipt);
      return array(own(state.streamActivity, wire));
    }).filter(e => ACTIVITY_KINDS.includes(e[1]) && finite(e[0]) && e[0] >= first-3 && e[0] <= now
      && e[0] <= stop && !seen.has(e[2]) && seen.add(e[2])).sort((a,b) => a[0]-b[0] || a[2]-b[2]);
    return { ...row, events, arrivals, stop, stale, opacity: stale ? .3 : 1,
      staleText: stale ? 'no data since '+clock(host?.staleSince) : '' };
  });
  const events = rows.flatMap(row => row.events.filter(e => e[0] >= first)
    .map(([at,kind,id]) => ({ at,kind,id,machine:row.id,color:row.color })))
    .sort((a,b) => a.at-b.at || a.id-b.id).slice(-220);
  return { mode: 'live', rows, board, current, peak: Math.max(0,...rows.map(r => wavePeak(r.events,first,Math.min(now,r.stop)))),
    events, agents: board.counts.agents,
    summary: board.counts.agents+' agents · '+rows.length+' channels · Run Log activity, live · points: agents starting · live 90 s' };
}

export function buildSpectrum(state, history, nowMs) {
  const board = buildBoard(state, nowMs), current = Math.floor(nowMs / 60000) * 60, first = current - 59 * 60;
  const rows = board.rows.map(row => {
    const host = hostOf(state, row.id), buckets = new Map(), perWire = new Map();
    const wires = new Set(Object.entries(state.hostMap || {}).filter(([, m]) => m === row.id).map(([id]) => id));
    if (host?.hostId && own(state.hostMap, host.hostId) !== null) wires.add(host.hostId);
    if (history?.res === 60) for (const [wire, h] of Object.entries(history.hosts || {})) {
      // The snapshot map wins over a historical machine mapping if a host moved.
      const machine = state.hostMap && Object.hasOwn(state.hostMap, wire) ? state.hostMap[wire] : h?.machine;
      if (machine !== row.id) continue;
      wires.add(wire);
      const readings = new Map(); perWire.set(wire, readings);
      for (const b of array(h?.buckets)) if (Array.isArray(b) && b.length === 3 && Number.isInteger(b[0]) && b[0] % 60 === 0
        && b[0] >= first && b[0] < current && Number.isInteger(b[2]) && b[2] >= 0
        && (b[1] === null || (finite(b[1]) && b[1] >= 0))) readings.set(b[0], { bucket: b[0], busy: b[1], events: b[2] });
    }
    for (const wire of wires) {
      const readings = perWire.get(wire) || new Map(), since = own(state.activitySince, wire);
      const counts = new Map(array(own(state.activity, wire)));
      const samples = new Map(array(own(state.busySamples, wire)).map(([t, sum, n]) => [t, sum / n]));
      // A partial first minute is never presented as a measured whole minute.
      if (finite(since)) for (let bucket = Math.max(first, Math.ceil(since / 60) * 60); bucket < current; bucket += 60) {
        // Measured only when the wire reported a sample or an event in the minute; otherwise a gap.
        if (!readings.has(bucket) && (counts.has(bucket) || samples.has(bucket))) readings.set(bucket, { bucket, events: counts.get(bucket) || 0, busy: samples.get(bucket) ?? null });
      }
      for (const [bucket, reading] of readings) {
        const previous = buckets.get(bucket);
        buckets.set(bucket, previous ? { bucket, events: previous.events + reading.events,
          busy: previous.busy === null && reading.busy === null ? null : (previous.busy ?? 0) + (reading.busy ?? 0) } : reading);
      }
    }
    const counts = [...wires].flatMap(wire => array(own(state.activity, wire))).filter(b => b[0] === current);
    const procs = host?.sample?.procs, hasSample = Array.isArray(procs), stale = host?.stale === true;
    const busy = !stale && hasSample ? procs.filter(p => p?.act === 'busy').length : null;
    const events = stale || (!hasSample && !counts.length) ? null : counts.reduce((n, b) => n + b[1], 0);
    buckets.set(current, { bucket: current, busy, events });
    return { ...row, stale, opacity: stale ? .3 : 1,
      staleText: stale ? 'no data since ' + clock(host?.staleSince) : '',
      minutes: Array.from({ length: 60 }, (_, i) => {
        const bucket = first + i * 60;
        return buckets.get(bucket) || { bucket, busy: null, events: null };
      }) };
  });
  const maxEvents = Math.max(3, ...rows.flatMap(r => r.minutes.map(m => m.events ?? 0)));
  const ids = new Map(rows.map(r => [r.id, r]));
  const events = array(state.log).filter(e => ACTIVITY_KINDS.includes(e.kind) && ids.has(e.host)
    && finite(e.ts_ingest) && e.ts_ingest >= first && e.ts_ingest <= nowMs / 1000)
    .sort((a, b) => a.ts_ingest - b.ts_ingest || a.id - b.id).slice(-220)
    .map(e => ({ id: e.id, machine: e.host, kind: e.kind, at: e.ts_ingest, color: ids.get(e.host).color }));
  return { rows, board, maxEvents, current, events, agents: board.counts.agents,
    summary: board.counts.agents + ' agents · ' + rows.length + ' channels · last 60 minutes · height: Run Log events/min · points: busy agents' };
}

const NL = 7, MID = 3, N = 180, BAND = .085;
const envelope = t => { const x = Math.max(0, Math.min(1, t / .06, (1 - t) / .07)); return x*x*(3 - 2*x); };
function project(W, H, t, d) {
  const e = d * 1.35 / (1 + .35*d);
  const ax = .02*W + .77*W*t, ay = .79*H + .15*H*t;
  return { x: ax + (.45*W + .535*W*t - ax)*e, y: ay + (.27*H + .08*H*t - ay)*e };
}
// Interpolate measured neighbours only. No spline bridges a missing minute.
function readingAt(row, index, max) {
  const values = row.minutes;
  const i = Math.max(0, Math.min(values.length-1, index)), a = values[Math.floor(i)], b = values[Math.ceil(i)];
  const value = m => ridgeHeight(m.events, max);
  if (a.events === null || b.events === null) return value(values[Math.round(i)]);
  const f = i - Math.floor(i), u = f*f*(3 - 2*f);
  return value(a) * (1-u) + value(b) * u;
}
function layoutLive(model, W, H, height, now, reduced, receiptNow) {
  const end = now/1000, first = end-90, count = 361, step = 90/(count-1);
  const amplitude = Math.min(.36*H,.5*W);
  // Anchor the 15-second swells to stream time so they travel with the data.
  // Freeze the screen-space phase for reduced motion; measured events still flow.
  const flow = reduced ? 0 : (first/LIVE_IDLE_WAVELENGTH)%1;
  const ridges = model.rows.map((row,i) => {
    const depth = model.rows.length < 2 ? 0 : 1-i/(model.rows.length-1);
    const fade = id => reduced || !row.arrivals.has(id) ? 1 : Math.max(0,Math.min(1,(receiptNow-row.arrivals.get(id))/300));
    const values = new Float64Array(count);
    // Each event touches at most 25 quarter-second samples. No all-events scan
    // for each vertex/thread, and no one-second activity bins.
    for (const [at,,id] of row.events) {
      const f = fade(id), start = Math.max(0,Math.ceil((at-3-first)/step)), stop = Math.min(count-1,Math.floor((at+3-first)/step));
      for (let k = start; k <= stop; k++) values[k] += f*waveKernel(first+k*step-at);
    }
    const vertex = (t,j,value) => {
      const f = j/(NL-1), d = depth+(f-.5)*2*BAND, base = project(W,H,t,d), at = first+90*t;
      const reading = at > row.stop ? null : liveWaveHeight(value,model.peak);
      const idle = row.stale ? 0 : LIVE_IDLE_AMPLITUDE*(1+Math.cos(2*Math.PI*(90*t/LIVE_IDLE_WAVELENGTH+flow)))/2;
      return { x:base.x, y:base.y-amplitude*(1-.5*d)*(1-.25*t)*(.6+.4*Math.sin(Math.PI*f))*((reading ?? 0)+idle),
        baseY:base.y, events:reading, idle, at };
    };
    const mesh = Array.from({length:NL},(_,j) => Array.from(values,(v,k) => vertex(k/(count-1),j,v)));
    const points = row.events.filter(e => e[0] >= first && e[0] <= end && ['session.start','subagent.start'].includes(e[1]))
      .slice(-40).reverse().map(([at,kind,id]) => {
        const phase = id*2.399+i*1.37, t = (at-first)/90;
        const value = row.events.reduce((sum,e) => sum+fade(e[2])*waveKernel(at-e[0]),0);
        return { ...vertex(t,MID,value), id,kind,phase,fade:fade(id),
          strength:reduced ? 1 : .55+.45*(1+Math.sin((now/1000)*2*Math.PI/1.6+phase))/2 };
      });
    return { id:row.id,color:row.color,depth,opacity:row.opacity,mesh,crest:mesh[MID],points };
  });
  return { width:W,height:Math.max(1,height),terrainHeight:H,ridges };
}
export function layoutSpectrum(model, width, height, now, reduced, receiptNow = now) {
  const W = Math.max(1, width), H = Math.max(1, height - 62), tm = reduced ? 0 : now / 1000;
  if (model.mode === 'live') return layoutLive(model,W,H,height,now,reduced,receiptNow);
  // The 60-minute terrain keeps its original sub-minute drift.
  const drift = reduced ? 0 : (now / 60000) % 1;
  const amplitude = Math.min(.36*H, .5*W);
  const ridges = model.rows.map((row, i) => {
    const values = row.minutes, span = values.length-1;
    const depth = model.rows.length < 2 ? 0 : 1 - i / (model.rows.length - 1);
    const vertex = (t, j, at = t*span + drift) => {
      const f = j / (NL-1), d = depth + (f-.5)*2*BAND, base = project(W, H, t, d);
      const reading = readingAt(row, at + (f-.5)*.32, model.maxEvents);
      // Quiet motion is a small baseline swell, never a synthetic activity peak.
      const swell = reading === null ? 0 : .007*Math.sin(t*15 + tm*.65 + i*1.7 + f);
      return { x: base.x, y: base.y - amplitude*(1-.5*d)*(1-.25*t)*(.6+.4*Math.sin(Math.PI*f))
        * envelope(t) * ((reading ?? 0) + swell), baseY: base.y, events: reading };
    };
    const mesh = Array.from({ length: NL }, (_, j) => Array.from({ length: N }, (_, s) => vertex(s/(N-1), j)));
    const points = values.flatMap((m, minute) => Array.from({ length: busyPoints(m.busy) }, (_, k) => {
      const t = Math.max(.005, Math.min(.995, (minute - drift + (k+.5)/Math.max(1, busyPoints(m.busy)) - .5) / span));
      const p = vertex(t, MID, minute);
      return { ...p, phase: minute*7.13 + k*2.399 + i*1.37, minute, k };
    }));
    return { id: row.id, color: row.color, depth, opacity: row.opacity, mesh, crest: mesh[MID], points };
  });
  return { width: W, height: Math.max(1, height), terrainHeight: H, ridges };
}
export function hitRidge(scene, x, y) {
  for (const r of scene.ridges.slice().reverse()) {
    const line = r.crest;
    if (x < line[0].x || x > line.at(-1).x) continue;
    const i = Math.min(line.length-2, Math.max(0, line.findIndex(p => p.x >= x)-1)), a = line[i], b = line[i+1];
    const f = (x-a.x)/(b.x-a.x || 1), top = a.y + (b.y-a.y)*f, bottom = a.baseY + (b.baseY-a.baseY)*f;
    if (y >= top-6 && y <= bottom+4) return r.id;
  }
  return null;
}
const rgba = (color, alpha) => {
  const value = hex(color), c = value.length === 4 ? '#' + [...value.slice(1)].map(c => c + c).join('') : value;
  return 'rgba(' + [1, 3, 5].map(i => parseInt(c.slice(i, i+2), 16)).join(',') + ',' + alpha + ')';
};
function path(g, line, base = false) {
  g.beginPath(); g.moveTo(line[0].x, base ? line[0].baseY : line[0].y);
  for (const p of line.slice(1)) g.lineTo(p.x, base ? p.baseY : p.y);
}
export function drawSpectrum(g, model, scene, now, reduced, solo) {
  const W = scene.width, H = scene.terrainHeight, tm = reduced ? 0 : now / 1000;
  g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; g.clearRect(0, 0, W, scene.height);
  g.fillStyle = '#0b0b0b'; g.fillRect(0, 0, W, scene.height);
  // Faint perspective floor, softly faded at its edges like the prototype.
  g.save(); g.beginPath();
  const ln = (a, b) => { g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); };
  for (let d = -.3; d <= 1.22; d += .076) ln(project(W,H,-.03,d), project(W,H,1.05,d));
  for (let t = -.03; t <= 1.06; t += 1/16) ln(project(W,H,t,-.3), project(W,H,t,1.22));
  const center = project(W,H,.55,.45), fade = g.createRadialGradient?.(center.x,center.y,0,center.x,center.y,Math.max(W,H)*.62);
  if (fade?.addColorStop) { fade.addColorStop(0, 'rgba(120,140,225,.2)'); fade.addColorStop(.55, 'rgba(120,140,225,.15)'); fade.addColorStop(1, 'rgba(120,140,225,0)'); }
  g.strokeStyle = fade || 'rgba(120,140,225,.15)'; g.lineWidth = .7; g.stroke(); g.restore();
  const axis = project(W,H,1.01,.01); g.save(); g.translate(axis.x,axis.y); g.rotate(-.55);
  g.font = '600 10px ui-monospace, monospace'; g.fillStyle = '#8d96bf'; g.fillText('TIME →',0,0); g.restore();
  g.lineJoin = 'round';
  for (const ridge of scene.ridges) {
    const alpha = ridge.opacity*(solo === null || solo === ridge.id ? 1 : .15), c = ridge.color, line = ridge.crest;
    g.globalCompositeOperation = 'source-over'; g.globalAlpha = alpha;
    path(g,line); for (const p of line.slice().reverse()) g.lineTo(p.x,p.baseY); g.closePath();
    g.fillStyle = 'rgba(11,11,11,.5)'; g.fill();
    const grad = g.createLinearGradient?.(0, Math.min(...line.map(p => p.y)), 0, Math.max(...line.map(p => p.baseY)));
    if (grad?.addColorStop) { grad.addColorStop(0,rgba(c,.72)); grad.addColorStop(.35,rgba(c,.34)); grad.addColorStop(1,rgba(c,.02)); }
    g.globalCompositeOperation = 'lighter'; g.fillStyle = grad || rgba(c,.15); g.fill();
    for (const thread of ridge.mesh) { path(g,thread); g.strokeStyle = rgba(c,.3); g.lineWidth = .7; g.stroke(); }
    g.beginPath();
    for (let s = 1; s < line.length; s += 2) {
      g.moveTo(ridge.mesh[0][s].x,ridge.mesh[0][s].y);
      for (let j = 1; j < NL; j++) g.lineTo(ridge.mesh[j][s].x,ridge.mesh[j][s].y);
      g.moveTo(line[s].x,line[s].y); g.lineTo(line[s].x,line[s].baseY);
    }
    g.strokeStyle = rgba(c,.17); g.lineWidth = .55; g.stroke();
    path(g,line);
    for (const [width, opacity] of [[9,.09],[3.2,.3],[1.3,.9]]) { g.strokeStyle = rgba(c,opacity); g.lineWidth = width; g.stroke(); }
    if (model.mode === 'live' && line.some(p => p.idle > 0)) {
      const glow = g.createLinearGradient?.(line[0].x,line[0].y,line.at(-1).x,line.at(-1).y);
      if (glow?.addColorStop) {
        // Light follows the same wave as the geometry, including its frozen
        // reduced-motion phase. Stale ridges have no idle displacement or glow.
        for (let k = 0; k <= 16; k++) {
          const p = line[Math.round(k*(line.length-1)/16)];
          glow.addColorStop(k/16,rgba(c,.16*(p.idle/LIVE_IDLE_AMPLITUDE)**2));
        }
        g.strokeStyle = glow; g.lineWidth = 5; g.stroke();
      }
    }
    for (const p of ridge.points) {
      const strength = model.mode === 'live' ? p.strength : .55 + .45*Math.sin(tm*1.7 + p.phase)**2;
      g.globalAlpha = alpha*strength*(p.fade ?? 1);
      const radius = 9 + strength*9, glow = g.createRadialGradient?.(p.x,p.y,0,p.x,p.y,radius);
      if (glow?.addColorStop) { glow.addColorStop(0,'#ffffff'); glow.addColorStop(.12,rgba(c,.9)); glow.addColorStop(.5,rgba(c,.2)); glow.addColorStop(1,rgba(c,0));
        g.fillStyle = glow; g.fillRect(p.x-radius,p.y-radius,radius*2,radius*2); }
      g.fillStyle = '#ffffff'; g.beginPath(); g.arc(p.x,p.y,1.1+strength*.6,0,Math.PI*2); g.fill();
    }
  }
  // Only real action events appear in the strip, newest at the right.
  const bottom = scene.height-9; g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;
  g.fillStyle = 'rgba(141,150,191,.14)'; g.fillRect(10,bottom,W-20,1); g.globalCompositeOperation = 'lighter';
  for (const [i,e] of model.events.slice().reverse().entries()) {
    const slide = reduced ? 0 : Math.max(0,1-(now/1000-e.at)*4), x = W-16-(i-slide)*7;
    if (x < 10) break;
    g.globalAlpha = (solo === null || solo === e.machine ? 1 : .15)*Math.max(0,Math.min(1,(x-10)/50,(W-10-x)/8));
    const bar = 8 + (e.id % 7)*3;
    g.fillStyle = rgba(e.color,.28); g.fillRect(x-1.5,bottom-bar-1.5,5.5,bar+1.5);
    g.fillStyle = e.color; g.fillRect(x,bottom-bar,2.5,bar);
  }
  g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
}

export function mount(el, ctx) {
  const doc = el.ownerDocument, win = doc.defaultView;
  el.setAttribute('aria-label', 'Pipeline Activity Spectrum');
  const root = doc.createElement('section'); root.className = 'pw-spectrum';
  const preference = 'ops-spectrum-mode';
  let mode = sessionModes.get(win) || 'live';
  try { if (win.sessionStorage?.getItem(preference) === '60') mode = '60'; } catch { /* Private browsing may deny storage. */ }
  root.setAttribute('aria-label', 'Activity Spectrum by machine');
  root.innerHTML = '<canvas aria-hidden="true" data-anim="width height style"></canvas>'
    + '<div class="sp-title"><b>ACTIVITY SPECTRUM</b><div class="sp-modes" role="group" aria-label="Spectrum time window" data-anim="inert">'
    + '<button type="button" data-spectrum-mode="live" data-anim="aria-pressed" aria-pressed="false">Live</button><span>·</span>'
    + '<button type="button" data-spectrum-mode="60" data-anim="aria-pressed" aria-pressed="false">60 min</button></div><span data-spectrum-count></span></div>'
    + '<div class="sp-legend" role="group" aria-label="Solo a machine" data-anim="inert"></div>'
    + '<p class="pw-summary" data-spectrum-summary aria-live="polite" aria-atomic="true"></p>'
    + '<p class="sp-note" data-spectrum-note>Height: events/min · points: busy agents · 60 min</p>'
    + '<ol class="pw-a11y" aria-label="Spectrum machines and agents" data-anim="inert"></ol>'
    + '<section class="pv-card" role="dialog" aria-modal="true" aria-labelledby="pv-card-title" data-anim="style hidden" hidden>'
    + '<button type="button" class="pv-close" data-spectrum-close aria-label="Close card">×</button><div data-spectrum-card></div></section>';
  el.append(root);
  const canvas = root.querySelector('canvas'), legend = root.querySelector('.sp-legend'), mirror = root.querySelector('ol');
  const count = root.querySelector('[data-spectrum-count]'), summary = root.querySelector('[data-spectrum-summary]');
  const note = root.querySelector('[data-spectrum-note]'), card = root.querySelector('.pv-card'), content = root.querySelector('[data-spectrum-card]');
  let w = el.clientWidth || 0, h = el.clientHeight || 0, state = null, model = null, geometry = null, history = null;
  let solo = null, returnKey = null, returnKeyboard = false, destroyed = false, builtAt = -Infinity, resized = true, storeId;
  let legendHTML = '', mirrorHTML = '', cardHTML = '', historyVersion = 0, builtVersion = -1, historyFailed = false;
  let frame = null, stillTimer = null, paintedAt = -Infinity, paintedReduced = null;
  const expandedCards = new Set(), tokens = new Map(), token = key => { if (!tokens.has(key)) tokens.set(key, { key }); return tokens.get(key); };
  const now = () => ctx.now ? ctx.now() : Date.now();
  const poller = ctx.fetchJSON ? createRollupFeed({ getJSON: ctx.fetchJSON, now,
    setTimeout: (fn, ms) => win.setTimeout(fn, ms), clearTimeout: id => win.clearTimeout(id),
    onData(body) {
      if (body?.res !== 60 || !body.hosts || typeof body.hosts !== 'object') { historyFailed = true; }
      else { history = body; historyVersion++; historyFailed = false; }
      ctx.invalidate?.('ui');
    }, onError() { historyFailed = true; ctx.invalidate?.('ui'); },
  }) : null;
  const visibility = () => {
    if (doc.hidden) { poller?.pause(); stopAnimation(); }
    else { poller?.resume(); paintedAt = -Infinity; if (state) render(state); ctx.invalidate?.('ui'); }
  };
  doc.addEventListener('visibilitychange', visibility);
  if (poller) { poller.start(); if (doc.hidden) poller.pause(); }
  function close(restore = true) {
    paintedAt = -Infinity;
    solo = null; card.hidden = true; legend.inert = false; mirror.inert = false; modesInert(false);
    paintSelection();
    if (restore && returnKeyboard && returnKey) [...root.querySelectorAll('[data-spectrum-key]')].find(n => n.dataset.spectrumKey === returnKey)?.focus({ preventScroll: true });
    else if (card.contains(doc.activeElement)) doc.activeElement.blur?.();
    ctx.invalidate?.('ui');
  }
  function paintSelection() {
    for (const n of root.querySelectorAll('[data-spectrum-mode]')) n.setAttribute('aria-pressed', String(n.dataset.spectrumMode === mode));
    for (const n of root.querySelectorAll('[data-spectrum-key]')) {
      n.setAttribute('aria-pressed', String(n.dataset.spectrumKey === solo));
      const r = model?.rows.find(r => r.id === n.dataset.spectrumKey);
      n.style.opacity = String((r?.opacity ?? 1)*(solo === null || solo === r?.id ? 1 : .3));
      if (r) n.style.setProperty('--c', hex(r.color));
    }
  }
  function refreshCard() {
    const data = boardCard(model.board, 'machine:' + solo);
    if (!data) { close(); return; }
    const row = model.rows.find(r => r.id === solo);
    data.sub += row.staleText ? ' · ' + row.staleText : '';
    const expanded = expandedCards.has(data.key), next = boardCardHTML(data, expanded);
    if (next !== cardHTML) {
      const focused = content.contains(doc.activeElement) ? doc.activeElement.dataset.boardInspect : null;
      const focusedToggle = content.contains(doc.activeElement) && doc.activeElement.dataset.boardOffToggle !== undefined;
      patchHTML(content, next); cardHTML = next;
      if (focused) [...content.querySelectorAll('[data-board-inspect]')].find(n => n.dataset.boardInspect === focused)?.focus({ preventScroll: true });
      if (focusedToggle) content.querySelector('[data-board-off-toggle]')?.focus({ preventScroll: true });
    }
    paintBoardCard(content, expanded);
    card.style.setProperty('--c', hex(data.color)); card.hidden = false; legend.inert = true; mirror.inert = true; modesInert(true);
  }
  function modesInert(value) { root.querySelector('.sp-modes').inert = value; }
  function resolve(e) {
    const n = e.target?.closest?.('[data-spectrum-key], [data-board-inspect], [data-spectrum-close], [data-spectrum-mode], [data-board-off-toggle]');
    if (n && root.contains(n)) return token(n.dataset.spectrumMode ? 'mode:'+n.dataset.spectrumMode : n.dataset.spectrumKey || (n.dataset.boardInspect ? 'inspect:' + n.dataset.boardInspect
      : n.dataset.boardOffToggle !== undefined ? 'off' : 'close'));
    if (e.target !== canvas || !geometry) return null;
    const rect = canvas.getBoundingClientRect(), id = hitRidge(geometry,
      (e.clientX-rect.left)*w/(rect.width || w), (e.clientY-rect.top)*h/(rect.height || h));
    return id ? token(id) : null;
  }
  const taps = bindTapGuard(root, resolve);
  function open(target, keyboard) {
    if (!model || !target) return;
    const key = target.key;
    if (key === 'off' && solo !== null) {
      const cardKey = 'machine:' + solo;
      if (expandedCards.has(cardKey)) expandedCards.delete(cardKey); else expandedCards.add(cardKey);
      refreshCard(); ctx.invalidate?.('ui'); return;
    }
    if (key.startsWith('mode:')) {
      const next = key.slice(5);
      if (next === mode) return;
      mode = next;
      sessionModes.set(win, mode);
      try { win.sessionStorage?.setItem(preference, mode); } catch { /* Keep the choice for this mount. */ }
      builtAt = -Infinity; paintedAt = -Infinity;
      render(state); return;
    }
    if (key === 'close' || solo === key) { close(); return; }
    if (key.startsWith('inspect:')) {
      const p = model.board.rows.flatMap(r => r.all).find(p => p.key === key.slice(8));
      if (p) { close(false); const ref = { ...p.ref, ...(keyboard ? { kbd: true } : {}) }; if (ctx.openInspector) ctx.openInspector(ref); else ctx.select?.(ref); }
      return;
    }
    if (!model.rows.some(r => r.id === key)) return;
    solo = key; returnKey = key; returnKeyboard = keyboard; paintedAt = -Infinity; refreshCard(); paintSelection();
    root.querySelector('[data-spectrum-close]').focus({ preventScroll: true }); ctx.invalidate?.('ui');
  }
  const click = e => { const t = resolve(e); if (t && taps.accept(e, t)) open(t, e.detail === 0); };
  const keydown = e => {
    if (!card.hidden && e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (!card.hidden && e.key === 'Tab') {
      const buttons = [...card.querySelectorAll('button')].filter(b => !b.closest('[data-board-off]')?.hidden), i = buttons.indexOf(doc.activeElement);
      e.preventDefault(); buttons[(i + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus({ preventScroll: true }); return;
    }
    if (['Enter', ' '].includes(e.key)) { const t = resolve(e); if (t) { e.preventDefault(); open(t, true); } }
  };
  root.addEventListener('click', click); root.addEventListener('keydown', keydown);
  function stopAnimation() {
    if (frame !== null) win.cancelAnimationFrame(frame);
    if (stillTimer !== null) win.clearTimeout(stillTimer);
    frame = null; stillTimer = null;
  }
  function animate(reduced) {
    if (destroyed || doc.hidden) { stopAnimation(); return; }
    if (reduced) {
      if (frame !== null) { win.cancelAnimationFrame(frame); frame = null; }
      if (stillTimer === null) stillTimer = win.setTimeout(() => { stillTimer = null; if (!destroyed && !doc.hidden && state) render(state); }, 1000);
    } else {
      if (stillTimer !== null) { win.clearTimeout(stillTimer); stillTimer = null; }
      if (frame === null && win.requestAnimationFrame) frame = win.requestAnimationFrame(() => {
        frame = null; if (!destroyed && !doc.hidden && state) render(state);
      });
    }
  }
  function render(s) {
    if (destroyed || !s) return;
    if (doc.hidden) { state = s; builtAt = -Infinity; stopAnimation(); return; }
    const receiptTime = now(), time = receiptTime + (mode === 'live' && finite(s.hubOffset) ? s.hubOffset : 0);
    const reduced = !!ctx.reducedMotion?.();
    animate(reduced);
    const skipPaint = !resized && reduced && paintedReduced === true && receiptTime >= paintedAt && receiptTime-paintedAt < 1000;
    if (storeId != null && storeId !== s.storeId) {
      history = null; historyVersion++; poller?.stop(); poller?.start(); if (doc.hidden) poller?.pause();
    }
    storeId = s.storeId;
    if (s !== state || resized || builtVersion !== historyVersion || time-builtAt >= 1000 || time < builtAt
      || (mode === 'live' && model?.current !== Math.floor(time/1000))) {
      state = s; model = mode === 'live' ? buildLiveSpectrum(s, time) : buildSpectrum(s, history, time);
      builtAt = time; builtVersion = historyVersion; resized = false;
      const button = (r, label) => '<button type="button" data-act="sp:' + esc(r.id) + '" data-spectrum-key="' + esc(r.id)
        + '" data-anim="aria-pressed style" aria-pressed="false" aria-haspopup="dialog">' + label + '</button>';
      const nextLegend = model.rows.map(r => button(r, '<i aria-hidden="true"></i><span>' + esc(r.name)
        + (r.stale ? '<small>' + esc(r.staleText) + '</small>' : '') + '</span>')).join('');
      const nextMirror = model.rows.map(r => '<li>' + button(r, esc(r.name + ', ' + r.all.length + ' agents'
        + (r.stale ? ', ' + r.staleText : '') + '. ' + r.all.map(p => p.name + ', ' + p.stage + ', ' + p.status + ', '
          + (p.lane || 'no worktree link') + ', ' + p.harness).join('; '))) + '</li>').join('');
      const focused = root.contains(doc.activeElement) ? doc.activeElement.dataset.spectrumKey : null;
      const inList = mirror.contains(doc.activeElement);
      if (legendHTML !== nextLegend) { patchHTML(legend, nextLegend); legendHTML = nextLegend; }
      if (mirrorHTML !== nextMirror) { patchHTML(mirror, nextMirror); mirrorHTML = nextMirror; }
      if (focused) [...(inList ? mirror : legend).querySelectorAll('[data-spectrum-key]')].find(n => n.dataset.spectrumKey === focused)?.focus({ preventScroll: true });
      count.textContent = model.agents + ' AGENTS · ' + model.rows.length + ' CHANNELS'; summary.textContent = model.summary;
      const keys = new Set(model.rows.map(r => r.id));
      for (const k of tokens.keys()) if (!keys.has(k) && !k.startsWith('inspect:') && !k.startsWith('mode:') && !['close', 'off'].includes(k)) tokens.delete(k);
    }
    note.textContent = mode === 'live' ? 'Height: Run Log activity, live · points: agents starting · live 90 s'
      : historyFailed ? 'History unavailable · live edge only · 60 min' : 'Height: events/min · points: busy agents · 60 min';
    if (solo !== null) refreshCard(); paintSelection();
    if (skipPaint) return;
    geometry = layoutSpectrum(model, w, h, time, reduced, receiptTime);
    const dpr = ctx.dpr ? ctx.dpr() : 1, cw = Math.round(w*dpr), ch = Math.round(h*dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const g = canvas.getContext('2d');
    if (g && w > 0 && h > 0) { g.setTransform(dpr,0,0,dpr,0,0); drawSpectrum(g,model,geometry,time,reduced,solo); }
    paintedAt = receiptTime; paintedReduced = reduced;
  }
  return { render, model: () => model, geometry: () => geometry, solo: () => solo,
    resize(width, height) { w = Math.max(0,width || 0); h = Math.max(0,height || 0); resized = true; if (state) render(state); },
    destroy() { destroyed = true; stopAnimation(); poller?.stop(); doc.removeEventListener('visibilitychange', visibility); taps.destroy(); tokens.clear();
      root.removeEventListener('click', click); root.removeEventListener('keydown', keydown); root.remove(); },
  };
}
