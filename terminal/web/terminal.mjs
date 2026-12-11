import { KeyMap, hardwareKey, scrollKey, touchKeyboard } from './keys.mjs';
import { scrollDecision, parseTab, tabKey, validShellId } from './model.mjs';

export const OPTIONS = {
  cursorBlink: true, customGlyphs: true,
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  fontSize: 14, fontWeight: 'normal', fontWeightBold: 'bold', lineHeight: 1, letterSpacing: 0,
  drawBoldTextInBrightColors: true, scrollOnUserInput: true, convertEol: false,
  theme: {
    background: '#101713', foreground: '#edf4eb', cursor: '#edf4eb', cursorAccent: '#101713',
    selectionBackground: '#3b5949', selectionInactiveBackground: '#293d32',
    black: '#17191c', red: '#ff5f57', green: '#5af78e', yellow: '#f3f99d', blue: '#57c7ff',
    magenta: '#ff6ac1', cyan: '#9aedfe', white: '#f1f1f0', brightBlack: '#686868',
    brightRed: '#ff5f57', brightGreen: '#5af78e', brightYellow: '#f3f99d', brightBlue: '#57c7ff',
    brightMagenta: '#ff6ac1', brightCyan: '#9aedfe', brightWhite: '#ffffff',
  },
};
export class TerminalPane {
  constructor({ host, Terminal, FitAddon, WebglAddon, ResizeObserver = globalThis.ResizeObserver,
    viewport = globalThis.visualViewport, connection, onLatest = () => {}, onKeys = () => {}, onInput = () => {}, fontSize = OPTIONS.fontSize,
    hardwareKeys = touchKeyboard() }) {
    // onInput: real input to this pane restarts the page's idle clock (PBc). PBc2 (review 237 F1): only
    // the owner's own key, key-bar tap, paste, composition or text input counts. xterm's own replies come
    // through onData too, so onData and onBinary never count by themselves: the event that produced
    // typed data has already counted it.
    Object.assign(this, { host, connection, viewport, onLatest, onKeys, onInput });
    this.keys = new KeyMap();
    this.scrollVersion = 0;
    this.term = new Terminal({ ...OPTIONS, fontSize, theme: { ...OPTIONS.theme } });
    this.addon = new FitAddon();
    this.term.loadAddon(this.addon);
    this.term.open(host);
    try {
      this.gl = new WebglAddon();
      this.gl.onContextLoss(() => this.dropGL());
      this.term.loadAddon(this.gl);
    } catch { this.dropGL(); }
    // xterm's own replies (focus and mouse reports, status answers) start with ESC or CSI:
    // they go out unchanged, never use up a sticky Ctrl or Alt and never move the view
    // (audit terminal-web-3). Only other input is the user's typing.
    this.term.onData(data => {
      if (/^[\x1b\x9b]/.test(data)) { this.connection.send(data); return; }
      this.latest(); this.connection.send(this.keys.input(data)); this.onKeys();
    });
    // A key xterm turned into input (it fires just before that key's onData).
    this.term.onKey(() => this.onInput());
    // Paste, IME composition and text input (dictation, the on-screen keyboard) reach xterm's text field
    // without an onKey; their data follows through onData, the composed text a turn later. Capturing on
    // the terminal's element runs before xterm's own handlers, which stop a paste from bubbling.
    for (const type of ['paste', 'compositionstart', 'compositionupdate', 'compositionend', 'input'])
      this.term.element.addEventListener(type, () => this.onInput(), { capture: true });
    // iPhone and iPad hardware keyboards: Ctrl, Esc, Tab and the arrows by name (see keys.mjs).
    // A key mapped here never reaches xterm's onKey, so it counts as input here.
    if (hardwareKeys) {
      this.term.attachCustomKeyEventHandler(event => {
        // Shift+Page Up/Down scroll the scrollback, as in a desktop terminal (review 157 K2).
        const pages = scrollKey(event);
        if (pages !== null) { this.onInput(); event.preventDefault?.(); this.term.scrollPages(pages); return false; }
        const sequence = hardwareKey(event, this.term.modes?.applicationCursorKeysMode);
        if (sequence === null) return true;
        this.onInput();
        event.preventDefault?.();
        this.term.input(sequence, true);
        return false;
      });
    }
    this.term.onBinary(data => {
      this.latest(); this.connection.send(Uint8Array.from(data, char => char.charCodeAt(0)));
    });
    this.term.onScroll(() => {
      if (!this.atBottom()) this.scrollVersion++;
      this.onLatest(!this.atBottom());
    });
    this.resize = () => this.fit();
    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(host);
    viewport?.addEventListener('resize', this.resize);
    this.fit();
  }
  setFontSize(size) {
    this.term.options.fontSize = size;
    this.fit();
  }
  dropGL() {
    const gl = this.gl;
    this.gl = null;
    try { gl?.dispose(); } catch { /* The default renderer remains usable. */ }
  }
  atBottom() {
    const buffer = this.term.buffer.active;
    return buffer.viewportY >= buffer.baseY;
  }
  output(data, done) {
    const decision = scrollDecision(this.atBottom(), 'output');
    const version = this.scrollVersion;
    this.term.write(data, () => {
      done?.();
      if (this.disposed) return;
      if (decision.scroll && version === this.scrollVersion) this.term.scrollToBottom();
      this.onLatest(!this.atBottom());
    });
  }
  key(value) {
    this.onInput();
    this.latest();
    if (value === 'ctrl' || value === 'alt') this.keys.toggle(value);
    else this.connection.send(this.keys.encode(value, this.term.modes.applicationCursorKeysMode));
    this.onKeys();
    this.term.focus();
  }
  latest() { this.term.scrollToBottom(); this.onLatest(false); }
  setActive(active) {
    this.host.hidden = !active;
    if (active) { this.fit(); this.onLatest(!this.atBottom()); this.onKeys(); this.term.focus(); }
  }
  fit() {
    if (this.host.hidden || this.disposed) return;
    this.addon.fit();
    this.connection.resize(this.term.rows, this.term.cols);
  }
  dispose() {
    this.disposed = true;
    this.connection.stop();
    this.observer.disconnect();
    this.viewport?.removeEventListener('resize', this.resize);
    this.dropGL();
    this.term.dispose();
  }
}
export function viewportBox(viewport, height) {
  return { height: viewport?.height ?? height, top: viewport?.offsetTop ?? 0,
    left: viewport?.offsetLeft ?? 0, width: viewport?.width ?? null };
}
// A saved tab is { machine, id, name }: the shell's id decides what it reattaches to,
// the name is for display (FT2, audit terminal-web-5). Entries saved before FT2 were
// names with no id; they never fit here, so they are dropped. One entry per shell id, six at most.
function validTabs(entries) {
  const out = [];
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (out.length === 6 || entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const { machine, id, name } = entry;
      if (typeof machine !== 'string' || typeof name !== 'string' || !validShellId(id)) continue;
      if (!parseTab(tabKey(machine, name))) continue;
      if (out.some(other => other.machine === machine && other.id === id)) continue;
      out.push({ machine, id, name });
    }
  }
  return out;
}
export function readTabs(storage) {
  try { return validTabs(JSON.parse(storage.getItem('terminal-tabs'))); } catch { return []; }
}
export function saveTabs(storage, names) {
  try { storage.setItem('terminal-tabs', JSON.stringify(validTabs(names))); } catch { /* Storage may be disabled. */ }
}
