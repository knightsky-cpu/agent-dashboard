import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { cards, chip, signedOutText } from '../../skill/assets/ops/js/accounts-model.js';
import { mountAccountsPanel } from '../../skill/assets/ops/js/accounts-panel.js';
import { dom } from './ops-fix-dom.mjs';

const NOW = 1800000000000, T = NOW / 1000;
const A = '0123456789abcdef', B = 'fedcba9876543210', C = '1111222233334444';
const meter = (window = '7d', resets_at = T + 86400, used_percent = 42) => ({
  group: window === '5h' ? 'session' : 'weekly', label: 'all', window, resets_at, used_percent,
});
const command = (fingerprint = B, meters = [meter()], patch = {}) => ({
  provider: 'claude', source: 'command',
  account: { state: 'signed_in', fingerprint, email_masked: 'x•••@y•••.example', plan: 'pro' },
  meters, read_at: T - 60, attempt_at: T - 60, ...patch,
});
const statusline = (meters = [meter()], patch = {}) => command(undefined, meters, {
  source: 'statusline', account: { state: 'unknown' }, read_at: T - 5 * 60,
  attempt_at: T - 5 * 60, ...patch,
});
const snapshot = (sources = {}) => reduce({ ...initial(), machines: [
  { id: 'alpha', name: 'Alpha' }, { id: 'bravo', name: 'Bravo' },
  { id: 'charlie', name: 'Charlie' }, { id: 'delta', name: 'Delta' }, { id: 'echo', name: 'Echo' },
] }, { type: 'snapshot', now: NOW, body: { hosts: Object.fromEntries(
  Object.entries(sources).map(([id, claude]) => [`wire-${id}`, { machine_id: id, accounts: { claude } }]),
) } });
const fixture = () => snapshot({
  alpha: { command: command(A, [meter('7d', T + 172800, 17)]), statusline: statusline() },
  bravo: { command: command() }, charlie: { command: command() },
  delta: { command: command() }, echo: { command: command() },
});
const claudeCards = (s, now = NOW) => cards(null, s, now).filter(c => c.provider === 'claude');
const withoutApp = s => ({ ...s, claudeAccounts: { ...s.claudeAccounts,
  alpha: { ...s.claudeAccounts.alpha, statusline: undefined } } });

test('AC5 an app usage line older than 15 minutes never links: a signed-out app must not show (owner, 2026-12-11)', () => {
  for (const age of [15 * 60 + 1, 7.5 * 3600, 36 * 3600]) {
    const s = snapshot({ alpha: { statusline: statusline([meter()], { read_at: T - age, attempt_at: T - age }) },
      bravo: { command: command() } });
    assert.ok(claudeCards(s).every(c => !c.machines.some(n => n.endsWith(' (app)'))), age + ' s old');
  }
  for (const read_at of [T + 5 * 60 + 1, T + 2 * 3600, undefined, 'soon']) {
    const s = snapshot({ alpha: { statusline: statusline([meter()], { read_at, attempt_at: typeof read_at === 'number' ? read_at : T }) },
      bravo: { command: command() } });
    assert.ok(claudeCards(s).every(c => !c.machines.some(n => n.endsWith(' (app)'))), 'read_at ' + read_at);
  }
  const fresh = snapshot({ alpha: { statusline: statusline([meter()], { read_at: T - 15 * 60, attempt_at: T - 15 * 60 }) },
    bravo: { command: command() } });
  assert.deepEqual(claudeCards(fresh).find(c => c.machines[0] === 'Bravo').machines, ['Bravo', 'Alpha (app)']);
});

test('AB1 weekly reset adds the old desktop app after all command members and keeps the own card', () => {
  const s = fixture(), before = claudeCards(withoutApp(s));
  const cs = claudeCards(s);
  assert.equal(cs[0].machines.join(' · '), 'Bravo · Charlie · Delta · Echo · Alpha (app)');
  assert.deepEqual(cs[1], before[1]);
  assert.deepEqual({ ...cs[0], machines: before[0].machines }, before[0]);
  assert.deepEqual(claudeCards(s), cs, 'repeated evaluation never accumulates labels');
});

test('AB1 five-hour matching alone and inclusive one-second tolerance link', () => {
  for (const gap of [-1, 0, 1]) {
    const s = snapshot({ alpha: { statusline: statusline([meter('5h', T + 3600 + gap)]) },
      bravo: { command: command(B, [meter('5h', T + 3600)]) } });
    assert.deepEqual(claudeCards(s).find(c => c.machines[0] === 'Bravo').machines, ['Bravo', 'Alpha (app)']);
  }
});

test('AB1 a two-second gap never links', () => {
  for (const gap of [-2, 2]) {
    const s = snapshot({ alpha: { statusline: statusline([meter('7d', T + 86400 + gap)]) },
      bravo: { command: command() } });
    assert.deepEqual(claudeCards(s).map(c => c.machines), [['Alpha'], ['Bravo']]);
  }
});

