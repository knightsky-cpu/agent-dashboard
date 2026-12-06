import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
const begin = '// @pure:status begin';
const end = '// @pure:status end';

function functions(LIVE) {
  assert.equal(template.split(begin).length - 1, 1, 'Expected exactly one status block begin marker');
  assert.equal(template.split(end).length - 1, 1, 'Expected exactly one status block end marker');
  const start = template.indexOf(begin) + begin.length;
  const finish = template.indexOf(end);
  assert.ok(finish > start, 'Expected status block end after its begin marker');
  const block = template.slice(start, finish);
  const ctx = vm.createContext({ LIVE });
  return vm.runInContext(block + '\n;({ liveStatus, liveBasis, badgeParts, actLabel })', ctx);
}

const noProcess = 'A Codex lane with no running process is assumed idle.';
const noActivity = 'A Codex process with no session log is assumed to be active.';
const cpuGuess = "Busy is guessed from CPU use; the agent's own log was quiet.";
const rows = [
  { name: 'snapshot uses the record', LIVE: false, ps: [], status: 'review', want: 'review', basis: 'reported' },
  { name: 'unavailable process data uses the record', hasProcs: false, ps: [], status: 'busy', want: 'busy', basis: 'reported' },
  { name: 'excluded process matching uses the record', ps: null, status: 'wait', want: 'wait', basis: 'reported' },
  { name: 'empty Codex lane assumes idle', ps: [], status: 'review', want: 'idle', basis: 'inferred', reason: noProcess },
  { name: 'empty non-Codex lane is off', kind: 'build', ps: [], want: 'off', basis: 'observed' },
  { name: 'Codex without activity retains review', ps: [{}, { act: null }], status: 'review', want: 'review', basis: 'inferred', reason: noActivity },
  { name: 'Codex without activity assumes busy', ps: [{ act: null }], status: 'wait', want: 'busy', basis: 'inferred', reason: noActivity },
  { name: 'other kind without activity uses the record', kind: 'build', ps: [{}], status: 'check', want: 'check', basis: 'reported' },
  { name: 'observed busy beats inferred busy and wait', ps: [{ act: 'busy', act_basis: 'inferred' }, { act: 'busy', act_basis: 'observed' }, { act: 'wait' }], want: 'busy', basis: 'observed' },
  { name: 'missing busy basis is observed', ps: [{ act: 'busy', act_basis: 'inferred' }, { act: 'busy' }], status: 'review', want: 'review', basis: 'observed' },
  { name: 'inferred busy keeps its reason', ps: [{ act: 'busy', act_basis: 'inferred' }, { act: 'idle', act_basis: 'observed' }], want: 'busy', basis: 'inferred', reason: cpuGuess },
  { name: 'all busy readings inferred keeps review inferred', ps: [{ act: 'busy', act_basis: 'inferred' }, { act: 'busy', act_basis: 'inferred' }, { act: 'wait', act_basis: 'observed' }], status: 'review', want: 'review', basis: 'inferred', reason: cpuGuess },
  { name: 'wait beats idle', ps: [{ act: 'idle' }, { act: 'wait', act_basis: 'observed' }], status: 'review', want: 'wait', basis: 'observed' },
  { name: 'idle preserves recorded wait', ps: [{ act: 'idle', act_basis: 'observed' }], status: 'wait', want: 'wait', basis: 'reported' },
  { name: 'idle reading otherwise wins', ps: [{ act: 'idle' }], status: 'review', want: 'idle', basis: 'observed' },
];

for (const row of rows) {
  const a = { kind: row.kind ?? 'codex', status: row.status ?? 'idle' };
  const LIVE = row.LIVE ?? true;
  const hasProcs = row.hasProcs ?? true;
  test('liveStatus: ' + row.name, () => {
    assert.equal(functions(LIVE).liveStatus(a, row.ps, hasProcs), row.want);
  });
  test('liveBasis: ' + row.name, () => {
    const { basis, reason } = functions(LIVE).liveBasis(a, row.ps, hasProcs);
    assert.equal(basis, row.basis);
    assert.equal(reason, row.reason ?? null);
  });
}

for (const basis of ['inferred', 'observed', 'reported']) {
  test('badgeParts: ' + basis, () => {
    const { cls, text, title } = functions(true).badgeParts('in review', { basis, reason: cpuGuess });
    assert.equal(cls, basis === 'inferred' ? ' inf' : '');
    assert.equal(text, basis === 'inferred' ? '≈ in review' : 'in review');
    assert.equal(title, basis === 'inferred' ? 'Inferred, not measured: ' + cpuGuess : null);
  });
}

const ACT = { busy: 'working now', wait: 'waiting for an answer', idle: 'idle' };
for (const [name, p, want] of [
  ['inferred busy', { act: 'busy', act_basis: 'inferred' }, 'working now ≈ guessed from CPU use'],
  ['observed busy', { act: 'busy', act_basis: 'observed' }, 'working now'],
  ['missing basis', { act: 'busy' }, 'working now'],
  ['unmapped activity', { act: 'paused' }, 'paused'],
]) {
  test('actLabel: ' + name, () => {
    assert.equal(functions(true).actLabel(p, ACT), want);
  });
}
