// accounts-model.js: pure model for the P4b accounts and usage panel.
// No DOM, no I/O. Contract: docs/p4b-accounts.md §3.
// Times: `now` and every time this module returns are epoch milliseconds.
// Inputs may carry epoch seconds (server `as_of`, Codex `ts`/`resets_at`) or ISO strings; toMs() normalises.

/** Severity colours (theme.css: --n1, --review, --wait, --idle). */
export const COLOURS = Object.freeze({
  ok: '#00e5ff',
  amber: '#ffd21f',
  orange: '#ff7a2f',
  none: '#5d678f',
});

const AMBER_AT = 80;
const ORANGE_AT = 95;

// Claude's own severity words. Anything else falls back to the thresholds.
const SEVERITY = Object.freeze({
  normal: 'ok', ok: 'ok', low: 'ok', info: 'ok', none: 'ok',
  warning: 'amber', warn: 'amber', medium: 'amber', elevated: 'amber',
  critical: 'orange', high: 'orange', error: 'orange', exceeded: 'orange', danger: 'orange',
});

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const own = (o) => (isObj(o) ? Object.keys(o) : []);

/** Epoch seconds or ms, or an ISO date string, to epoch ms; null when unusable. */
export function toMs(v) {
  const n = num(v);
  if (n !== null) return n < 1e11 ? n * 1000 : n;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/**
 * Severity level for a meter: 'ok' | 'amber' | 'orange' | 'none'.
 * No usable percent gives 'none' (grey), even with a severity word. Otherwise a known `severity` word
 * (Claude's own) wins; else amber at >= 80 % and orange at >= 95 %, judged on the rounded percent shown.
 */
export function level(percent, severity) {
  const p = num(percent);
  if (p === null) return 'none'; // no reading is grey, whatever the severity says
  if (typeof severity === 'string') {
    const s = SEVERITY[severity.trim().toLowerCase()];
    if (s) return s;
  }
  const r = Math.round(p);
  if (r >= ORANGE_AT) return 'orange';
  if (r >= AMBER_AT) return 'amber';
  return 'ok';
}

/** "resets in 2 h 14 min", "resets in 3 d 4 h", "reset due", or '' when unknown. */
export function resetsIn(resetsAt, now) {
  const t = toMs(resetsAt);
  const n = num(now);
  if (t === null || n === null) return '';
  const ms = t - n;
  if (ms <= 0) return 'reset due';
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'resets in under 1 min';
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return `resets in ${d} d${h ? ` ${h} h` : ''}`;
  if (h > 0) return `resets in ${h} h${m ? ` ${m} min` : ''}`;
  return `resets in ${m} min`;
}

// Only the parts of P1 token.usage.rate_limits the contract carries (p1-design §4): primary and secondary,
// each {used_percent, window_minutes, resets_at}. plan_type and resets_in_seconds are never sent.
function windowOf(w) {
  if (!isObj(w)) return null;
  return { used_percent: w.used_percent, window_minutes: w.window_minutes, resets_at: w.resets_at };
}

const UNKNOWN_MACHINE = 'unknown machine';

/**
 * THE adapter for the store's Codex data. Every read of Codex sessions goes through here.
 * Shape (docs/p4-design.md §6): state.sessions = {"<host_id>|<session_id>": {hostId, host, machine?, harness,
 *   sessionId, usage: <P1 token.usage data>, usageTs: envelope ts, epoch s}}. Only harness "codex" with a
 *   usage object is read. Look up the mapped machine id (session.machine, else session.host)
 *   in state.machines for its display name, falling back to that id; unmapped hosts are "unknown machine".
 *   Never the raw host_id and never a hostname. Context uses usage.last_input_tokens (the newest turn),
 *   never the cumulative input_tokens. Anything odd is skipped; never throws.
 * Returns every session record, newest first, normalised:
 *   {machineId, machine (display name), session, ts(ms|null), limits: {primary, secondary} | null, input, window}
 */
function codexSessions(state) {
  const out = [];
  const st = isObj(state) ? state : {};
  const sessions = isObj(st.sessions) ? st.sessions : null;
  for (const key of own(sessions)) {
    const s = sessions[key];
    if (!isObj(s) || s.harness !== 'codex' || !isObj(s.usage)) continue;
    const bar = key.indexOf('|');
    const machineId = str(s.machine) ?? str(s.host); // never the raw host_id key
    const record = machineId && Array.isArray(st.machines) ? st.machines.find(m => isObj(m) && m.id === machineId) : null;
    const machine = str(record && record.name) ?? machineId ?? UNKNOWN_MACHINE;
    const session = str(s.sessionId) ?? (bar > 0 && bar < key.length - 1 ? key.slice(bar + 1) : null);
    if (session === null) continue;
    const u = s.usage;
    const rl = isObj(u.rate_limits) ? u.rate_limits : {};
    const primary = windowOf(rl.primary);
    const secondary = windowOf(rl.secondary);
    out.push({
      machineId,
      machine,
      session,
      ts: toMs(s.usageTs),
      limits: primary || secondary ? { primary, secondary } : null,
      input: num(u.last_input_tokens),
      window: num(u.context_window),
    });
  }
  out.sort((a, b) => (b.ts ?? -Infinity) - (a.ts ?? -Infinity)
    || (a.machine < b.machine ? -1 : a.machine > b.machine ? 1 : 0)
    || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0));
  return out;
}

