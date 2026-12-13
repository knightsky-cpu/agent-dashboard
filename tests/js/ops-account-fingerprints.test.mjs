import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { cards } from '../../skill/assets/ops/js/accounts-model.js';
import { mountAccountsPanel } from '../../skill/assets/ops/js/accounts-panel.js';
import { dom } from './ops-fix-dom.mjs';

const NOW = 1800000000000, T = NOW / 1000;
const A = '0123456789abcdef', B = 'fedcba9876543210';
const base = () => ({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }, { id: 'gamma', name: 'Gamma' }] });
const codex = (fingerprint, pct = 23, at = T - 20, patch = {}) => ({ provider: 'codex', source: 'command',
  account: { state: 'unknown', ...(fingerprint === undefined ? {} : { fingerprint }) },
  meters: [{ group: 'codex', label: 'primary', window: 10080, used_percent: pct }], read_at: at, attempt_at: at, ...patch });
const claude = (fingerprint, pct = 23, at = T - 20, patch = {}) => ({ provider: 'claude', source: 'command',
  account: { state: 'signed_in', email_masked: 'u•••@e•••.com', plan: 'pro', ...(fingerprint === undefined ? {} : { fingerprint }) },
  meters: [{ group: 'weekly', label: 'all', window: '7d', used_percent: pct }], read_at: at, attempt_at: at, ...patch });
const snapshot = (a = {}, b = {}, c = {}) => reduce(base(), { type: 'snapshot', now: NOW, body: { hosts: {
  'wire-a': { machine_id: 'alpha', accounts: a }, 'wire-b': { machine_id: 'beta', accounts: b },
  'wire-c': { machine_id: 'gamma', accounts: c },
} } });
const event = (s, id, data, host_id = 'wire-a', kind = 'accounts.reading') => reduce(s, { type: 'event', id, now: NOW,
  env: { kind, host_id, ts: T, data } });
const providerCards = (s, p) => cards(null, s, NOW).filter(c => c.provider === p);

// These catch lost fingerprints at the page boundary, collisions of masks and wrong grouping keys.
test('CX3 Codex groups shared fingerprints, keeps old collectors separate and uses newest meters', () => {
  const s = snapshot({ codex: { command: codex(A, 90, T - 30) } },
    { codex: { command: codex(A, 41, T - 10) } }, { codex: { command: codex(undefined, 70) } });
  const cs = providerCards(s, 'codex');
  assert.deepEqual(cs.map(c => c.machines), [['Gamma'], ['Alpha', 'Beta']]);
  assert.equal(cs[1].meters[0].percent, 41);
  assert.equal(cs[1].asOf, (T - 10) * 1000);
  assert.equal(cs[1].asOfText, 'as of under 1 min ago');
  assert.deepEqual(providerCards({ ...s, machines: [...s.machines].reverse() }, 'codex')[1].machines, ['Beta', 'Alpha']);
  const split = snapshot({ codex: { command: codex(A) } }, { codex: { command: codex(B, 80) } });
  assert.deepEqual(providerCards(split, 'codex').map(c => c.machines), [['Beta'], ['Alpha']]);
});

test('CX3 passive Codex readings join their machine account and newest group reading owns failure and age', () => {
  let s = snapshot({ codex: { command: codex(A, 90, T - 2000) } }, { codex: { command: codex(A, 80, T - 1900) } });
  s = event(s, 1, { harness: 'codex', observed_at: T - 1000,
    rate_limits: { primary: { window_minutes: 10080, used_percent: 31 } } }, 'wire-a', 'token.usage');
  s = event(s, 2, codex(undefined, 0, null, { meters: [], attempt_at: T, error: 'timeout' }));
  let cs = providerCards(s, 'codex');
  assert.equal(cs.length, 1);
  assert.deepEqual(cs[0].machines, ['Alpha', 'Beta']);
  assert.equal(cs[0].meters[0].percent, 31);
  assert.equal(cs[0].asOfText, 'from the last Codex reading on Alpha, 16 min ago · last check failed');
  assert.equal(cs[0].stale, true);
  s = event(s, 3, { harness: 'codex', observed_at: T - 5,
    rate_limits: { primary: { window_minutes: 10080, used_percent: 12 } } }, 'wire-b', 'token.usage');
  cs = providerCards(s, 'codex');
  assert.equal(cs.length, 1);
  assert.equal(cs[0].meters[0].percent, 12);
  assert.equal(cs[0].asOfText, 'from the last Codex reading on Beta, under 1 min ago');
  assert.equal(cs[0].stale, false);
});

test('CX3 latest fingerprinted Codex command wins even after identity-free failures and old history', () => {
  let s = snapshot({ codex: { command: codex(A) } }, { codex: { command: codex(A) } });
  s = event(s, 1, codex(B, 50, T - 10));
  s = event(s, 2, codex(A, 99, T - 30));
  assert.equal(providerCards(s, 'codex').length, 2);
  s = event(s, 3, codex(undefined, 0, null, { meters: [], attempt_at: T, error: 'timeout' }));
  s = event(s, 4, codex(A, 99, T - 30));
  assert.equal(providerCards(s, 'codex').length, 2);
  s = event(s, 5, codex(A, 52, T + 1));
  assert.equal(providerCards(s, 'codex').length, 1);
});

