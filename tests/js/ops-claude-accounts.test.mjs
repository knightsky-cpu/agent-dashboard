import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { SSE_KINDS } from '../../skill/assets/ops/js/feed.js';
import { cards, chip, signedOutText } from '../../skill/assets/ops/js/accounts-model.js';
import { mountAccountsPanel, mountAccountsChip } from '../../skill/assets/ops/js/accounts-panel.js';
import { dom } from './ops-fix-dom.mjs';

const NOW = 1800000000000, T = NOW / 1000;
const reading = (patch = {}) => ({ provider: 'claude', source: 'command',
  account: { state: 'signed_in', email_masked: 'x•••@y•••.example', plan: 'pro' },
  meters: [{ group: 'weekly', label: 'all', window: '7d', used_percent: 37 }],
  read_at: T, attempt_at: T, error: 'identity_unverified', ...patch });
const base = () => ({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }] });
const snap = (s, a, b, extra = {}) => reduce(s, { type: 'snapshot', now: NOW, body: { hosts: {
  'wire-a': { machine_id: 'alpha', accounts: { claude: a } },
  'wire-b': { machine_id: 'beta', accounts: { claude: b } }, ...extra,
} } });
const event = (s, id, data, host_id = 'wire-a') => reduce(s, { type: 'event', id, now: NOW,
  env: { kind: 'accounts.reading', host_id, ts: T, data } });

test('AC1b snapshot and SSE retain newest per-machine/source readings by attempt_at then read_at', () => {
  const r = reading(), status = reading({ source: 'statusline', account: { state: 'unknown' } });
  let s = snap(base(), { command: r, statusline: status }, { command: reading({ read_at: T - 5 }) });
  assert.deepEqual(s.claudeAccounts.alpha, { command: r, statusline: status });
  assert.equal(s.claudeAccounts.beta.command.read_at, T - 5);
  s = event(s, 1, reading({ read_at: T - 1, attempt_at: T + 5 }));
  assert.equal(s.claudeAccounts.alpha.command.read_at, T - 1);
  assert.equal(s.claudeAccounts.alpha.command.attempt_at, T + 5);
  s = event(s, 2, reading({ attempt_at: T + 6, error: 'timeout' }));
  assert.equal(s.claudeAccounts.alpha.command.error, 'timeout');
  s = snap(s, { command: reading({ attempt_at: T + 1 }) });
  assert.equal(s.claudeAccounts.alpha.command.error, 'timeout');
  s = event(s, 3, reading({ read_at: T + 7, attempt_at: T + 7 }));
  assert.equal(s.claudeAccounts.alpha.command.read_at, T + 7);
  assert.equal(s.claudeAccounts.alpha.statusline.source, 'statusline');
  assert.ok(SSE_KINDS.includes('accounts.reading'));
  assert.deepEqual(reduce(s, { type: 'reset' }).claudeAccounts, {});
});

test('AC1 snapshot mapping alone identifies machines; unmapped readings are ignored', () => {
  let s = snap(base(), { command: reading() }, undefined, {
    alpha: { accounts: { claude: { command: reading() } } },
  });
  s = event(s, 1, reading(), 'beta');
  assert.deepEqual(Object.keys(s.claudeAccounts), ['alpha']);
  s = reduce(s, { type: 'snapshot', body: { hosts: { 'wire-a': { machine_id: 'beta',
    accounts: { claude: { command: reading({ read_at: T - 10 }) } } } } }, now: NOW });
  assert.deepEqual(Object.keys(s.claudeAccounts), ['beta']);
  assert.equal(s.claudeAccounts.beta.command.read_at, T - 10);
});

