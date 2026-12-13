import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  level, resetsIn, codexLimits, cards, chip, contexts, COLOURS, safeEmail,
} from '../../skill/assets/ops/js/accounts-model.js';

const fx = (name) => JSON.parse(readFileSync(new URL(`../fixtures/p4b/${name}`, import.meta.url), 'utf8'));
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0); // ms; fixtures use epoch seconds around this
const MIN = 60000;

// ---- slice 1: severity levels ----
test('level: thresholds at 79/80/94/95 for non-Claude providers', () => {
  assert.equal(level(0), 'ok');
  assert.equal(level(79), 'ok');
  assert.equal(level(80), 'amber');
  assert.equal(level(94), 'amber');
  assert.equal(level(95), 'orange');
  assert.equal(level(100), 'orange');
  assert.equal(level(130), 'orange');
});

test('level: uses the rounded percent the user sees', () => {
  assert.equal(level(79.4), 'ok');
  assert.equal(level(79.5), 'amber');
  assert.equal(level(94.49), 'amber');
  assert.equal(level(94.5), 'orange');
});

test('level: missing, NaN, non-numeric and infinite give none', () => {
  for (const v of [undefined, null, NaN, '42', Infinity, -Infinity, {}, []]) {
    assert.equal(level(v), 'none', String(v));
  }
});

test('level: Claude severity wins over thresholds', () => {
  assert.equal(level(10, 'critical'), 'orange');
  assert.equal(level(10, 'warning'), 'amber');
  assert.equal(level(99, 'normal'), 'ok');
  assert.equal(level(85, 'WARNING'), 'amber');
});

test('level: unknown or non-string severity falls back to thresholds', () => {
  assert.equal(level(85, 'purple'), 'amber');
  assert.equal(level(96, 42), 'orange');
  assert.equal(level(50, null), 'ok');
});

test('COLOURS: one hex colour per level, from the theme', () => {
  assert.equal(COLOURS.ok, '#00e5ff');
  assert.equal(COLOURS.amber, '#ffd21f');
  assert.equal(COLOURS.orange, '#ff7a2f');
  assert.equal(COLOURS.none, '#5d678f');
  assert.ok(Object.isFrozen(COLOURS));
});

// ---- slice 1: countdown ----
test('resetsIn: minutes, hours, days', () => {
  assert.equal(resetsIn(NOW + 12 * MIN, NOW), 'resets in 12 min');
  assert.equal(resetsIn(NOW + 134 * MIN, NOW), 'resets in 2 h 14 min');
  assert.equal(resetsIn(NOW + 120 * MIN, NOW), 'resets in 2 h');
  assert.equal(resetsIn(NOW + (3 * 24 + 4) * 60 * MIN + 5 * MIN, NOW), 'resets in 3 d 4 h');
  assert.equal(resetsIn(NOW + 24 * 60 * MIN, NOW), 'resets in 1 d');
  assert.equal(resetsIn(NOW + 30000, NOW), 'resets in under 1 min');
});

test('resetsIn: accepts epoch seconds and ISO strings', () => {
  assert.equal(resetsIn(NOW / 1000 + 8040, NOW), 'resets in 2 h 14 min');
  assert.equal(resetsIn('2026-12-06T14:14:00Z', NOW), 'resets in 2 h 14 min');
});

test('resetsIn: past reset says due; missing or bad gives empty', () => {
  assert.equal(resetsIn(NOW - MIN, NOW), 'reset due');
  assert.equal(resetsIn(NOW, NOW), 'reset due');
  for (const v of [undefined, null, NaN, 'soon', {}, Infinity]) {
    assert.equal(resetsIn(v, NOW), '', String(v));
  }
  assert.equal(resetsIn(NOW + MIN, NaN), '');
});

