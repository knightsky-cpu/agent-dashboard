export class Tabs {
  names = [];
  current = null;
  open(name) {
    if (!/^lab-term-[a-z0-9-]{1,32}$/.test(name)) return false;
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