/** Dated Codex rate-limit readings, newest first: [{machine, session, ts, primary, secondary}]. */
export function codexLimits(state) {
  return codexSessions(state)
    .filter((s) => s.limits && s.ts !== null)
    .map((s) => ({
      machine: s.machine,
      session: s.session,
      ts: s.ts,
      primary: s.limits.primary,
      secondary: s.limits.secondary,
    }));
}

const NAMES = Object.freeze({ claude: 'Claude', codex: 'Codex', agy: 'agy' });
const NOTES = Object.freeze({
  ok: '',
  unsupported: 'Reading format not recognised',
  error: 'Reading failed',
  pending: 'Waiting for the first reading',
});
const DASH = '—';

/** "under 1 min ago", "12 min ago", "1 h 30 min ago", "2 d ago". */
function ago(ts, now) {
  const mins = Math.floor(Math.max(0, now - ts) / 60000);
  if (mins < 1) return 'under 1 min ago';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 2880) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `${h} h${m ? ` ${m} min` : ''} ago`;
  }
  return `${Math.floor(mins / 1440)} d ago`;
}

/** 'wk' | '5h' | null, from a meter's label text. */
function windowTag(text) {
  if (/week/i.test(text)) return 'wk';
  if (/five|5\s*-?\s*h|session/i.test(text)) return '5h';
  return null;
}

function meter({ label, percent, resetsAt, severity, active, window }, now) {
  const raw = num(percent);
  const p = raw === null ? null : Math.max(0, raw); // a negative reading is shown as 0 %
  const lv = level(p, severity);
  return {
    label,
    percent: p,
    text: p === null ? DASH : `${Math.round(p)}%`,
    fill: p === null ? 0 : Math.min(100, p),
    resets: resetsIn(resetsAt, now),
    level: lv,
    colour: COLOURS[lv],
    active: active !== false,
    window,
  };
}

// The exact form accounts_feed.mask_email produces: one character, "•••", "@", one character, "•••", ".tld".
const MASKED = /^[A-Za-z0-9]•••@[A-Za-z0-9]•••\.[A-Za-z]{2,24}$/;

/** Only the exact server mask (or "hidden") is passed on; anything else becomes "hidden" (D-A1). */
export function safeEmail(v) {
  if (v === undefined || v === null) return null;
  return typeof v === 'string' && (v === 'hidden' || MASKED.test(v)) ? v : 'hidden';
}