// ---- align-accounts: the one adapter reads only state.sessions (P1 token.usage, p4-design §6) ----
// usageTs is the envelope ts in epoch seconds; rate_limits carries only primary/secondary
// {used_percent, window_minutes, resets_at}; context uses last_input_tokens (newest turn).
const SEC = (ms) => ms / 1000;
const byProvider = (cs) => Object.fromEntries(cs.map((c) => [c.provider, c]));
// Retained machine readings are independent of the live-session fixture used by context tests.
const accountState = () => ({ ...fx('state-sessions.json'), machines: [{ id: 'bravo', name: 'bravo' }],
  codexAccounts: { bravo: { read_at: SEC(NOW - 12 * MIN),
    fiveHour: { used_percent: 12, resets_at: SEC(NOW + 10 * MIN) },
    weekly: { used_percent: 96, resets_at: SEC(NOW + 5 * 86400000) } } } });
const one = (usage, usageTs = SEC(NOW), extra = {}) => ({ sessions: { 'alpha|a': {
  host: 'alpha', harness: 'codex', sessionId: 'a', usage, usageTs, ...extra } } });

test('codexLimits: newest dated reading first, machine, session and ms time from state.sessions', () => {
  const r = codexLimits(fx('state-sessions.json'));
  assert.deepEqual(r.map((x) => [x.machine, x.session]), [['bravo', 's-b1'], ['alpha', 's-a1'], ['golf', 's-g1']]);
  assert.equal(r[0].ts, NOW - 12 * MIN);
  assert.equal(r[0].primary.used_percent, 12);
  assert.equal(r[0].secondary.window_minutes, 10080);
  assert.ok(!('plan' in r[0]), 'P1 never sends plan_type');
});

test('codexLimits: absent and odd shapes give []', () => {
  for (const s of [undefined, null, 7, 'x', [], {}, { sessions: null }, { sessions: [] }, { sessions: 'x' },
    { sessions: { 'a|b': null } }, fx('state-empty.json')]) {
    assert.deepEqual(codexLimits(s), [], String(JSON.stringify(s)));
  }
});

test('codexLimits: the old state.codex shape is no longer read', () => {
  const old = { codex: { alpha: { sessions: { a: { limits: { primary: { used_percent: 1 } }, ts: SEC(NOW) } } } } };
  assert.deepEqual(codexLimits(old), []);
  assert.equal(cards(null, old, NOW)[0].note, 'No Codex reading yet');
  assert.deepEqual(contexts(old).map((c) => c.provider), ['claude', 'agy']);
});

test('codexLimits: skips odd records, keeps a dated reading with one window', () => {
  const r = codexLimits(fx('state-odd.json'));
  assert.deepEqual(r.map((x) => [x.machine, x.session]), [['echo', 's-e4']]);
  assert.equal(r[0].secondary, null);
});

test('codexLimits: non-codex harness and missing usage are skipped', () => {
  const r = codexLimits(fx('state-sessions.json'));
  assert.ok(!r.some((x) => x.session === 'c-1' || x.session === 's-c0'));
  const claude = { sessions: { 'a|b': { harness: 'claude', usageTs: 1,
    usage: { rate_limits: { primary: { used_percent: 1 } } } } } };
  assert.deepEqual(codexLimits(claude), []);
});

test('codexLimits: usageTs in ms is accepted as-is; the session id falls back to the key', () => {
  assert.equal(codexLimits(one({ rate_limits: { primary: { used_percent: 1 } } }, NOW - MIN))[0].ts, NOW - MIN);
  const s = { sessions: { 'h-zulu|s-z': { host: 'zulu', harness: 'codex', usageTs: SEC(NOW - MIN),
    usage: { last_input_tokens: 10, context_window: 40, rate_limits: { primary: { used_percent: 5 } } } } } };
  assert.deepEqual(codexLimits(s).map((x) => [x.machine, x.session, x.ts]), [['zulu', 's-z', NOW - MIN]]);
  assert.deepEqual(contexts(s)[0], { provider: 'codex', machine: 'zulu', session: 's-z', percent: 25, text: '≈ 25%', estimate: true });
});

