// Shared invented state and a recording 2D context for the PW4 Systems and Circuit tests.
// Every machine, repo, branch and agent name is made up; nothing is read from a real lab.
export const NOW = 1000000;
export const WT = { lane: 'aaaaaaaaaaaa', review: 'bbbbbbbbbbbb', main: 'cccccccccccc', parked: 'dddddddddddd', tmp: 'eeeeeeeeeeee' };

// alpha: links reported, five worktrees of every kind (inventory deliberately not in rank order),
//   a busy and an idle builder on the lane, a waiting reviewer on the review clone, a loose planner,
//   a person (YOU) and an off agent. bravo: stale, no inventory. charlie: links not reported.
export function viewState() {
  const agents = [
    { name: 'builder-1', kind: 'codex', status: 'busy', wt: WT.lane },
    { name: 'builder-2', kind: 'codex', status: 'idle', wt: WT.lane },
    { name: 'reviewer-1', kind: 'verify', status: 'wait', wt: WT.review },
    { name: 'planner-1', kind: 'plan', status: 'idle', wt: null },
    { name: 'person', kind: 'human', status: 'idle', wt: null },
    { name: 'off-1', kind: 'build', status: 'off', wt: null },
  ];
  const alphaAgents = agents.map(({ wt, ...a }) => ({ ...a, procs: [{ wt }],
    ...(a.name === 'builder-1' ? { hooks: [{ key: 'hook-1', currentTool: 'Read' }], hookKeys: ['hook-1'] } : {}) }));
  return {
    machines: [
      { id: 'alpha', name: 'Alpha', color: '#00e5ff', agents: alphaAgents, unrecorded: [] },
      { id: 'bravo', name: 'Bravo', color: '#ff2bd6', agents: [{ name: 'lane-9', kind: 'codex', status: 'idle', procs: [] }], unrecorded: [] },
      { id: 'charlie', name: 'Charlie', color: '#a6ff00', agents: [{ name: 'lane-3', kind: 'codex', status: 'busy', procs: [] }], unrecorded: [] },
    ],
    hosts: {
      alpha: { sample: { procs: agents.filter(a => a.kind !== 'human').map(a => ({ label: a.name, wt: a.wt })) },
        worktrees: { repos: [{ repo: 'lab', worktrees: [
          { id: WT.tmp, name: 'scratch-7', kind: 'scratch', branch: 'tmp/try', detached: null, missing: false, head_mtime: 400 },
          { id: WT.parked, name: 'parked-folder', kind: 'linked', branch: 'parked', detached: null, missing: true, head_mtime: 600 },
          { id: WT.review, name: 'review-1', kind: 'clone', branch: null, detached: 'abc1234', missing: false, head_mtime: 800 },
          { id: WT.lane, name: 'lane-1', kind: 'linked', branch: 'p4/demo', detached: null, missing: false, head_mtime: 900 },
          { id: WT.main, name: 'lab', kind: 'main', branch: 'main', detached: null, missing: false, head_mtime: 700 },
        ] }] } },
      bravo: { stale: true },
      charlie: { sample: { procs: [{ label: 'lane-3' }] }, worktrees: { repos: [{ repo: 'lab', worktrees: [
        { id: 'ffffffffffff', name: 'lane-3', kind: 'linked', branch: 'p4/other', detached: null, missing: false, head_mtime: 950 },
      ] }] } },
    },
    log: [], pulses: [], breaks: [],
  };
}

// A tool event for builder-1 (hook-1), observed; ok false makes it a failure.
export function withTool(s, { id = 7, ok = true, at = NOW - 100, ts = NOW / 1000 - 0.1 } = {}) {
  s.log = [...s.log, { id, kind: 'tool.end', host: 'alpha', ts, ts_ingest: ts, provenance: 'observed',
    joinKey: { hookKey: 'hook-1' }, hook: { ok, tool_name: 'Edit' }, text: 'SECRET CONTENT' }];
  s.pulses = [...s.pulses, { id, at, host: 'alpha' }];
  return s;
}

// Many machines, worktrees and agents: the layouts must overflow to "+N" instead of shrinking or growing.
export function crowdState(machines = 30, agentsPer = 70, worktreesPer = 24) {
  const s = { machines: [], hosts: {}, log: [], pulses: [], breaks: [] };
  for (let i = 0; i < machines; i++) {
    const id = 'machine-' + i, ids = Array.from({ length: worktreesPer }, (_, j) => (i * 100 + j).toString(16).padStart(12, '0'));
    const statuses = ['busy', 'wait', 'idle', 'off', 'busy', 'idle'];
    const agents = Array.from({ length: agentsPer }, (_, j) => ({ name: 'agent-' + j, kind: ['codex', 'verify', 'plan', 'build'][j % 4],
      status: statuses[j % statuses.length], procs: [{ wt: j % 9 === 8 ? null : ids[j % worktreesPer] }] }));
    s.machines.push({ id, name: 'Machine ' + i, color: '#00e5ff', agents, unrecorded: [] });
    s.hosts[id] = { sample: { procs: agents.map(a => ({ label: a.name, wt: a.procs[0].wt })) }, worktrees: { repos: [{ repo: 'lab',
      worktrees: ids.map((wid, j) => ({ id: wid, name: 'folder-' + j, kind: j ? j % 3 ? 'linked' : 'clone' : 'main',
        branch: j % 4 === 3 ? null : 'p4/a-rather-long-branch-name-' + j, detached: j % 4 === 3 ? '1234abc' : null,
        missing: j === 5, head_mtime: 100 + j })) }] } };
  }
  return s;
}

