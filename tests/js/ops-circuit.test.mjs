// PW4 and PW4b Circuit: the MAIN bus, a grid of boards (one per machine), a trace and chip per worktree with agent rows,
// a "no worktree" chip for unlinked agents and grouped idle worktrees. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom, fire } from './board-dom.mjs';
import { NOW, WT, viewState, withTool, crowdState, SIZES, region, recording, textBox, px, overlaps,
  crowdedState, CROWDED_NOW } from './pipeline-views-fixture.mjs';
const cir = await import('../../skill/assets/ops/js/circuit.js').catch(e => { if (e.code === 'ERR_MODULE_NOT_FOUND') return {}; throw e; });

const fn = name => { assert.equal(typeof cir[name], 'function', name + ' exists'); return cir[name]; };
const model = (s = viewState(), now = NOW) => fn('buildCircuit')(s, now);
const crowded = () => model(crowdedState(), CROWDED_NOW);
const layout = (m, w, h, prev) => fn('layoutCircuit')(m, w, h, prev);
const draw = (m, g, now = NOW, reduced = true) => { const r = recording(); fn('drawCircuit')(r.g, m, g, now, reduced); return r.calls; };
const sec = (G, id) => G.sections.find(s => s.machine.id === id);
const inside = (a, b, eps = .01) => a.x >= b.x - eps && a.y >= b.y - eps && a.x + a.w <= b.x + b.w + eps && a.y + a.h <= b.y + b.h + eps;
const FIXTURES = [['PW4 fixture', () => model()], ['crowded fixture', crowded]];
const COLUMNS = { 382: 1, 669: 2, 786: 2, 1440: 4 };
const chipsOf = s => [...s.chips, ...(s.loose ? [s.loose] : [])];
const blocksOf = s => [...chipsOf(s), ...s.idle, ...(s.idleMore ? [s.idleMore] : []), ...(s.note ? [s.note] : [])];

test('PW4b Circuit model: chips for main and linked worktrees, unlinked agents on one loose chip, idle worktrees newest first', () => {
  const m = model(), [alpha, bravo, charlie] = m.machines;
  assert.deepEqual(alpha.chips.map(w => w.id), [WT.main, WT.lane, WT.review], 'main first, then lanes, then review clones');
  assert.deepEqual(alpha.idle.map(w => w.id), [WT.parked, WT.tmp], 'newest first (head_mtime 600 before 400)');
  assert.deepEqual(alpha.loose.map(a => a.name), ['planner-1', 'person']);
  assert.deepEqual(bravo.chips, []); assert.deepEqual(bravo.idle, []); assert.deepEqual(bravo.loose.map(a => a.name), ['lane-9']);
  assert.deepEqual(charlie.chips, []); assert.deepEqual(charlie.idle.map(w => w.orphan), [false], 'links not reported: never an orphan');
  assert.deepEqual(m.entries.map(e => e.kind === 'bay' ? 'w:' + e.name : 'a:' + e.name), [
    'w:lab', 'w:lane-1', 'a:builder-1', 'a:builder-2', 'w:review-1', 'a:reviewer-1', 'a:planner-1', 'a:person', 'w:parked-folder', 'w:scratch-7', 'a:off-1',
    'a:lane-9', 'a:lane-3', 'w:lane-3']);
  assert.match(m.summary, /3 machines.*8 agents.*2 busy.*1 waiting/);
  assert.equal((fn('mirrorHTML')(m).match(/data-board-key=/g) || []).length, 14);
  const c = crowded(), a = c.machines.find(x => x.id === 'alpha');
  assert.equal(a.chips.length, 3); assert.equal(a.idle.length, 37);
  for (let i = 1; i < a.idle.length; i++) assert.ok(a.idle[i].ageS >= a.idle[i - 1].ageS, 'idle worktrees newest first');
  const agents = c.machines.reduce((n, x) => n + x.agents.length, 0), wts = c.machines.reduce((n, x) => n + x.worktrees.length, 0);
  assert.equal(c.entries.length, agents + wts, 'the keyboard list has every agent and every worktree, grouped ones included');
  assert.equal(new Set(c.entries.map(e => e.key)).size, c.entries.length);
});