test('machine label: an unmapped host (store host null) is "unknown machine", never the raw host_id key', () => {
  const s = { sessions: { 'h-zulu|s-z': { hostId: 'h-zulu', host: null, harness: 'codex', sessionId: 's-z',
    usageTs: SEC(NOW - MIN), usage: { rate_limits: { primary: { used_percent: 5, window_minutes: 10080 } } } } } };
  assert.equal(cards(null, s, NOW)[0].note, 'No Codex reading yet');
  assert.equal(contexts(s)[0].machine, null);
  assert.ok(!/h-zulu/.test(JSON.stringify(cards(null, s, NOW))));
  const mapped = { sessions: { 'h-zulu|s-z': { ...s.sessions['h-zulu|s-z'], host: 'zulu' } } };
  assert.equal(codexLimits(mapped)[0].machine, 'zulu');
});

test('machine label: the store-mapped session.machine wins over the host id', () => {
  const s = one({ rate_limits: { primary: { used_percent: 3, window_minutes: 10080 } }, last_input_tokens: 1, context_window: 4 },
    SEC(NOW - 2 * MIN), { host: 'h-golf', machine: 'golf', hostname: 'real-hostname' });
  const c = codexLimits(s)[0];
  assert.equal(c.machine, 'golf');
  assert.ok(!/h-golf|real-hostname/.test(JSON.stringify(c)));
  assert.equal(contexts(s)[0].machine, 'golf');
  // An empty or non-string machine falls back to the host id.
  for (const machine of ['', null, 7]) {
    assert.equal(codexLimits(one({ rate_limits: { primary: { used_percent: 1 } } }, SEC(NOW), { machine }))[0].machine, 'alpha');
  }
});

test('cards: Codex card from a retained machine reading, labelled from the last reading, never live', () => {
  const c = byProvider(cards(fx('server-enabled.json'), accountState(), NOW)).codex;
  assert.equal(c.status, 'ok');
  assert.equal(c.asOf, NOW - 12 * MIN);
  assert.equal(c.asOfText, 'from the last Codex reading on bravo, 12 min ago');
  assert.ok(!/live/i.test(JSON.stringify(c)));
  assert.deepEqual(c.account, { email: null, plan: null, org: null });
  assert.deepEqual(c.meters.map((m) => [m.label, m.text, m.level, m.window]), [
    ['Five hour', '12%', 'ok', '5h'],
    ['Weekly window', '96%', 'orange', 'wk'],
  ]);
  assert.equal(c.meters[1].resets, 'resets in 5 d');
});

test('cards: a stray plan_type and resets_in_seconds are ignored (P1 never sends them)', () => {
  const c = cards(null, { machines: [{ id: 'alpha' }], codexAccounts: { alpha: {
    read_at: SEC(NOW), plan_type: 'plan-b', weekly: { used_percent: 10, resets_in_seconds: 600 } } } }, NOW)[0];
  assert.equal(c.account.plan, null);
  assert.equal(c.meters[0].resets, '');
});

test('cards: Codex severity ignores a stray severity field (thresholds only)', () => {
  const c = cards(null, { machines: [{ id: 'alpha' }], codexAccounts: { alpha: {
    read_at: SEC(NOW), weekly: { used_percent: 10, severity: 'critical' } } } }, NOW)[0];
  assert.equal(c.meters[0].level, 'ok');
});

test('CX1 Codex shows both retained windows and the chip prefers weekly', () => {
  const c = cards(null, { machines: [{ id: 'alpha' }], codexAccounts: { alpha: {
    read_at: SEC(NOW), fiveHour: { used_percent: 98 }, weekly: { used_percent: 43 } } } }, NOW)[0];
  assert.deepEqual(c.meters.map(m => [m.label, m.percent, m.window]), [['Five hour', 98, '5h'], ['Weekly window', 43, 'wk']]);
  assert.equal(chip([c]), 'Codex 43% wk');
});