test('AB1 reset at now or in the past never links, including a just-expired command reset', () => {
  for (const [appReset, commandReset] of [[T - 10, T - 10], [T, T], [T + 0.5, T - 0.5]]) {
    const s = snapshot({ alpha: { statusline: statusline([meter('7d', appReset)]) },
      bravo: { command: command(B, [meter('7d', commandReset)]) } });
    assert.ok(claudeCards(s).every(c => !c.machines.some(n => n.endsWith(' (app)'))));
  }
  const s = fixture();
  assert.deepEqual(claudeCards(s, (T + 86400) * 1000)[0].machines, ['Bravo', 'Charlie', 'Delta', 'Echo']);
});

test('AB1 matches across all meters and windows must identify just one fingerprint', () => {
  for (const differentWindow of [false, true]) {
    const s = snapshot({ alpha: { statusline: statusline([meter(), meter('5h', T + 3600)]) },
      bravo: { command: command() }, charlie: { command: command(C,
        [differentWindow ? meter('5h', T + 3600) : meter()]) } });
    assert.ok(claudeCards(s).every(c => !c.machines.some(n => n.endsWith(' (app)'))));
  }
});

test('AB1 matching the own command fingerprint never duplicates a member', () => {
  const s = snapshot({ alpha: { command: command(), statusline: statusline() },
    bravo: { command: command() } });
  assert.deepEqual(claudeCards(s)[0].machines, ['Alpha', 'Bravo']);
});

test('AB1 only another machine command can establish the app link', () => {
  const s = snapshot({ alpha: { statusline: statusline() },
    bravo: { command: command(B, [meter('7d', T + 172800)]), statusline: statusline() } });
  assert.ok(claudeCards(s).every(c => !c.machines.some(n => n.endsWith(' (app)'))));
  const ownOnly = snapshot({ alpha: { command: command(), statusline: statusline() } });
  assert.deepEqual(claudeCards(ownOnly)[0].machines, ['Alpha']);
});

test('AB1 signed-out, unknown and fingerprint-free command accounts cannot link', () => {
  for (const account of [{ state: 'signed_out' }, { state: 'unknown' },
    { state: 'signed_in', email_masked: 'x•••@y•••.example', plan: 'pro' }]) {
    const s = snapshot({ alpha: { statusline: statusline() },
      bravo: { command: command(B, account.state === 'signed_out' ? [] : [meter()], { account }) } });
    assert.ok(claudeCards(s).every(c => !c.machines.some(n => n.endsWith(' (app)'))));
  }
});

test('AB1 a machine without a command links while retaining its unidentified card', () => {
  const s = snapshot({ alpha: { statusline: statusline() }, bravo: { command: command() } });
  const cs = claudeCards(s);
  assert.deepEqual(cs.map(c => c.machines), [['Alpha'], ['Bravo', 'Alpha (app)']]);
  assert.equal(cs[0].identityText, 'account not identified');
  assert.equal(cs[0].account.email, null);
});

test('AB1 app labels never change any card reading, failure, chip or other provider', () => {
  for (const offset of [-5 * 60, 120]) {
    const s = fixture();
    s.claudeAccounts.alpha.statusline = statusline([meter('7d', T + 86400, 99)], {
      read_at: T + offset, attempt_at: T + offset, error: 'timeout',
    });
    s.claudeAccounts.bravo.command.error = 'timeout';
    s.codexAccounts.bravo = { weekly: { used_percent: 63, resets_at: T + 86400 }, read_at: T - 30 };
    const body = { enabled: true, providers: [{ provider: 'agy', status: 'ok', as_of: T - 10,
      meters: [{ group: 'Models', kind: 'weekly', percent: 12 }] }] };
    const before = cards(body, withoutApp(s), NOW), after = cards(body, s, NOW);
    assert.deepEqual(after[0].machines, ['Bravo', 'Charlie', 'Delta', 'Echo', 'Alpha (app)']);
    assert.deepEqual(after.map((c, i) => c.provider === 'claude' ? { ...c, machines: before[i].machines } : c), before);
    assert.equal(chip(after), chip(before));
    assert.equal(signedOutText(s), signedOutText(withoutApp(s)));
  }
});

test('AB1 matching requires supported identical windows and finite numeric resets', () => {
  for (const [appWindow, commandWindow] of [['7d', '5h'], [60, 60]]) {
    const s = snapshot({ alpha: { statusline: statusline([meter(appWindow)]) },
      bravo: { command: command(B, [meter(commandWindow)]) } });
    assert.ok(claudeCards(s).every(c => !c.machines.some(n => n.endsWith(' (app)'))));
  }
  for (const resets_at of [undefined, null, '1800086400', NaN, Infinity, -Infinity]) {
    for (const side of ['alpha', 'bravo']) {
      const s = snapshot({ alpha: { statusline: statusline() }, bravo: { command: command() } });
      s.claudeAccounts[side][side === 'alpha' ? 'statusline' : 'command'].meters[0].resets_at = resets_at;
      assert.ok(claudeCards(s).every(c => !c.machines.some(n => n.endsWith(' (app)'))));
    }
  }
});

