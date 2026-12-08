// PW4 Systems: machines are stars, worktrees planets on orbits, agents moons. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom, fire } from './board-dom.mjs';
import { NOW, WT, viewState, withTool, crowdState, SIZES, region, recording, textBox, px, overlaps, circleHitsBox,
  crowdedState, CROWDED_NOW } from './pipeline-views-fixture.mjs';
import { buildBoard } from '../../skill/assets/ops/js/board.js';
const sys = await import('../../skill/assets/ops/js/systems.js').catch(e => { if (e.code === 'ERR_MODULE_NOT_FOUND') return {}; throw e; });

const fn = name => { assert.equal(typeof sys[name], 'function', name + ' exists'); return sys[name]; };
const model = (s = viewState(), now = NOW) => fn('buildSystems')(s, now);
const layout = (m, w, h, prev) => fn('layoutSystems')(m, w, h, prev);
const draw = (m, g, now = NOW, reduced = true) => { const r = recording(); fn('drawSystems')(r.g, m, g, now, reduced); return r.calls; };
const cellOf = (G, id) => G.cells.find(c => c.machine.id === id);

test('PW4 Board pods carry the latest observed pulse and failed-tool times for the other views', () => {
  const s = withTool(viewState(), { ok: false });
  const pod = buildBoard(s, NOW).rows[0].all.find(p => p.name === 'builder-1');
  assert.equal(pod.flareAt, NOW - 100);
  assert.equal(pod.failAt, NOW - 100);
  const ok = buildBoard(withTool(viewState(), { ok: true }), NOW).rows[0].all.find(p => p.name === 'builder-1');
  assert.equal(ok.flareAt, NOW - 100); assert.equal(ok.failAt, null);
  const quiet = buildBoard(viewState(), NOW).rows[0].all;
  assert.ok(quiet.every(p => p.flareAt === null && p.failAt === null));
  const inferred = withTool(viewState(), { ok: false }); inferred.log[0].provenance = 'inferred';
  assert.equal(buildBoard(inferred, NOW).rows[0].all.find(p => p.name === 'builder-1').failAt, null, 'only observed events count');
});

test('PW4 Systems groups agents by machine and wt link, and counts busy, waiting, idle and off', () => {
  const m = model(), [alpha, bravo, charlie] = m.machines;
  assert.deepEqual(m.machines.map(x => x.id), ['alpha', 'bravo', 'charlie']);
  assert.deepEqual(alpha.counts, { busy: 1, wait: 1, idle: 3, off: 1 });
  assert.deepEqual(alpha.worktrees.map(w => w.id), [WT.main, WT.parked, WT.lane, WT.review, WT.tmp], 'main, lanes, review clones, then temporary');
  assert.deepEqual(alpha.worktrees.map(w => w.rank), [0, 1, 1, 2, 3]);
  const lane = alpha.worktrees.find(w => w.id === WT.lane), review = alpha.worktrees.find(w => w.id === WT.review);
  assert.deepEqual(lane.linked.map(a => [a.name, a.mood]), [['builder-1', 'busy'], ['builder-2', 'idle']]);
  assert.deepEqual(review.linked.map(a => [a.name, a.mood]), [['reviewer-1', 'wait']]);
  assert.deepEqual(alpha.loose.map(a => a.name), ['planner-1', 'person'], 'unlinked agents orbit the star; off agents are only counted');
  assert.deepEqual(alpha.worktrees.map(w => [w.orphan, w.missing]), [[false, false], [true, true], [false, false], [false, false], [true, false]]);
  assert.equal(lane.label, 'p4/demo'); assert.equal(review.label, '@abc1234');
  assert.equal(bravo.stale, true); assert.equal(bravo.hasInventory, false); assert.deepEqual(bravo.loose.map(a => a.name), ['lane-9']);
  assert.equal(charlie.linksReported, false);
  assert.ok(charlie.worktrees.every(w => !w.orphan), 'links not reported is never an orphan');
  assert.deepEqual(charlie.loose.map(a => a.name), ['lane-3']);
  assert.deepEqual(m.counts, { machines: 3, agents: 8, busy: 2, wait: 1, idle: 4, off: 1, worktrees: 6, orphans: 2 });
  assert.match(m.summary, /3 machines.*8 agents.*2 busy.*1 waiting.*4 idle.*1 off.*6 worktrees.*2 orphan/);
});

