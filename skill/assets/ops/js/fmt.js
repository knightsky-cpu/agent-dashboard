// Formatting helpers for the ops page. Pure: no DOM, no globals.

const ESC = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'};
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ESC[c]);

// Machine colours from the classic template; used when a record has no usable colour.
export const PAL = Object.freeze(['#00e5ff', '#ff2bd6', '#a6ff00', '#9d7bff', '#ff5a6e', '#00ffa3']);
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
export const hex = (c, i = 0) =>
  typeof c === 'string' && HEX.test(c) ? c : PAL[Number.isInteger(i) && i > 0 ? i % PAL.length : 0];

// Byte, rate and duration formats ported unchanged from skill/assets/template.html.
export const GB = b => (b / 2 ** 30).toFixed(1);
export const MB = b => b >= 2 ** 30 ? GB(b) + ' GB' : Math.round(b / 2 ** 20) + ' MB';
export const RATE = b => b >= 2 ** 20 ? (b / 2 ** 20).toFixed(1) + ' MB/s' : b >= 1024 ? Math.round(b / 1024) + ' KB/s' : Math.round(b) + ' B/s';
export const dur = s => s >= 86400 ? Math.floor(s / 86400) + ' d ' + Math.floor(s % 86400 / 3600) + ' h'
  : s >= 3600 ? Math.floor(s / 3600) + ' h ' + Math.floor(s % 3600 / 60) + ' m'
  : Math.max(1, Math.floor(s / 60)) + ' m';
export const ago = s => s < 60 ? s + ' s ago' : dur(s) + ' ago';

export const pct = (v, digits = 0) => typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) + '%' : '?';

// Adds the page's ?k= key (read from a location.search string) to a same-origin URL.
// A #fragment stays last: the key goes into the query part before it.
export const withKey = (path, search) => {
  const k = new URLSearchParams(search || '').get('k');
  if (!k) return path;
  const h = path.indexOf('#'), base = h < 0 ? path : path.slice(0, h), frag = h < 0 ? '' : path.slice(h);
  return base + (base.includes('?') ? '&' : '?') + 'k=' + encodeURIComponent(k) + frag;
};

// "user@example.com" -> "u•••@e•••.com". Gives "" unless the input is local@label.tld and both the
// local part and the first domain label start with [A-Za-z0-9].
// The result is still data text: callers must pass it through esc like any other string.
const ALNUM = /^[A-Za-z0-9]/;
export const maskEmail = e => {
  if (typeof e !== 'string') return '';
  const at = e.lastIndexOf('@');
  const local = e.slice(0, at), labels = e.slice(at + 1).split('.');
  const tld = labels[labels.length - 1];
  if (at < 1 || labels.length < 2 || !ALNUM.test(local) || !ALNUM.test(labels[0]) || !/^[a-z0-9-]+$/i.test(tld)) return '';
  return local[0] + '•••@' + labels[0][0] + '•••.' + tld;
};
