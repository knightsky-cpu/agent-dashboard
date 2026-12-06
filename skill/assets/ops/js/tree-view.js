// Tree view of the mission graph dock (contract §5), ported from the prototype's TREE (G2 Command Tree on its side).
// P1: no edges and no parents, so there are no traces: machine rows with a trunk through their chips (machine membership
// is the only structure), and one DOM button per agent. Two canvases: base (rows, trunks, tags) and fx (pulse rings only).
// The helpers above mount() are pure and unit tested; mount() (DOM, canvas) is covered by the headless checks.
import { esc as escape, hex } from './fmt.js';
import { layoutTree } from './tree-layout.js';
import { SUB_W } from './tiers.js';

const TAU = Math.PI * 2;
const BG = '#070a18';
const DPR_MAX = 1.5;

export const KEY_TREE = '<span><i class="k-trunk"></i>machine trunk: its agents</span>'
  + '<span><b class="ch"></b>chip = one agent</span>'
  + '<span><i class="k-inf"></i>≈ inferred, not in records</span>'
  + '<span><b class="pr"></b>ring = 1 observed event</span><span>no routes until P2</span>';

export function chipHTML(a, esc = escape) {
  const label = a.name + ', ' + a.kindLabel + ' on ' + a.machineName + ', ' + a.statusLabel
    + (a.inferred ? ', inferred, not in records' : '') + (a.stale ? ', ' + a.staleText : '') + '. Enter opens the inspector.';
  return '<button type="button" class="nd s-' + esc(a.status) + ' prov-' + (a.inferred ? 'inferred' : 'reported') + (a.stale ? ' stale' : '')
    + '" data-c="' + hex(a.color) + '" data-id="' + esc(a.id) + '" aria-haspopup="dialog" title="' + esc(a.name + ' · ' + a.kindLabel + ' · ' + a.machineName)
    + '" aria-label="' + esc(label) + '">' + a.svg + '<span class="dz">' + esc((a.name || '?').toUpperCase()) + '</span><span class="nn">'
    + (a.inferred ? '≈ inferred, not in records' : esc(a.statusLabel)) + '</span><i class="ld"></i></button>';
}

const TAGS = [['COMMAND', 'CMD', 'x1', null], ['COORDINATION', 'COORD', 'x2', null], ['BUILDERS · CODEX LANES', 'LANES', 'x3', 'x3r'],
  ['FIRST PASS', '1ST', 'x4', 'x4r'], ['VERDICT', 'VRDCT', 'x5', 'x5r'], ['MERGE', 'MRG', 'x6', null], ['OWNER APPROVAL', 'APPROVAL', 'x0', null]];

// Column tags in flow order: the full name when it fits its column (plus a gap), else the short one.
export function columnTags(cols, cw, gx, measure) {
  return TAGS.map(([full, short, a, b]) => {
    const x0 = cols[a], x1 = b ? cols[b] : cols[a] + cw;
    return { text: measure(full) <= x1 - x0 + gx ? full : short, x: (x0 + x1) / 2 };
  });
}

export const treeOpts = (vw, state) => ({ big: state === 'max', touch: vw < SUB_W });

// The focused overlay keeps the pre-LP5 76rem drawing floor and full-size max boxes.
// Dense rows and stacked coordinators grow the drawing, which scrolls inside the overlay.
export function expandedTreeFrame(model, width, height, rem, touch) {
  const u = Number.isFinite(rem) && rem > 0 ? rem / 16 : 1;
  let w = Math.max(1216 * u, Number.isFinite(width) ? width : 0);
  let h = Math.max(320 * u, Number.isFinite(height) ? height : 0);
  for (;;) {
    const g = layoutTree(model, w, h, u, { big: true, touch, pan: true });
    const nw = Math.max(w, Math.ceil(g.contentW - .001));
    const boxes = Object.values(g.N);
    const fitsY = g.ch >= 48 * u && boxes.every(n => n.t >= 0 && n.b <= h);
    if (nw === w && fitsY) return { width: w, height: h };
    w = nw;
    if (!fitsY) h = Math.ceil(h * 1.25);
  }
}