// R164-C1: every chip (worktree chips, the loose chip) and idle worktree is drawn or counted in "+N more", and every
// agent of a drawn chip is a row or in its "+N".
function accounted(s) {
  const x = s.machine;
  assert.equal(s.chips.length + (s.loose ? 1 : 0) + s.idle.length + (s.idleMore ? s.idleMore.n : 0) + s.more,
    x.chips.length + (x.loose.length ? 1 : 0) + x.idle.length, x.id + ': every chip and worktree drawn or counted');
  for (const c of chipsOf(s)) assert.equal(c.rows.length + (c.rowsMore ? c.rowsMore.n : 0), c.kind === 'loose' ? x.loose.length : c.entry.linked.length,
    x.id + ': every agent of a drawn chip is a row or counted');
  if (s.more) assert.equal(s.moreText, '+' + s.more + ' more');
}

function checkCircuit(G, w, h) {
  assert.equal(G.width, w); assert.equal(G.height, h);
  for (const [i, s] of G.sections.entries()) {
    assert.ok(s.x >= 0 && s.y >= G.busY && s.x + s.w <= w + .01 && s.y + s.h <= h - G.legend.h + .01, 'board inside region ' + JSON.stringify([s.x, s.y, s.w, s.h]));
    for (const t of G.sections.slice(i + 1)) assert.ok(!overlaps(s, t), 'boards do not overlap');
    const blocks = blocksOf(s);
    for (const [j, p] of blocks.entries()) {
      assert.ok(inside(p, s), 'chips, rows and notes inside their board');
      assert.ok(p.y >= s.y + s.hdr, 'below the header');
      for (const q of blocks.slice(j + 1)) assert.ok(!overlaps(p, q), 'chips, rows and notes do not overlap');
    }
    for (const c of chipsOf(s)) {
      assert.ok(inside(c.chip, c), 'chip inside its block');
      if (c.label) assert.ok(c.labelX + textBox({ text: c.label, x: 0 }).w <= c.chip.x + .01, 'the branch label sits on the trace, left of the chip');
      for (const [j, r] of c.rows.entries()) {
        assert.ok(inside(r, c.chip), 'agent row inside its chip');
        for (const q of c.rows.slice(j + 1)) assert.ok(!overlaps(r, q), 'rows do not overlap');
        assert.ok(r.nameX + textBox({ text: r.name, x: 0 }).w <= r.rightX - textBox({ text: r.right, x: 0 }).w + .01, 'name clear of the tool');
      }
    }
  }
}

for (const [name, make] of FIXTURES) for (const [W, H] of SIZES) test(`PW4b Circuit grid: ${COLUMNS[W]} column(s) at most, boards sized by content, nothing collides at ${W}x${H} (${name})`, () => {
  const [w, h] = region(W, H), m = make(), G = layout(m, w, h);
  assert.equal(G.compact, w < 520);
  assert.equal(G.moreMachines, 0);
  assert.equal(G.columns.length, Math.min(COLUMNS[W], m.machines.length), 'columns');
  checkCircuit(G, w, h);
  assert.equal(new Set(G.sections.map(s => s.x)).size, G.columns.length, 'every column holds boards');
  for (const s of G.sections) {
    const bottom = Math.max(s.y + s.hdr, ...blocksOf(s).map(b => b.y + b.h));
    assert.ok(Math.abs(s.h - (bottom - s.y + G.bot)) < .01, 'a board ends with its content');
  }
  // Busiest boards first: down the first slots of the grid, by weight; stale last.
  assert.equal(G.order.at(-1), m.machines.find(x => x.stale).id);
});

test('PW4b Circuit orders boards busiest first and holds that order between updates', () => {
  const m = crowded(), [w, h] = region(669, 951), G = layout(m, w, h);
  assert.deepEqual(G.order, ['charlie', 'bravo', 'alpha', 'delta', 'echo']);
  assert.deepEqual(G.sections.slice(0, 2).map(s => s.machine.id), ['charlie', 'bravo'], 'the two busiest open the grid');
  // A status flip that makes alpha a little busier than bravo does not reshuffle.
  const s = crowdedState(); s.machines[0].agents.find(a => a.name === 'builder-2').status = 'busy';
  const next = layout(model(s, CROWDED_NOW), w, h, G);
  assert.deepEqual(next.order, G.order);
  assert.deepEqual(next.sections.map(x => [x.machine.id, x.x, x.y]), G.sections.map(x => [x.machine.id, x.x, x.y]));
  // A clear change does: delta becomes the busiest machine.
  const busy = crowdedState(); for (const a of busy.machines[3].agents) a.status = 'busy';
  busy.machines[3].agents.push(...Array.from({ length: 8 }, (_, i) => ({ name: 'extra-' + i + 'x', kind: 'codex', status: 'busy', procs: [] })));
  assert.equal(layout(model(busy, CROWDED_NOW), w, h, G).order[0], 'delta');
});