test('PW4 Systems mirror lists every agent and worktree in drawing order with the shared card refs, escaped', () => {
  const s = viewState(); s.machines[0].agents[0].name = '<img src=x>'; s.hosts.alpha.sample.procs[0].label = '<img src=x>';
  s.machines[0].agents[0].title = 'SECRET TASK';
  s.hosts.alpha.worktrees.repos[0].worktrees[3].branch = '<script>x</script>';
  const m = model(s), html = fn('mirrorHTML')(m);
  assert.deepEqual(m.entries.map(e => e.kind === 'bay' ? 'w:' + e.name : 'a:' + e.name), [
    'a:planner-1', 'a:person', 'w:lab', 'w:parked-folder', 'w:lane-1', 'a:<img src=x>', 'a:builder-2', 'w:review-1', 'a:reviewer-1', 'w:scratch-7', 'a:off-1',
    'a:lane-9', 'a:lane-3', 'w:lane-3']);
  assert.equal(new Set(m.entries.map(e => e.key)).size, m.entries.length);
  assert.equal((html.match(/data-board-key=/g) || []).length, m.entries.length);
  assert.match(html, /&lt;img src=x&gt;/); assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img|<script|SECRET TASK|style=/);
  const planet = m.entries.find(e => e.kind === 'bay' && e.id === WT.lane), moon = m.entries.find(e => e.name === 'builder-2');
  assert.deepEqual(planet.ref, { type: 'worktree', machine: 'alpha', id: WT.lane });
  assert.deepEqual(moon.ref, { type: 'agent', machine: 'alpha', name: 'builder-2' });
});

function checkSystems(G, w, h) {
  assert.equal(G.width, w); assert.equal(G.height, h);
  for (const [i, c] of G.cells.entries()) {
    assert.ok(c.x >= 0 && c.y >= 0 && c.x + c.w <= w + .01 && c.y + c.h <= h + .01, 'cell inside region');
    for (const d of G.cells.slice(i + 1)) assert.ok(!overlaps(c, d), 'systems do not overlap');
    const inCell = b => b.x >= c.x - .01 && b.y >= c.y - .01 && b.x + b.w <= c.x + c.w + .01 && b.y + b.h <= c.y + c.h + .01;
    const core = { x: c.star.x, y: c.star.y, r: c.core };
    const boxes = [c.name, c.note, c.idleMore, c.ringMore].filter(Boolean);
    for (const [j, b] of boxes.entries()) {
      assert.ok(inCell(b), 'star name, note and +N labels inside the cell'); assert.ok(!circleHitsBox(core, b), 'clear of the star and its rings');
      for (const d of boxes.slice(j + 1)) assert.ok(!overlaps(b, d), 'fixed labels do not overlap');
    }
    for (const [j, p] of c.planets.entries()) {
      assert.ok(inCell({ x: p.x - p.ext, y: p.y - p.ext, w: 2 * p.ext, h: 2 * p.ext }), 'planet and its moons inside the cell');
      assert.ok(Math.hypot(p.x - c.star.x, p.y - c.star.y) >= p.ext + c.core, 'planet clear of the star');
      for (const b of boxes) assert.ok(!circleHitsBox({ x: p.x, y: p.y, r: p.ext }, b), 'planet clear of the star name');
      for (const q of c.planets.slice(j + 1)) assert.ok(Math.hypot(p.x - q.x, p.y - q.y) >= p.ext + q.ext, 'planets and their moons do not overlap');
    }
    const labels = c.planets.filter(p => p.label).map(p => p.label);
    for (const [j, l] of labels.entries()) {
      assert.ok(inCell(l), 'label inside the cell');
      for (const b of [...boxes, ...labels.slice(j + 1)]) assert.ok(!overlaps(l, b), 'labels never overlap each other or the name');
      assert.ok(!circleHitsBox(core, l), 'labels never cover the star');
      for (const p of c.planets) assert.ok(!circleHitsBox({ x: p.x, y: p.y, r: p.r + 1 }, l), 'labels never cover a planet');
      for (const line of l.lines) assert.ok(line.length * 6.7 <= l.w, 'label text fits its box');
    }
  }
}

for (const [W, H] of SIZES) test(`PW4 Systems layout is bounded and nothing collides at ${W}x${H}`, () => {
  const [w, h] = region(W, H), G = layout(model(), w, h);
  assert.equal(G.compact, w < 520);
  assert.equal(G.moreMachines, 0, 'three systems fit');
  checkSystems(G, w, h);
  const alpha = cellOf(G, 'alpha');
  assert.ok(alpha.planets.length >= 4, 'room for most planets at ' + W);
  // Orbit order by kind: main innermost, then lanes, review clones and temporary ones outermost.
  const ranks = alpha.planets.map(p => p.entry.rank), radii = alpha.planets.map(p => p.ry);
  for (let i = 1; i < ranks.length; i++) { assert.ok(ranks[i] >= ranks[i - 1]); assert.ok(radii[i] >= radii[i - 1]); }
  // Moons: waiting innermost and amber, idle, then busy outermost.
  const lane = alpha.moons.filter(x => x.entry.wt === WT.lane), by = name => alpha.moons.find(x => x.entry.name === name);
  assert.equal(lane.length, 2);
  assert.ok(by('builder-2').rr < by('builder-1').rr, 'idle inside busy');
  assert.equal(by('reviewer-1').mood, 'wait');
  const reviewPlanet = alpha.planets.find(p => p.entry.id === WT.review);
  assert.equal(by('reviewer-1').rr, reviewPlanet.r + 2 + by('reviewer-1').r, 'waiting ring hugs the planet');
  assert.ok(['planner-1', 'person'].every(n => by(n).cx === alpha.star.x && by(n).cy === alpha.star.y), 'unlinked moons orbit the star');
  assert.equal(alpha.moons.some(x => x.entry.name === 'off-1'), false);
  assert.equal(cellOf(G, 'charlie').note.text, 'links not reported');
  assert.equal(cellOf(G, 'bravo').note.text, 'branch data not available');
  assert.equal(cellOf(G, 'alpha').note, null);
  for (const t of G.items) assert.ok(t.kind === 'planet' || t.kind === 'moon');
});

