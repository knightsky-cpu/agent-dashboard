// /view/terminal: a static link to the terminal's own origin, never a terminal host (decision D44 a;
// no terminal route, frame, socket or shell is ever served through the dashboard server, D46 b).
// TERMINAL_ORIGIN is set at deploy time to the terminal's https origin; '' means not configured here.
import { esc } from './fmt.js';

export const TERMINAL_ORIGIN = '';
export const NOT_CONFIGURED = 'Terminal: open it from its own secure origin (not configured on this server)';

// Only a bare https origin (no credentials, path, query or fragment) becomes a link; anything else is
// treated as not configured. The page's ?k= key is never added: it belongs to this origin only.
export function originOf(o) {
  if (typeof o !== 'string' || !/^https:\/\//i.test(o)) return null;
  let u;
  try { u = new URL(o); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== '/')) return null;
  return u.origin + '/';
}

export function terminalHTML(origin) {
  const href = originOf(origin);
  if (!href) {
    return '<div class="empty-state" role="status"><b>' + esc(NOT_CONFIGURED) + '</b>'
      + '<span>This page only links to the terminal; nothing here reads or runs a shell.</span></div>';
  }
  return '<div class="empty-state" role="status"><b>Terminal</b>'
    + '<span><a href="' + esc(href) + '" rel="noopener noreferrer">Open the terminal on its own origin</a></span>'
    + '<span>This page only links to the terminal; nothing here reads or runs a shell.</span></div>';
}

export function mount(el) {
  el.innerHTML = terminalHTML(TERMINAL_ORIGIN);
  return { render() {}, resize() {}, destroy() { el.innerHTML = ''; } };
}
