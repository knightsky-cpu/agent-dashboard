// Dock and legend UI state: URL hash, localStorage, keyboard (contract §4). Pure: storage is injected.
import { MODES, ROLES, autoMode } from './tiers.js';

export const KEY = 'lab-ops-ui';
export const STATES = ['collapsed', 'expanded', 'max'];

// #graph=holo|ring (tree is a legacy alias)&state=collapsed|expanded|max&legend=hidden|shown; #graph=<state> is accepted as a state alias.
export function parseHash(hash) {
  const p = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  const g = p.get('graph') === 'tree' ? 'holo' : p.get('graph'), st = p.get('state'), lg = p.get('legend'), out = {};
  if (MODES.includes(g)) out.mode = g;
  if (STATES.includes(st)) out.state = st;
  else if (STATES.includes(g)) out.state = g;
  if (lg === 'hidden' || lg === 'shown') out.legend = lg === 'shown';
  return out;
}

export function defaults() {
  return { mode: 'holo', chosen: false, state: 'expanded', prev: 'expanded', h: { holo: 0, ring: 0 }, legend: true,
    role: null, logCollapsed: false, activityCollapsed: false };
}

const role = v => ROLES.some(r => r.id === v) ? v : null;

const height = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

function read(storage) {
  try {
    const v = JSON.parse(storage.getItem(KEY));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch (e) {
    return {};
  }
}

// opts: {hash, w, h} (viewport). Without opts only storage is read: no hash, desktop width.
// The hash overrides storage; a maximised dock is a moment, never restored from storage.
export function load(storage, opts) {
  const o = opts || {}, raw = storage ? read(storage) : {};
  const w = Number.isFinite(o.w) ? o.w : Infinity, vh = Number.isFinite(o.h) ? o.h : 0;
  const s = defaults();
  const mode = raw.mode === 'tree' ? 'holo' : raw.mode;
  s.chosen = raw.chosen === true && MODES.includes(mode);
  s.mode = autoMode(w, vh, { mode, chosen: s.chosen });
  s.prev = raw.prev === 'collapsed' ? 'collapsed' : 'expanded';
  if (raw.state === 'collapsed' || raw.state === 'expanded') s.state = raw.state;
  else if (raw.state === 'max') s.state = s.prev;
  else if (w < 520) s.state = 'collapsed';
  const hh = raw.h && typeof raw.h === 'object' ? raw.h : {};
  s.h = { holo: height(hh.holo === undefined ? hh.tree : hh.holo), ring: height(hh.ring) };
  if (typeof raw.legend === 'boolean') s.legend = raw.legend;
  s.role = role(raw.role);
  s.logCollapsed = raw.logCollapsed === true;
  s.activityCollapsed = raw.activityCollapsed === true;
  const hs = parseHash(o.hash);
  if (hs.mode) { s.mode = hs.mode; s.chosen = true; }
  if (hs.state === 'max' && s.state !== 'max') s.prev = s.state;
  if (hs.state) s.state = hs.state;
  if (hs.legend !== undefined) s.legend = hs.legend;
  return s;
}

export function save(storage, s) {
  const state = s.state === 'max' ? (s.prev === 'collapsed' ? 'collapsed' : 'expanded') : s.state;
  const h = s.h || {};
  try {
    storage.setItem(KEY, JSON.stringify({ mode: s.mode, chosen: !!s.chosen, state, prev: s.prev,
      h: { holo: height(h.holo), ring: height(h.ring) }, legend: s.legend !== false,
      role: role(s.role), logCollapsed: s.logCollapsed === true, activityCollapsed: s.activityCollapsed === true }));
    return true;
  } catch (e) {
    return false;
  }
}

const KEYS = { __proto__: null, l: 'legend', h: 'holo', t: 'holo', r: 'ring', g: 'dock', f: 'max', escape: 'escape' };

// evt: {key, ctrlKey, metaKey, altKey, repeat, targetTag, editable}. Shift is allowed (capital letters).
export function keyAction(evt) {
  if (!evt || evt.ctrlKey || evt.metaKey || evt.altKey || evt.repeat || evt.editable) return null;
  if (/^(INPUT|TEXTAREA|SELECT)$/i.test(evt.targetTag || '')) return null;
  return KEYS[String(evt.key || '').toLowerCase()] || null;
}

// Applies a keyAction (or a button's equivalent) to the UI state. Returns the same object when nothing changes,
// so Escape with no maximised dock tells the caller to close the inspector instead.
export function step(s, action) {
  const to = (state) => ({ ...s, state, prev: state === 'max' ? (s.state === 'collapsed' ? 'collapsed' : 'expanded') : s.prev });
  switch (action) {
    case 'holo': case 'ring': return { ...s, mode: action, chosen: true };
    case 'legend': return { ...s, legend: !s.legend };
    case 'dock': return to(s.state === 'collapsed' ? 'expanded' : 'collapsed');
    case 'max': return to(s.state === 'max' ? s.prev : 'max');
    case 'escape': return s.state === 'max' ? to(s.prev) : s;
    default: return s;
  }
}

// Keyboard on the dock's resize separator. Returns the new height in px, 'reset' (back to the mode default) or null.
export function gripKey(evt, total, vh, low, cap) {
  const st = evt.shiftKey ? 72 : 24;
  const next = { __proto__: null, ArrowUp: total + st, ArrowDown: total - st, PageUp: total + vh * 0.1, PageDown: total - vh * 0.1,
    Home: low, End: cap }[evt.key];
  if (evt.key === 'Enter') return 'reset';
  return next === undefined ? null : Math.round(Math.max(low, Math.min(cap, next)));
}