for (const [W, H] of SIZES) test(`PW4 Systems overflows to +N rather than shrinking at ${W}x${H}`, () => {
  const [w, h] = region(W, H), m = model(crowdState()), G = layout(m, w, h);
  assert.ok(G.moreMachines > 0, 'thirty systems never fit');
  assert.equal(G.cells.length + G.moreMachines, 30);
  checkSystems(G, w, h);
  assert.ok(G.cells.every(c => c.idleMore), 'crowded systems group their idle worktrees (PW4b)');
  for (const c of G.cells) assert.equal(c.planets.length + c.more + (c.idleMore ? c.idleMore.n : 0), c.machine.worktrees.length,
    'every worktree is a planet, grouped or counted');
  assert.ok(G.cells.some(c => c.moonsMore > 0), 'crowded rings count hidden moons');
  const calls = draw(m, G);
  assert.ok(calls.some(c => c.op === 'text' && /^\+\d+ machines/.test(c.text)));
  assert.ok(calls.some(c => c.op === 'text' && /^\+\d+$/.test(c.text)));
  for (const t of calls.filter(c => c.op === 'text')) {
    assert.ok(px(t) >= 11, t.font);
    const b = textBox(t); assert.ok(b.x >= -.01 && b.x + b.w <= w + .1 && t.y >= 4 && t.y <= h - 2, JSON.stringify(t));
  }
});

test('PW4 busy systems get more room; the grid keeps its arrangement unless another is clearly better', () => {
  const busy = viewState(), quiet = viewState();
  busy.machines[2].agents = Array.from({ length: 9 }, (_, i) => ({ name: 'busy-' + i, kind: 'codex', status: 'busy', procs: [] }));
  quiet.machines[2].agents = busy.machines[2].agents.map(a => ({ ...a, status: 'idle' }));
  const area = (s, id) => { const c = cellOf(layout(model(s), 1416, 764), id); return c.w * c.h; };
  assert.ok(area(busy, 'charlie') > area(quiet, 'charlie') * 1.2, 'the same system grows when it gets busy');
  assert.ok(area(busy, 'charlie') > area(busy, 'bravo') * 1.3, 'the busiest system is larger than a quiet stale one');
  // At this size two arrangements score within the margin: whichever is current stays; a clearly worse one is left.
  const [w, h] = region(800, 1000), m = model(), fresh = layout(m, w, h), score = r => fresh.candidates.find(c => c.rows === r).score;
  assert.equal(fresh.pick.rows, 3);
  assert.ok(score(3) <= score(2) * 1.12 + 1 && score(3) > score(1) * 1.12 + 1, 'precondition: two rows is close, one row is not');
  assert.equal(layout(m, w, h, { ...fresh, pick: { rows: 2 } }).pick.rows, 2, 'a close alternative is kept');
  assert.equal(layout(m, w, h, { ...fresh, pick: { rows: 1 } }).pick.rows, 3, 'only a clear win regroups');
  assert.equal(layout(m, w, h, fresh).pick.rows, 3, 'a repeat layout keeps its pick');
  assert.equal(layout(m, w + 40, h, { ...fresh, pick: { rows: 2 } }).pick.rows, layout(m, w + 40, h).pick.rows, 'a new size starts afresh');
});