test('CX3 history can restore a fingerprint preceding the latest failed command', () => {
  let s = snapshot({ codex: { command: codex(undefined, 0, null, { meters: [], attempt_at: T, error: 'timeout' }) } },
    { codex: { command: codex(A) } });
  s = reduce(s, { type: 'history', now: NOW, body: { events: [{ id: 1, kind: 'accounts.reading',
    host_id: 'wire-a', ts: T - 20, data: codex(A) }] } });
  assert.equal(providerCards(s, 'codex').length, 1);
  assert.deepEqual(providerCards(s, 'codex')[0].machines, ['Alpha', 'Beta']);
});

test('CX3b history restores only the account group when newer passive windows and failed attempt already exist', () => {
  const failed = codex(undefined, 0, null, { meters: [], attempt_at: T, error: 'timeout' });
  let s = snapshot({ codex: { session: codex(undefined, 55, T - 5, { source: 'session' }), command: failed } },
    { codex: { command: codex(A, 37, T - 10) } });
  assert.equal(providerCards(s, 'codex').length, 2);
  s = reduce(s, { type: 'history', now: NOW, body: { events: [{ id: 1, kind: 'accounts.reading',
    host_id: 'wire-a', ts: T - 20, data: codex(A, 99, T - 20) }] } });
  const cs = providerCards(s, 'codex');
  assert.equal(cs.length, 1);
  assert.deepEqual(cs[0].machines, ['Alpha', 'Beta']);
  assert.equal(cs[0].meters[0].percent, 55);
  assert.equal(cs[0].asOf, (T - 5) * 1000);
  assert.equal(cs[0].asOfText, 'from the last Codex reading on Alpha, under 1 min ago · last check failed');
  assert.deepEqual(s.codexAccounts.alpha.command, failed);
});

test('CX3b equal Codex identity attempts prefer the newer read_at in either arrival order', () => {
  const older = codex(A, 90, T - 30, { attempt_at: T });
  const newer = codex(B, 41, T - 10, { attempt_at: T });
  for (const first of [older, newer]) {
    let s = snapshot({ codex: { command: first } }, { codex: { command: codex(B, 23, T - 20) } });
    s = event(s, 1, newer);
    s = event(s, 2, older);
    const cs = providerCards(s, 'codex');
    assert.equal(cs.length, 1);
    assert.deepEqual(cs[0].machines, ['Alpha', 'Beta']);
    assert.equal(cs[0].meters[0].percent, 41);
  }
});

test('CX3b equal Codex group read_at prefers the newer command attempt for meters and failure note', () => {
  const s = snapshot({ codex: { command: codex(A, 23, T - 10) } },
    { codex: { session: codex(undefined, 55, T - 10, { source: 'session' }),
      command: codex(A, 37, T - 20) } });
  const failed = event(s, 1, codex(undefined, 0, null, { meters: [], attempt_at: T, error: 'timeout' }), 'wire-b');
  for (const machines of [failed.machines, [...failed.machines].reverse()]) {
    const cs = providerCards({ ...failed, machines }, 'codex');
    assert.equal(cs.length, 1);
    assert.equal(cs[0].meters[0].percent, 55);
    assert.equal(cs[0].asOf, (T - 10) * 1000);
    assert.equal(cs[0].asOfText, 'from the last Codex reading on Beta, under 1 min ago · last check failed');
  }
});

test('CX3 Claude uses fingerprints before mask and plan, with legacy fallback', () => {
  let s = snapshot({ claude: { command: claude(A) } }, { claude: { command: claude(B, 81) } });
  assert.deepEqual(providerCards(s, 'claude').map(c => c.machines), [['Beta'], ['Alpha']]);
  s = snapshot({ claude: { command: claude(A, 81, T - 30) } },
    { claude: { command: claude(A, 12, T - 10, { account: { state: 'signed_in', fingerprint: A, email_masked: 'z•••@x•••.com', plan: 'max' } }) } });
  assert.equal(providerCards(s, 'claude').length, 1);
  assert.equal(providerCards(s, 'claude')[0].meters[0].percent, 12);
  s = snapshot({ claude: { command: claude(undefined) } }, { claude: { command: claude(undefined) } });
  assert.equal(providerCards(s, 'claude').length, 1);
  s = snapshot({ claude: { command: claude(A) } }, { claude: { command: claude(undefined) } });
  assert.equal(providerCards(s, 'claude').length, 2);
});

