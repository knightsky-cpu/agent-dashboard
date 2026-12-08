export const SYMBOLS = ['|', '~', '/', '-', '_', '\\', '`', '$'];
export class KeyMap {
  ctrl = false;
  alt = false;
  toggle(key) { if (key === 'ctrl' || key === 'alt') this[key] = !this[key]; }
  encode(key, applicationCursor = false) {
    const arrows = { up: 'A', down: 'B', right: 'C', left: 'D' };
    let value = arrows[key] ? `\x1b${applicationCursor ? 'O' : '['}${arrows[key]}`
      : key === 'esc' ? '\x1b' : key === 'tab' ? '\t' : key;
    return this.input(value);
  }
  input(value) {
    if (this.ctrl && /^[a-z]$/i.test(value)) value = String.fromCharCode(value.toUpperCase().charCodeAt(0) - 64);
    if (this.alt) value = '\x1b' + value;
    this.ctrl = this.alt = false;
    return value;
  }
}

// Hardware keyboards on iPhone and iPad: WebKit gives keydowns in xterm's text field a
// keyCode of 229 or 0, and xterm maps Ctrl and named keys by keyCode, so Ctrl-C, Esc,
// Tab and the arrows were lost. These map them by the named key instead. Typing,
// Command shortcuts (copy, paste), Option characters and composition stay with xterm.
const CTRL = { '@': '\x00', ' ': '\x00', '[': '\x1b', '\\': '\x1c', ']': '\x1d', '^': '\x1e', '_': '\x1f', '?': '\x7f' };
const CURSOR = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D', Home: 'H', End: 'F' };
const TILDE = { Delete: '3', PageUp: '5', PageDown: '6' };
export function hardwareKey(event, applicationCursor = false) {
  if (event?.type !== 'keydown' || event.metaKey || event.isComposing) return null;
  const key = String(event.key ?? '');
  const mod = 1 + (event.shiftKey ? 1 : 0) + (event.altKey ? 2 : 0) + (event.ctrlKey ? 4 : 0);
  if (CURSOR[key]) {
    if (mod > 1) return `\x1b[1;${mod}${CURSOR[key]}`;
    return `\x1b${applicationCursor ? 'O' : '['}${CURSOR[key]}`;
  }
  if (TILDE[key]) return mod > 1 ? `\x1b[${TILDE[key]};${mod}~` : `\x1b[${TILDE[key]}~`;
  if (event.altKey) return null;
  if (event.ctrlKey) {
    if (/^[a-z]$/i.test(key)) return String.fromCharCode(key.toUpperCase().charCodeAt(0) - 64);
    return CTRL[key] ?? null;
  }
  if (key === 'Escape') return '\x1b';
  if (key === 'Tab') return event.shiftKey ? '\x1b[Z' : '\t';
  if (key === 'Enter') return '\r';
  if (key === 'Backspace') return '\x7f';
  return null;
}
// iPhone, iPad, and iPadOS reporting itself as a Mac with touch.
export function touchKeyboard(nav = globalThis.navigator) {
  if (!nav) return false;
  return /iPhone|iPad|iPod/.test(String(nav.userAgent ?? '')) || (nav.platform === 'MacIntel' && Number(nav.maxTouchPoints) > 1);
}