export const SIZES = [[382, 562], [669, 951], [786, 669], [1440, 900]];
// The drawn region inside the app at each reference size: gutters, the 44px header, top padding and the tab bar.
export const region = (w, h) => [w - (w < 520 ? 16 : 24), h - (w < 520 ? 132 : 136)];

export function recording() {
  const calls = [], stack = [];
  let path = [], dash = [];
  const g = new Proxy({ font: '11px monospace', globalAlpha: 1, fillStyle: '', strokeStyle: '', textAlign: 'left', lineWidth: 1,
    lineDashOffset: 0, globalCompositeOperation: 'source-over', textBaseline: 'alphabetic',
    measureText: s => ({ width: String(s).length * 6.6 }),
    fillText(s, x, y) { calls.push({ op: 'text', text: s, x, y, font: this.font, align: this.textAlign, baseline: this.textBaseline,
      color: this.fillStyle, alpha: this.globalAlpha }); },
  }, { get(o, k) {
    if (k in o) return o[k];
    return (...args) => {
      if (k === 'save') stack.push({ state: { ...o }, dash });
      if (k === 'restore') { const saved = stack.pop(); dash = saved.dash; Object.assign(o, saved.state); }
      if (k === 'beginPath') path = [];
      if (['moveTo', 'lineTo', 'arc', 'ellipse', 'rect', 'roundRect', 'closePath', 'quadraticCurveTo', 'bezierCurveTo'].includes(k)) path.push({ op: k, args });
      if (k === 'setLineDash') dash = args[0].slice();
      calls.push({ op: k, args, color: k === 'fill' || k === 'fillRect' ? o.fillStyle : o.strokeStyle,
        alpha: o.globalAlpha, path: path.slice(), dash, width: o.lineWidth });
    };
  } });
  return { g, calls };
}

// Text left edge and width, from the fake 6.6 px per character metric.
export function textBox(t) {
  const w = String(t.text).length * 6.6, x = t.x - (t.align === 'center' ? w / 2 : t.align === 'right' ? w : 0);
  return { x, w };
}
export const px = t => parseFloat(/(\d+(?:\.\d+)?)px/.exec(t.font)[1]);
export const overlaps = (a, b, eps = 0.01) => a.x + a.w > b.x + eps && b.x + b.w > a.x + eps && a.y + a.h > b.y + eps && b.y + b.h > a.y + eps;
export function circleHitsBox(c, b) {
  const nx = Math.max(b.x, Math.min(c.x, b.x + b.w)), ny = Math.max(b.y, Math.min(c.y, b.y + b.h));
  return Math.hypot(c.x - nx, c.y - ny) < c.r - 0.01;
}

// PW4b: the real-shaped lab (tests/fixtures/p4/live-crowded.json, from make_crowded.py), run through the page's own
// store reducer exactly as the dev server feeds it: /live.json, then /snapshot, then /history. CROWDED_NOW is a few
// seconds after the newest event, so the failed tool is still fresh.
import { readFileSync as readFixture } from 'node:fs';
import vmFixture from 'node:vm';
import { initial as initialState, reduce as reduceState } from '../../skill/assets/ops/js/store.js';
export const CROWDED = JSON.parse(readFixture(new URL('../fixtures/p4/live-crowded.json', import.meta.url), 'utf8'));
export const CROWDED_NOW = Math.round(CROWDED.events.at(-1).ts_ingest * 1000) + 3000;
const statusDeps = (() => {
  const template = readFixture(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
  const begin = '// @pure:status begin', end = '// @pure:status end';
  const block = template.slice(template.indexOf(begin) + begin.length, template.indexOf(end));
  return vmFixture.runInContext(block + '\n;({ liveStatus, liveBasis, badgeParts })', vmFixture.createContext({ LIVE: true }));
})();
export function crowdedState(now = CROWDED_NOW) {
  let s = reduceState(initialState(), { type: 'live', body: structuredClone(CROWDED.live), now: now - 2000 }, statusDeps);
  s = reduceState(s, { type: 'collector', on: true }, statusDeps);
  s = reduceState(s, { type: 'snapshot', body: structuredClone(CROWDED.snapshot), now }, statusDeps);
  return reduceState(s, { type: 'history', body: { events: structuredClone(CROWDED.events) }, now }, statusDeps);
}