test('AB1 multiple matching windows and command peers produce one label, with app members in machine order', () => {
  const meters = [meter(), meter('5h', T + 3600)];
  const s = snapshot({ alpha: { statusline: statusline(meters) },
    bravo: { command: command(B, meters) }, charlie: { statusline: statusline(meters) },
    delta: { command: command(B, meters) } });
  assert.deepEqual(claudeCards(s).find(c => c.machines[0] === 'Bravo').machines,
    ['Bravo', 'Delta', 'Alpha (app)', 'Charlie (app)']);
  assert.deepEqual(s.claudeAccounts.alpha.statusline.account, { state: 'unknown' });
  assert.ok(!JSON.stringify(cards(null, s, NOW)).includes(B));
});

test('AB1 panel adds and removes the app label without replacing painted meter nodes', async () => {
  const { el } = dom(), subs = new Set();
  let s = withoutApp(fixture());
  const panel = mountAccountsPanel(el, { getState: () => s, subscribe: f => { subs.add(f); return () => subs.delete(f); },
    fetchJSON: async () => ({ enabled: false }), now: () => NOW,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 2, clearTimeout() {} });
  try {
    await new Promise(r => setImmediate(r));
    const bar = el.querySelector('.acc-claude [data-w]');
    assert.equal(bar.style.width, '42%');
    s = fixture();
    for (const f of subs) f();
    assert.match(el.textContent, /Bravo · Charlie · Delta · Echo · Alpha \(app\)/);
    assert.equal(el.querySelector('.acc-claude [data-w]'), bar);
    assert.equal(bar.style.width, '42%');
    for (const n of el.querySelectorAll('[data-w], [data-c]')) assert.match(n.getAttribute('data-anim'), /\bstyle\b/);
    s = withoutApp(s);
    for (const f of subs) f();
    assert.doesNotMatch(el.textContent, /Alpha \(app\)/);
    assert.equal(el.querySelector('.acc-claude [data-w]'), bar);
  } finally { panel.destroy(); }
});

test('AC6 the Claude account signed in on the most machines comes first, then weekly use (owner, 2026-12-11)', () => {
  const s = snapshot({
    alpha: { command: command(A, [meter('7d', T + 86400, 14)]) }, bravo: { command: command(A, [meter('7d', T + 86400, 14)]) },
    charlie: { command: command(A, [meter('7d', T + 86400, 14)]) }, delta: { command: command(A, [meter('7d', T + 86400, 14)]) },
    echo: { command: command(B, [meter('7d', T + 7200, 92)]) },
  });
  assert.deepEqual(claudeCards(s).map(c => c.machines), [['Alpha', 'Bravo', 'Charlie', 'Delta'], ['Echo']]);
  // An app link does not count as a machine signed in.
  const apps = snapshot({
    alpha: { command: command(A, [meter('7d', T + 86400, 14)]) }, bravo: { command: command(A, [meter('7d', T + 86400, 14)]) },
    charlie: { command: command(B, [meter('7d', T + 7200, 92)]), statusline: statusline([meter('7d', T + 7200)]) },
    delta: { statusline: statusline([meter('7d', T + 7200)]) }, echo: { statusline: statusline([meter('7d', T + 7200)]) },
  });
  assert.deepEqual(claudeCards(apps).filter(c => c.account.email).map(c => c.machines[0]), ['Alpha', 'Charlie']);
  // With as many machines each, weekly use still decides.
  const even = snapshot({ alpha: { command: command(A, [meter('7d', T + 86400, 14)]) },
    bravo: { command: command(B, [meter('7d', T + 7200, 92)]) } });
  assert.deepEqual(claudeCards(even).map(c => c.machines[0]), ['Bravo', 'Alpha']);
});

test('AC7 the Accounts summary follows the card order: the main account, not the busiest (owner, 2026-12-11)', () => {
  const s = snapshot({
    alpha: { command: command(A, [meter('7d', T + 86400, 14)]) }, bravo: { command: command(A, [meter('7d', T + 86400, 14)]) },
    charlie: { command: command(A, [meter('7d', T + 86400, 14)]) }, echo: { command: command(B, [meter('7d', T + 7200, 92)]) },
  });
  assert.equal(chip(cards(null, s, NOW)), 'Claude 14% wk');
  const even = snapshot({ alpha: { command: command(A, [meter('7d', T + 86400, 14)]) },
    bravo: { command: command(B, [meter('7d', T + 7200, 92)]) } });
  assert.equal(chip(cards(null, even, NOW)), 'Claude 92% wk', 'a tie still shows the busiest');
});