test('CX1 session windows alone cannot supply retained account cards', () => {
  for (const length of [300, 60, 2880, 37, 0, -10080, null, undefined, '10080', NaN, Infinity]) {
    const c = cards(null, one({ rate_limits: {
      primary: { used_percent: 98, window_minutes: length }, secondary: { used_percent: 50 },
    } }), NOW)[0];
    assert.deepEqual(c.meters, [], String(length));
    assert.equal(c.status, 'none');
    assert.equal(c.asOf, null);
    assert.equal(c.asOfText, '');
    assert.equal(c.note, 'No Codex reading yet');
    assert.equal(chip([c]), 'Accounts');
  }
});

test('CX1 retained reading wins independently of newer or older session windows', () => {
  for (const slot of ['primary', 'secondary']) {
    const record = (minutes, percent, ts) => ({ harness: 'codex', host: 'alpha', usageTs: SEC(ts),
      usage: { rate_limits: { [slot]: { used_percent: percent, window_minutes: minutes } } } });
    const s = { machines: [{ id: 'alpha' }], codexAccounts: { alpha: {
      read_at: SEC(NOW - 2 * MIN), weekly: { used_percent: 44 } } }, sessions: {
      'alpha|a': record(10080, 18, NOW - 3 * MIN),
      'alpha|b': record(10080, 44, NOW - 2 * MIN),
      'alpha|c': record(300, 99, NOW - MIN),
    } };
    const c = cards(null, s, NOW)[0];
    assert.equal(c.asOf, NOW - 2 * MIN);
    assert.equal(c.asOfText, 'from the last Codex reading on alpha, 2 min ago');
    assert.equal(c.status, 'ok');
    assert.equal(c.note, '');
    assert.deepEqual(c.meters.map(m => m.percent), [44]);
    assert.equal(chip([c]), 'Codex 44% wk');
  }
});

test('CX1 Codex keeps a weekly meter with an unknown percent grey', () => {
  const c = cards(null, { machines: [{ id: 'alpha' }], codexAccounts: { alpha: { read_at: SEC(NOW), weekly: {} } } }, NOW)[0];
  assert.deepEqual(c.meters.map(m => [m.label, m.text, m.level]), [['Weekly window', '—', 'none']]);
  assert.equal(chip([c]), 'Accounts');
});

test('cards: ago text in minutes, hours and days', () => {
  const at = (ago) => cards(null, { machines: [{ id: 'z' }], codexAccounts: {
    z: { read_at: SEC(NOW - ago), weekly: { used_percent: 1 } } } }, NOW)[0].asOfText;
  assert.equal(at(30000), 'from the last Codex reading on z, under 1 min ago');
  assert.equal(at(-5 * MIN), 'from the last Codex reading on z, under 1 min ago');
  assert.equal(at(59 * MIN), 'from the last Codex reading on z, 59 min ago');
  assert.equal(at(90 * MIN), 'from the last Codex reading on z, 1 h 30 min ago');
  assert.equal(at(60 * MIN), 'from the last Codex reading on z, 1 h ago');
  assert.equal(at(50 * 60 * MIN), 'from the last Codex reading on z, 2 d ago');
});

// ---- slice 2: cards ----

test('AC1 cards: hub body gives Codex and agy; Claude requires collector readings', () => {
  const cs = cards(fx('server-enabled.json'), fx('state-sessions.json'), NOW);
  assert.deepEqual(cs.map((c) => c.provider), ['codex', 'agy']);
  assert.deepEqual(cs.map((c) => c.name), ['Codex', 'agy']);
});

test('AC1 cards: old hub Claude meters and identity are ignored', () => {
  assert.equal(byProvider(cards(fx('server-enabled.json'), {}, NOW)).claude, undefined);
});

test('AC1 cards: hub Claude plan_limits and errors cannot supply cards or chip', () => {
  const body = fx('server-enabled.json');
  body.providers = [{ ...body.providers[0], plan_limits: false }];
  assert.equal(byProvider(cards(body, {}, NOW)).claude, undefined);
  assert.equal(chip(cards(body, {}, NOW)), 'Accounts');
  body.providers[0].status = 'error';
  assert.equal(byProvider(cards(body, {}, NOW)).claude, undefined);
});

