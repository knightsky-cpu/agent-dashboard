import test from 'node:test';
import assert from 'node:assert/strict';
import { widthTier, tierInfo, autoMode, dockHeight, viewLayout, AREAS, ROLES } from '../../skill/assets/ops/js/tiers.js';

test('widthTier: every §7 boundary', () => {
  const cases = [[0, 'fold'], [382, 'fold'], [519, 'fold'], [520, 'narrow'], [669, 'narrow'], [899, 'narrow'],
    [900, 'mid'], [951, 'mid'], [1179, 'mid'], [1180, 'wide'], [1440, 'wide'], [1799, 'wide'], [1800, 'wall'], [2300, 'wall']];
  for (const [w, tier] of cases) assert.equal(widthTier(w, 800, false), tier, `w=${w}`);
});

test('tierInfo: touch targets, short chrome and root font', () => {
  assert.deepEqual(tierInfo(382, 562, false), { tier: 'fold', sub: true, touch: true, short: true, rootPx: 16 });
  assert.deepEqual(tierInfo(669, 786, false), { tier: 'narrow', sub: true, touch: true, short: false, rootPx: 16 });
  assert.equal(tierInfo(951, 700, false).short, true);
  assert.equal(tierInfo(951, 701, false).short, false);
  assert.deepEqual(tierInfo(1440, 600, false), { tier: 'wide', sub: false, touch: false, short: false, rootPx: 16 });
  assert.equal(tierInfo(1440, 900, true).touch, true, 'coarse pointer gets touch targets at any width');
  assert.equal(tierInfo(2299, 1200, false).rootPx, 16);
  assert.equal(tierInfo(2300, 1200, false).rootPx, 20);
  assert.equal(tierInfo(1179, 900, false).sub, true);
  assert.equal(tierInfo(1180, 900, false).sub, false);
});

test('autoMode: below 1180 follows the aspect until the user chose', () => {
  assert.equal(autoMode(382, 562, {}), 'ring');
  assert.equal(autoMode(669, 786, {}), 'ring');
  assert.equal(autoMode(951, 669, {}), 'tree');
  assert.equal(autoMode(700, 700, {}), 'ring', 'square counts as portrait');
  assert.equal(autoMode(1179, 1300, {}), 'ring');
  assert.equal(autoMode(382, 562, { mode: 'tree' }), 'ring', 'a saved but unchosen mode is ignored below a desktop');
  assert.equal(autoMode(382, 562, { mode: 'tree', chosen: true }), 'tree');
  assert.equal(autoMode(951, 669, { mode: 'ring', chosen: true }), 'ring');
});

test('autoMode: desktop keeps a chosen mode, else Tree', () => {
  assert.equal(autoMode(1180, 1400, {}), 'tree', 'portrait desktop still defaults to Tree');
  assert.equal(autoMode(1440, 900, { mode: 'ring' }), 'tree', 'regression: an unchosen (auto) saved mode is not a choice');
  assert.equal(autoMode(1440, 900, { mode: 'ring', chosen: true }), 'ring');
  assert.equal(autoMode(1440, 900, { mode: 'bogus', chosen: true }), 'tree');
  assert.equal(autoMode(1440, 900), 'tree');
  assert.equal(autoMode(382, 562, null), 'ring');
});

const dock = (o) => ({ mode: 'tree', state: 'expanded', h: { tree: 0, ring: 0 }, ...o });

test('dockHeight: desktop defaults clamp vh by mode', () => {
  assert.deepEqual(dockHeight(dock({ w: 1440 }), 900, 16), { height: 306, low: 180, cap: 804 });
  assert.equal(dockHeight(dock({ w: 1440, mode: 'ring' }), 900, 16).height, 504);
  assert.equal(dockHeight(dock({ w: 1440 }), 600, 16).height, 240);
  assert.equal(dockHeight(dock({ w: 1440 }), 1400, 16).height, 420);
  assert.equal(dockHeight(dock({ w: 1440, mode: 'ring' }), 600, 16).height, 380);
  assert.equal(dockHeight(dock({ w: 1440, chrome: 20 }), 900, 16).height, 326, 'extra header chrome adds on top');
  assert.deepEqual(dockHeight(dock({ w: 2400 }), 1200, 20), { height: 408, low: 225, cap: 1080 }, 'scales with the root font');
});

test('dockHeight: below a desktop the defaults keep the pipeline in view', () => {
  assert.deepEqual(dockHeight(dock({ w: 951 }), 669, 16), { height: 227, low: 180, cap: 559 });
  assert.equal(dockHeight(dock({ w: 669, mode: 'ring' }), 786, 16).height, 346);
  assert.deepEqual(dockHeight(dock({ w: 382, mode: 'ring' }), 562, 16), { height: 384, low: 300, cap: 518 },
    'folded ring is a square as wide as the screen');
  assert.equal(dockHeight(dock({ w: 382, mode: 'ring', bodyW: 360, headerH: 60 }), 562, 16).height, 422);
  assert.equal(dockHeight(dock({ w: 382, mode: 'ring', bodyW: 500, headerH: 60 }), 562, 16).height, 450, 'at most 80% of vh');
});