test('CX3 Claude statusline joins its machine command group without inventing statusline identity', () => {
  const s = snapshot({ claude: { command: claude(A, 0, T - 30, { meters: [] }),
    statusline: claude(undefined, 61, T - 5, { source: 'statusline', account: { state: 'unknown' } }) } },
  { claude: { command: claude(A, 12, T - 10) } });
  const cs = providerCards(s, 'claude');
  assert.equal(cs.length, 1);
  assert.deepEqual(cs[0].machines, ['Alpha', 'Beta']);
  assert.equal(cs[0].meters[0].percent, 61);
  assert.equal(cs[0].asOf, (T - 5) * 1000);
  assert.deepEqual(cs[0].account, { email: 'u•••@e•••.com', plan: 'pro', org: null });
  assert.equal(cs[0].identityText, '');
});

for (const fingerprint of [A, undefined]) {
  test(`CX3b statusline-only Claude identity cannot join ${fingerprint ? 'fingerprinted' : 'legacy'} command groups`, () => {
    for (const command of [undefined, claude(undefined, 0, T - 30, { meters: [], account: { state: 'unknown' } })]) {
      const s = snapshot({ claude: { command, statusline: claude(fingerprint, 99, T, { source: 'statusline' }) } },
        { claude: { command: claude(fingerprint, 37, T - 10) } });
      const cs = providerCards(s, 'claude');
      assert.equal(cs.length, 2);
      assert.deepEqual(cs.map(c => c.machines), [['Alpha'], ['Beta']]);
      assert.deepEqual(cs[0].account, { email: null, plan: null, org: null });
      assert.equal(cs[0].identityText, 'account not identified');
      assert.equal(cs[0].meters[0].percent, 99);
      assert.deepEqual(cs[1].account, { email: 'u•••@e•••.com', plan: 'pro', org: null });
      assert.equal(cs[1].meters[0].percent, 37);
    }
  });
}

test('CX3 Claude statusline joins the legacy mask and plan group for older collectors', () => {
  const s = snapshot({ claude: { command: claude(undefined, 0, T - 30, { meters: [] }),
    statusline: claude(undefined, 61, T - 5, { source: 'statusline', account: { state: 'unknown' } }) } },
  { claude: { command: claude(undefined, 12, T - 10) } });
  const cs = providerCards(s, 'claude');
  assert.equal(cs.length, 1);
  assert.deepEqual(cs[0].machines, ['Alpha', 'Beta']);
  assert.equal(cs[0].meters[0].percent, 61);
});

test('CX3 page silently drops malformed or disallowed fingerprints', () => {
  for (const fp of ['a'.repeat(15), 'a'.repeat(17), 'A'.repeat(16), 'g'.repeat(16), A + '\n', null, 1, {}, []]) {
    const s = snapshot({ codex: { command: codex(fp) }, claude: { command: claude(fp) } });
    assert.equal(s.codexAccounts.alpha.command.account.fingerprint, undefined);
    assert.equal(s.claudeAccounts.alpha.command.account.fingerprint, undefined);
  }
  for (const state of ['unknown', 'signed_out']) {
    const s = snapshot({ claude: { command: claude(A, 0, T, { account: { state, fingerprint: A }, meters: [] }) } });
    assert.equal(s.claudeAccounts.alpha.command.account.fingerprint, undefined);
  }
  for (const state of ['signed_in', 'signed_out']) {
    const s = snapshot({ codex: { command: codex(A, 0, T, { account: { state, fingerprint: A }, meters: [] }) } });
    assert.equal(s.codexAccounts.alpha.command.account.fingerprint, undefined);
    assert.equal(s.codexAccounts.alpha.identity, undefined);
  }
});

test('CX3 fingerprints never enter card output or any DOM attribute and live meters keep painted nodes', async () => {
  const { el } = dom(), subs = new Set();
  let s = snapshot({ codex: { command: codex(A) }, claude: { command: claude(B) } },
    { codex: { command: codex(A) } });
  const h = mountAccountsPanel(el, { getState: () => s, subscribe: f => { subs.add(f); return () => subs.delete(f); },
    fetchJSON: async () => ({ enabled: false }), now: () => NOW,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 2, clearTimeout() {} });
  const serializedDOM = n => n.nodeType === 3 ? n.textContent : JSON.stringify(n.attributes) + n.children.map(serializedDOM).join('');
  try {
    await new Promise(r => setImmediate(r));
    assert.equal(el.querySelectorAll('.acc-codex').length, 1);
    assert.match(el.textContent, /Alpha.*Beta/);
    const bar = el.querySelector('.acc-codex [data-w]');
    assert.equal(bar.style.width, '23%');
    s = event(s, 1, codex(A, 49, T - 1));
    for (const f of subs) f();
    assert.equal(el.querySelector('.acc-codex [data-w]'), bar);
    assert.equal(bar.style.width, '49%');
    for (const node of el.querySelectorAll('[data-w], [data-c]')) assert.match(node.getAttribute('data-anim'), /\bstyle\b/);
    for (const fp of [A, B]) {
      assert.ok(!JSON.stringify(cards(null, s, NOW)).includes(fp));
      assert.ok(!serializedDOM(el).includes(fp));
    }
  } finally { h.destroy(); }
});