test('AC1b newer null-read sign-outs and failures replace good readings through snapshot, SSE and history', () => {
  for (const source of ['command', 'statusline']) {
    for (const account of [{ state: 'signed_out' }, { state: 'unknown' }]) {
      const latest = reading({ source, account, read_at: null, attempt_at: T, meters: [],
        ...(account.state === 'unknown' ? { error: 'timeout' } : {}) });
      if (account.state === 'signed_out') delete latest.error;
      const good = reading({ source, read_at: T - 600, attempt_at: T - 600 });
      for (const apply of [
        s => snap(s, { [source]: latest }),
        s => event(s, 1, latest),
        s => reduce(s, { type: 'history', now: NOW, body: { events: [{ id: 1, kind: 'accounts.reading',
          host_id: 'wire-a', ts: T, data: latest }] } }),
      ]) {
        let s = apply(snap(base(), { [source]: good }));
        assert.deepEqual(s.claudeAccounts.alpha[source], latest);
        s = event(s, 2, good);
        s = snap(s, { [source]: good });
        assert.deepEqual(s.claudeAccounts.alpha[source], latest, 'older attempts cannot resurrect a good reading');
        if (source === 'command') {
          if (account.state === 'signed_out') {
            assert.equal(signedOutText(s), 'Not signed in: Alpha');
            assert.deepEqual(claude(s), []);
          } else assert.equal(claude(s)[0].note, 'Reading failed');
        }
      }
    }
  }
});

test('AC1b equal attempts keep the newer read_at, with null older only in that tie', () => {
  for (const source of ['command', 'statusline']) {
    const empty = reading({ source, read_at: null, meters: [], error: 'timeout' });
    const older = reading({ source, read_at: T - 10 });
    const newer = reading({ source, read_at: T - 5 });
    for (const first of [empty, older, newer]) {
      let s = snap(base(), { [source]: first });
      s = event(s, 1, newer);
      s = event(s, 2, empty);
      s = snap(s, { [source]: older });
      assert.deepEqual(s.claudeAccounts.alpha[source], newer);
    }
  }
});

test('AC1 account events retain the existing bounded hook-state lifetime and never keep extra event text', () => {
  let s = snap(base());
  s = reduce(s, { type: 'event', id: 1, now: NOW, env: { kind: 'approval.wait', host_id: 'wire-a',
    ts: T, provenance: 'observed', data: { harness: 'claude', session_id: 'session-a' } } });
  assert.equal(s.awaiting.length, 1);
  const sessions = s.sessions;
  s = event(s, 500, { ...reading(), session_id: 'discard-me', free_text: 'discard-me' });
  assert.equal(s.awaiting.length, 0);
  assert.deepEqual(s.sessions, sessions);
  assert.doesNotMatch(JSON.stringify(s), /discard-me/);
});

test('AC1 trust boundary strips extra text and invalid identity fields like the hub', () => {
  const dirty = reading({ free_text: 'discard me', account: { state: 'signed_in', email_masked: 'bad mask',
    plan: 'not-a-plan', extra: 'discard me' }, meters: [{ group: 'weekly', label: 'all', window: '7d',
    used_percent: 0, resets_at: T + 100, extra: 'discard me' }] });
  const r = snap(base(), { command: dirty }).claudeAccounts.alpha.command;
  assert.deepEqual(r.account, { state: 'signed_in' });
  assert.deepEqual(r.meters, [{ group: 'weekly', label: 'all', window: '7d', used_percent: 0, resets_at: T + 100 }]);
  assert.equal(r.free_text, undefined);
});

test('AC1 rejects malformed readings in both snapshot and SSE, without replacing good data', () => {
  const bad = [null, [], {}, reading({ provider: 'agy' }), reading({ source: 'session' }),
    reading({ account: { state: 'other' } }), reading({ account: { state: 'signed_out' } }),
    ...[NaN, Infinity, -1, 1e11 + 1, true, '3', undefined].map(attempt_at => reading({ attempt_at })),
    ...[NaN, -1, T + 1, true, undefined].map(read_at => reading({ read_at })),
    reading({ error: 'arbitrary text' }), reading({ meters: {} }), reading({ meters: Array(65).fill({}) }),
    ...[null, {}, { group: 'other', label: 'all', window: '7d' },
      { group: 'weekly', label: 'other', window: '7d' },
      ...[0, 525601, 1.5, true, 'other'].map(window => ({ group: 'weekly', label: 'all', window })),
      ...[-1, 101, NaN, null, true, '4'].map(used_percent => ({ group: 'weekly', label: 'all', window: '7d', used_percent })),
      ...[-1, 1e11 + 1, Infinity, null, true].map(resets_at => ({ group: 'weekly', label: 'all', window: '7d', resets_at })),
    ].map(row => reading({ meters: [row] }))];
  for (const r of bad) {
    assert.deepEqual(snap(base(), { command: r }).claudeAccounts, {}, JSON.stringify(r));
    const s = event(snap(base(), { command: reading() }), 1, r);
    assert.deepEqual(s.claudeAccounts.alpha.command, reading(), JSON.stringify(r));
  }
  assert.deepEqual(snap(base(), { statusline: reading() }).claudeAccounts, {}, 'source key must match');
});