function account(a) {
  const o = isObj(a) ? a : {};
  return {
    email: safeEmail(o.email),
    plan: str(o.plan) ?? str(o.plan_tier) ?? str(o.planTier)
      ?? str(o.subscription_type) ?? str(o.subscriptionType),
    org: typeof o.has_org === 'boolean' ? o.has_org : null,
  };
}

function serverCard(p, now) {
  const provider = p.provider;
  const status = Object.prototype.hasOwnProperty.call(NOTES, p.status) ? p.status : 'unsupported';
  const planLimits = provider === 'claude' && typeof p.plan_limits === 'boolean' ? p.plan_limits : null;
  const rows = planLimits !== false && Array.isArray(p.meters) ? p.meters.filter(isObj) : [];
  const meters = rows.map((r) => {
    const kind = str(r.kind);
    const group = str(r.group);
    const windowLabel = kind === 'weekly' ? 'Weekly' : kind === '5h' ? 'Five Hour' : kind;
    const label = provider === 'claude'
      ? [kind ?? group ?? 'usage', str(r.label)].filter(Boolean).join(' · ')
      : ([group, windowLabel].filter(Boolean).join(' · ') || 'usage');
    return meter({
      label,
      percent: r.percent ?? r.percent_used ?? r.used_percent,
      resetsAt: r.resets_at ?? r.reset_time,
      severity: provider === 'claude' ? r.severity : undefined, // Claude's own severity only
      active: r.is_active,
      window: windowTag(`${kind ?? ''} ${group ?? ''}`),
    }, now);
  });
  const asOf = toMs(p.as_of);
  return {
    provider,
    name: NAMES[provider],
    account: account(p.account),
    meters,
    planLimits,
    status,
    asOf,
    asOfText: asOf === null ? '' : `as of ${ago(asOf, now)}`,
    note: status === 'ok' && planLimits === false ? 'No plan limits reported' : NOTES[status],
  };
}

function codexCards(state, now) {
  const st = isObj(state) ? state : {};
  const groups = new Map();
  for (const [order, m] of (Array.isArray(st.machines) ? st.machines : []).entries()) {
    const r = isObj(m) && Object.prototype.hasOwnProperty.call(st.codexAccounts || {}, m.id)
      ? st.codexAccounts[m.id] : null;
    if (!isObj(r)) continue;
    const name = str(m.name) || m.id, fingerprint = r.identity?.fingerprint ?? r.command?.account?.fingerprint;
    const key = fingerprint || order;
    const group = groups.get(key) || { machines: [], order };
    group.machines.push(name);
    if ((isObj(r.weekly) || isObj(r.fiveHour)) && (!group.r || r.read_at > group.r.read_at
      || (r.read_at === group.r.read_at && (r.command?.attempt_at ?? -Infinity) > (group.r.command?.attempt_at ?? -Infinity)))) {
      group.r = r; group.name = name;
    }
    groups.set(key, group);
  }
  const cs = [...groups.values()].flatMap(({ r, name, machines, order }) => {
    if (!r) return [];
    const asOf = r.read_at * 1000;
    const meters = [];
    for (const [key, label, window] of [['fiveHour', 'Five hour', '5h'], ['weekly', 'Weekly window', 'wk']]) {
      const w = r[key];
      if (!isObj(w)) continue;
      const reset = num(w.resets_at) !== null && w.resets_at * 1000 <= now;
      const row = meter({ label, percent: reset ? null : w.used_percent, resetsAt: w.resets_at, window }, now);
      if (reset) row.resets = r.source === 'command' ? 'reset · no reading since' : 'reset · no Codex turn since';
      meters.push(row);
    }
    return [{ provider: 'codex', name: NAMES.codex, machines, order,
      account: { email: null, plan: null, org: null }, meters, status: 'ok', asOf,
      asOfText: (r.source === 'command' ? `as of ${ago(asOf, now)}` : `from the last Codex turn on ${name}, ${ago(asOf, now)}`)
        + (r.command?.error && r.command.attempt_at > r.read_at ? ' · last check failed' : ''),
      stale: now - asOf > 15 * 60 * 1000, note: '' }];
  });
  return cs.length ? cs.sort((a, b) => weeklyUse(b) - weeklyUse(a) || a.order - b.order)
    : [{ provider: 'codex', name: NAMES.codex, account: { email: null, plan: null, org: null },
      meters: [], status: 'none', asOf: null, asOfText: '', note: 'No Codex reading yet' }];
}

