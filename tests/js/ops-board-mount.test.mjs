import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom, fire } from './board-dom.mjs';
import { mount as pipeline } from '../../skill/assets/ops/js/pipeline.js';
import { inspectorHTML, sameRef } from '../../skill/assets/ops/js/inspector.js';
import { planFor, viewLinkHTML, pipelineViewOf } from '../../skill/assets/ops/js/views.js';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import vm from 'node:vm';
const board = await import('../../skill/assets/ops/js/board.js');
// Invented snapshot-shaped state; every displayed string is metadata.
function state() {
  return { machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff', agents: [
    { name: 'lane-1', kind: 'codex', status: 'busy', procs: [{ wt: 'aaaaaaaaaaaa' }] },
    { name: 'reviewer', kind: 'verify', status: 'wait', procs: [] },
  ], unrecorded: [] }], hosts: { alpha: { worktrees: { repos: [{ repo: 'lab', worktrees: [
    { id: 'aaaaaaaaaaaa', name: 'lane-1', kind: 'linked', branch: 'p4/demo', detached: null, missing: false, head_mtime: 900 },
    { id: 'bbbbbbbbbbbb', name: 'scratch', kind: 'clone', branch: null, detached: 'abc1234', missing: true, head_mtime: null },
  ] }] } } }, pulses: [], breaks: [], log: [] };
}
function setup(w = 669, h = 831) {
  const x = dom(), selected = [];
  x.doc.defaultView.scrollY = 0;
  let now = 1000000;
  x.doc.defaultView.performance = { now: () => now };
  x.el.clientWidth = w; x.el.clientHeight = h;
  const ctx = { view: 'pipeline', now: () => now, openInspector: r => selected.push(r), invalidate() {}, reducedMotion: () => false };
  const handle = pipeline(x.el, ctx);
  handle.resize(w, h); handle.render(state());
  return { ...x, selected, handle, tick: ms => { now += ms; } };
}
test('PW3 focused pipeline mounts only Board; ops retains the role cards and Activity bus', () => {
  const x = setup();
  try {
    assert.ok(x.el.querySelector('.pw-board'), 'Board is the focused mount');
    assert.equal(x.el.querySelector('.pl-bus'), null); assert.equal(x.el.querySelector('.pl-roles'), null);
    assert.equal(x.el.querySelectorAll('canvas').length, 1);
    const s = dom(), h = pipeline(s.el, { view: 'ops' });
    assert.ok(s.el.querySelector('.pl-bus')); assert.equal(s.el.querySelector('.pw-board'), null); h.destroy();
  } finally { x.handle.destroy(); }
});
test('PW3 Board is named, announces counts, mirrors every entry and restores keyboard focus after updates', () => {
  const x = setup();
  try {
    const region = x.el.querySelector('.pw-board'); assert.ok(region);
    assert.match(region.getAttribute('aria-label'), /Pipeline Board/);
    assert.equal(x.el.querySelector('[data-board-summary]').getAttribute('aria-live'), 'polite');
    assert.match(x.el.querySelector('[data-board-summary]').textContent, /2 agents.*1 busy.*1 waiting.*2 worktrees/);
    const buttons = x.el.querySelectorAll('[data-board-key]'); assert.equal(buttons.length, 5);
    for (const b of buttons) { fire(b, 'keydown', { key: 'Enter' }); assert.ok(x.selected.at(-1)?.kbd); }
    const target = buttons[1], key = target.dataset.boardKey; target.focus();
    const s = state(); s.machines[0].agents[0].status = 'idle'; x.handle.render(s);
    const replacement = x.el.querySelectorAll('[data-board-key]').find(b => b.dataset.boardKey === key);
    assert.equal(x.doc.activeElement, replacement); assert.equal(replacement.focusOptions.preventScroll, true);
  } finally { x.handle.destroy(); }
});
test('PW3 canvas pod, attention tile and bay all use the shared tap guard and the same inspector refs', () => {
  const x = setup();
  try {
    const cv = x.el.querySelector('canvas'); assert.ok(cv);
    const g = board.layoutBoard(board.buildBoard(state(), 1000000), 669, 831);
    for (const kind of ['pod', 'tile', 'bay']) {
      const item = g.items.find(x => x.kind === kind), xy = { clientX: item.x + item.w / 2, clientY: item.y + item.h / 2, detail: 1, pointerId: 1, button: 0, isPrimary: true };
      const tap = () => { fire(cv, 'pointerdown', xy); fire(cv, 'pointerup', xy); fire(cv, 'click', xy); };
      x.tick(400); const before = x.selected.length;
      fire(cv, 'pointerdown', xy); fire(cv, 'pointermove', { ...xy, clientY: xy.clientY + 20 }); fire(x.doc, 'scroll'); fire(cv, 'pointerup', xy); fire(cv, 'click', xy);
      assert.equal(x.selected.length, before, kind + ' ignores scrolling');
      tap(); assert.equal(x.selected.length, before, kind + ' ignores momentum stop');
      x.tick(300); tap(); assert.equal(x.selected.length, before + 1, kind + ' opens on real tap');
      assert.deepEqual(x.selected.at(-1), item.entry.ref);
    }
    // The press and release must be on the very same drawn item.
    const [a, b] = g.items.filter(x => x.kind === 'bay'); x.tick(400); const n = x.selected.length;
    fire(cv, 'pointerdown', { pointerId: 1, clientX: a.x + 2, clientY: a.y + 2 });
    fire(cv, 'pointerup', { pointerId: 1, clientX: b.x + 2, clientY: b.y + 2 });
    fire(cv, 'click', { detail: 1, clientX: a.x + 2, clientY: a.y + 2 }); assert.equal(x.selected.length, n);
  } finally { x.handle.destroy(); }
  assert.equal(x.doc.captureHandlers.pointerdown.size, 0);
});
test('PW3 worktree inspector shows repo, folder, branch/detached, missing, linked agents and age safely', () => {
  const s = state(), ref = { type: 'worktree', machine: 'alpha', id: 'aaaaaaaaaaaa' };
  let html = inspectorHTML(s, ref, { now: () => 1000000 });
  assert.ok(html); for (const text of ['lab', 'lane-1', 'p4/demo', 'Missing', 'no', 'Linked agents', 'Age', '1m']) assert.ok(html.includes(text), text);
  html = inspectorHTML(s, { ...ref, id: 'bbbbbbbbbbbb' });
  for (const text of ['abc1234', 'yes', 'none', 'age unknown']) assert.ok(html.includes(text), text);
  s.hosts.alpha.worktrees.repos[0].repo = '<img src=x>';
  html = inspectorHTML(s, ref); assert.match(html, /&lt;img src=x&gt;/); assert.doesNotMatch(html, /<img/);
  assert.equal(inspectorHTML(s, { ...ref, id: 'cccccccccccc' }), null);
  assert.equal(sameRef(ref, { ...ref, id: 'bbbbbbbbbbbb' }), false);
  assert.equal(sameRef(ref, { ...ref }), true);
});
test('PW3c worktree card keeps every labelled value distinct from its heading and other rows', () => {
  const s = state(), ref = { type: 'worktree', machine: 'alpha', id: 'aaaaaaaaaaaa' };
  s.machines[0].agents[0].name = 'builder-7';
  s.hosts.alpha.worktrees.repos[0].worktrees[0].name = 'feature-folder';
  const rows = id => {
    const { el } = dom();
    el.innerHTML = inspectorHTML(s, { ...ref, id }, { now: () => 1000000 });
    return el.querySelectorAll('.row').map(row => [row.querySelector('span').textContent, row.querySelector('b').textContent]);
  };
  assert.deepEqual(rows('aaaaaaaaaaaa'), [
    ['Repo', 'lab'], ['Folder', 'feature-folder'], ['Branch', 'p4/demo'], ['Kind', 'linked'],
    ['Missing', 'no'], ['Linked agents', 'builder-7'], ['Age', '1m'],
  ]);
  assert.deepEqual(rows('bbbbbbbbbbbb'), [
    ['Repo', 'lab'], ['Folder', 'scratch'], ['Detached', '@abc1234'], ['Kind', 'clone'],
    ['Missing', 'yes'], ['Linked agents', 'none'], ['Age', 'age unknown'],
  ]);
});
test('PW3 header links preserve the key, mark Board by default (PG5 keeps Board and Circuit), and pipeline stays in the viewport plan', () => {
  const html = viewLinkHTML('pipeline', path => path + '?k=demo');
  assert.match(html, /href="\/view\/pipeline\?k=demo#board"[^>]*aria-current="page"[^>]*>Board</);
  assert.match(html, /Run Log/); assert.doesNotMatch(html, />Systems</); assert.match(html, />Circuit</);
  assert.equal((html.match(/aria-current/g) || []).length, 1);
  assert.equal(planFor('pipeline').scroll, false);
  const index = readFileSync(new URL('../../skill/assets/ops/index.html', import.meta.url), 'utf8');
  assert.match(index, /data-modules="[^"]*\bboard\b/);
});
test('PW3 approval hooks join by observed pid and tool failures open the same recorded agent card', () => {
  let s = { ...initial(), ...state() };
  s.hosts.alpha.sample = { procs: [{ label: 'lane-1', tool: 'codex', pids: [42], wt: 'aaaaaaaaaaaa' }] };
  s.hostMap = { wire: 'alpha' };
  const event = (id, kind, data) => { s = reduce(s, { type: 'event', id, now: 1000000, env: {
    kind, host_id: 'wire', ts: 999, ts_ingest: 999, provenance: 'observed', data: { harness: 'codex', session_id: 'synthetic', hook_pid: 42, ...data },
  } }); };
  event(1, 'approval.wait', { tool_name: 'Edit' });
  let model = board.buildBoard(s, 1000000);
  const waiting = model.tiles.find(t => t.name === 'lane-1');
  assert.equal(waiting.waitS, 1); assert.equal(waiting.ref.type, 'agent'); assert.equal(model.rows[0].pods[0].wt, 'aaaaaaaaaaaa');
  event(2, 'tool.end', { tool_name: 'Edit', tool_use_id: 'tool-1', ok: false });
  model = board.buildBoard(s, 1000000);
  assert.equal(model.tiles.some(t => t.kind === 'wait' && t.name === 'lane-1'), false);
  assert.equal(model.tiles.find(t => t.kind === 'failure').ref.name, 'lane-1');
});
test('PW3 default and unsupported hashes resolve to Board (PG5 keeps only #board and #circuit) without changing other pages', () => {
  const source = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
  const begin = source.indexOf('function boardHash()'), end = source.indexOf('\nboardHash();', begin);
  for (const view of ['pipeline', 'ops']) for (const hash of ['', '#board', '#systems', '#circuit', '#other']) {
    let next = null;
    vm.runInNewContext(source.slice(begin, end) + '\nboardHash();', {
      plan: { view }, location: { hash, pathname: '/view/' + view }, search: '?k=demo', pipelineViewOf, pipelineViewChange: null,
      history: { replaceState(state, title, url) { next = url; } },
    });
    assert.equal(next, view === 'pipeline' && ['', '#systems', '#other'].includes(hash) ? '/view/pipeline?k=demo#board' : null);
  }
});
test('PW3 a reduced-motion clock tick expires failures and updates wait ages without new feed data', () => {
  const source = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
  const start = source.indexOf('const loop = createLoop({'), end = source.indexOf('// ---------- sizes', start);
  let renders = 0;
  vm.runInNewContext(source.slice(start, end), {
    plan: planFor('pipeline'), pulsing: () => false, dirty: new Set(), chrome: [], hdr: null, insp: null, inspectedEvent: null,
    state: {}, userRender: false, regions: [{ render() { renders++; } }], fitGraph: () => false, keepPlace: f => f(),
    createLoop(o) { o.frame(); return { request() {} }; },
  });
  assert.equal(renders, 1);
});
test('PW3 focused parent region also loses its obsolete Activity and roles name', () => {
  const x = setup();
  try { assert.match(x.el.getAttribute('aria-label'), /Pipeline Board/); } finally { x.handle.destroy(); }
});