const claude = s => cards(null, s, NOW).filter(c => c.provider === 'claude');
const pct = n => [{ group: 'weekly', label: 'all', window: '7d', used_percent: n }];
test('AC1 groups by mask and plan, keeps machine order and uses newest group reading', () => {
  let s = snap(base(), { command: reading({ read_at: T - 20, meters: pct(94) }) },
    { command: reading({ read_at: T - 10, meters: pct(42) }) });
  assert.equal(claude(s).length, 1);
  assert.deepEqual(claude(s)[0].machines, ['Alpha', 'Beta']);
  assert.deepEqual(claude(s)[0].account, { email: 'x•••@y•••.example', plan: 'pro', org: null });
  assert.equal(claude(s)[0].meters[0].percent, 42);
  assert.equal(claude(s)[0].asOf, (T - 10) * 1000);
  s = { ...s, machines: [...s.machines].reverse() };
  assert.deepEqual(claude(s)[0].machines, ['Beta', 'Alpha']);
  for (const account of [
    { state: 'signed_in', email_masked: 'z•••@y•••.example', plan: 'pro' },
    { state: 'signed_in', email_masked: 'x•••@y•••.example', plan: 'max' },
  ]) {
    const split = snap(base(), { command: reading() }, { command: reading({ account, meters: pct(82) }) });
    assert.equal(claude(split).length, 2);
    assert.deepEqual(claude(split).map(c => c.machines), [['Beta'], ['Alpha']]);
    assert.equal(chip(cards(null, split, NOW)), 'Claude 82% wk');
  }
});

test('AC1 command meters win; fallback statusline meters never identify an account', () => {
  const status = reading({ source: 'statusline', meters: pct(99) });
  let s = snap(base(), { command: reading(), statusline: status });
  assert.equal(claude(s)[0].meters[0].percent, 37);
  for (const command of [undefined, reading({ meters: [] })]) {
    s = snap(base(), { command, statusline: status });
    assert.equal(claude(s)[0].meters[0].percent, 99);
    assert.equal(claude(s)[0].account.email, null);
    assert.equal(claude(s)[0].identityText, 'account not identified');
  }
});

test('AC1b a command sign-out suppresses statusline meters regardless of their age', () => {
  const command = reading({ account: { state: 'signed_out' }, meters: [], read_at: null });
  delete command.error;
  for (const offset of [-10, 0, 10]) {
    const s = snap(base(), { command, statusline: reading({ source: 'statusline',
      read_at: T + offset, attempt_at: T + offset, meters: pct(99) }) });
    assert.deepEqual(claude(s), []);
    assert.equal(signedOutText(s), 'Not signed in: Alpha');
    assert.equal(chip(cards(null, s, NOW)), 'Accounts');
  }
});

test('AC1b a newer command failure without meters suppresses old statusline meters', () => {
  const statusline = reading({ source: 'statusline', read_at: T - 10, attempt_at: T - 10, meters: pct(99) });
  for (const read_at of [null, T - 20]) {
    const s = snap(base(), { statusline, command: reading({ account: { state: 'unknown' },
      read_at, attempt_at: T, meters: [], error: 'timeout' }) });
    assert.equal(claude(s).length, 1);
    assert.equal(claude(s)[0].note, 'Reading failed');
    assert.equal(claude(s)[0].status, 'error');
    assert.deepEqual(claude(s)[0].meters, []);
    assert.equal(chip(cards(null, s, NOW)), 'Accounts');
  }
  const s = snap(base(), { statusline, command: reading({ read_at: null,
    attempt_at: T - 20, meters: [], error: 'timeout' }) });
  assert.equal(claude(s)[0].meters[0].percent, 99, 'a later statusline can still supply fallback meters');
});

