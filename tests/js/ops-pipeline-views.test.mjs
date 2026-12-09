// PW4: the Pipeline view switch (Board, Circuit), its URL hash and the focused mount.
// Invented machines and names only; no network, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { dom } from './board-dom.mjs';
import * as views from '../../skill/assets/ops/js/views.js';
import { mount as pipeline } from '../../skill/assets/ops/js/pipeline.js';

const main = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
const keyed = path => path.replace(/(#|$)/, '?k=demo$1');

function state() {
  return { machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff', agents: [
    { name: 'lane-1', kind: 'codex', status: 'busy', procs: [{ wt: 'aaaaaaaaaaaa' }] },
    { name: 'reviewer', kind: 'verify', status: 'wait', procs: [] },
  ], unrecorded: [] }], hosts: { alpha: { sample: { procs: [{ label: 'lane-1', wt: 'aaaaaaaaaaaa' }] }, worktrees: { repos: [{ repo: 'lab', worktrees: [
    { id: 'aaaaaaaaaaaa', name: 'lane-1', kind: 'linked', branch: 'p4/demo', detached: null, missing: false, head_mtime: 900 },
    { id: 'bbbbbbbbbbbb', name: 'scratch', kind: 'clone', branch: null, detached: 'abc1234', missing: true, head_mtime: null },
  ] }] } } }, pulses: [], breaks: [], log: [] };
}

test('PW4 the hash names the Pipeline view; anything else is Board', () => {
  assert.deepEqual(views.PIPELINE_VIEWS, ['board', 'circuit']);
  for (const [hash, view] of [['#board', 'board'], ['#systems', 'board'], ['#circuit', 'circuit'], ['', 'board'],
    ['#', 'board'], ['#Systems', 'board'], ['#systems2', 'board'], ['#state=max', 'board'], [undefined, 'board'],
    ['#__proto__', 'board'], ['#constructor', 'board']]) assert.equal(views.pipelineViewOf(hash), view, String(hash));
});

