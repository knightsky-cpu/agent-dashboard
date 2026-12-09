// A tab is one machine's shell (T4); its key is "<machine>/<shell>".
const TAB = /^([A-Za-z0-9-]{1,24})\/(lab-term-[a-z0-9-]{1,32})$/;
export function tabKey(machine, shell) { return `${machine}/${shell}`; }
// FT2: the gateway's id for one shell, stable for its life and never reused (16 to 64 of [A-Za-z0-9_-]).
export function validShellId(id) { return typeof id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(id); }
export function parseTab(key) {
  const m = TAB.exec(String(key));
  return m ? { machine: m[1], shell: m[2] } : null;
}
// BT1: a link from the Machines page, "#open=<machine>&run=<command>". Exactly those two
// keys, once each; the command must be on the allow-list, and what is typed is the
// allow-list's own text, never the hash's. The caller still checks the hub lists the machine.
const LINK_KEYS = Object.freeze({ btop: 'btop\r' });
const LINK_MACHINE = /^[A-Za-z0-9-]{1,24}$/; // the machine part of a tab key
export function parseLink(hash) {
  const text = String(hash).replace(/^#/, '');
  // URLSearchParams would drop a leading "?" and empty "&" parts: the raw text may hold neither (review 189 F8).
  if (text.startsWith('?') || text.split('&').includes('')) return null;
  const params = new URLSearchParams(text);
  // Exactly two pairs, one "open" and one "run" (review 185 F7).
  if ([...params].length !== 2 || !params.has('open') || !params.has('run')) return null;
  const machine = params.get('open'), run = params.get('run');
  if (typeof machine !== 'string' || !LINK_MACHINE.test(machine) || !Object.hasOwn(LINK_KEYS, run)) return null;
  return { machine, keys: LINK_KEYS[run] };
}
// BT1b: the hub machine a link names. The link may differ in case from the hub's name; exactly
// one listed name may match, and it must itself fit a tab key. Returns the hub's own name, or null.
// Both arguments are checked here too, not only by the caller (review 189 F3).
export function linkMachine(names, machine) {
  if (!Array.isArray(names) || typeof machine !== 'string' || !LINK_MACHINE.test(machine)) return null;
  const lower = machine.toLowerCase();
  const found = names.filter(name => typeof name === 'string' && name.toLowerCase() === lower);
  return found.length === 1 && LINK_MACHINE.test(found[0]) ? found[0] : null;
}
// Each machine keeps one of six colours.
export function machineColour(name) {
  let hash = 0;
  for (const char of String(name)) hash = (hash + char.charCodeAt(0)) % 6;
  return hash;
}
export class Tabs {
  names = [];
  current = null;
  open(name) {
    if (!parseTab(name)) return false;
    if (!this.names.includes(name)) {
      if (this.names.length === 6) return false;
      this.names.push(name);
    }
    this.current = name;
    return true;
  }
  select(name) { if (this.names.includes(name)) this.current = name; }
  close(name) {
    const index = this.names.indexOf(name);
    if (index < 0) return;
    this.names.splice(index, 1);
    if (this.current === name) this.current = this.names[index] ?? this.names.at(-1) ?? null;
  }
  folded(width) { return width < 600; }
}
export function scrollDecision(atBottom, action) {
  const scroll = action === 'input' || action === 'latest' || (action === 'output' && atBottom);
  return { scroll, latest: !scroll && !atBottom };
}

// The visible tab text: machine plus the shell's own part of its name, so tabs
// stay distinct when the row is tight. The full name stays in the title.
export function shortTabLabel(machine, name) {
  return `${machine} ${String(name).replace(/^lab-term-/, '')}`;
}

// Text size (owner, 2026-12-08: too large on the phone). Narrow screens start
// smaller; the owner's own choice is kept per device within these bounds.
export function defaultFontSize(width) {
  if (width < 600) return 11;
  if (width < 1000) return 12;
  return 14;
}
export function clampFontSize(value) {
  const n = Number(value);
  // A blank stored size, spaces included, means the default (review 143 F3).
  if (value === null || String(value).trim() === '' || !Number.isFinite(n)) return null;
  return Math.min(22, Math.max(8, Math.round(n)));
}