test('dockHeight: user heights per mode are clamped to [low, cap]', () => {
  assert.equal(dockHeight(dock({ w: 1440, h: { tree: 500, ring: 0 } }), 900, 16).height, 500);
  assert.equal(dockHeight(dock({ w: 1440, h: { tree: 5000, ring: 0 } }), 900, 16).height, 804);
  assert.equal(dockHeight(dock({ w: 1440, h: { tree: 50, ring: 0 } }), 900, 16).height, 180);
  assert.equal(dockHeight(dock({ w: 1440, mode: 'ring', h: { tree: 500, ring: 0 } }), 900, 16).height, 504, 'each mode keeps its own');
});

test('dockHeight: collapsed is the strip, max is the viewport', () => {
  assert.equal(dockHeight(dock({ w: 1440, state: 'collapsed' }), 900, 16).height, 44);
  assert.equal(dockHeight(dock({ w: 1440, state: 'collapsed', stripH: 52 }), 900, 16).height, 52);
  assert.equal(dockHeight(dock({ w: 382, state: 'max' }), 562, 16).height, 562);
  for (const v of [dockHeight({}, 900, 16), dockHeight(dock({ w: 1440, h: null, mode: 'x' }), 900, NaN)])
    for (const n of Object.values(v)) assert.ok(Number.isFinite(n), 'no NaN on bad input');
});

const SIZES = [[382, 562], [669, 786], [669, 951], [951, 669], [1440, 900], [1920, 1080], [2560, 1440]];
const finite = (o) => JSON.stringify(o, (k, v) => {
  if (typeof v === 'number') assert.ok(Number.isFinite(v), `${k} is not finite`);
  return v;
});

test('viewLayout: every area frames a body inside the viewport (frame arithmetic only; real fit is the headless check)', () => {
  assert.deepEqual(AREAS, ['machines', 'pipeline', 'graph', 'terminal', 'accounts']);
  for (const [w, h] of SIZES) for (const area of AREAS) {
    const L = viewLayout(area, w, h);
    finite(L);
    assert.equal(L.area, area);
    assert.equal(L.tier, widthTier(w));
    assert.equal(L.pageScroll, false);
    assert.ok(L.bodyW > 0 && L.bodyH > 0, `${area} ${w}x${h}`);
    assert.ok(2 * L.pad + L.bodyW <= w, `${area} ${w}x${h} width`);
    assert.ok(2 * L.pad + L.headH + L.gap + L.bodyH <= h, `${area} ${w}x${h} height`);
  }
});

test('viewLayout: unknown area is null', () => {
  assert.equal(viewLayout('ops', 1440, 900), null);
  assert.equal(viewLayout('__proto__', 1440, 900), null);
});

test('viewLayout machines: columns by width, rows share the body height', () => {
  const cols = (w, h, o) => viewLayout('machines', w, h, o).cols;
  assert.equal(cols(382, 562), 1);
  assert.equal(cols(669, 786), 2);
  assert.equal(cols(951, 669), 3);
  assert.equal(cols(1440, 900), 5);
  assert.equal(cols(1440, 900, { count: 2 }), 2, 'never more columns than machines');
  assert.equal(cols(1440, 900, { count: 0 }), 1);
  for (const [w, h] of SIZES) {
    const L = viewLayout('machines', w, h);
    assert.equal(L.rows, Math.ceil(5 / L.cols));
    assert.ok(L.rows * L.rowH + (L.rows - 1) * L.gap <= L.bodyH || L.scroll === 'internal', `${w}x${h}`);
    assert.ok(L.cols * L.colW + (L.cols - 1) * L.gap <= L.bodyW, `${w}x${h}`);
  }
});

test('viewLayout machines: too many rows scroll inside the grid, not the page', () => {
  const L = viewLayout('machines', 382, 562, { count: 12 });
  assert.equal(L.scroll, 'internal');
  assert.equal(L.rowH, L.minRowH);
  assert.equal(L.pageScroll, false);
  assert.equal(viewLayout('machines', 1440, 900).scroll, 'none');
  assert.equal(viewLayout('machines', 1440, 900).detail, 'full');
  assert.equal(viewLayout('machines', 382, 562).detail, 'compact');
});

test('viewLayout pipeline: roles are labelled as roles', () => {
  assert.deepEqual(ROLES.map((r) => r.label), ['Plan', 'Build', 'Review', 'Merge', 'Human approval']);
  assert.deepEqual(viewLayout('pipeline', 1440, 900).roles.map((r) => r.id), ROLES.map((r) => r.id));
});