test('AC1b unidentified empty readings without a real error produce no card (M27)', () => {
  for (const source of ['command', 'statusline']) {
    for (const error of [undefined, 'identity_unverified']) {
      const r = reading({ source, account: { state: 'unknown' }, meters: [], read_at: null });
      if (error === undefined) delete r.error;
      const s = snap(base(), { [source]: r });
      assert.deepEqual(claude(s), []);
      assert.equal(signedOutText(s), '');
    }
  }
});

test('AC1b grouped readings break equal read_at ties by attempt_at in either machine order (M8b)', () => {
  const s = snap(base(), { command: reading({ read_at: T - 20, attempt_at: T - 10, meters: pct(25) }) },
    { command: reading({ read_at: T - 20, attempt_at: T, meters: pct(75), error: 'timeout' }) });
  for (const machines of [s.machines, [...s.machines].reverse()]) {
    const cs = claude({ ...s, machines });
    assert.equal(cs.length, 1);
    assert.equal(cs[0].meters[0].percent, 75);
    assert.equal(cs[0].note, 'Last reading failed · as of under 1 min ago');
    assert.equal(cs[0].status, 'error');
  }
});

test('AC1 statusline-only failures without meters remain visible and unidentified', () => {
  const s = snap(base(), { statusline: reading({ source: 'statusline', meters: [], read_at: null, error: 'timeout' }) });
  assert.equal(claude(s).length, 1);
  assert.equal(claude(s)[0].identityText, 'account not identified');
  assert.equal(claude(s)[0].note, 'Reading failed');
});

test('AC1 unidentified machines stay separate, signed-out machines get no card, weekly ties use machine order', () => {
  let s = snap(base(), { command: reading({ account: { state: 'unknown' } }) },
    { command: reading({ account: { state: 'unknown' } }) });
  assert.deepEqual(claude(s).map(c => c.machines), [['Alpha'], ['Beta']]);
  for (const account of [{ state: 'signed_in' }, { state: 'signed_in', email_masked: 'hidden', plan: 'pro' }]) {
    s = snap(base(), { command: reading({ account }) }, { command: reading({ account }) });
    assert.equal(claude(s).length, 2, 'missing/hidden identity cannot merge accounts');
  }
  const out = reading({ account: { state: 'signed_out' }, meters: [] }); delete out.error;
  s = snap(base(), { command: out });
  assert.deepEqual(claude(s), []);
  assert.equal(signedOutText(s), 'Not signed in: Alpha');
  s = snap(base(), { command: { ...out, error: 'timeout' } });
  assert.equal(signedOutText(s), 'Not signed in: Alpha (Reading failed)');
  assert.deepEqual(claude(s), [], 'signed-out failures remain only in the quiet summary (M13)');
});

test('AC1 ignores malformed snapshot hosts and strips masks with trailing newlines or overlong suffixes', () => {
  for (const h of [null, false, 3, [], {}]) {
    const s = snap(base(), undefined, undefined, { 'wire-c': h });
    assert.deepEqual(s.claudeAccounts, {});
  }
  for (const email_masked of ['x•••@y•••.example\n', 'x•••@y•••.' + 'a'.repeat(13)]) {
    const s = snap(base(), { command: reading({ account: { state: 'signed_in', email_masked, plan: 'pro' } }) });
    assert.equal(s.claudeAccounts.alpha.command.account.email_masked, undefined);
    assert.equal(claude(s)[0].identityText, 'account not identified');
  }
});