test('PW4 Systems draws stars, counts, stale, notes, orphans with age and missing marks', () => {
  const m = model(), G = layout(m, 645, 815), calls = draw(m, G), texts = calls.filter(c => c.op === 'text');
  const alpha = cellOf(G, 'alpha'), bravo = cellOf(G, 'bravo');
  const star = c => calls.find(x => x.op === 'fill' && x.path.some(p => p.op === 'arc' && p.args[0] === c.star.x && p.args[1] === c.star.y && p.args[2] === c.star.r));
  assert.equal(star(alpha).color, '#00e5ff'); assert.equal(star(alpha).alpha, 1);
  assert.ok(star(bravo).alpha < 1, 'a stale star is dimmed');
  assert.ok(texts.some(t => t.text === 'STALE'));
  for (const n of ['1', '3']) assert.ok(texts.some(t => t.text === n && t.y < alpha.y + 20), 'header count ' + n);
  assert.ok(texts.some(t => t.text === 'links not reported'));
  assert.ok(texts.some(t => t.text === 'branch data not available'));
  assert.ok(texts.some(t => t.text === 'ALPHA'));
  const parked = alpha.planets.find(p => p.entry.id === WT.parked), lane = alpha.planets.find(p => p.entry.id === WT.lane);
  assert.ok(parked.label, 'the orphan is labelled at this size');
  assert.ok(texts.some(t => /no agent · 6m/.test(t.text) && t.y >= parked.label.y && t.y <= parked.label.y + parked.label.h), 'orphan age from head_mtime');
  const bang = texts.find(t => t.text.startsWith('! ') && t.y >= parked.label.y && t.y <= parked.label.y + parked.label.h);
  assert.ok(bang, 'missing is marked'); assert.equal(bang.color, '#ff5a6e');
  const body = p => calls.filter(x => x.op === 'stroke' && x.path.some(q => q.op === 'arc' && q.args[0] === p.x && q.args[1] === p.y && q.args[2] === p.r));
  assert.ok(body(parked).some(x => x.dash.length > 0), 'an orphan planet is dashed');
  assert.ok(body(lane).every(x => x.dash.length === 0), 'a linked planet is solid');
  const orbit = p => calls.find(x => x.op === 'stroke' && x.path.some(q => q.op === 'ellipse' && q.args[2] === p.rx && q.args[3] === p.ry));
  assert.ok(orbit(parked).dash.length > 0); assert.equal(orbit(lane).dash.length, 0);
  // Links not reported: neutral planets, no "no agent".
  const charlie = cellOf(G, 'charlie');
  assert.ok(charlie.planets.every(p => body(p).every(x => x.dash.length === 0)));
  assert.equal(texts.filter(t => t.text.includes('no agent')).length, 2, 'only the two real orphans');
});

test('PW4 Systems moons: busy in machine colour, waiting amber, idle dim; a tool flares and a failure flashes red, then fades', () => {
  const at = (s, now, reduced = false) => { const m = model(s, now), G = layout(m, 645, 815); return { m, G, calls: draw(m, G, now, reduced) }; };
  const moonFill = (r, name) => { const mo = cellOf(r.G, 'alpha').moons.find(x => x.entry.name === name);
    return r.calls.filter(x => x.op === 'fill' && x.path.some(p => p.op === 'arc' && Math.abs(p.args[0] - mo.x) < .01 && Math.abs(p.args[1] - mo.y) < .01 && p.args[2] === mo.r)).at(-1); };
  const quiet = at(viewState(), NOW);
  assert.equal(moonFill(quiet, 'builder-1').color, '#00e5ff');
  assert.equal(moonFill(quiet, 'reviewer-1').color, '#ffbd55');
  assert.equal(moonFill(quiet, 'builder-2').color, '#5d678f');
  const ring = (r, name, color) => { const mo = cellOf(r.G, 'alpha').moons.find(x => x.entry.name === name);
    return r.calls.filter(x => x.op === 'stroke' && x.color === color && x.path.some(p => p.op === 'arc' && Math.abs(p.args[0] - mo.x) < .01 && Math.abs(p.args[1] - mo.y) < .01 && p.args[2] > mo.r)); };
  assert.equal(ring(quiet, 'builder-1', '#ffffff').length, 0, 'no flare without a pulse');
  const flare = at(withTool(viewState()), NOW);
  assert.ok(ring(flare, 'builder-1', '#ffffff').some(x => x.alpha > 0), 'a fresh tool event flares the moon');
  assert.equal(ring(at(withTool(viewState()), NOW + 2000), 'builder-1', '#ffffff').length, 0, 'the flare is brief');
  const fresh = at(withTool(viewState(), { ok: false }), NOW), later = at(withTool(viewState(), { ok: false }), NOW + 10000);
  assert.equal(moonFill(fresh, 'builder-1').color, '#ff5a6e', 'a failed tool turns the moon red');
  const red = r => ring(r, 'builder-1', '#ff5a6e').reduce((a, x) => Math.max(a, x.alpha), 0);
  assert.ok(red(fresh) > red(later) && red(later) > 0, 'the red flash fades');
  const gone = at(withTool(viewState(), { ok: false }), NOW + 21000);
  assert.equal(moonFill(gone, 'builder-1').color, '#00e5ff'); assert.equal(red(gone), 0, 'gone after twenty seconds');
  // Stale machines never flare.
  const stale = withTool(viewState()); stale.hosts.alpha.stale = true;
  assert.equal(ring(at(stale, NOW), 'builder-1', '#ffffff').length, 0);
});