test('viewLayout pipeline: fold stacks the role sections without tabs and scrolls inside', () => {
  const L = viewLayout('pipeline', 382, 562);
  assert.equal(L.arrangement, 'stack');
  assert.equal(L.tabs, false);
  assert.equal(L.sections.scroll, 'internal');
  assert.equal(L.activity.w, L.bodyW);
  assert.ok(L.activity.h >= 96);
  assert.ok(L.activity.h + L.gap + L.sections.h <= L.bodyH);
  for (const r of L.roles) assert.equal(r.w, L.bodyW);
});

test('viewLayout pipeline: narrow puts activity above a 3x2 role grid', () => {
  for (const h of [786, 951]) {
    const L = viewLayout('pipeline', 669, h);
    assert.equal(L.arrangement, 'band');
    assert.equal(L.activity.w, L.bodyW);
    const r = L.roles[0];
    assert.ok(L.roles.every((x) => x.w === r.w && x.h === r.h));
    assert.ok(3 * r.w + 2 * L.gap <= L.bodyW);
    assert.ok(L.activity.h + L.gap + 2 * r.h + L.gap <= L.bodyH);
    assert.ok(r.h >= 120, 'role cells stay usable');
  }
});

test('viewLayout pipeline: mid and up show activity plus five columns, Build widest', () => {
  for (const [w, h] of [[900, 669], [904, 669], [951, 669], [1180, 800], [1440, 900], [1920, 1080], [2560, 1440]]) {
    const L = viewLayout('pipeline', w, h);
    assert.equal(L.arrangement, 'columns');
    assert.equal(L.activity.h, L.bodyH);
    const sum = L.activity.w + L.roles.reduce((a, r) => a + r.w, 0) + L.roles.length * L.gap;
    assert.ok(sum <= L.bodyW, `${w}: ${sum} > ${L.bodyW}`);
    assert.ok(L.roles.every((r) => r.h === L.bodyH && r.w >= 96), `${w}: ${L.roles.map((r) => r.w)}`);
    assert.equal(Math.max(...L.roles.map((r) => r.w)), L.roles[1].w);
  }
});

test('viewLayout graph: default mode follows autoMode, a chosen mode wins', () => {
  assert.equal(viewLayout('graph', 382, 562).mode, 'ring');
  assert.equal(viewLayout('graph', 669, 786).mode, 'ring');
  assert.equal(viewLayout('graph', 951, 669).mode, 'tree');
  assert.equal(viewLayout('graph', 1440, 900).mode, 'tree');
  assert.equal(viewLayout('graph', 382, 562, { saved: { mode: 'tree', chosen: true } }).mode, 'tree');
});

test('viewLayout graph: the ring square and its side column fit the body', () => {
  for (const [w, h] of SIZES) {
    const { ring, bodyW, bodyH, gap } = viewLayout('graph', w, h);
    const full = Math.min(bodyW, bodyH);
    assert.ok(ring.size <= full && ring.size >= Math.floor(full * 0.9), `${w}x${h} ring gives up at most 10%`);
    if (ring.side === 'right') assert.ok(ring.size + gap + ring.sideW <= bodyW && ring.sideH === bodyH);
    if (ring.side === 'below') assert.ok(ring.size + gap + ring.sideH <= bodyH && ring.sideW === bodyW);
  }
  assert.equal(viewLayout('graph', 382, 562).ring.side, 'below');
  assert.equal(viewLayout('graph', 669, 786).ring.side, 'below');
  assert.equal(viewLayout('graph', 1440, 900).ring.side, 'right');
});

test('viewLayout graph: the tree fills the body and scrolls sideways below a desktop', () => {
  const s = viewLayout('graph', 951, 669), d = viewLayout('graph', 1440, 900);
  assert.deepEqual([s.tree.w, s.tree.h], [s.bodyW, s.bodyH]);
  assert.equal(s.tree.scroll, 'x');
  assert.ok(s.tree.minW > s.bodyW);
  assert.equal(d.tree.scroll, 'none');
});

test('viewLayout terminal and accounts: the body scrolls internally', () => {
  for (const a of ['terminal', 'accounts']) assert.equal(viewLayout(a, 382, 562).scroll, 'internal');
});

test('regression: a short fold viewport never gives the pipeline a negative height', () => {
  for (const h of [150, 120, 60, 0]) {
    const L = viewLayout('pipeline', 382, h);
    assert.ok(L.activity.h >= 0 && L.sections.h >= 0, `382x${h}: ${L.activity.h}, ${L.sections.h}`);
    assert.ok(L.activity.h + L.sections.h <= Math.max(L.bodyH, 0), `382x${h} overflows the body`);
  }
});

test('regression: NaN viewport input gives finite layouts', () => {
  assert.equal(widthTier(NaN), 'fold');
  for (const area of AREAS) finite(viewLayout(area, NaN, NaN));
  for (const n of Object.values(dockHeight({ mode: 'tree', state: 'expanded', w: 1440 }, NaN, 16))) assert.ok(Number.isFinite(n));
});