test('cards: agy meters use thresholds and group labels', () => {
  const a = byProvider(cards(fx('server-enabled.json'), {}, NOW)).agy;
  assert.deepEqual(a.meters.map((m) => [m.label, m.text, m.level]), [
    ['Gemini Models · Weekly', '25%', 'ok'],
    ['Gemini Models · Five Hour', '80%', 'amber'],
    ['Claude and GPT models · Weekly', '95%', 'orange'],
    ['Claude and GPT models · Five Hour', '0%', 'ok'],
  ]);
  assert.deepEqual(a.meters.map((m) => m.window), ['wk', '5h', 'wk', '5h']);
  assert.equal(a.meters[1].resets, 'resets in 1 h');
  assert.equal(a.asOfText, 'as of under 1 min ago');
  assert.deepEqual(a.account, { email: null, plan: null, org: null });
});

test('cards: disabled or absent body still gives the passive Codex card', () => {
  for (const body of [fx('server-disabled.json'), null, undefined, 'x', [], {}]) {
    const cs = cards(body, fx('state-sessions.json'), NOW);
    assert.deepEqual(cs.map((c) => c.provider), ['codex'], String(JSON.stringify(body)));
  }
});

test('cards: no Codex reading gives an empty Codex card', () => {
  for (const st of [fx('state-empty.json'), null, undefined]) {
    const c = cards(fx('server-disabled.json'), st, NOW)[0];
    assert.equal(c.provider, 'codex');
    assert.equal(c.status, 'none');
    assert.deepEqual(c.meters, []);
    assert.equal(c.asOf, null);
    assert.equal(c.asOfText, '');
    assert.equal(c.note, 'No Codex reading yet');
  }
});

test('cards: odd server body fails closed', () => {
  const cs = cards(fx('server-odd.json'), {}, NOW);
  assert.deepEqual(cs.map((c) => c.provider), ['codex', 'agy']);
  const { claude, agy } = byProvider(cs);
  assert.equal(claude, undefined);
  assert.equal(agy.status, 'pending'); // first agy entry wins
  assert.equal(agy.note, 'Waiting for the first reading');
});

test('cards: error and unknown status notes', () => {
  const body = { enabled: true, providers: [
    { provider: 'claude', status: 'error' }, { provider: 'agy', status: 'weird' }] };
  const { claude, agy } = byProvider(cards(body, {}, NOW));
  assert.equal(claude, undefined);
  assert.equal(agy.status, 'unsupported');
  assert.equal(agy.note, 'Reading format not recognised');
});

test('cards: meters with missing or NaN percent show a dash and level none', () => {
  const body = { enabled: true, providers: [{ provider: 'agy', status: 'ok', meters: [
    { group: 'G', kind: 'Weekly', percent: null },
    { group: 'G', kind: 'Weekly', percent: NaN },
    { group: 'G', kind: 'Weekly' },
    null,
    'x',
    { group: 'G', kind: 'Weekly', percent: 150 },
    { group: 'G', kind: 'Weekly', percent: -3 },
  ] }] };
  const a = byProvider(cards(body, {}, NOW)).agy;
  assert.deepEqual(a.meters.map((m) => [m.text, m.percent, m.fill, m.level, m.colour]), [
    ['—', null, 0, 'none', COLOURS.none],
    ['—', null, 0, 'none', COLOURS.none],
    ['—', null, 0, 'none', COLOURS.none],
    ['150%', 150, 100, 'orange', COLOURS.orange],
    ['0%', 0, 0, 'ok', COLOURS.ok],
  ]);
  assert.equal(a.meters[0].resets, '');
});

test('cards: Codex state-odd has no weekly reading', () => {
  const c = byProvider(cards(null, fx('state-odd.json'), NOW)).codex;
  assert.equal(c.asOfText, '');
  assert.deepEqual(c.meters, []);
  assert.equal(c.note, 'No Codex reading yet');
});