test('PW4 Systems reduce motion gives a still frame; motion moves busy moons and leaves waiting ones', () => {
  const m = model(), G = layout(m, 645, 815);
  assert.deepEqual(draw(m, G, NOW, true), draw(m, G, NOW + 1500, true));
  const a = draw(m, G, NOW, false), pos = name => { const mo = cellOf(G, 'alpha').moons.find(x => x.entry.name === name); return [mo.x, mo.y]; };
  const busy0 = pos('builder-1'), wait0 = pos('reviewer-1');
  const b = draw(m, G, NOW + 1500, false);
  assert.notDeepEqual(a, b);
  assert.notDeepEqual(pos('builder-1'), busy0, 'busy moons orbit');
  assert.deepEqual(pos('reviewer-1'), wait0, 'waiting moons hold still');
  const mo = cellOf(G, 'alpha').moons.find(x => x.entry.name === 'builder-1');
  assert.ok(Math.abs(Math.hypot(mo.x - mo.cx, mo.y - mo.cy) - mo.rr) < 1e-6, 'moons stay on their ring');
});

for (const [W, H] of SIZES) test(`PW4 Systems text is at least 11px and stays in the region at ${W}x${H}`, () => {
  const [w, h] = region(W, H), m = model(), G = layout(m, w, h), calls = draw(m, G);
  const texts = calls.filter(c => c.op === 'text');
  assert.ok(texts.length > 10);
  for (const t of texts) {
    assert.ok(px(t) >= 11, t.font);
    const b = textBox(t); assert.ok(b.x >= -.01 && b.x + b.w <= w + .1 && t.y >= 4 && t.y <= h - 2, JSON.stringify(t));
  }
  assert.ok(texts.some(t => /waiting on you|no approvals waiting/.test(t.text)));
});

test('PW4 Systems with no machines and no branch data still draws', () => {
  const empty = model({ machines: [], hosts: {}, log: [] }), G = layout(empty, 366, 430);
  assert.ok(draw(empty, G).some(c => c.text === 'No machines yet'));
  const s = viewState(); delete s.hosts.alpha.worktrees;
  const m = model(s), G2 = layout(m, 645, 815), alpha = cellOf(G2, 'alpha');
  assert.equal(alpha.note.text, 'branch data not available');
  assert.equal(alpha.planets.length, 0);
  assert.deepEqual(alpha.moons.map(x => x.entry.name).sort(), ['builder-1', 'builder-2', 'person', 'planner-1', 'reviewer-1'], 'agents still drawn');
});