// Statusline meters join the machine's account group, without claiming identity themselves.
function machineReadings(state) {
  const st = isObj(state) ? state : {};
  return (Array.isArray(st.machines) ? st.machines : []).flatMap((m, order) => {
    if (!isObj(m)) return [];
    const sources = isObj(st.claudeAccounts) && Object.prototype.hasOwnProperty.call(st.claudeAccounts, m.id)
      ? st.claudeAccounts[m.id] : null;
    if (!isObj(sources)) return [];
    const command = sources.command, statusline = sources.statusline;
    // A command sign-out is authoritative; an older status line cannot hide a failed attempt.
    const useCommand = command?.account?.state === 'signed_out' || command?.meters?.length
      || (command && failedReading(command) && command.attempt_at > (statusline?.attempt_at ?? -Infinity));
    const r = useCommand ? command : statusline?.meters?.length ? statusline : command || statusline;
    if (!isObj(r)) return [];
    return [{ r, order, name: str(m.name) || m.id,
      groupAccount: command?.account?.state === 'signed_in' ? command.account
        : r.source === 'statusline' ? { state: 'unknown' } : r.account,
      account: r.source === 'statusline' ? { state: 'unknown' } : r.account }];
  });
}
const signedIn = c => c.machines.filter(name => !name.endsWith(' (app)')).length;
const APP_FRESH_MS = 15 * 60 * 1000;
const APP_AHEAD_MS = 5 * 60 * 1000;  // a line stamped further ahead than this comes from a wrong clock
const failedReading = r => !!r.error && r.error !== 'identity_unverified';
const weeklyUse = c => Math.max(-1, ...c.meters.filter(m => m.window === 'wk' && num(m.percent) !== null).map(m => m.percent));
function claudeCards(state, now) {
  const groups = new Map();
  for (const x of machineReadings(state)) {
    const { r, account: a, name, order } = x;
    if (a.state === 'signed_out') continue;
    const identified = a.state === 'signed_in' && a.email_masked && a.email_masked !== 'hidden';
    if (!identified && !r.meters.length && !failedReading(r)) continue;
    const grouping = x.groupAccount;
    const groupIdentified = grouping.state === 'signed_in' && grouping.email_masked && grouping.email_masked !== 'hidden';
    const key = grouping.fingerprint ? `fingerprint:${grouping.fingerprint}`
      : groupIdentified ? JSON.stringify([grouping.email_masked, grouping.plan]) : order;
    const group = groups.get(key);
    if (group) {
      group.machines.push(name);
      if (identified && !group.identified) { group.identified = true; group.account = a; }
      if ((r.read_at ?? -Infinity) > (group.r.read_at ?? -Infinity)
        || (r.read_at === group.r.read_at && r.attempt_at > group.r.attempt_at)) group.r = r;
    } else groups.set(key, { r, order, machines: [name], identified, account: a });
  }
  // A shared future reset can link the desktop app to one command fingerprint.
  // Append labels only after grouping: app meters never select a card's reading or identity.
  const st = isObj(state) ? state : {};
  const sources = (Array.isArray(st.machines) ? st.machines : []).filter(isObj).map(m => ({
    id: m.id, name: str(m.name) || m.id,
    readings: isObj(st.claudeAccounts) && Object.prototype.hasOwnProperty.call(st.claudeAccounts, m.id)
      ? st.claudeAccounts[m.id] : null,
  }));
  for (const app of sources) {
    const statusline = app.readings?.statusline;
    if (statusline?.source !== 'statusline' || !Array.isArray(statusline.meters)) continue;
    // AC5 (owner, 2026-12-11): an app signed out since its last usage line must not show,
    // so only a line from the last 15 minutes links the app to an account.
    if (num(statusline.read_at) === null || now - statusline.read_at * 1000 > APP_FRESH_MS
      || statusline.read_at * 1000 - now > APP_AHEAD_MS) continue;
    const matches = new Set();
    for (const meter of statusline.meters) {
      if (!isObj(meter) || !['7d', '5h'].includes(meter.window)
        || num(meter.resets_at) === null || !(meter.resets_at * 1000 > now)) continue;
      for (const peer of sources) {
        const command = peer.readings?.command, account = command?.account;
        if (peer.id === app.id || command?.source !== 'command' || account?.state !== 'signed_in'
          || !account.fingerprint || !Array.isArray(command.meters)) continue;
        if (command.meters.some(m => isObj(m) && m.window === meter.window
          && num(m.resets_at) !== null && m.resets_at * 1000 > now
          && Math.abs(m.resets_at - meter.resets_at) <= 1)) matches.add(account.fingerprint);
      }
    }
    if (matches.size !== 1) continue;
    const [fingerprint] = matches;
    if (fingerprint === app.readings?.command?.account?.fingerprint) continue;
    groups.get(`fingerprint:${fingerprint}`)?.machines.push(`${app.name} (app)`);
  }
  return [...groups.values()].map(g => {
    const r = g.r, asOf = r.read_at === null ? null : r.read_at * 1000;
    const asOfText = asOf === null ? '' : `as of ${ago(asOf, now)}`;
    const failed = failedReading(r);
    return { provider: 'claude', name: 'Claude', machines: g.machines, order: g.order,
      account: { email: g.identified ? g.account.email_masked : null,
        plan: g.identified ? g.account.plan ?? null : null, org: null },
      identityText: g.identified ? '' : 'account not identified',
      meters: r.meters.map(m => meter({ label: [m.window === '5h' ? 'Five hour' : m.window === '7d' ? 'Weekly' : 'Usage',
        m.label === 'all' ? '' : m.label].filter(Boolean).join(' · '), percent: m.used_percent, resetsAt: m.resets_at,
        window: m.window === '7d' ? 'wk' : m.window === '5h' ? '5h' : null }, now)),
      status: failed ? 'error' : 'ok', asOf, asOfText,
      stale: asOf !== null && now - asOf > 15 * 60 * 1000,
      note: failed ? (r.meters.length ? ['Last reading failed', asOfText].filter(Boolean).join(' · ') : 'Reading failed') : '',
    };
  // AC6 (owner, 2026-12-11): the main account first, read as the one signed in on the most
  // machines (app links do not count), then the highest weekly use.
  }).sort((a, b) => signedIn(b) - signedIn(a) || weeklyUse(b) - weeklyUse(a) || a.order - b.order);
}