test('cards: masked email shapes pass, anything else becomes hidden', () => {
  const mk = safeEmail;
  assert.equal(mk('u•••@e•••.com'), 'u•••@e•••.com');
  assert.equal(mk('hidden'), 'hidden');
  assert.equal(mk('user@example.com'), 'hidden');
  assert.equal(mk(42), 'hidden');
  assert.equal(mk(undefined), null);
});

// ---- slice 2: chip ----
test('AC1 chip: hub Claude meter cannot override passive Codex', () => {
  assert.equal(chip(cards(fx('server-enabled.json'), accountState(), NOW)), 'Codex 96% wk');
});

test('chip: falls back to Codex, then agy, then Accounts', () => {
  assert.equal(chip(cards(null, accountState(), NOW)), 'Codex 96% wk');
  const agyOnly = { enabled: true, providers: fx('server-enabled.json').providers.slice(1) };
  assert.equal(chip(cards(agyOnly, {}, NOW)), 'agy 25% wk');
  assert.equal(chip(cards(null, {}, NOW)), 'Accounts');
  assert.equal(chip(cards(fx('server-odd.json'), fx('state-odd.json'), NOW)), 'Accounts');
  for (const v of [[], null, undefined, 'x', [null, 3]]) assert.equal(chip(v), 'Accounts');
});

test('chip: no weekly meter uses the first meter with a percent and its window', () => {
  const cs = [{ provider: 'claude', name: 'Claude', meters: [
    { percent: null, text: '—', window: '5h' },
    { percent: 7.6, text: '8%', window: '5h' }, { percent: 3, text: '3%' }] }];
  assert.equal(chip(cs), 'Claude 8% 5h');
  assert.equal(chip([{ ...cs[0], meters: [cs[0].meters[2]] }]), 'Claude 3%');
});

// ---- slice 2 / align-accounts: contexts ----
test('contexts: last_input_tokens / context_window with ≈, newest first; Claude awaits a reading and agy reports no context', () => {
  const cx = contexts(fx('state-sessions.json'));
  assert.deepEqual(cx, [
    { provider: 'codex', machine: 'bravo', session: 's-b2', percent: null, text: '—', estimate: true },
    { provider: 'codex', machine: 'bravo', session: 's-b1', percent: 78.125, text: '≈ 78%', estimate: true },
    { provider: 'codex', machine: 'alpha', session: 's-a1', percent: 25, text: '≈ 25%', estimate: true },
    { provider: 'codex', machine: 'bravo', session: 's-b3', percent: null, text: '—', estimate: true },
    { provider: 'codex', machine: 'golf', session: 's-g1', percent: 10, text: '≈ 10%', estimate: true },
    { provider: 'claude', machine: null, session: null, percent: null, text: 'No Claude context reading yet', estimate: false },
    { provider: 'agy', machine: null, session: null, percent: null, text: 'agy does not report context', estimate: false },
  ]);
});

test('contexts: never divides the cumulative input_tokens; hidden without last_input_tokens', () => {
  const pct = (usage) => contexts(one(usage))[0].text;
  assert.equal(pct({ input_tokens: 900000, context_window: 256000 }), '—');
  assert.equal(pct({ input_tokens: 900000, last_input_tokens: 128000, context_window: 256000 }), '≈ 50%');
  assert.equal(pct({ input: 100, context_window: 200 }), '—');
  assert.equal(pct({ last_input_tokens: 50, model_context_window: 200 }), '—');
});

test('contexts: odd state gives only the Claude and agy rows or dashes', () => {
  for (const s of [undefined, null, 7, {}, { sessions: [] }, fx('state-empty.json')]) {
    assert.deepEqual(contexts(s).map((c) => c.provider), ['claude', 'agy']);
  }
  const odd = contexts(fx('state-odd.json')).filter((c) => c.provider === 'codex');
  assert.deepEqual(odd.map((c) => [c.session, c.text]),
    [['s-e2', '—'], ['s-e4', '—'], ['s-e3', '—']]);
});