test('PW4 header switch shows Board and Circuit beside Run Log, keyed, with the current one marked', () => {
  for (const current of ['board', 'circuit']) {
    const html = views.viewLinkHTML('pipeline', keyed, current);
    const links = [...html.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map(([, attrs, text]) => ({ attrs, text }));
    assert.deepEqual(links.map(l => l.text), ['Board', 'Circuit', 'Run Log']);
    for (const [i, view] of ['board', 'circuit'].entries()) {
      assert.match(links[i].attrs, new RegExp('href="/view/pipeline\\?k=demo#' + view + '"'));
      assert.match(links[i].attrs, new RegExp('data-pipeline-view="' + view + '"'));
      assert.equal(/aria-current="page"/.test(links[i].attrs), view === current, view + ' when ' + current);
    }
    assert.match(links[2].attrs, /href="\/view\/runlog\?k=demo"/);
    assert.doesNotMatch(links[2].attrs, /aria-current/);
  }
  assert.match(views.viewLinkHTML('pipeline', keyed), /data-pipeline-view="board" aria-current="page"/, 'Board is the default');
  assert.match(views.viewLinkHTML('pipeline', keyed, 'nonsense'), /data-pipeline-view="board" aria-current="page"/);
});

test('PW4 marking the switch moves aria-current to the chosen view only', () => {
  const { el } = dom();
  el.innerHTML = views.viewLinkHTML('pipeline', keyed, 'board');
  views.markPipelineView(el, 'circuit');
  const current = el.querySelectorAll('[data-pipeline-view]').filter(a => a.getAttribute('aria-current') === 'page');
  assert.deepEqual(current.map(a => a.dataset.pipelineView), ['circuit']);
  views.markPipelineView(el, 'bogus');
  assert.deepEqual(el.querySelectorAll('[data-pipeline-view]').filter(a => a.getAttribute('aria-current') === 'page')
    .map(a => a.dataset.pipelineView), ['board']);
  assert.equal(el.querySelectorAll('a').find(a => a.textContent === 'Run Log').getAttribute('aria-current'), null);
  views.markPipelineView(null, 'board');
});

test('PW4 load and revisit keep a valid view hash and replace anything else with #board, on pipeline only', () => {
  const begin = main.indexOf('function boardHash()'), end = main.indexOf('\nboardHash();', begin);
  assert.ok(begin > 0 && end > begin);
  for (const view of ['pipeline', 'ops', 'runlog']) for (const hash of ['', '#board', '#systems', '#circuit', '#bogus', '#state=max']) {
    let next = null, told = null;
    vm.runInNewContext(main.slice(begin, end) + '\nboardHash();', {
      plan: { view }, location: { hash, pathname: '/view/' + view }, search: '?k=demo', pipelineViewOf: views.pipelineViewOf,
      history: { replaceState(state, title, url) { next = url; } }, pipelineViewChange: v => { told = v; },
    });
    const valid = ['#board', '#circuit'].includes(hash);
    assert.equal(next, view === 'pipeline' && !valid ? '/view/pipeline?k=demo#board' : null, view + hash);
    assert.equal(told, view === 'pipeline' ? valid ? hash.slice(1) : 'board' : null, view + hash);
  }
});

test('PW4 the page context reports the hash view; the hashchange path redraws and re-marks the switch', () => {
  assert.match(main, /pipelineView: \(\) => pipelineViewOf\(location\.hash\)/);
  const start = main.indexOf('pipelineViewChange = view =>'), stop = main.indexOf(';\n', start);
  assert.ok(start > main.indexOf('const loop = createLoop('), 'the switch is wired after the header and loop exist');
  const marked = [], dirty = new Set(); let requests = 0;
  const hdrEl = { id: 'hdr' };
  const fn = vm.runInNewContext('(' + main.slice(start + 'pipelineViewChange = '.length, stop) + ')', {
    markPipelineView: (el, v) => marked.push([el, v]), hdrEl, dirty, loop: { request() { requests++; } },
  });
  fn('circuit');
  assert.deepEqual(marked, [[hdrEl, 'circuit']]); assert.ok(dirty.has('ui')); assert.equal(requests, 1);
  // A reload on #board or #circuit marks that view in the header as soon as the switch exists.
  assert.match(main.slice(stop), /^;\nif \(plan\.view === 'pipeline'\) markPipelineView\(hdrEl, pipelineViewOf\(location\.hash\)\);/);
  // The hashchange handler on /view/pipeline still only normalises (no dock/legend parsing there).
  assert.match(main, /if \(plan\.view === 'pipeline'\) \{ boardHash\(\); return; \}/);
});

function focused(view = 'board', w = 669, h = 831) {
  const x = dom(), selected = [];
  x.doc.defaultView.scrollY = 0;
  let now = 1000000, current = view;
  x.doc.defaultView.performance = { now: () => now };
  x.el.clientWidth = w; x.el.clientHeight = h;
  const ctx = { view: 'pipeline', now: () => now, openInspector: r => selected.push(r), invalidate() {}, reducedMotion: () => true,
    pipelineView: () => current };
  const handle = pipeline(x.el, ctx);
  handle.resize(w, h); handle.render(state());
  return { ...x, selected, handle, set: v => { current = v; }, tick: ms => { now += ms; } };
}

test('PW4 the focused Pipeline mounts the hash view and swaps views in the same fixed region', () => {
  const x = focused('circuit');
  try {
    const only = () => { assert.equal(x.el.children.length, 1, 'one view at a time'); return x.el.children[0]; };
    assert.match(only().className, /pw-board/); assert.match(only().className, /pw-circuit/);
    assert.equal(x.el.dataset.pipelineView, 'circuit'); assert.match(x.el.getAttribute('aria-label'), /Circuit/);
    const style = { ...x.el.style };
    for (const view of ['board', 'circuit', 'board', 'circuit']) {
      x.set(view); x.handle.render(state());
      const root = only();
      assert.equal(x.el.dataset.pipelineView, view);
      assert.match(x.el.getAttribute('aria-label'), new RegExp(view, 'i'));
      if (view !== 'board') assert.match(root.className, new RegExp('pw-' + view));
      assert.equal(x.el.querySelectorAll('canvas').length, 1);
      const cv = x.el.querySelector('canvas');
      assert.deepEqual([cv.width, cv.height], [669, 831], 'the drawing keeps the region size');
      assert.deepEqual({ ...x.el.style }, style, 'switching never sizes the region or anything outside it');
    }
    for (const old of ['systems', 'nonsense']) {
      x.set(old); x.handle.render(state());
      assert.equal(x.el.dataset.pipelineView, 'board');
    }
  } finally { x.handle.destroy(); }
  assert.equal(x.el.children.length, 0);
  assert.equal(x.doc.captureHandlers.pointerdown.size, 0, 'the swapped-out views released their tap guards');
});

test('PW4 a resize before a swap is kept by the next view', () => {
  const x = focused('board');
  try {
    x.handle.resize(382, 430); x.set('circuit'); x.handle.render(state());
    const cv = x.el.querySelector('canvas'); assert.deepEqual([cv.width, cv.height], [382, 430]);
  } finally { x.handle.destroy(); }
});

test('PW4 without a view source the focused Pipeline is the Board, and /ops keeps its role cards', () => {
  const x = dom(); x.el.clientWidth = 669; x.el.clientHeight = 831;
  const h = pipeline(x.el, { view: 'pipeline', now: () => 1000000, invalidate() {}, reducedMotion: () => true });
  try { h.render(state()); assert.equal(x.el.dataset.pipelineView, 'board'); assert.match(x.el.getAttribute('aria-label'), /Board/); }
  finally { h.destroy(); }
  const s = dom(), o = pipeline(s.el, { view: 'ops', pipelineView: () => 'systems' });
  try { assert.ok(s.el.querySelector('.pl-bus')); assert.equal(s.el.querySelector('.pw-board'), null); } finally { o.destroy(); }
});

test('PG5 index lists Board and Circuit and no Systems module', () => {
  const index = readFileSync(new URL('../../skill/assets/ops/index.html', import.meta.url), 'utf8');
  const modules = /data-modules="([^"]*)"/.exec(index)[1].split(/\s+/);
  for (const name of ['board', 'circuit']) assert.ok(modules.includes(name), name);
  assert.ok(!modules.includes('systems'));
  const js = new URL('../../skill/assets/ops/js/', import.meta.url);
  assert.equal(existsSync(new URL('systems.js', js)), false);
  for (const name of readdirSync(js).filter(n => n.endsWith('.js'))) {
    assert.doesNotMatch(readFileSync(new URL(name, js), 'utf8'), /from\s+['"][^'"]*systems\.js['"]/);
  }
});

test('PG5 three header links fit the outer screen: tighter spacing, text still at least 11px and 36px tall', () => {
  const css = readFileSync(new URL('../../skill/assets/ops/pipeline.css', import.meta.url), 'utf8');
  const narrow = /@media \(max-width:519\.98px\)\{([^@]*?\.pw-views[^@]*?)\}\s*(?:\n|$)/.exec(css);
  assert.ok(narrow, 'a narrow rule for the view switch');
  assert.match(narrow[1], /\.pw-views\{[^}]*gap:4px/);
  const link = /\.pw-views \.view-peer\{([^}]*)\}/.exec(narrow[1]);
  assert.ok(link); assert.match(link[1], /padding:0 5px/);
  const size = /font-size:(\d+)px/.exec(link[1]); assert.ok(size && Number(size[1]) >= 11);
  assert.doesNotMatch(link[1], /min-height/, 'keeps the 36px touch height');
});