for (const [W, H] of SIZES) test(`PW4b Circuit chips: branch on the trace, repo and folder, one row per agent at ${W}x${H}`, () => {
  const [w, h] = region(W, H), m = model(), G = layout(m, w, h), calls = draw(m, G), texts = calls.filter(c => c.op === 'text');
  const alpha = sec(G, 'alpha');
  assert.deepEqual(alpha.chips.map(c => c.entry.id), [WT.main, WT.lane, WT.review]);
  assert.deepEqual(alpha.chips.map(c => c.label), ['main', 'p4/demo', '@abc1234']);
  const lane = alpha.chips[1];
  assert.equal(lane.titleA, 'lab'); assert.equal(lane.titleB, ' · lane-1', 'the first line names the repo and the folder');
  // The outer screen keeps the reference's compact chip: one line, the agents as LED cells with their role letters.
  const row = r => lane.inline ? [r.entry.name, r.letter] : [r.entry.name, r.letter, r.right];
  assert.equal(lane.inline, G.compact, 'rows on the inner screen and the desktop, LED cells on the outer screen');
  assert.deepEqual(lane.rows.map(row), [['builder-1', 'B', 'Read'], ['builder-2', 'B', 'idle']].map(x => lane.inline ? x.slice(0, 2) : x));
  assert.deepEqual(alpha.chips[2].rows.map(row), [['reviewer-1', 'R', 'waiting']].map(x => lane.inline ? x.slice(0, 2) : x));
  assert.equal(alpha.chips[0].rows.length, 0); assert.equal(alpha.chips[0].jog, 0, 'main runs straight');
  assert.ok(lane.jog > 0 && lane.tapY === lane.cy - lane.jog, 'a branch trace jogs at 45 degrees');
  for (let i = 1; i < alpha.chips.length; i++) assert.ok(alpha.chips[i].y > alpha.chips[i - 1].y, 'traces in kind order');
  const at = (r, text) => texts.find(t => t.text === text && Math.abs(t.y - r.cy) < .01);
  if (!lane.inline) {
    assert.equal(at(lane.rows[0], 'Read').color, '#00e5ff', 'a busy row shows its tool in the machine colour');
    assert.equal(at(alpha.chips[2].rows[0], 'waiting').color, '#ffbd55', 'waiting in amber');
    assert.equal(at(lane.rows[1], 'idle').color, '#3a4268', 'idle dimmed');
    assert.equal(at(lane.rows[0], 'builder-1').x, lane.rows[0].nameX, 'the agent name on its row');
  } else assert.ok(at(lane.rows[0], 'B'), 'the role letter beside the LED');
  assert.ok(texts.some(t => t.text === 'main' && t.x === alpha.chips[0].labelX));
  // The header reads as the reference: the name, then the counts, and nothing else.
  assert.equal(alpha.stats, '1 busy · 1 wait · 3 idle · 1 off');
  assert.equal(sec(G, 'charlie').stats, '1 busy');
  assert.ok(sec(G, 'bravo').stamp, 'a stale board is stamped');
});

for (const [W, H] of SIZES) test(`PW4b Circuit loose agents sit on one "no worktree" chip, never in the header, at ${W}x${H}`, () => {
  const [w, h] = region(W, H), m = model(), G = layout(m, w, h), calls = draw(m, G), alpha = sec(G, 'alpha');
  assert.equal(alpha.loose.kind, 'loose'); assert.equal(alpha.loose.titleA, 'no worktree');
  assert.deepEqual(alpha.loose.rows.map(r => [r.entry.name, r.letter, r.right]), [['planner-1', 'P', 'idle'], ['person', 'Y', 'idle']]
    .map(x => alpha.loose.inline ? [x[0], x[1], ''] : x));
  assert.ok(alpha.loose.y > alpha.chips.at(-1).y, 'after the worktree chips');
  const header = { x: alpha.x, y: alpha.y, w: alpha.w, h: alpha.hdr };
  const led = calls.filter(c => c.op === 'fill' && c.path.some(p => p.op === 'arc' && p.args[0] >= header.x && p.args[0] <= header.x + header.w
    && p.args[1] >= header.y && p.args[1] <= header.y + header.h && p.args[2] >= 3 && p.args[2] <= 3.6));
  assert.equal(led.length, 0, 'no agent LEDs in the header');
  assert.ok(!calls.some(c => c.op === 'text' && /•/.test(c.text)));
});

