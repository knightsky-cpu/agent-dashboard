import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { cards, chip, contexts } from '../../skill/assets/ops/js/accounts-model.js';
import { mountAccountsPanel } from '../../skill/assets/ops/js/accounts-panel.js';
import { dom } from './ops-fix-dom.mjs';

const NOW = 1800000000000, T = NOW / 1000;
const base = () => ({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha display' }, { id: 'beta', name: 'Beta display' }] });
const row = (window, used_percent = 42, resets_at = T + 3600) => ({ group: 'codex', label: 'primary', window, used_percent, resets_at });
const reading = (meters = [row(10080)], read_at = T) => ({ provider: 'codex', source: 'session', account: { state: 'unknown' }, meters, read_at, attempt_at: read_at });
const snap = (s, a, b, extra = {}) => reduce(s, { type: 'snapshot', now: NOW, body: { hosts: {
  'wire-a': { machine_id: 'alpha', accounts: { codex: { session: a } } },
  'wire-b': { machine_id: 'beta', accounts: { codex: { session: b } } }, ...extra,
} } });
const usage = (rate_limits, observed_at = T) => ({ harness: 'codex', observed_at, rate_limits });
const event = (s, id, data, host_id = 'wire-a', ts = T) => reduce(s, { type: 'event', id, now: NOW,
  env: { kind: 'token.usage', host_id, ts, data } });
const codex = (s, now = NOW) => cards(null, s, now).filter(c => c.provider === 'codex');

// Missing retention, wrong window matching, stale overwrite and unsanitized wire data are the breaks these tests catch.
test('CX1 snapshot retains only the two supported windows per mapped machine', () => {
  const s = snap(base(), reading([row(300, 81), { ...row(10080, 96), label: 'secondary' }, row(60, 99)]), reading([row(300, 12)]));
  assert.deepEqual(s.codexAccounts, {
    alpha: { fiveHour: { used_percent: 81, resets_at: T + 3600 }, weekly: { used_percent: 96, resets_at: T + 3600 }, read_at: T },
    beta: { fiveHour: { used_percent: 12, resets_at: T + 3600 }, read_at: T },
  });
  assert.deepEqual(snap(base(), reading([row(60)])).codexAccounts, {});
});

test('CX1 live and replay match minutes in either slot and use observed_at before envelope time', () => {
  for (const slot of ['primary', 'secondary']) {
    const other = slot === 'primary' ? 'secondary' : 'primary';
    const data = usage({ [slot]: { window_minutes: 10080, used_percent: 83 }, [other]: { window_minutes: 300, used_percent: 9 },
      extra: { window_minutes: 10080, used_percent: 99 } }, T - 10);
    const mapped = snap(base());
    for (const s of [event(mapped, 1, data), reduce(mapped, { type: 'history', now: NOW,
      body: { events: [{ id: 1, kind: 'token.usage', host_id: 'wire-a', ts: T, data }] } })]) {
      assert.deepEqual(s.codexAccounts.alpha, { weekly: { used_percent: 83 }, fiveHour: { used_percent: 9 }, read_at: T - 10 });
      assert.deepEqual(codex(s)[0].meters.map(m => m.percent), [9, 83]);
    }
    const fallback = event(mapped, 1, { ...data, observed_at: undefined }, 'wire-a', T - 20);
    assert.equal(fallback.codexAccounts.alpha.read_at, T - 20);
    assert.deepEqual(event(mapped, 1, { ...data, harness: 'claude' }).codexAccounts, {});
  }
});

test('CX1 older snapshot, live and replay readings cannot replace newer data; replacement removes absent windows', () => {
  const older = reading([row(10080, 15), row(300, 9)], T - 20);
  const latest = reading([row(10080, 80)], T - 10);
  for (const start of [snap(base(), latest), event(snap(base()), 1, usage({ secondary: { window_minutes: 10080, used_percent: 80, resets_at: T + 3600 } }, T - 10))]) {
    let s = snap(start, older);
    s = event(s, 2, usage({ primary: { window_minutes: 300, used_percent: 99 } }, T - 15));
    s = reduce(s, { type: 'history', now: NOW, body: { events: [{ id: 3, kind: 'token.usage', host_id: 'wire-a', ts: T - 30,
      data: usage({ primary: { window_minutes: 10080, used_percent: 1 } }, T - 30) }] } });
    assert.deepEqual(s.codexAccounts.alpha, { weekly: { used_percent: 80, resets_at: T + 3600 }, read_at: T - 10 });
  }
  let s = snap(snap(base(), older), latest);
  assert.equal(s.codexAccounts.alpha.fiveHour, undefined);
  s = event(s, 1, usage({ primary: { window_minutes: 300, used_percent: 5 } }));
  assert.deepEqual(s.codexAccounts.alpha, { fiveHour: { used_percent: 5 }, read_at: T });
});

test('CX1 drops invalid numeric fields and retains no identity, tokens, session ids or free text in readings', () => {
  const bad = [NaN, Infinity, -Infinity, -1, null, true, '4', {}, []];
  for (const value of [...bad, 101]) {
    const s = snap(base(), reading([{ ...row(10080), used_percent: value, extra: 'discard-me' }]));
    assert.deepEqual(s.codexAccounts.alpha.weekly, { resets_at: T + 3600 });
  }
  for (const value of [...bad, 0]) {
    assert.deepEqual(snap(base(), reading([{ ...row(10080), resets_at: value }])).codexAccounts.alpha.weekly, { used_percent: 42 });
    assert.deepEqual(snap(base(), reading([row(10080)], value)).codexAccounts, {});
    assert.deepEqual(event(snap(base()), 1, usage({ primary: { window_minutes: 10080 } }, value), 'wire-a', value).codexAccounts, {});
  }
  const s = event(snap(base()), 1, { ...usage({ primary: { window_minutes: 10080, used_percent: 0, resets_at: T + 1, text: 'discard-me' } }),
    session_id: 'invented-session', total_tokens: 123, text: 'discard-me' });
  assert.deepEqual(s.codexAccounts.alpha, { weekly: { used_percent: 0, resets_at: T + 1 }, read_at: T });
  for (const data of [null, {}, [], reading([], T), reading([row('10080')]), { ...reading(), provider: 'claude' }, { ...reading(), source: 'command' }]) {
    assert.deepEqual(snap(base(), data).codexAccounts, {});
  }
});

test('CX1 only snapshot machine_id mapping permits readings; departed and presence-only machines are removed', () => {
  let s = snap(base(), reading(), undefined, { alpha: { accounts: { codex: { session: reading() } } } });
  s = event(s, 1, usage({ primary: { window_minutes: 10080 } }), 'beta');
  assert.deepEqual(Object.keys(s.codexAccounts), ['alpha']);
  s = reduce(s, { type: 'snapshot', now: NOW, body: { hosts: { 'wire-a': { machine_id: 'beta' } } } });
  assert.deepEqual(s.codexAccounts, {});
  s = snap(base(), reading());
  s = reduce(s, { type: 'live', now: NOW, body: { machines: [{ id: 'alpha', name: 'Alpha', presence: {} }] } });
  assert.deepEqual(s.codexAccounts, {});
  assert.deepEqual(reduce(snap(base(), reading()), { type: 'reset' }).codexAccounts, {});
});

test('CX1 one card per machine in weekly-use order, ties and unknowns follow page order', () => {
  const s = snap(base(), reading([row(10080, 30)]), reading([row(300, 81), row(10080, 96)]));
  const cs = codex(s);
  assert.deepEqual(cs.map(c => c.machines), [['Beta display'], ['Alpha display']]);
  assert.deepEqual(cs[0].meters.map(m => [m.label, m.text, m.level, m.resets]), [
    ['Five hour', '81%', 'amber', 'resets in 1 h'], ['Weekly window', '96%', 'orange', 'resets in 1 h'],
  ]);
  assert.deepEqual(cs[0].account, { email: null, plan: null, org: null });
  for (const percent of [30, undefined]) {
    const r = reading([{ group: 'codex', label: 'primary', window: 10080, ...(percent === undefined ? {} : { used_percent: percent }) }]);
    assert.deepEqual(codex(snap(base(), r, r)).map(c => c.machines), [['Alpha display'], ['Beta display']]);
  }
  const unknown = reading([{ group: 'codex', label: 'primary', window: 10080 }]);
  assert.deepEqual(codex(snap(base(), unknown, reading([row(10080, 0)]))).map(c => c.machines), [['Beta display'], ['Alpha display']]);
});

test('CX1 weekly-only and five-hour-only readings have exactly their reported meter', () => {
  for (const [minutes, label] of [[10080, 'Weekly window'], [300, 'Five hour']]) {
    const c = codex(snap(base(), reading([row(minutes)])))[0];
    assert.deepEqual(c.meters.map(m => m.label), [label]);
  }
});

test('CX1 reset windows suppress percentages independently and sort after unexpired weekly use', () => {
  for (const reset of [T - 1, T]) {
    const s = snap(base(), reading([row(300, 81, reset), row(10080, 96, reset)]), reading([row(10080, 0)]));
    const cs = codex(s);
    assert.deepEqual(cs.map(c => c.machines), [['Beta display'], ['Alpha display']]);
    assert.deepEqual(cs[1].meters.map(m => [m.percent, m.fill, m.level, m.resets]), [
      [null, 0, 'none', 'reset · no Codex turn since'], [null, 0, 'none', 'reset · no Codex turn since'],
    ]);
  }
  const c = codex(snap(base(), reading([row(300, 81, T), row(10080, 96)])))[0];
  assert.deepEqual(c.meters.map(m => m.percent), [null, 96]);
});

test('CX1 builder readings survive session expiry and stale boundary is strictly older than 15 minutes', () => {
  let s = event(snap(base()), 1, { ...usage({ primary: { window_minutes: 10080, used_percent: 42 } }),
    session_id: 'invented-session', last_input_tokens: 10, context_window: 40 });
  assert.equal(contexts(s)[0].text, '≈ 25%');
  assert.equal(codex(s, NOW + 900000)[0].stale, false);
  assert.equal(codex(s, NOW + 900001)[0].stale, true);
  s = reduce(s, { type: 'error', what: 'live', now: NOW + 31 * 60000 });
  assert.deepEqual(s.sessions, {});
  const c = codex(s, NOW + 31 * 60000)[0];
  assert.equal(c.meters[0].percent, 42);
  assert.equal(c.asOfText, 'from the last Codex turn on Alpha display, 31 min ago');
  assert.equal(c.stale, true);
});

test('CX1 no readings yields one empty card, even when live sessions have limits', () => {
  const s = base();
  s.sessions = { 'wire-a|invented-session': { harness: 'codex', host: 'alpha', sessionId: 'invented-session', usageTs: T,
    usage: { rate_limits: { primary: { window_minutes: 10080, used_percent: 99 } } } } };
  const cs = codex(s);
  assert.equal(cs.length, 1);
  assert.equal(cs[0].note, 'No Codex reading yet');
  assert.deepEqual(cs[0].meters, []);
});

test('CX1 shared panels render machine lines, stale/reset states and preserve painted bars during live updates', async () => {
  const { el, doc } = dom(), other = doc.createElement('div'), subs = new Set();
  doc.body.append(other);
  let s = snap(base(), reading([row(300, 81, T), row(10080, 96)], T - 901), reading([row(10080, 30)]));
  const ctx = { getState: () => s, subscribe: f => { subs.add(f); return () => subs.delete(f); },
    fetchJSON: async () => ({ enabled: false }), now: () => NOW,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 2, clearTimeout() {} };
  const handles = [mountAccountsPanel(el, ctx), mountAccountsPanel(other, ctx)];
  try {
    await new Promise(r => setImmediate(r));
    for (const root of [el, other]) {
      assert.equal(root.querySelectorAll('.acc-codex').length, 2);
      assert.deepEqual([...root.querySelectorAll('.acc-machines')].map(n => n.textContent), ['Alpha display', 'Beta display']);
      assert.match(root.textContent, /Five hour.*reset · no Codex turn since/);
      assert.doesNotMatch(root.textContent, /81%|account not identified/);
      assert.ok(root.querySelector('.acc-codex .acc-asof.acc-stale'));
    }
    const bar = el.querySelector('[data-w]');
    assert.equal(bar.style.width, '96%');
    s = event(s, 1, usage({ primary: { window_minutes: 10080, used_percent: 97 },
      secondary: { window_minutes: 300, used_percent: 81, resets_at: T } }, T + 1));
    for (const f of subs) f();
    assert.ok(el.querySelector('[data-w]') === bar, 'unchanged meter structure preserves the painted node');
    assert.equal(bar.style.width, '97%');
    s = event(s, 2, usage({ primary: { window_minutes: 10080, used_percent: 98 } }, T + 2));
    for (const f of subs) f();
    assert.equal(el.querySelector('[data-w]').style.width, '98%');
    assert.equal(el.querySelectorAll('.acc-codex')[0].querySelectorAll('.acc-m').length, 1);
    for (const n of el.querySelectorAll('[data-c], [data-w]')) assert.match(n.getAttribute('data-anim'), /\bstyle\b/);
  } finally { for (const h of handles) h.destroy(); }
});

test('CX1 Claude, agy, context rows and Claude chip retain their existing behavior', () => {
  const s = snap(base(), reading([row(10080, 99)]));
  s.claudeAccounts.alpha = { command: { source: 'command', account: { state: 'unknown' }, read_at: T, attempt_at: T,
    meters: [{ group: 'weekly', label: 'all', window: '7d', used_percent: 42 }] } };
  const body = { enabled: true, providers: [{ provider: 'agy', status: 'ok', meters: [{ group: 'Gemini Models', kind: 'weekly', percent: 12 }] }] };
  const before = cards(body, { ...s, codexAccounts: {} }, NOW).filter(c => c.provider !== 'codex');
  assert.deepEqual(cards(body, s, NOW).filter(c => c.provider !== 'codex'), before);
  assert.equal(chip(cards(body, s, NOW)), 'Claude 42% wk');
  assert.deepEqual(contexts(s), contexts({ ...s, codexAccounts: {} }));
});
