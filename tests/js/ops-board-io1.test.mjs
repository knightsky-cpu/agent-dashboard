// Invented agents only. Exercise the shared card boundary with future statuses too.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as board from '../../skill/assets/ops/js/board.js';
import { dom } from './board-dom.mjs';
import { recording } from './pipeline-views-fixture.mjs';

const statuses = ['idle', 'busy', 'off', 'review', 'unknown', 'wait', 'future', 'check'];
function model(values = statuses) {
  const m = board.buildBoard({ machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff', agents:
    values.map((status, i) => ({ name: 'lane-' + i, kind: 'codex', status, procs: [] })), unrecorded: [] }],
    hosts: { alpha: {} }, log: [], pulses: [] }, 3600000);
  // The card boundary must tolerate future statuses, regardless of upstream normalization.
  m.rows[0].all.forEach((p, i) => { p.status = values[i]; p.stage = 'review'; });
  return m;
}
const names = node => [...node.querySelectorAll('.pv-agent b')].map(n => n.textContent);
function content(card) {
  const x = dom(); x.el.innerHTML = board.boardCardHTML(card); return x.el;
}

for (const key of ['machine:alpha', 'node:alpha:review', 'reviews', 'flow']) {
  test(`IO1 ${key} lists only busy, review, wait and check; other statuses collapse in order`, () => {
    const card = board.boardCard(model(), key), el = content(card);
    assert.deepEqual(names(el.querySelector('ul')), ['lane-1', 'lane-3', 'lane-5', 'lane-7']);
    // Existing stage and Reviews candidate selection excludes off agents.
    const inactive = key.startsWith('node:') || key === 'reviews' ? ['lane-0', 'lane-4', 'lane-6']
      : ['lane-0', 'lane-2', 'lane-4', 'lane-6'];
    const folded = el.querySelector('[data-board-off]');
    assert.deepEqual(names(folded), inactive);
    assert.equal(folded.hidden, true);
    assert.equal(folded.getAttribute('aria-label'), 'Idle/Off');
    assert.equal(el.querySelector('[data-board-off-toggle]').textContent, `Show ${inactive.length} idle/off`);
  });
}

test('IO1 Blocked keeps waiting agents directly visible', () => {
  const el = content(board.boardCard(model(), 'blocked'));
  assert.deepEqual(names(el.querySelector('ul')), ['lane-5']);
  assert.equal(el.querySelector('[data-board-off-toggle]'), null);
});

for (const values of [['idle', 'off'], ['unknown', 'future']]) {
  test(`IO1 ${values.join('/')} card announces No active agents and retains the collapsed agents`, () => {
    const el = content(board.boardCard(model(values), 'machine:alpha'));
    assert.equal(el.querySelector('.pv-empty')?.textContent, 'No active agents');
    assert.deepEqual(names(el.querySelector('ul')), []);
    assert.deepEqual(names(el.querySelector('[data-board-off]')), ['lane-0', 'lane-1']);
  });
}

test('IO1 empty card retains its existing empty-stage message', () => {
  const el = content(board.boardCard(model([]), 'machine:alpha'));
  assert.equal(el.querySelector('.pv-empty').textContent, 'No agents at this stage');
  assert.equal(el.querySelector('[data-board-off-toggle]'), null);
});

test('IO1 subtitle, canvas row label and keyboard entry agree and retain stale text', () => {
  const m = model(), row = m.rows[0], rec = recording();
  row.stale = true;
  assert.equal(board.boardCard(m, 'machine:alpha').sub, '4 active · 4 idle/off · stale');
  const x = dom(); x.el.innerHTML = board.accessibleHTML(m);
  assert.equal(x.el.querySelector('[data-board-key="machine:alpha"]').textContent, 'Alpha, 4 active, 4 idle/off');
  board.drawBoard(rec.g, m, board.layoutBoard(m, 1440, 900), 3600000, true);
  assert.ok(rec.calls.some(c => c.op === 'text' && c.text === '4 · 4 idle/off'));
  assert.equal(row.pods.length, 7, 'drawing population still includes idle and unknown agents');
  assert.equal(row.off, 1, 'drawing off count retains its meaning');
});
