import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as board from '../../skill/assets/ops/js/board.js';
import { dom } from './board-dom.mjs';
const read = file => readFileSync(new URL('../../skill/assets/ops/' + file, import.meta.url), 'utf8');
function recording() {
  const calls = [];
  const g = new Proxy({ font: '11px monospace', globalAlpha: 1, fillStyle: '', strokeStyle: '', textAlign: 'left',
    measureText: s => ({ width: String(s).length * 6.6 }),
    fillText(s, x, y) { calls.push({ op: 'text', text: s, x, y, font: this.font, align: this.textAlign, color: this.fillStyle }); },
  }, { get(o, k) { return k in o ? o[k] : (...args) => calls.push({ op: k, args, color: k === 'fill' ? o.fillStyle : o.strokeStyle, alpha: o.globalAlpha }); } });
  return { g, calls };
}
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
  assert.match(rule('.app.view[data-fit="pipeline"]'), /grid-template-rows:44px minmax\(0,1fr\)/);
  assert.match(rule('.app.view[data-fit="pipeline"]'), /4\.5rem.*safe-area-inset-bottom/);
  assert.match(rule('.app.view[data-fit="pipeline"] .board'), /grid-template-columns:minmax\(0,1fr\)/);
  assert.match(rule('.app.view[data-fit="pipeline"] #pipeline'), /overflow:hidden/);
  assert.match(rule('.pw-board'), /position:relative/); assert.match(rule('.pw-board'), /height:100%/);
  assert.match(rule('.pw-a11y'), /position:absolute/);
  assert.match(rule('.pw-a11y:focus-within'), /overflow:auto/);
  assert.match(main, /plan\.view === 'pipeline'.*location\.hash !== '#board'/);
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