test('PW4 Systems draw functions allocate nothing per frame', () => {
  const src = readFileSync(new URL('../../skill/assets/ops/js/systems.js', import.meta.url), 'utf8');
  const begin = src.indexOf('// ---- draw: no allocation'), end = src.indexOf('// ---- end draw', begin);
  assert.ok(begin > 0 && end > begin, 'draw section is marked');
  const body = src.slice(begin, end).replace(/\/\/.*$/gm, '');
  for (const bad of [/=>/, /\bnew\b/, /\.\.\./, /\.(map|filter|slice|concat|join|flatMap|reduce|sort|split)\(/, /`/, /\[\s*\]/, /\{\s*\}/, /'\s*\+|\+\s*'/, /for \(const \w+ of/])
    assert.doesNotMatch(body, bad, String(bad));
});

function mounted(w = 645, h = 815) {
  const x = dom(), selected = [];
  x.doc.defaultView.scrollY = 0;
  let now = NOW, invalidated = 0;
  x.doc.defaultView.performance = { now: () => now };
  x.el.clientWidth = w; x.el.clientHeight = h;
  const ctx = { view: 'pipeline', now: () => now, openInspector: r => selected.push(r), invalidate() { invalidated++; }, reducedMotion: () => false };
  const handle = fn('mount')(x.el, ctx);
  handle.resize(w, h); handle.render(viewState());
  return { ...x, selected, handle, tick: ms => { now += ms; }, invalidated: () => invalidated };
}

test('PW4 Systems region is named, announces counts and opens cards from the keyboard list', () => {
  const x = mounted();
  try {
    assert.match(x.el.getAttribute('aria-label'), /Pipeline Systems/);
    const root = x.el.querySelector('.pw-systems'); assert.ok(root); assert.match(root.getAttribute('aria-label'), /Systems/);
    assert.equal(x.el.querySelector('canvas').getAttribute('aria-hidden'), 'true');
    const summary = x.el.querySelector('[data-board-summary]');
    assert.equal(summary.getAttribute('aria-live'), 'polite'); assert.match(summary.textContent, /3 machines/);
    const buttons = x.el.querySelectorAll('[data-board-key]'); assert.equal(buttons.length, 14);
    for (const b of buttons) { fire(b, 'keydown', { key: 'Enter' }); assert.equal(x.selected.at(-1).kbd, true); }
    assert.deepEqual(x.selected.map(r => r.type).filter((t, i, a) => a.indexOf(t) === i).sort(), ['agent', 'worktree']);
    const key = buttons[4].dataset.boardKey; buttons[4].focus();
    const s = viewState(); s.machines[0].agents[1].status = 'busy'; x.handle.render(s);
    assert.equal(x.doc.activeElement.dataset.boardKey, key, 'focus survives an update');
  } finally { x.handle.destroy(); }
});

test('PW4 Systems moons and planets open their cards through the tap guard only', () => {
  const x = mounted();
  try {
    const cv = x.el.querySelector('canvas'), G = x.handle.geometry(), alpha = cellOf(G, 'alpha');
    for (const target of [alpha.moons.find(m => m.entry.name === 'reviewer-1'), alpha.planets.find(p => p.entry.id === WT.lane)]) {
      const xy = { clientX: target.x, clientY: target.y, detail: 1, pointerId: 1, button: 0, isPrimary: true };
      const tap = () => { fire(cv, 'pointerdown', xy); fire(cv, 'pointerup', xy); fire(cv, 'click', xy); };
      x.tick(400); const before = x.selected.length;
      fire(cv, 'pointerdown', xy); fire(cv, 'pointermove', { ...xy, clientY: xy.clientY + 20 }); fire(x.doc, 'scroll'); fire(cv, 'pointerup', xy); fire(cv, 'click', xy);
      assert.equal(x.selected.length, before, 'a scroll never opens a card');
      x.tick(400); tap();
      assert.equal(x.selected.length, before + 1, 'a real tap opens it');
      assert.deepEqual(x.selected.at(-1), target.entry.ref);
    }
    x.tick(400); const n = x.selected.length;
    fire(cv, 'pointerdown', { pointerId: 1, clientX: 1, clientY: x.el.clientHeight - 2 }); fire(cv, 'pointerup', { pointerId: 1, clientX: 1, clientY: x.el.clientHeight - 2 });
    fire(cv, 'click', { detail: 1, clientX: 1, clientY: x.el.clientHeight - 2 }); assert.equal(x.selected.length, n, 'empty space opens nothing');
  } finally { x.handle.destroy(); }
  assert.equal(x.doc.captureHandlers.pointerdown.size, 0);
});

test('PW4 Systems rebuilds only on new data or once a second, and stops asking for frames when hidden or still', () => {
  const x = mounted();
  try {
    const first = x.handle.model();
    x.tick(16); x.handle.render(x.handle.state());
    assert.equal(x.handle.model(), first, 'the frame loop reuses the model');
    x.tick(1000); x.handle.render(x.handle.state());
    assert.notEqual(x.handle.model(), first, 'ages and fades refresh each second');
    const again = x.handle.model(); x.handle.render(viewState());
    assert.notEqual(x.handle.model(), again, 'new data rebuilds');
    const before = x.invalidated(); x.doc.hidden = true; x.handle.render(x.handle.state());
    assert.equal(x.invalidated(), before, 'a hidden page asks for no frames');
    x.doc.hidden = false; x.handle.render(x.handle.state()); assert.equal(x.invalidated(), before + 1);
    const cv = x.el.querySelector('canvas'), box = [cv.width, cv.height];
    x.handle.render(crowdState()); assert.deepEqual([cv.width, cv.height], box, 'data never resizes the drawing');
  } finally { x.handle.destroy(); }
});

for (const [W, H] of SIZES) test(`PW4 Systems caps a crowded ring with +N and its moons never overlap at ${W}x${H}`, () => {
  const s = viewState(); // names never prefix one another, so each process joins its own agent
  s.machines[0].agents.push(...Array.from({ length: 30 }, (_, i) => ({ name: 'crowd-' + i + 'x', kind: 'codex', status: 'busy', procs: [{ wt: WT.lane }] })));
  s.hosts.alpha.sample.procs.push(...Array.from({ length: 30 }, (_, i) => ({ label: 'crowd-' + i + 'x', wt: WT.lane })));
  const [w, h] = region(W, H), m = model(s), G = layout(m, w, h), alpha = cellOf(G, 'alpha');
  checkSystems(G, w, h);
  const lane = alpha.planets.find(p => p.entry.id === WT.lane);
  assert.ok(lane, 'the busy lane is placed');
  const moons = alpha.moons.filter(o => o.planet === lane);
  assert.ok(lane.hiddenMoons > 0 && moons.length + lane.hiddenMoons === 32, 'every moon is drawn or counted');
  draw(m, G, NOW + 777, false);
  for (const [i, a] of moons.entries()) for (const b of moons.slice(i + 1)) assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= a.r + b.r, 'moons do not overlap');
  if (lane.label) assert.match(lane.label.lines[0], new RegExp('\\+' + lane.hiddenMoons + '$'));
});

// ---------- PW4b: orbits, a few planets, moons on visible rings, on real-shaped data ----------
const crowded = () => model(crowdedState(), CROWDED_NOW);
const FIXTURES = [['PW4 fixture', () => model()], ['crowded fixture', crowded]];

test('PW4b Systems planets: main, every linked worktree and the three newest idle ones; the rest are grouped', () => {
  const m = crowded(), alpha = m.machines.find(x => x.id === 'alpha');
  assert.equal(alpha.planetWts.length, 6, 'main, two lanes and three idle worktrees');
  const idle = alpha.worktrees.filter(w => !w.linked.length && w.rank !== 0).sort((a, b) => a.ageS - b.ageS);
  assert.deepEqual(alpha.planetWts.filter(w => !w.linked.length && w.rank !== 0).map(w => w.id).sort(), idle.slice(0, 3).map(w => w.id).sort());
  assert.deepEqual(alpha.grouped.map(w => w.id), idle.slice(3).map(w => w.id), 'the rest, newest first');
  for (let i = 1; i < alpha.planetWts.length; i++) assert.ok(alpha.planetWts[i].rank >= alpha.planetWts[i - 1].rank, 'orbits stay in kind order');
  const basic = model().machines[0];
  assert.equal(basic.planetWts.length, 5); assert.deepEqual(basic.grouped, []);
  const n = m.machines.reduce((a, x) => a + x.agents.length + x.worktrees.length, 0);
  assert.equal(m.entries.length, n, 'the keyboard list has every agent and worktree, grouped ones too');
  assert.equal(new Set(m.entries.map(e => e.key)).size, n);
  assert.equal((fn('mirrorHTML')(m).match(/data-board-key=/g) || []).length, n);
});

for (const [name, make] of FIXTURES) for (const [W, H] of SIZES) test(`PW4b Systems draws thin orbits, a few labelled planets and "+N idle worktrees" at ${W}x${H} (${name})`, () => {
  const [w, h] = region(W, H), m = make(), G = layout(m, w, h), calls = draw(m, G), texts = calls.filter(c => c.op === 'text');
  assert.equal(G.moreMachines, 0);
  checkSystems(G, w, h);
  for (const t of texts) {
    assert.ok(px(t) >= 11, t.font);
    const b = textBox(t); assert.ok(b.x >= -.01 && b.x + b.w <= w + .1 && t.y >= 4 && t.y <= h - 2, JSON.stringify(t));
  }
  for (const c of G.cells) {
    assert.ok(c.planets.length <= c.machine.planetWts.length, 'never a cloud: only the chosen worktrees are planets');
    assert.equal(c.planets.length + c.more, c.machine.planetWts.length, 'every chosen planet is drawn or counted');
    for (const p of c.planets) {
      const orbit = calls.find(x => x.op === 'stroke' && x.path.some(q => q.op === 'ellipse' && q.args[0] === c.star.x && q.args[1] === c.star.y
        && q.args[2] === p.rx && q.args[3] === p.ry));
      assert.ok(orbit, 'each planet has a visible orbit around its star');
      assert.ok(orbit.width <= 1.2 && orbit.alpha >= .45, 'thin and visible');
      assert.equal(orbit.dash.length > 0, p.entry.orphan, 'dashed only for an orphan');
    }
    const grouped = c.machine.grouped.length;
    assert.equal(!!c.idleMore, grouped > 0);
    if (grouped) {
      assert.equal(c.idleMore.text, '+' + grouped + (c.machine.linksReported ? ' idle worktrees' : ' worktrees'));
      assert.ok(texts.some(t => t.text === c.idleMore.text), 'the group is labelled in the system');
    }
  }
  assert.ok(!calls.some(c => c.op === 'fill' && typeof c.color === 'object'), 'no hatched fill');
  const alpha = cellOf(G, 'alpha');
  if (name === 'crowded fixture') assert.ok(alpha.planets.length >= 3 && alpha.planets.length <= 6);
  if (!G.compact) assert.ok(alpha.planets.filter(p => p.entry.linked.length).every(p => p.label), 'planets with agents are labelled');
});

for (const [name, make] of FIXTURES) for (const [W, H] of SIZES) test(`PW4b Systems unlinked moons orbit the star on visible rings, reference-sized, at ${W}x${H} (${name})`, () => {
  const [w, h] = region(W, H), m = make(), G = layout(m, w, h), calls = draw(m, G);
  for (const c of G.cells) {
    const star = c.moons.filter(o => !o.planet);
    for (const o of star) {
      assert.ok(o.r >= 3 * .85 - 1e-9, 'moons are moon-sized, not specks');
      assert.ok(o.rr - o.r >= c.star.r + 6, 'off the star disc and its glow core');
      const ring = calls.find(x => x.op === 'stroke' && x.path.some(q => q.op === 'arc' && q.args[0] === c.star.x && q.args[1] === c.star.y && q.args[2] === o.rr));
      assert.ok(ring && ring.alpha >= .45, 'the ring is drawn');
    }
    assert.equal(star.length + (c.ringMore ? c.ringMore.n : 0) >= c.machine.loose.length, true, 'every loose agent is drawn or counted');
  }
});

test('PW4b M1: a full star ring and unplaced planets end in a drawn "+N"', () => {
  const s = viewState();
  s.machines[2].agents = Array.from({ length: 60 }, (_, i) => ({ name: 'many-' + i + 'x', kind: 'codex', status: ['busy', 'idle', 'wait'][i % 3], procs: [] }));
  const [w, h] = region(669, 951), m = model(s), G = layout(m, w, h), c = cellOf(G, 'charlie'), calls = draw(m, G);
  assert.ok(c.ringMore && c.ringMore.n > 0, 'the ring is full');
  assert.equal(c.moons.filter(o => !o.planet).length + c.ringMore.n, 60);
  assert.equal(c.ringMore.text, '+' + c.ringMore.n);
  assert.ok(calls.some(t => t.op === 'text' && t.text === c.ringMore.text), 'moonsMore is drawn');
  checkSystems(G, w, h);
});

test('PW4b M3: a Systems failure stamped ahead of the page clock flashes at once', () => {
  const s = withTool(viewState(), { ok: false, ts: NOW / 1000 + 5 }), m = model(s), G = layout(m, 645, 815);
  const mo = cellOf(G, 'alpha').moons.find(x => x.entry.name === 'builder-1'), calls = draw(m, G, NOW, false);
  const fill = calls.filter(x => x.op === 'fill' && x.path.some(p => p.op === 'arc' && Math.abs(p.args[0] - mo.x) < .01 && p.args[2] === mo.r)).at(-1);
  assert.equal(fill.color, '#ff5a6e');
  const ring = calls.filter(x => x.op === 'stroke' && x.color === '#ff5a6e' && x.path.some(p => p.op === 'arc' && Math.abs(p.args[0] - mo.x) < .01));
  assert.ok(ring.length && ring.every(x => x.alpha === 1), 'full strength at once');
});

test('PW4b Systems keyboard list on the crowded lab lists every agent and worktree', () => {
  const x = dom(); x.el.clientWidth = 645; x.el.clientHeight = 815;
  const handle = fn('mount')(x.el, { view: 'pipeline', now: () => CROWDED_NOW, invalidate() {}, reducedMotion: () => true });
  try {
    handle.resize(645, 815); handle.render(crowdedState());
    const m = handle.model(), n = m.machines.reduce((a, y) => a + y.agents.length + y.worktrees.length, 0);
    assert.equal(x.el.querySelectorAll('[data-board-key]').length, n);
  } finally { handle.destroy(); }
});

// R164-S1: the star's name (and note) never meet the "+N idle worktrees" label, even on short, loose-heavy cells.
const boxOverlap = (a, b) => a.x < b.x + b.w - .01 && b.x < a.x + a.w - .01 && a.y < b.y + b.h - .01 && b.y < a.y + a.h - .01;
function noTextOverlap(G) {
  for (const c of G.cells) {
    const boxes = [c.name, c.note, c.idleMore, c.ringMore, ...c.planets.map(p => p.label)].filter(Boolean);
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++)
      assert.ok(!boxOverlap(boxes[i], boxes[j]), c.machine.id + ': "' + (boxes[i].text || boxes[i].lines) + '" overlaps "' + (boxes[j].text || boxes[j].lines) + '"');
  }
}
test('R164-S1 Systems: loose-heavy machines with grouped worktrees keep every label apart at 382x562', () => {
  const [w, h] = region(382, 562), s = crowdedState();
  for (const p of s.hosts.alpha.sample.procs) if (p.label !== 'coordinator') p.wt = null; // the real shape: most agents unlinked
  const G = layout(model(s, CROWDED_NOW), w, h);
  assert.ok(cellOf(G, 'alpha').idleMore && cellOf(G, 'alpha').machine.loose.length >= 5, 'precondition');
  noTextOverlap(G); checkSystems(G, w, h);
  for (const M of [2, 4, 6]) for (const A of [8, 12, 20]) for (const T of [12, 24, 40]) {
    const G2 = layout(model(crowdState(M, A, T)), w, h); noTextOverlap(G2); checkSystems(G2, w, h);
  }
});