for (const [W, H] of SIZES) test(`PW4b Circuit idle worktrees: three dashed rows newest first, then +N idle worktrees, at ${W}x${H}`, () => {
  const [w, h] = region(W, H), m = crowded(), G = layout(m, w, h), alpha = sec(G, 'alpha'), calls = draw(m, G);
  const shown = alpha.idle.length;
  assert.ok(shown >= 0 && shown <= 3);
  assert.deepEqual(alpha.idle.map(r => r.entry.id), alpha.machine.idle.slice(0, shown).map(x => x.id), 'the newest first');
  accounted(alpha);
  if (!alpha.more) {
    assert.ok(alpha.idleMore, 'the rest are one row');
    assert.equal(alpha.idleMore.text, '+' + (37 - shown) + ' idle worktrees');
  } else assert.ok(G.compact, 'only the outer screen truncates a board');
  if (W === 1440) assert.equal(shown, 3, 'room for three at ' + W);
  for (const r of alpha.idle) {
    assert.match(r.text, /^(! )?[^ ]+ · no agent · \d+[smhd]$/);
    const outline = calls.find(c => c.op === 'stroke' && c.path.some(q => q.op === 'roundRect' && q.args[0] === r.x && q.args[1] === r.y));
    assert.ok(outline.dash.length > 0, 'an orphan row is dashed');
  }
  if (alpha.idleMore) assert.ok(calls.some(c => c.op === 'text' && c.text === alpha.idleMore.text));
  // Links not reported: the board says so and shows no orphans.
  const delta = sec(G, 'delta');
  if (delta.note) assert.equal(delta.note.lines.join(' '), 'links not reported');
  else assert.ok(G.compact && delta.more, 'only a truncated board on the outer screen loses its note');
  assert.ok(delta.idle.every(r => !r.orphan && !/no agent/.test(r.text)));
  if (delta.idleMore) assert.doesNotMatch(delta.idleMore.text, /idle/);
});

test('PW4b M2: a row says "no agent" and is dashed only by its own worktree orphan flag', () => {
  const s = viewState(); // lane-1's agents switched off: linked, so not an orphan, but it has no live agent
  for (const a of s.machines[0].agents) if (a.name.startsWith('builder')) a.status = 'off';
  const m = model(s), G = layout(m, 645, 815), alpha = sec(G, 'alpha'), calls = draw(m, G);
  const lane = alpha.idle.find(r => r.entry.id === WT.lane), parked = alpha.idle.find(r => r.entry.id === WT.parked);
  assert.equal(lane.orphan, false); assert.doesNotMatch(lane.text, /no agent/);
  assert.equal(parked.orphan, true); assert.match(parked.text, /no agent/);
  const dash = r => calls.find(c => c.op === 'stroke' && c.path.some(q => q.op === 'roundRect' && q.args[0] === r.x && q.args[1] === r.y)).dash.length;
  assert.equal(dash(lane), 0); assert.ok(dash(parked) > 0);
});

for (const [name, make] of FIXTURES) for (const [W, H] of SIZES) test(`PW4b Circuit text is at least 11px and stays in the region at ${W}x${H} (${name})`, () => {
  const [w, h] = region(W, H), m = make(), G = layout(m, w, h), calls = draw(m, G), texts = calls.filter(c => c.op === 'text');
  for (const word of ['MAIN', 'ALPHA', 'STALE']) assert.ok(texts.some(t => t.text.includes(word)), word);
  for (const t of texts) {
    assert.ok(px(t) >= 11, t.font);
    const b = textBox(t); assert.ok(b.x >= -.01 && b.x + b.w <= w + .1 && t.y >= 4 && t.y <= h - 2, JSON.stringify(t));
  }
});

