// Markup shared by the Network panels.
import { esc } from './fmt.js';
export const panel = (title, body, cls = '') => '<section class="pg-panel ' + cls + '"><h3>' + esc(title) + '</h3>' + body + '</section>';
export const row = (label, value) => '<div class="pg-row"><span>' + esc(label) + '</span><b>' + esc(value) + '</b></div>';
