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
