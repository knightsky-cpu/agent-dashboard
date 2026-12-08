import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as board from '../../skill/assets/ops/js/board.js';
import { dom } from './board-dom.mjs';
const read = file => readFileSync(new URL('../../skill/assets/ops/' + file, import.meta.url), 'utf8');
function recording() {
  const calls = [], stack = [];
  let path = [], clip = null, dash = [];
  const g = new Proxy({ font: '11px monospace', globalAlpha: 1, fillStyle: '', strokeStyle: '', textAlign: 'left',
    measureText: s => ({ width: String(s).length * 6.6 }),
    fillText(s, x, y) { calls.push({ op: 'text', text: s, x, y, font: this.font, align: this.textAlign, color: this.fillStyle, alpha: this.globalAlpha }); },
  }, { get(o, k) {
    if (k in o) return o[k];
    return (...args) => {
      if (k === 'save') stack.push({ state: { ...o }, clip, dash });
      if (k === 'restore') { const saved = stack.pop(); ({ clip, dash } = saved); Object.assign(o, saved.state); }
      if (k === 'beginPath') path = [];
      if (['moveTo', 'lineTo', 'bezierCurveTo', 'rect', 'closePath'].includes(k)) path.push({ op: k, args });
      if (k === 'clip') clip = path.slice();
      if (k === 'setLineDash') dash = args[0].slice();
      calls.push({ op: k, args, color: k === 'fill' || k === 'fillRect' ? o.fillStyle : o.strokeStyle,
        alpha: o.globalAlpha, path: path.slice(), clip, dash });
    };
  } });
  return { g, calls };
}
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
const inside = (c, b) => c.op === 'text' && c.x >= b.x && c.x <= b.x + b.w && c.y >= b.y && c.y <= b.y + b.h;
test('PW3c each linked pod strokes a curve from its bottom to its own bay, including shared bays', () => {
  const model = board.buildBoard(drawingState(), 1000000), layout = board.layoutBoard(model, 669, 831);
  const { g, calls } = recording(); board.drawBoard(g, model, layout, 1000000, true);
  const strokes = calls.filter(c => c.op === 'stroke' && c.path.some(p => p.op === 'bezierCurveTo'));
  assert.equal(strokes.length, 3, 'two builders and one reviewer link; the unlinked planner does not');
  for (const [name, id] of [['builder-1', 'aaaaaaaaaaaa'], ['builder-2', 'aaaaaaaaaaaa'], ['reviewer-1', 'bbbbbbbbbbbb']]) {
    const pod = layout.items.find(b => b.kind === 'pod' && b.entry.name === name);
    const bay = layout.items.find(b => b.kind === 'bay' && b.entry.id === id);
    const x = pod.x + pod.w / 2, y = pod.y + pod.h, bx = bay.x + bay.w / 2;
    assert.ok(strokes.some(c => c.alpha > 0 && c.path[0]?.op === 'moveTo'
      && c.path[0].args[0] === x && c.path[0].args[1] === y
      && c.path.some(p => p.op === 'bezierCurveTo' && p.args[4] === bx && p.args[5] === bay.y)), name);
  }
});
for (const orphan of [false, true]) test(`PW3c missing bay draws both warning marker and failure colour (dry dock ${orphan})`, () => {
  const source = drawingState();
  if (orphan) source.hosts.alpha.worktrees.repos[0].worktrees[0].missing = true;
  const model = board.buildBoard(source, 1000000), layout = board.layoutBoard(model, 669, 831);
  const id = orphan ? 'cccccccccccc' : 'bbbbbbbbbbbb';
  const bay = layout.items.find(b => b.kind === 'bay' && b.entry.id === id);
  const { g, calls } = recording(); board.drawBoard(g, model, layout, 1000000, true);
  const name = calls.find(c => inside(c, bay) && c.text.startsWith('!'));
  assert.ok(name, 'missing marker is drawn on the affected bay');
  assert.equal(name.color, '#ff5a6e', 'missing label has the failure colour');
  assert.ok(name.alpha > 0);
  const healthy = layout.items.find(b => b.kind === 'bay' && b.entry.id === 'aaaaaaaaaaaa');
  assert.ok(calls.some(c => inside(c, healthy) && c.text === 'feature' && c.color !== '#ff5a6e'));
});
test('PW3c dry dock strokes clipped diagonal hatching and draws its orphan age', () => {
  const model = board.buildBoard(drawingState(), 1000000), layout = board.layoutBoard(model, 669, 831);
  const bay = layout.items.find(b => b.kind === 'bay' && b.entry.id === 'cccccccccccc');
  const { g, calls } = recording(); board.drawBoard(g, model, layout, 1000000, true);
  const hatch = calls.filter(c => c.op === 'stroke' && c.alpha > 0
    && c.clip?.some(p => p.op === 'rect' && p.args[0] === bay.x && p.args[1] === bay.y && p.args[2] === bay.w && p.args[3] === bay.h)
    && c.path.length === 2 && c.path[0].op === 'moveTo' && c.path[1].op === 'lineTo'
    && c.path[0].args[0] !== c.path[1].args[0] && c.path[0].args[1] !== c.path[1].args[1]);
  assert.ok(hatch.length > 1, 'dry dock has multiple visible diagonal strokes clipped to its bay');
  assert.ok(calls.some(c => inside(c, bay) && c.text === 'DRY'));
  assert.ok(calls.some(c => inside(c, bay) && c.text === '6m' && c.alpha > 0), '400 seconds draws an age of 6m on the orphan');
});
test('PW3c compact screen draws counts for every stage, including zero and excluding YOU and off agents', () => {
  const source = drawingState();
  source.machines[0].agents.push({ name: 'person', kind: 'human', status: 'idle', procs: [] },
    { name: 'off-1', kind: 'build', status: 'off', procs: [] });
  const model = board.buildBoard(source, 1000000), layout = board.layoutBoard(model, 382 - 16, 562 - 132);
  const { g, calls } = recording(); board.drawBoard(g, model, layout, 1000000, true);
  for (const text of ['P1', 'B2', 'R1', 'M0'])
    assert.equal(calls.filter(c => inside(c, layout.rows[0]) && c.text === text && c.alpha > 0).length, 1, text);
});
test('PW3c stale machine row and pod are visibly dimmer than their fresh counterparts', () => {
  const render = stale => {
    const source = drawingState(); source.hosts.alpha.stale = stale;
    const model = board.buildBoard(source, 1000000), layout = board.layoutBoard(model, 669, 831);
    const { g, calls } = recording(); board.drawBoard(g, model, layout, 1000000, true);
    const row = layout.rows[0], pod = layout.items.find(b => b.kind === 'pod' && b.entry.name === 'builder-1');
    return { row: calls.find(c => c.op === 'fillRect' && c.args[0] === row.x && c.args[1] === row.y && c.args[2] === row.w && c.args[3] === row.h),
      pod: calls.find(c => inside(c, pod) && c.text === 'BLD1'), calls };
  };
  const fresh = render(false), stale = render(true);
  assert.equal(fresh.row.alpha, 1); assert.equal(fresh.pod.alpha, 1);
  assert.ok(stale.row.alpha > 0 && stale.row.alpha < fresh.row.alpha, 'stale row is dimmed');
  assert.ok(stale.pod.alpha > 0 && stale.pod.alpha < fresh.pod.alpha, 'stale pod is dimmed');
  assert.ok(stale.calls.some(c => c.text === 'STALE'));
});
for (const width of [382 - 16, 669 - 24]) test(`PW3c occupied and main bays precede dry dock despite orphan-first inventory at width ${width}`, () => {
  const model = board.buildBoard(drawingState(), 1000000), layout = board.layoutBoard(model, width, 430);
  const bays = layout.items.filter(b => b.kind === 'bay');
  assert.deepEqual(bays.map(b => b.entry.id), width < 520
    ? ['bbbbbbbbbbbb', 'dddddddddddd']
    : ['bbbbbbbbbbbb', 'dddddddddddd', 'aaaaaaaaaaaa', 'cccccccccccc']);
  if (width < 520) assert.ok(layout.items.some(b => b.kind === 'more' && b.n === 2));
});
const s = () => ({ machines: ['alpha', 'bravo', 'charlie', 'delta', 'echo'].map((id, i) => ({ id, name: id, agents: [
  { name: 'lane-1', kind: 'codex', status: ['busy','wait','idle','off','idle'][i], procs: [{ wt: 'aaaaaaaaaaaa' }] },
], unrecorded: [] })), hosts: { alpha: { sample: { procs: [{ label: 'lane-1', wt: 'aaaaaaaaaaaa' }] }, worktrees: { repos: [{ repo: 'lab', worktrees: [
  { id: 'aaaaaaaaaaaa', name: 'lab', kind: 'main', branch: 'main', head_mtime: 900 },
  { id: 'bbbbbbbbbbbb', name: 'scratch', kind: 'clone', detached: 'abc1234', missing: true, head_mtime: 800 },
] }] } }, echo: { stale: true } }, log: [], pulses: [] });
for (const [w, h] of [[382,562],[669,951],[786,669],[1440,900]]) test(`PW3 drawn text stays inside fixed frame at >=11px ${w}x${h}`, () => {
  assert.equal(typeof board.drawBoard, 'function');
  // Use the actual app tracks: 8/12px gutters and gap, 44px header,
  // 8px top padding and 72px reserved for the native tabs.
  const model = board.buildBoard(s(), 1000000), layout = board.layoutBoard(model, w - (w < 520 ? 16 : 24), h - (w < 520 ? 132 : 136));
  assert.equal(layout.moreMachines, 0, 'five machine rows fit all reference sizes');
  const { g, calls } = recording(); board.drawBoard(g, model, layout, 1000000, true);
  const labels = calls.filter(x => x.op === 'text');
  for (const word of [layout.compact ? 'NEEDS' : 'NEEDS YOU', 'branch data not available', 'DRY', 'STALE', '+1 off']) assert.ok(labels.some(x => x.text.includes(word)), word);
  for (const t of labels) {
    assert.ok(parseFloat(t.font.match(/([\d.]+)px/)[1]) >= 11);
    const width = g.measureText(t.text).width, x = t.x - (t.align === 'center' ? width / 2 : t.align === 'right' ? width : 0);
    assert.ok(x >= 0 && x + width <= layout.width + .1, JSON.stringify(t));
    assert.ok(t.y >= 6 && t.y <= layout.height - 4, JSON.stringify(t));
  }
});
test('PW3 reduced motion draws a repeatable still frame; empty rail sweeps only with motion', () => {
  assert.equal(typeof board.drawBoard, 'function');
  const model = board.buildBoard({ machines: [], hosts: {}, log: [] }, 1000000), layout = board.layoutBoard(model, 382, 430);
  const a = recording(), b = recording(); board.drawBoard(a.g, model, layout, 1000000, true); board.drawBoard(b.g, model, layout, 1001000, true);
  assert.deepEqual(a.calls, b.calls); assert.ok(a.calls.some(x => x.text?.includes('ALL CLEAR')));
  const c = recording(); board.drawBoard(c.g, model, layout, 1001000, false); assert.notDeepEqual(a.calls, c.calls);
  const populated = board.buildBoard(s(), 1000000), frame = board.layoutBoard(populated, 669, 831);
  const d = recording(), e = recording();
  board.drawBoard(d.g, populated, frame, 1000000, true); board.drawBoard(e.g, populated, frame, 1001000, true);
  assert.deepEqual(d.calls, e.calls, 'waiting pods and tiles also remain still');
});
test('PW3 busy pods fill in machine colour, waiting pods breathe amber, idle pods stay outlines, tool letters flicker', () => {
  const source = s(); source.machines = source.machines.slice(0, 3);
  const model = board.buildBoard(source, 1000000), geometry = board.layoutBoard(model, 669, 831);
  model.rows[0].pods[0].flash = true; model.rows[0].pods[0].tool = 'Read';
  const a = recording(); board.drawBoard(a.g, model, geometry, 1000000, false);
  assert.ok(a.calls.some(c => c.op === 'fill' && c.color === '#00e5ff' && c.alpha === .8));
  assert.ok(a.calls.some(c => c.op === 'fill' && c.color === '#ffbd55' && c.alpha > 0 && c.alpha < 1));
  assert.ok(a.calls.some(c => c.op === 'text' && c.text === 'R'));
  const b = recording(); board.drawBoard(b.g, model, geometry, 1000000, true);
  assert.ok(b.calls.some(c => c.op === 'text' && c.text === 'LN1'));
  // Only busy/waiting pods add a coloured fill over their dark base.
  assert.equal(b.calls.filter(c => c.op === 'fill' && c.color === '#5d678f').length, 0);
});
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
  assert.match(rule('.pw-a11y:focus-within'), /overflow:auto/);
  assert.match(main, /const view = pipelineViewOf\(location\.hash\);\n\s*if \(location\.hash !== '#' \+ view\)/);
  assert.match(main, /history\.replaceState/);
});
test('PW3 canvas pixel dimensions stay constant as roster grows and shrink only on resize', () => {
  assert.equal(typeof board.mount, 'function');
  const { el } = dom(); el.clientWidth = 669; el.clientHeight = 831;
  const h = board.mount(el, { now: () => 1000000, reducedMotion: () => true });
  try {
    h.resize(669, 831); h.render(s()); const cv = el.querySelector('canvas'), box = [cv.width, cv.height];
    const next = s(); next.machines.push(...next.machines.map(m => ({ ...m, id: m.id + '-extra' })));
    for (const m of next.machines) m.agents = Array.from({ length: 70 }, (_, i) => ({ name: 'lane-' + i, status: 'busy', kind: 'codex', procs: [] }));
    h.render(next); assert.deepEqual([cv.width, cv.height], box);
    h.resize(382, 430); assert.deepEqual([cv.width, cv.height], [382,430]);
  } finally { h.destroy(); }
});