test('PW4 Circuit keeps the no-data notes', () => {
  const [w, h] = region(669, 951), G = layout(model(), w, h);
  assert.equal(sec(G, 'charlie').note.lines[0], 'links not reported');
  assert.equal(sec(G, 'bravo').note.lines.join(' '), 'branch data not available');
  assert.deepEqual(G.top.op.tags.map(t => t.entry.name), ['reviewer-1']);
  assert.equal(G.top.op.lit, true);
});

for (const [W, H] of SIZES) test(`PW4 Circuit overflows to +N rather than shrinking at ${W}x${H}`, () => {
  const [w, h] = region(W, H), m = model(crowdState()), G = layout(m, w, h);
  assert.equal(G.sections.length + G.moreMachines, 30);
  checkCircuit(G, w, h);
  for (const s of G.sections) {
    accounted(s);
    assert.ok(s.h >= s.hdr, 'every shown board keeps its header');
  }
  const calls = draw(m, G), texts = calls.filter(c => c.op === 'text');
  assert.equal(texts.some(t => /^\+\d+ machines/.test(t.text)), G.moreMachines > 0);
  if (W < 520) assert.ok(G.moreMachines > 0, 'the outer screen cannot hold thirty boards');
  assert.ok(texts.some(t => /^\+\d+/.test(t.text) && !/machines/.test(t.text)));
  for (const t of texts) { const b = textBox(t); assert.ok(px(t) >= 11 && b.x >= -.01 && b.x + b.w <= w + .1 && t.y >= 4 && t.y <= h - 2, JSON.stringify(t)); }
});

test('PW4 Circuit draws the MAIN bus, traces with jogs, chips with branches and missing marks', () => {
  const m = model(), G = layout(m, 645, 815), calls = draw(m, G), texts = calls.filter(c => c.op === 'text');
  const bus = calls.find(c => c.op === 'stroke' && c.path.length === 2 && c.path[0].args[1] === G.busY && c.path[1].args[1] === G.busY && c.path[1].args[0] - c.path[0].args[0] > 600);
  assert.ok(bus, 'MAIN runs along the top edge');
  const alpha = sec(G, 'alpha'), lane = alpha.chips[1];
  const trace = calls.find(c => c.op === 'stroke' && c.path.length === 3 && c.path[0].args[0] === lane.sx && c.path[0].args[1] === lane.tapY
    && c.path[1].args[0] === lane.sx + lane.jog && c.path[1].args[1] === lane.cy && c.path[2].args[0] === lane.chip.x);
  assert.ok(trace, 'the trace forks off the spine, jogs 45 degrees and runs to the chip');
  assert.equal(trace.color, '#00e5ff', 'a busy trace is lit in the machine colour');
  assert.ok(texts.some(t => t.text === 'p4/demo' && t.x < lane.chip.x), 'the branch is silkscreened on the trace');
  const parked = alpha.idle.find(p => p.entry.id === WT.parked), tmp = alpha.idle.find(p => p.entry.id === WT.tmp);
  const rowText = p => texts.find(t => t.y >= p.y && t.y <= p.y + p.h && t.x >= p.x && t.x <= p.x + p.w);
  assert.match(rowText(parked).text, /^! parked · no agent · 6m/); assert.equal(rowText(parked).color, '#ff5a6e');
  assert.match(rowText(tmp).text, /no agent · 10m/);
  const charlie = sec(G, 'charlie').idle[0];
  assert.doesNotMatch(rowText(charlie).text, /no agent/, 'no orphan claim when links are not reported');
  assert.ok(!calls.some(c => c.op === 'stroke' && c.color === '#1a2038'), 'no hatching');
});