test('contexts: rejects NaN, negative and zero', () => {
  const s = { sessions: {
    'a|x': { harness: 'codex', usageTs: 3, usage: { last_input_tokens: 50, context_window: 200 } },
    'a|z': { harness: 'codex', usageTs: 2, usage: { last_input_tokens: NaN, context_window: 100 } },
    'a|w': { harness: 'codex', usageTs: 1, usage: { last_input_tokens: 10, context_window: -5 } },
    'a|v': { harness: 'codex', usageTs: 0, usage: { last_input_tokens: -1, context_window: 100 } },
  } };
  assert.deepEqual(contexts(s).filter((c) => c.provider === 'codex').map((c) => [c.session, c.text]),
    [['x', '≈ 25%'], ['z', '—'], ['w', '—'], ['v', '—']]);
});

// ---- fix-accounts: only the exact server mask passes ----
test('safeEmail: only the exact server mask or "hidden" passes; everything else renders hidden', () => {
  const mk = safeEmail;
  for (const ok of ['u•••@e•••.com', 'A•••@9•••.io', 'z•••@q•••.' + 'a'.repeat(24), 'hidden']) {
    assert.equal(mk(ok), ok, ok);
  }
  for (const bad of ['user@example.com', 'u•••@e•••.com<b>', '<i>u•••@e•••.com', 'u•••@e•••.c',
    'ab•••@e•••.com', 'u••@e•••.com', 'u•••@e•••.com ', ' u•••@e•••.com', '•••@e•••.com', 'u•••@•••.com',
    'u•••@e•••.co.uk', 'u•••@e•••.c0m', 'u•••@e•••.' + 'a'.repeat(25), 'u•••@e•••.com\n', '_•••@e•••.com',
    'é•••@e•••.com', 'u•••@@e•••.com', '•', 'Hidden', '', 42, true, {}, []]) {
    assert.equal(mk(bad), 'hidden', JSON.stringify(bad));
  }
  assert.equal(mk(undefined), null);
  assert.equal(mk(null), null);
});

// ---- fix-accounts: no reading means grey, whatever the severity ----
test('level: no usable percent gives none even with a severity word', () => {
  for (const v of [null, undefined, NaN, Infinity, '42']) {
    for (const sev of ['critical', 'warning', 'normal']) assert.equal(level(v, sev), 'none', `${v} ${sev}`);
  }
});

test('AC1 cards: collector meters without a percent remain grey', () => {
  const s = { machines: [{ id: 'alpha', name: 'Alpha' }], claudeAccounts: { alpha: { command: {
    source: 'command', account: { state: 'unknown' }, read_at: NOW / 1000, attempt_at: NOW / 1000,
    meters: ['all', 'Fable', 'Model-B'].map(label => ({ group: 'weekly', label, window: '7d' })),
  } } } };
  const c = byProvider(cards(null, s, NOW)).claude;
  assert.deepEqual(c.meters.map((m) => [m.text, m.level, m.colour, m.fill]), [
    ['—', 'none', COLOURS.none, 0], ['—', 'none', COLOURS.none, 0], ['—', 'none', COLOURS.none, 0]]);
});


test('LP1 account labels use display names; context rows retain machine ids for rendering', () => {
  const s = one({ rate_limits: { primary: { used_percent: 3, window_minutes: 10080 } }, last_input_tokens: 1, context_window: 4 }, SEC(NOW));
  s.codexAccounts = { alpha: { read_at: SEC(NOW), weekly: { used_percent: 3 } } };
  for (const name of ['Alpha display', '', null, undefined]) {
    s.machines = [{ id: 'alpha', name }];
    const expected = name || 'alpha';
    assert.equal(codexLimits(s)[0].machine, expected);
    assert.equal(contexts(s)[0].machine, 'alpha');
    assert.ok(cards(null, s, NOW)[0].asOfText.includes(`on ${expected},`));
  }
  s.machines = [{ id: 'bravo', name: 'Other display' }];
  assert.equal(contexts(s)[0].machine, 'alpha');
});