/** Quiet signed-out summary, shared by every mounted account panel. */
export function signedOutText(state) {
  const names = machineReadings(state).filter(x => x.account.state === 'signed_out')
    .map(x => x.name + (failedReading(x.r) ? ' (Reading failed)' : ''));
  return names.length ? 'Not signed in: ' + names.join(' · ') : '';
}

/** Claude and Codex cards use retained per-machine readings; agy remains on /accounts.json. */
export function cards(serverBody, state, now) {
  const found = {};
  if (isObj(serverBody) && serverBody.enabled === true && Array.isArray(serverBody.providers)) {
    for (const p of serverBody.providers) {
      if (!isObj(p) || p.provider !== 'agy') continue;
      if (!found[p.provider]) found[p.provider] = serverCard(p, now);
    }
  }
  return [...claudeCards(state, now), ...codexCards(state, now), ...(found.agy ? [found.agy] : [])];
}

/** Header chip text, e.g. "Claude 42% wk"; "Accounts" when no card has a reading. */
export function chip(cs) {
  if (!Array.isArray(cs)) return 'Accounts';
  // AC7: the same order as the cards (AC6): the main account first, then the busiest.
  const claude = cs.filter(c => isObj(c) && c.provider === 'claude' && Array.isArray(c.meters))
    .sort((a, b) => (Array.isArray(b.machines) ? signedIn(b) : 0) - (Array.isArray(a.machines) ? signedIn(a) : 0)
      || weeklyUse(b) - weeklyUse(a));
  for (const c of [...claude, ...cs.filter(c => !claude.includes(c))]) {
    if (!isObj(c) || !Array.isArray(c.meters)) continue;
    const ms = c.meters.filter((m) => isObj(m) && m.percent !== null && num(m.percent) !== null);
    const m = (c.provider === 'claude' ? ms.filter(x => x.window === 'wk').sort((a, b) => b.percent - a.percent)[0] : null)
      || ms.find((x) => x.window === 'wk' && x.active) || ms.find((x) => x.window === 'wk')
      || ms[0];
    if (m) return [c.name, m.text, m.window].filter(Boolean).join(' ');
  }
  return 'Accounts';
}