test('PW4 Circuit LEDs: busy lit, waiting amber, idle dim; a tool sends a packet, a failure flashes red and fades', () => {
  const at = (s, now, reduced = false) => { const m = model(s, now), G = layout(m, 645, 815); return { m, G, calls: draw(m, G, now, reduced) }; };
  const led = (r, name) => sec(r.G, 'alpha').chips.flatMap(x => x.rows).find(l => l.entry.name === name);
  const dot = (r, name) => { const l = led(r, name);
    return r.calls.filter(c => c.op === 'fill' && c.path.some(p => p.op === 'arc' && p.args[0] === l.cx && p.args[1] === l.cy && p.args[2] >= 3 && p.args[2] <= 3.6)).at(-1); };
  const quiet = at(viewState(), NOW);
  assert.equal(dot(quiet, 'builder-1').color, '#00e5ff');
  assert.equal(dot(quiet, 'reviewer-1').color, '#ffbd55');
  assert.equal(dot(quiet, 'builder-2').color, '#5d678f');
  const lane = r => sec(r.G, 'alpha').chips[1];
  const onTrace = (r, x, y) => { const t = lane(r);
    return (Math.abs(x - t.sx) < .01 && y >= r.G.busY - .01 && y <= t.tapY + .01)
      || (x >= t.sx - .01 && x <= t.sx + t.jog + .01 && Math.abs((y - t.tapY) - (x - t.sx)) < .01)
      || (Math.abs(y - t.cy) < .01 && x >= t.sx + t.jog - .01 && x <= t.chip.x + .01); };
  const packets = r => r.calls.filter(c => c.op === 'fill' && c.color === '#ffffff' && c.path.some(p => p.op === 'arc' && p.args[2] === 2.6));
  assert.equal(packets(quiet).length, 0);
  const sent = at(withTool(viewState(), { at: NOW - 100 }), NOW);
  assert.equal(packets(sent).length, 1, 'a fresh tool event runs a packet');
  const [p] = packets(sent).map(c => c.path.find(q => q.op === 'arc').args);
  assert.ok(onTrace(sent, p[0], p[1]), 'the packet runs along the trace ' + p);
  assert.equal(packets(at(withTool(viewState(), { at: NOW - 100 }), NOW, true)).length, 0, 'no packets with reduce motion');
  assert.equal(packets(at(withTool(viewState(), { at: NOW - 100 }), NOW + 3000)).length, 0, 'the packet arrives and is gone');
  const fresh = at(withTool(viewState(), { ok: false }), NOW), later = at(withTool(viewState(), { ok: false }), NOW + 10000);
  assert.equal(dot(fresh, 'builder-1').color, '#ff5a6e');
  const red = r => { const c = lane(r).chip; return r.calls.filter(x => x.op === 'stroke' && x.color === '#ff5a6e'
    && x.path.some(q => q.op === 'roundRect' && q.args[0] === c.x && q.args[1] === c.y)).reduce((a, x) => Math.max(a, x.alpha), 0); };
  assert.ok(red(fresh) > red(later) && red(later) > 0, 'the chip flash fades');
  const gone = at(withTool(viewState(), { ok: false }), NOW + 21000);
  assert.equal(dot(gone, 'builder-1').color, '#00e5ff'); assert.equal(red(gone), 0);
});

test('PW4b M3: a failure stamped ahead of the page clock flashes at once, at full strength', () => {
  const s = withTool(viewState(), { ok: false, ts: NOW / 1000 + 5 }), m = model(s), G = layout(m, 645, 815);
  const r = sec(G, 'alpha').chips[1].rows[0], calls = draw(m, G, NOW, false);
  const fill = calls.filter(c => c.op === 'fill' && c.path.some(p => p.op === 'arc' && p.args[0] === r.cx && p.args[1] === r.cy && p.args[2] === 3.6)).at(-1);
  assert.equal(fill.color, '#ff5a6e');
  const ring = calls.filter(c => c.op === 'stroke' && c.color === '#ff5a6e' && c.path.some(p => p.op === 'arc' && p.args[0] === r.cx && p.args[2] === 6));
  assert.ok(ring.length && ring.every(c => c.alpha === 1), 'the flash starts at full strength');
});

test('PW4 Circuit reduce motion gives a still frame; motion animates the bus', () => {
  const m = model(), G = layout(m, 645, 815);
  assert.deepEqual(draw(m, G, NOW, true), draw(m, G, NOW + 1500, true));
  assert.notDeepEqual(draw(m, G, NOW, false), draw(m, G, NOW + 1500, false));
});

test('PW4 Circuit with no machines or no branch data still draws its agents', () => {
  const empty = model({ machines: [], hosts: {}, log: [] }), G = layout(empty, 366, 430);
  assert.ok(draw(empty, G).some(c => c.text === 'No machines yet'));
  const s = viewState(); delete s.hosts.alpha.worktrees;
  const m = model(s), G2 = layout(m, 645, 815), alpha = sec(G2, 'alpha');
  assert.equal(alpha.note.lines.join(' '), 'branch data not available');
  assert.deepEqual(alpha.loose.rows.map(l => l.entry.name).sort(), ['builder-1', 'builder-2', 'person', 'planner-1', 'reviewer-1']);
});