test('AC1 normalized meter labels, resets, colours, errors and stale boundary', () => {
  const meters = [{ group: 'session', label: 'all', window: '5h', used_percent: 81, resets_at: T + 3600 },
    { group: 'weekly', label: 'Fable', window: '7d', used_percent: 96 }];
  for (const age of [0, 900, 901]) {
    const c = claude(snap(base(), { command: reading({ meters, read_at: T - age }) }))[0];
    assert.equal(c.status, 'ok'); assert.equal(c.note, '');
    assert.equal(c.stale, age > 900);
    assert.deepEqual(c.meters.map(m => [m.label, m.level]), [['Five hour', 'amber'], ['Weekly · Fable', 'orange']]);
    assert.equal(c.meters[0].resets, 'resets in 1 h');
    assert.match(c.asOfText, /^as of /);
  }
  const c = claude(snap(base(), { command: reading({ error: 'timeout', read_at: T - 120 }) }))[0];
  assert.equal(c.note, 'Last reading failed · as of 2 min ago');
  assert.equal(c.status, 'error', 'failed readings carry the error badge (M35)');
  assert.equal(c.meters[0].percent, 37);
  for (const account of [{ state: 'unknown' }, reading().account]) {
    const c = claude(snap(base(), { command: reading({ account, meters: [], read_at: null, error: 'missing' }) }))[0];
    assert.equal(c.note, 'Reading failed');
  }
});

test('AC1 ignores hub Claude entry, retains agy and Codex, and chip picks highest weekly meter', () => {
  const body = { enabled: true, providers: [{ provider: 'claude', status: 'error' },
    { provider: 'agy', status: 'ok', meters: [{ group: 'Gemini Models', kind: 'weekly', percent: 12 }] }] };
  assert.deepEqual(cards(body, base(), NOW).map(c => c.provider), ['codex', 'agy']);
  const s = snap(base(), { command: reading({ meters: [
    ...pct(12), { group: 'weekly', label: 'Fable', window: '7d', used_percent: 88 }] }) },
  { command: reading({ account: { state: 'unknown' }, meters: pct(70) }) });
  assert.equal(chip(cards(body, s, NOW)), 'Claude 88% wk');
});

test('AC1 panel and chip share cards live, render machines, signed-out summary and stale colour; paint styles survive patches', async () => {
  const { el, doc } = dom(), other = doc.createElement('div'), subs = new Set();
  doc.body.append(other);
  const out = reading({ account: { state: 'signed_out' }, meters: [] }); delete out.error;
  let s = snap(base(), { command: reading({ read_at: T - 901 }) }, { command: out });
  const ctx = { getState: () => s, subscribe: f => { subs.add(f); return () => subs.delete(f); },
    fetchJSON: async () => ({ enabled: true, providers: [{ provider: 'claude', status: 'error' }] }),
    now: () => NOW, setInterval: () => 1, clearInterval() {}, setTimeout: () => 2, clearTimeout() {} };
  const panel = mountAccountsPanel(el, ctx), handle = mountAccountsChip(other, ctx);
  try {
    await new Promise(r => setImmediate(r));
    assert.match(el.textContent, /Alpha/); assert.match(el.textContent, /Not signed in: Beta/);
    assert.doesNotMatch(el.textContent, /Reading failed|identity_unverified|account not identified/);
    assert.match(other.textContent, /Claude 37% wk/);
    assert.ok(el.querySelector('.acc-asof.acc-stale'));
    for (const selector of ['[data-c]', '[data-w]']) {
      for (const n of el.querySelectorAll(selector)) assert.match(n.getAttribute('data-anim') || '', /\bstyle\b/);
    }
    const bar = el.querySelector('[data-w]');
    assert.equal(bar.style.width, '37%');
    s = event(s, 1, reading({ meters: pct(83), attempt_at: T + 1 }));
    for (const f of subs) f();
    assert.equal(el.querySelector('[data-w]'), bar);
    assert.equal(bar.style.width, '83%');
    assert.match(other.textContent, /Claude 83% wk/);
    s = event(s, 2, reading({ error: 'timeout', attempt_at: T + 2 }));
    for (const f of subs) f();
    assert.match(el.textContent, /Last reading failed · as of/);
    assert.match(el.textContent, /error/);
  } finally { panel.destroy(); handle.destroy(); }
});