/**
 * Context rows carry the mapped machine id (null for an unmapped host); renderers resolve its name and colour.
 * Codex: last_input_tokens (newest turn) / context_window, an estimate marked "≈",
 * newest first; a dash when last_input_tokens is absent (the cumulative input_tokens is never used).
 * Claude uses its newest status-line reading; only token-derived readings carry "≈".
 */
export function contexts(state) {
  const rows = codexSessions(state).map((s) => {
    const ok = s.input !== null && s.window !== null && s.window > 0 && s.input >= 0;
    const percent = ok ? (s.input / s.window) * 100 : null;
    return {
      provider: 'codex',
      machine: s.machineId,
      session: s.session,
      percent,
      text: percent === null ? DASH : `≈ ${Math.round(percent)}%`,
      estimate: true,
    };
  });
  const st = isObj(state) ? state : {};
  const sessions = isObj(st.sessions) ? Object.values(st.sessions) : [];
  const claude = sessions.filter(s => isObj(s) && s.harness === 'claude' && isObj(s.context)
    && str(s.sessionId) && num(s.context.used_percent) !== null && s.context.used_percent >= 0 && s.context.used_percent <= 100)
    .map(s => {
      const machineId = str(s.machine) ?? str(s.host);
      const record = machineId && Array.isArray(st.machines) ? st.machines.find(m => isObj(m) && m.id === machineId) : null;
      return { s, machineId, name: str(record && record.name) ?? machineId ?? UNKNOWN_MACHINE };
    })
    .sort((a, b) => (num(b.s.contextTs) ?? -Infinity) - (num(a.s.contextTs) ?? -Infinity)
      || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      || (a.s.sessionId < b.s.sessionId ? -1 : a.s.sessionId > b.s.sessionId ? 1 : 0));
  for (const { s, machineId } of claude) {
    const percent = s.context.used_percent, estimate = s.context.estimate === true;
    rows.push({ provider: 'claude', machine: machineId,
      session: s.sessionId, percent, text: `${estimate ? '≈ ' : ''}${Math.round(percent)}%`, estimate });
  }
  if (!claude.length) rows.push({ provider: 'claude', machine: null, session: null, percent: null,
    text: 'No Claude context reading yet', estimate: false });
  rows.push({ provider: 'agy', machine: null, session: null, percent: null, text: 'agy does not report context', estimate: false });
  return rows;
}