test('PW4 Circuit draw functions allocate nothing per frame', () => {
  const src = readFileSync(new URL('../../skill/assets/ops/js/circuit.js', import.meta.url), 'utf8');
  const begin = src.indexOf('// ---- draw: no allocation'), end = src.indexOf('// ---- end draw', begin);
  assert.ok(begin > 0 && end > begin, 'draw section is marked');
  const body = src.slice(begin, end).replace(/\/\/.*$/gm, '');
  for (const bad of [/=>/, /\bnew\b/, /\.\.\./, /\.(map|filter|slice|concat|join|flatMap|reduce|sort|split)\(/, /`/, /\[\s*\]/, /\{\s*\}/, /'\s*\+|\+\s*'/, /for \(const \w+ of/])
    assert.doesNotMatch(body, bad, String(bad));
});

function mounted(w = 645, h = 815, s = viewState(), now0 = NOW) {
  const x = dom(), selected = [];
  x.doc.defaultView.scrollY = 0;
  let now = now0, invalidated = 0;
  x.doc.defaultView.performance = { now: () => now };
  x.el.clientWidth = w; x.el.clientHeight = h;
  const ctx = { view: 'pipeline', now: () => now, openInspector: r => selected.push(r), invalidate() { invalidated++; }, reducedMotion: () => false };
  const handle = fn('mount')(x.el, ctx);
  handle.resize(w, h); handle.render(s);
  return { ...x, selected, handle, tick: ms => { now += ms; }, invalidated: () => invalidated };
}

test('PW4 Circuit region is named, announces counts and opens cards from the keyboard list', () => {
  const x = mounted();
  try {
    assert.match(x.el.getAttribute('aria-label'), /Pipeline Circuit/);
    assert.ok(x.el.querySelector('.pw-circuit'));
    assert.match(x.el.querySelector('[data-board-summary]').textContent, /3 machines/);
    const buttons = x.el.querySelectorAll('[data-board-key]'); assert.equal(buttons.length, 14);
    for (const b of buttons) { fire(b, 'keydown', { key: 'Enter' }); assert.equal(x.selected.at(-1).kbd, true); }
  } finally { x.handle.destroy(); }
});

test('PW4b Circuit keyboard list on the crowded lab lists every agent and worktree, grouped ones too', () => {
  const x = mounted(645, 815, crowdedState(), CROWDED_NOW);
  try {
    const m = x.handle.model(), n = m.machines.reduce((a, y) => a + y.agents.length + y.worktrees.length, 0);
    assert.equal(x.el.querySelectorAll('[data-board-key]').length, n);
  } finally { x.handle.destroy(); }
});

test('PW4 Circuit agent rows, chips, idle rows and operator tags open their cards through the tap guard only', () => {
  const x = mounted();
  try {
    const cv = x.el.querySelector('canvas'), G = x.handle.geometry(), alpha = sec(G, 'alpha'), lane = alpha.chips[1];
    const targets = [[lane.rows[0], lane.rows[0].entry.ref], [{ x: lane.chip.x + 4, y: lane.chip.y + 2, w: 8, h: 4 }, lane.entry.ref],
      [alpha.idle[0], alpha.idle[0].entry.ref], [G.top.op.tags[0], G.top.op.tags[0].entry.ref], [alpha.loose.rows[0], alpha.loose.rows[0].entry.ref]];
    for (const [box, ref] of targets) {
      const xy = { clientX: box.x + box.w / 2, clientY: box.y + box.h / 2, detail: 1, pointerId: 1, button: 0, isPrimary: true };
      x.tick(400); const before = x.selected.length;
      fire(cv, 'pointerdown', xy); fire(cv, 'pointermove', { ...xy, clientY: xy.clientY + 20 }); fire(x.doc, 'scroll'); fire(cv, 'pointerup', xy); fire(cv, 'click', xy);
      assert.equal(x.selected.length, before, 'a scroll never opens a card');
      x.tick(400); fire(cv, 'pointerdown', xy); fire(cv, 'pointerup', xy); fire(cv, 'click', xy);
      assert.equal(x.selected.length, before + 1, 'a real tap opens it');
      assert.deepEqual(x.selected.at(-1), ref);
    }
  } finally { x.handle.destroy(); }
  assert.equal(x.doc.captureHandlers.pointerdown.size, 0);
});

test('PW4 Circuit keeps one fixed drawing and stops asking for frames when hidden', () => {
  const x = mounted();
  try {
    const first = x.handle.model(); x.tick(16); x.handle.render(x.handle.state());
    assert.equal(x.handle.model(), first);
    const cv = x.el.querySelector('canvas'), box = [cv.width, cv.height];
    x.handle.render(crowdState()); assert.deepEqual([cv.width, cv.height], box);
    x.handle.render(crowdedState()); assert.deepEqual([cv.width, cv.height], box);
    const before = x.invalidated(); x.doc.hidden = true; x.handle.render(x.handle.state()); assert.equal(x.invalidated(), before);
  } finally { x.handle.destroy(); }
});

for (const [W, H] of SIZES) test(`PW4b Circuit caps a crowded chip's rows with "+N agents" at ${W}x${H}`, () => {
  const s = viewState(); // names never prefix one another, so each process joins its own agent
  s.machines[0].agents.push(...Array.from({ length: 30 }, (_, i) => ({ name: 'crowd-' + i + 'x', kind: 'codex', status: 'busy', procs: [{ wt: WT.lane }] })));
  s.hosts.alpha.sample.procs.push(...Array.from({ length: 30 }, (_, i) => ({ label: 'crowd-' + i + 'x', wt: WT.lane })));
  const [w, h] = region(W, H), m = model(s), G = layout(m, w, h), lane = sec(G, 'alpha').chips.find(r => r.entry.id === WT.lane);
  checkCircuit(G, w, h);
  assert.ok(lane.rowsMore, 'not every row fits');
  assert.equal(lane.rows.length + lane.rowsMore.n, 32);
  assert.equal(lane.rowsMore.text, '+' + lane.rowsMore.n + (lane.inline ? '' : ' agents'));
  assert.ok(draw(m, G).some(t => t.op === 'text' && t.text === lane.rowsMore.text));
});

test('PW4b Circuit outer screen: a squeezed board shows its most active chip, not an empty main checkout', () => {
  const [w, h] = region(382, 562), m = crowded(), G = layout(m, w, h);
  assert.ok(G.sections.some(s => s.more), 'precondition: the outer screen squeezes the crowded lab');
  for (const s of G.sections.filter(x => x.more && !x.machine.stale)) {
    const shown = chipsOf(s);
    if (!shown.length) continue;
    assert.ok(shown.some(c => c.rows.some(r => r.entry.mood !== 'idle')), s.machine.id + ' shows a chip with an active agent');
  }
  const free = G.height - G.legend.h - Math.max(...G.sections.map(s => s.y + s.h));
  assert.ok(G.moreMachines || free < 60, 'no "+N machines" line is reserved when every machine is shown');
});

for (const [name, make] of [['crowded fixture', crowded], ['crowdState', () => model(crowdState())]]) for (const [W, H] of SIZES)
  test(`R164-C1 Circuit draws or counts every chip and agent, the loose chip included, at ${W}x${H} (${name})`, () => {
    const [w, h] = region(W, H), m = make(), G = layout(m, w, h);
    for (const s of G.sections) accounted(s);
  });

test('R164-C1 on the outer screen a squeezed board never shows idle rows in place of its loose chip', () => {
  const [w, h] = region(382, 562), G = layout(crowded(), w, h);
  for (const s of G.sections) if (s.machine.loose.length && !s.loose) assert.equal(s.idle.length + (s.idleMore ? 1 : 0), 0, s.machine.id);
});

test('R164 n2: the Circuit keyboard list follows the boards as drawn, busiest first', () => {
  const x = mounted(645, 815, crowdedState(), CROWDED_NOW);
  try {
    const G = x.handle.geometry(), m = x.handle.model(), keys = [...x.el.querySelectorAll('[data-board-key]')].map(b => b.dataset.boardKey);
    const machineOf = new Map(m.entries.map(e => [e.key, e.machine]));
    const seen = keys.map(k => machineOf.get(k)).filter((id, i, a) => a.indexOf(id) === i);
    assert.deepEqual(seen, G.order);
  } finally { x.handle.destroy(); }
});
