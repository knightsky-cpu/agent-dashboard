// Process-to-record matching. Behaviour-identical to the classic template's matchProcs
// (tests/js/ops-match.test.mjs runs both side by side).

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Each agent takes the not-yet-used procs whose label equals or starts with one of its keys
// (`match` or `name`, normalised, at least 3 chars). `match: false` gives null. Agents claim in order.
export const matchProcs = (m, procs) => {
  const left = procs.map(p => ({ p, k: norm(p.label), used: false }));
  const byAgent = new Map();
  m.agents.forEach(a => {
    if (a.match === false) { byAgent.set(a, null); return; }
    const keys = [].concat(a.match || a.name).map(norm).filter(k => k.length >= 3);
    const mine = left.filter(o => !o.used && keys.some(k => o.k === k || o.k.startsWith(k)));
    mine.forEach(o => { o.used = true; });
    byAgent.set(a, mine.map(o => o.p));
  });
  return { byAgent, rest: left.filter(o => !o.used).map(o => o.p) };
};
