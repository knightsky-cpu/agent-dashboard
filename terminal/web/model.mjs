// A tab is one machine's shell (T4); its key is "<machine>/<shell>".
const TAB = /^([A-Za-z0-9-]{1,24})\/(lab-term-[a-z0-9-]{1,32})$/;
export function tabKey(machine, shell) { return `${machine}/${shell}`; }
// FT2: the gateway's id for one shell, stable for its life and never reused (16 to 64 of [A-Za-z0-9_-]).
export function validShellId(id) { return typeof id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(id); }
export function parseTab(key) {
  const m = TAB.exec(String(key));
  return m ? { machine: m[1], shell: m[2] } : null;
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