const rgb = h => { const s = hex(h).slice(1), f = s.length === 3 ? s.replace(/./g, c => c + c) : s; return [0, 2, 4].map(i => parseInt(f.slice(i, i + 2), 16)); };
const mix = (a, b, f) => { const A = rgb(a), B = rgb(b); return 'rgb(' + A.map((v, i) => Math.round(v * f + B[i] * (1 - f))).join(',') + ')'; };

export function mount(el, ctx) {
  const doc = el.ownerDocument, win = doc.defaultView;
  const esc = ctx.esc || escape;
  el.innerHTML = '<div class="tr"><div class="tr-in"><canvas class="tr-base" aria-hidden="true"></canvas><canvas class="tr-fx" aria-hidden="true"></canvas>'
    + '<div class="tr-nodes" role="group" aria-label="Agents in the command tree"></div></div></div>';
  const wrap = el.querySelector('.tr'), inner = el.querySelector('.tr-in'), cvB = el.querySelector('.tr-base'), cvF = el.querySelector('.tr-fx');
  const nodesEl = el.querySelector('.tr-nodes');
  let G = null, model = null, chipSig = '', layoutSig = '', baseSig = '', fxDrawn = false, hov = null, sel = null, dpr = 1;
  const refs = new Map();
  const expanded = () => ctx.fill && ctx.dockState() === 'max';
  const scrollTarget = () => {
    if (expanded()) wrap.setAttribute('tabindex', '0');
    else if (ctx.fill) wrap.removeAttribute('tabindex');
  };
  scrollTarget();

  const fonts = () => {
    const cs = win.getComputedStyle(el);
    return { mono: cs.getPropertyValue('--mono').trim() || 'ui-monospace, Menlo, monospace', disp: cs.getPropertyValue('--disp').trim() || 'system-ui, sans-serif' };
  };

  function chips() {
    const sig = model.agents.map(a => a.id + a.status + a.fill + a.stale + a.statusLabel).join(',');
    if (sig === chipSig) return false;
    chipSig = sig;
    const focus = nodesEl.contains(doc.activeElement) ? doc.activeElement.dataset.id : null;
    nodesEl.innerHTML = model.agents.map(a => chipHTML(a, esc)).join('');
    refs.clear();
    for (const b of nodesEl.querySelectorAll('.nd')) refs.set(b.dataset.id, b);
    if (focus && refs.has(focus)) refs.get(focus).focus({ preventScroll: true });
    layoutSig = '';
    return true;
  }

  function layout() {
    const u = (parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16) / 16;
    const o = treeOpts(win.innerWidth, ctx.dockState());
    const pan = expanded();
    scrollTarget();
    const f = pan ? expandedTreeFrame(model.tree, wrap.clientWidth, wrap.clientHeight, u * 16, o.touch) : null;
    // Page view and /ops retain their original CSS geometry.
    if (ctx.fill) { inner.style.width = f ? f.width + 'px' : ''; inner.style.height = f ? f.height + 'px' : ''; }
    const W = f ? f.width : inner.clientWidth, H = f ? f.height : inner.clientHeight;
    const sig = [W, H, u, o.big, o.touch, pan, chipSig].join('|');
    if (sig === layoutSig) return false;
    layoutSig = sig;
    dpr = Math.min(DPR_MAX, ctx.dpr ? ctx.dpr() : win.devicePixelRatio || 1);
    for (const cv of [cvB, cvF]) { const w = Math.round(W * dpr), h = Math.round(H * dpr); if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; } }
    G = W && H ? layoutTree(model.tree, W, H, u, pan ? { ...o, pan: true } : o) : null;
    if (!G) return true;
    G.tf = o.touch ? 11 / 8 : 1;
    nodesEl.classList.toggle('compact', G.fonts.compact);
    nodesEl.style.setProperty('--dzf', G.fonts.dzf + 'px');
    nodesEl.style.setProperty('--nnf', G.fonts.nnf + 'px');
    nodesEl.style.setProperty('--gs', G.fonts.gs + 'px');
    for (const a of model.agents) {
      const b = refs.get(a.id), n = G.N[a.id];
      if (!b) continue;
      if (!n) { b.style.display = 'none'; continue; }
      b.style.display = ''; b.style.left = n.l + 'px'; b.style.top = n.t + 'px'; b.style.width = n.w + 'px'; b.style.height = G.ch + 'px';
    }
    baseSig = '';
    return true;
  }

  /* ---- base: column tags, machine rows, trunks, break markers ---- */
  function drawBase() {
    const c = cvB.getContext('2d');
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, cvB.width, cvB.height);
    const g = G;
    if (!g) return;
    const u = g.u, X = g.cols, F = fonts(), tf = g.tf, f = hov || sel;
    const font = (w, px, fam) => w + ' ' + px.toFixed(1) + 'px ' + (fam === 'd' ? F.disp : F.mono);
    const LS = px => { if ('letterSpacing' in c) c.letterSpacing = px + 'px'; };
    c.lineCap = 'round'; c.lineJoin = 'round';
    if (g.labH) {
      c.font = font(500, 8 * u * tf); c.textAlign = 'center'; c.textBaseline = 'middle'; LS(0.8 * u);
      c.fillStyle = '#5d678f';
      for (const t of columnTags(X, g.cw, g.gx, s => c.measureText(s).width)) c.fillText(t.text, t.x, g.P + g.labH / 2);
      LS(0);
    }
    const mById = new Map(model.machines.map(m => [m.id, m]));
    for (const b of g.bands) {
      const m = mById.get(b.m.id);
      if (!m) continue;
      const x0 = g.XB0, w = g.XB1 - g.XB0, h = b.y1 - b.y0, lx = x0 + 7 * u, dim = m.stale ? 0.55 : 1;
      c.globalAlpha = dim;
      c.fillStyle = mix(m.color, BG, b.n ? 0.045 : 0.02); c.fillRect(x0, b.y0, w, h);
      c.strokeStyle = mix(m.color, BG, b.n && !m.stale ? 0.3 : 0.22); c.lineWidth = 1; c.setLineDash(b.n && !m.stale ? [] : [3 * u, 3 * u]);
      c.strokeRect(x0 + 0.5, b.y0 + 0.5, w - 1, h - 1); c.setLineDash([]);
      c.fillStyle = mix(m.color, BG, b.n ? 0.9 : 0.45); c.fillRect(x0, b.y0, 2 * u, h);
      // the trunk: the machine's row line through its chips (membership, not a route)
      const here = [...b.t3, ...b.t4, ...b.t5].map(a => g.N[a.id]).filter(Boolean);
      if (here.length) {
        const tx0 = g.cols.x3 - 4 * u, tx1 = Math.max(...here.map(n => n.r)) + 6 * u;
        c.strokeStyle = m.color; c.globalAlpha = dim * (f && !here.some(n => n.id === f) ? 0.2 : 0.45); c.lineWidth = 1.4 * u;
        c.setLineDash(m.stale ? [3 * u, 3 * u] : []);
        c.beginPath(); c.moveTo(tx0, b.cy); c.lineTo(tx1, b.cy); c.stroke(); c.setLineDash([]);
        c.globalAlpha = dim; c.fillStyle = m.color; c.beginPath(); c.arc(tx0, b.cy, 2.2 * u, 0, TAU); c.fill();
        c.fillStyle = BG; c.beginPath(); c.arc(tx0, b.cy, 0.9 * u, 0, TAU); c.fill();
        if (m.breaks) { // a break in the feed: the trunk is cut, never interpolated
          const bx = tx0 - 0 * u;
          c.fillStyle = BG; c.fillRect(bx - 2 * u, b.cy - 3 * u, 4 * u, 6 * u);
          c.strokeStyle = '#e8ecff'; c.globalAlpha = 0.9 * dim; c.lineWidth = 1.1 * u;
          c.beginPath(); c.moveTo(bx - 1.5 * u, b.cy - 3.5 * u); c.lineTo(bx - 1.5 * u, b.cy + 3.5 * u); c.moveTo(bx + 1.5 * u, b.cy - 3.5 * u); c.lineTo(bx + 1.5 * u, b.cy + 3.5 * u); c.stroke();
        }
      }
      c.globalAlpha = dim; c.textAlign = 'left';
      const name = m.name.toUpperCase();
      if (b.n) {
        const two = h >= 30 * u;
        // the label column is LW wide: shrink a long machine name to fit it, never under the first chip
        const room = Math.max(10 * u, g.cols.x3 - 6 * u - lx);
        let fs = 9.5 * u * Math.min(tf, 11 / 9.5);
        c.font = font(700, fs, 'd'); LS(1 * u);
        const tw0 = c.measureText(name).width;
        if (tw0 > room) { fs = Math.max(6.5 * u, fs * room / tw0); c.font = font(700, fs, 'd'); }
        c.fillStyle = m.color; c.textBaseline = two ? 'alphabetic' : 'middle';
        c.save(); c.beginPath(); c.rect(lx, b.y0, room, h); c.clip();
        c.fillText(name, lx, two ? b.cy - 1 * u : b.cy); LS(0);
        if (two) {
          c.font = font(400, 8 * u * tf); c.fillStyle = m.stale ? '#ffae7a' : '#8d96bf';
          const t2 = m.stale ? 'stale' : b.n + (b.n === 1 ? ' agent' : ' agents');
          c.fillText(c.measureText(t2).width <= room || m.stale ? t2 : String(b.n), lx, b.cy + 9 * u);
        }
        c.restore();
        if (m.stale && here.length) { // the full "stale since HH:MM" at the row's right end, clear of the chips
          c.font = font(500, 8 * u * tf); c.textAlign = 'right'; c.textBaseline = 'middle'; c.fillStyle = '#ffae7a';
          const xr = g.XB1 - 6 * u, free = xr - Math.max(...here.map(n => n.r)) - 8 * u;
          if (c.measureText(m.staleText).width <= free) c.fillText(m.staleText, xr, b.cy);
          c.textAlign = 'left';
        }
      } else {
        const fs = tf > 1 ? 11 : Math.max(6.5 * u, Math.min(8.5 * u, h * 0.85));
        c.font = font(700, fs, 'd'); LS(1 * u); c.fillStyle = mix(m.color, BG, 0.75); c.textBaseline = 'middle';
        c.fillText(name, lx, b.cy); const tw = c.measureText(name).width; LS(0);
        c.font = font(500, fs * 0.94); c.fillStyle = '#5d678f'; const k = m.ids.length; // agents outside the rows (command, coordination, merge, owner) still belong to the machine
        c.fillText('· ' + (m.stale ? m.staleText : k ? k + (k === 1 ? ' agent' : ' agents') + ' in other columns' : 'no agents'), lx + tw + 6 * u, b.cy);
      }
      c.globalAlpha = 1;
    }
    // chips outside the rows (command, coordination, merge, owner) get a pad in their machine colour on the left edge
    for (const a of model.agents) {
      const n = g.N[a.id];
      if (!n || n.band) continue;
      c.fillStyle = a.color; c.globalAlpha = a.stale ? 0.4 : 0.8;
      c.fillRect(n.l - 4 * u, n.cy - 2 * u, 3 * u, 4 * u); c.globalAlpha = 1;
    }
  }

  /* ---- fx: pulse rings only (observed events). Animated by main.js's frame loop; still under reduced motion ---- */
  function rrect(c, x, y, w, h, r) { c.beginPath(); if (c.roundRect) c.roundRect(x, y, w, h, r); else c.rect(x, y, w, h); }
  function drawFx(list) {
    const c = cvF.getContext('2d');
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, cvF.width, cvF.height);
    fxDrawn = false;
    const g = G;
    if (!g || !list.length) return;
    const u = g.u;
    c.globalCompositeOperation = 'lighter';
    for (const o of list) {
      const e = 1 - Math.pow(1 - o.k, 3);
      c.strokeStyle = hex(o.color); c.lineWidth = 1.6 * u;
      if (o.kind === 'agent') {
        const n = g.N[o.id];
        if (!n) continue;
        const ins = (o.still ? 4 : 2 + 12 * e) * u;
        c.globalAlpha = o.still ? 0.9 : Math.max(0, 1 - e);
        rrect(c, n.l - ins, n.t - ins, n.w + 2 * ins, g.ch + 2 * ins, 4 * u); c.stroke();
      } else {
        const b = g.bands.find(x => x.m.id === o.id);
        if (!b) continue;
        const ins = (o.still ? 2 : 1 + 6 * e) * u;
        c.globalAlpha = o.still ? 0.85 : 0.9 * Math.max(0, 1 - e);
        rrect(c, g.XB0 - ins, b.y0 - ins, g.XB1 - g.XB0 + 2 * ins, b.y1 - b.y0 + 2 * ins, 3 * u); c.stroke();
      }
      fxDrawn = true;
    }
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
  }

  function classes() {
    const f = hov || sel, fm = f && model.byId[f] ? model.byId[f].machine : null;
    nodesEl.classList.toggle('hl', !!f);
    nodesEl.classList.toggle('soft', !hov && !!sel);
    for (const [id, b] of refs) {
      const a = model.byId[id];
      b.classList.toggle('nb', !!a && a.machine === fm);
      b.classList.toggle('sel', id === sel);
    }
  }
  // keep the selected chip in view when the tree is scrolled sideways
  function reveal() {
    const n = sel && G && G.N[sel];
    if (!n) return;
    const sl = wrap.scrollLeft, w = wrap.clientWidth;
    if (n.l < sl + 8 || n.r > sl + w - 8) wrap.scrollTo({ left: Math.max(0, n.cx - w / 2), behavior: ctx.reducedMotion && ctx.reducedMotion() ? 'auto' : 'smooth' });
  }

  function render(state, dirty) {
    if (!ctx.active() || doc.hidden) return;
    const has = k => !dirty || dirty.has(k);
    model = ctx.graph();
    chips();
    const laid = layout();
    const s = ctx.selId(), selChanged = s !== sel;
    sel = s;
    const bs = [layoutSig, model.machines.map(m => m.id + m.color + m.stale + m.staleText + m.breaks + m.name).join(','), hov, sel].join('|');
    if (bs !== baseSig) { baseSig = bs; drawBase(); }
    if (laid || selChanged || has('ui') || has('agents')) classes();
    if (selChanged) reveal();
    const list = ctx.fx();
    if (laid || list.length || fxDrawn) drawFx(list);
  }

  const idOf = e => { const b = e.target.closest && e.target.closest('.nd'); return b && nodesEl.contains(b) ? b.dataset.id : null; };
  const setHov = id => { if (hov === id) return; hov = id; if (model) { classes(); baseSig = ''; if (ctx.invalidate) ctx.invalidate('ui'); } };
  const onClick = e => { const id = idOf(e); if (id) ctx.pick(id, e.detail === 0); };
  const onOver = e => { const id = idOf(e); if (id) setHov(id); };
  const onOut = e => { const id = idOf(e); if (id && !(e.relatedTarget && e.target.contains(e.relatedTarget)) && doc.activeElement !== e.target.closest('.nd')) setHov(null); };
  const onFocus = e => { const id = idOf(e); if (id) setHov(id); };
  const onBlur = () => setHov(null);
  const onPanKey = e => {
    if (!expanded() || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const direction = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!direction) return;
    e.preventDefault();
    wrap.scrollTo({ left: Math.max(0, wrap.scrollLeft + direction * 100), behavior: 'instant' });
  };
  wrap.addEventListener('keydown', onPanKey);
  nodesEl.addEventListener('click', onClick);
  nodesEl.addEventListener('pointerover', onOver);
  nodesEl.addEventListener('pointerout', onOut);
  nodesEl.addEventListener('focusin', onFocus);
  nodesEl.addEventListener('focusout', onBlur);

  return {
    render,
    resize() { layoutSig = ''; },
    destroy() {
      wrap.removeEventListener('keydown', onPanKey);
      nodesEl.removeEventListener('click', onClick);
      nodesEl.removeEventListener('pointerover', onOver);
      nodesEl.removeEventListener('pointerout', onOut);
      nodesEl.removeEventListener('focusin', onFocus);
      nodesEl.removeEventListener('focusout', onBlur);
      el.innerHTML = '';
    },
  };
}
