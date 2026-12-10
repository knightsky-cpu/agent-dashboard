import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as board from '../../skill/assets/ops/js/board.js';
import { dom } from './board-dom.mjs';
const read = file => readFileSync(new URL('../../skill/assets/ops/' + file, import.meta.url), 'utf8');
// Orphan deliberately precedes the main and occupied bays in the inventory.
function drawingState() {
  const agents = [
    { name: 'builder-1', kind: 'codex', status: 'busy', wt: 'aaaaaaaaaaaa' },
    { name: 'builder-2', kind: 'codex', status: 'idle', wt: 'aaaaaaaaaaaa' },
    { name: 'reviewer-1', kind: 'verify', status: 'idle', wt: 'bbbbbbbbbbbb' },
    { name: 'planner-1', kind: 'plan', status: 'idle', wt: null },
  ].map(({ wt, ...a }) => ({ ...a, procs: [{ wt }] }));
  return { machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff', agents, unrecorded: [] }],
    hosts: { alpha: { sample: { procs: agents.map(a => ({ label: a.name, tool: a.kind === 'codex' ? 'codex' : 'claude', wt: a.procs[0].wt })) },
      worktrees: { repos: [{ repo: 'lab', worktrees: [
        { id: 'cccccccccccc', name: 'parked-folder', kind: 'linked', branch: 'parked', detached: null, missing: false, head_mtime: 600 },
        { id: 'bbbbbbbbbbbb', name: 'review-folder', kind: 'linked', branch: 'review', detached: null, missing: true, head_mtime: 800 },
        { id: 'dddddddddddd', name: 'main-folder', kind: 'main', branch: 'main', detached: null, missing: false, head_mtime: 700 },
        { id: 'aaaaaaaaaaaa', name: 'build-folder', kind: 'linked', branch: 'feature', detached: null, missing: false, head_mtime: 900 },
      ] }] } } }, log: [], pulses: [] };
}
test('PW3 fixed frame rules exclude feed-dependent sizes, reserve tabs/safe area and reveal focused keyboard entries', () => {
  const css = read('pipeline.css'), main = read('js/main.js');
  const rule = selector => { const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); return new RegExp(escaped + '\\s*\\{([^}]*)\\}').exec(css)?.[1] || ''; };
  // SA1: a fixed two-line header track (status line, then the view switch clear of the phone's status pill).
  assert.match(rule('.app.view[data-fit="pipeline"]'), /grid-template-rows:100px minmax\(0,1fr\)/);
  assert.match(rule('.app.view[data-fit="pipeline"]'), /4\.5rem.*safe-area-inset-bottom/);
  assert.match(rule('.app.view[data-fit="pipeline"] .board'), /grid-template-columns:minmax\(0,1fr\)/);
  assert.match(rule('.app.view[data-fit="pipeline"] #pipeline'), /overflow:hidden/);
  assert.match(rule('.pw-board'), /position:relative/); assert.match(rule('.pw-board'), /height:100%/);
  assert.match(rule('.pw-a11y'), /position:absolute/);
  assert.match(rule('.pw-a11y:has(:focus-visible)'), /overflow:auto/);
  assert.match(main, /const view = pipelineViewOf\(location\.hash\);\n\s*if \(location\.hash !== '#' \+ view\)/);
  assert.match(main, /history\.replaceState/);
});
test('PW3 canvas pixel dimensions stay constant as roster grows and shrink only on resize', () => {
  assert.equal(typeof board.mount, 'function');
  const { el } = dom(); el.clientWidth = 669; el.clientHeight = 831;
  const h = board.mount(el, { now: () => 1000000, reducedMotion: () => true });
  try {
    h.resize(669, 831); h.render(drawingState()); const cv = el.querySelector('canvas'), box = [cv.width, cv.height];
    const next = drawingState(); next.machines.push(...next.machines.map(m => ({ ...m, id: m.id + '-extra' })));
    for (const m of next.machines) m.agents = Array.from({ length: 70 }, (_, i) => ({ name: 'lane-' + i, status: 'busy', kind: 'codex', procs: [] }));
    h.render(next); assert.deepEqual([cv.width, cv.height], box);
    h.resize(382, 430); assert.deepEqual([cv.width, cv.height], [382,430]);
  } finally { h.destroy(); }
});
