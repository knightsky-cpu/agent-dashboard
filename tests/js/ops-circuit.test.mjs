// PW4 Circuit: the MAIN bus, a board per machine, a trace and chip per worktree, LEDs for agents. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom, fire } from './board-dom.mjs';
import { NOW, WT, viewState, withTool, crowdState, SIZES, region, recording, textBox, px, overlaps } from './pipeline-views-fixture.mjs';
const cir = await import('../../skill/assets/ops/js/circuit.js').catch(e => { if (e.code === 'ERR_MODULE_NOT_FOUND') return {}; throw e; });

const fn = name => { assert.equal(typeof cir[name], 'function', name + ' exists'); return cir[name]; };
const model = (s = viewState(), now = NOW) => fn('buildCircuit')(s, now);
const layout = (m, w, h, prev) => fn('layoutCircuit')(m, w, h, prev);
const draw = (m, g, now = NOW, reduced = true) => { const r = recording(); fn('drawCircuit')(r.g, m, g, now, reduced); return r.calls; };
const sec = (G, id) => G.sections.find(s => s.machine.id === id);
const inside = (a, b, eps = .01) => a.x >= b.x - eps && a.y >= b.y - eps && a.x + a.w <= b.x + b.w + eps && a.y + a.h <= b.y + b.h + eps;

test('PW4 Circuit puts linked and main worktrees on traces, the rest on pads, in kind order', () => {
  const m = model(), [alpha, bravo, charlie] = m.machines;
  assert.deepEqual(alpha.rows.map(w => w.id), [WT.main, WT.lane, WT.review], 'main first, then lanes, then review clones');
  assert.deepEqual(alpha.pads.map(w => w.id), [WT.parked, WT.tmp]);
  assert.ok(alpha.pads.every(w => w.orphan));
  assert.deepEqual(bravo.rows, []); assert.deepEqual(bravo.pads, []);
  assert.deepEqual(charlie.rows, []); assert.deepEqual(charlie.pads.map(w => w.orphan), [false], 'links not reported: a neutral pad');
  assert.deepEqual(m.entries.map(e => e.kind === 'bay' ? 'w:' + e.name : 'a:' + e.name), [
    'a:planner-1', 'a:person', 'w:lab', 'w:lane-1', 'a:builder-1', 'a:builder-2', 'w:review-1', 'a:reviewer-1', 'w:parked-folder', 'w:scratch-7', 'a:off-1',
    'a:lane-9', 'a:lane-3', 'w:lane-3']);
  assert.match(m.summary, /3 machines.*8 agents.*2 busy.*1 waiting/);
  const html = fn('mirrorHTML')(m);
  assert.equal((html.match(/data-board-key=/g) || []).length, 14);
});

function checkCircuit(G, w, h) {
  assert.equal(G.width, w); assert.equal(G.height, h);
  assert.ok(G.busY > 0 && G.busY < 60);
  for (const [i, s] of G.sections.entries()) {
    assert.ok(s.x >= 0 && s.y >= G.busY && s.x + s.w <= w + .01 && s.y + s.h <= h + .01, 'board inside region ' + JSON.stringify([s.x, s.y, s.w, s.h]));
    for (const t of G.sections.slice(i + 1)) assert.ok(!overlaps(s, t), 'boards do not overlap');
    const parts = [...s.rows, ...s.pads, ...(s.note ? [s.note] : [])];
    for (const [j, p] of parts.entries()) {
      assert.ok(inside(p, s), 'rows, pads and notes inside their board');
      for (const q of parts.slice(j + 1)) assert.ok(!overlaps(p, q), 'rows, pads and notes do not overlap');
    }
    const head = { x: s.x, y: s.y, w: s.w, h: s.hdr };
    for (const [j, l] of s.loose.entries()) {
      assert.ok(inside(l, head), 'loose LEDs sit in the header');
      for (const k of s.loose.slice(j + 1)) assert.ok(!overlaps(l, k));
      assert.ok(l.x >= s.statsX + textBox({ text: s.stats, x: s.statsX }).w, 'LEDs clear of the counts');
    }
    for (const r of s.rows) {
      assert.ok(inside(r.chip, r), 'chip inside its row');
      for (const [j, l] of r.leds.entries()) {
        assert.ok(inside(l, r), 'LED inside its row');
        assert.ok(l.x >= r.chip.x && l.x + l.w <= r.chip.x + r.chip.w + .01, 'LED on its chip');
        for (const k of r.leds.slice(j + 1)) assert.ok(!overlaps(l, k), 'LEDs do not overlap');
      }
      assert.ok(r.leds.length >= 1 || !r.entry.linked.length, 'a linked chip shows at least one LED');
    }
  }
}

for (const [W, H] of SIZES) test(`PW4 Circuit layout is bounded and nothing collides at ${W}x${H}`, () => {
  const [w, h] = region(W, H), G = layout(model(), w, h);
  assert.equal(G.compact, w < 520);
  assert.equal(G.moreMachines, 0);
  checkCircuit(G, w, h);
  const alpha = sec(G, 'alpha');
  assert.deepEqual(alpha.rows.map(r => r.entry.id), [WT.main, WT.lane, WT.review]);
  for (let i = 1; i < alpha.rows.length; i++) assert.ok(alpha.rows[i].y > alpha.rows[i - 1].y, 'traces fork off the bus in kind order');
  assert.deepEqual(alpha.pads.map(p => p.entry.id), [WT.parked, WT.tmp]);
  assert.ok(alpha.pads.every(p => p.y > alpha.rows.at(-1).y));
  const lane = alpha.rows[1];
  assert.deepEqual(lane.leds.map(l => [l.entry.name, l.letter]), [['builder-1', 'B'], ['builder-2', 'B']]);
  assert.equal(lane.jog > 0, true, 'a branch trace jogs at 45 degrees'); assert.equal(alpha.rows[0].jog, 0, 'main runs straight');
  assert.equal(lane.tapY, lane.cy - lane.jog);
  assert.deepEqual(alpha.loose.map(l => [l.entry.name, l.letter]), [['planner-1', 'P'], ['person', 'Y']]);
  assert.equal(sec(G, 'charlie').note.lines[0], 'links not reported');
  assert.equal(sec(G, 'bravo').note.lines.join(' '), 'branch data not available');
  assert.ok(sec(G, 'bravo').stamp, 'a stale board is stamped');
  assert.deepEqual(G.top.op.tags.map(t => t.entry.name), ['reviewer-1']);
  assert.equal(G.top.op.lit, true);
});

for (const [W, H] of SIZES) test(`PW4 Circuit text is at least 11px and stays in the region at ${W}x${H}`, () => {
  const [w, h] = region(W, H), m = model(), G = layout(m, w, h), calls = draw(m, G), texts = calls.filter(c => c.op === 'text');
  for (const word of ['MAIN', 'ALPHA', 'STALE', 'links not reported', 'branch data']) assert.ok(texts.some(t => t.text.includes(word)), word);
  for (const t of texts) {
    assert.ok(px(t) >= 11, t.font);
    const b = textBox(t); assert.ok(b.x >= -.01 && b.x + b.w <= w + .1 && t.y >= 4 && t.y <= h - 2, JSON.stringify(t));
  }
});

for (const [W, H] of SIZES) test(`PW4 Circuit overflows to +N rather than shrinking at ${W}x${H}`, () => {
  const [w, h] = region(W, H), m = model(crowdState()), G = layout(m, w, h);
  // Every board keeps at least its header and one line; what does not fit becomes +N (worktrees, then machines).
  assert.equal(G.sections.length + G.moreMachines, 30);
  checkCircuit(G, w, h);
  assert.ok(G.sections.every(s => s.more > 0), 'crowded boards count their hidden worktrees');
  for (const s of G.sections) assert.equal(s.rows.length + s.pads.length + s.more, s.machine.worktrees.length, 'every worktree is drawn or counted');
  assert.ok(G.sections.every(s => s.rows.length + s.pads.length >= 1));
  const calls = draw(m, G), texts = calls.filter(c => c.op === 'text');
  assert.equal(texts.some(t => /^\+\d+ machines/.test(t.text)), G.moreMachines > 0);
  if (W < 520) assert.ok(G.moreMachines > 0, 'the outer screen cannot hold thirty boards');
  assert.ok(texts.some(t => /^\+\d+/.test(t.text) && !/machines/.test(t.text)));
  for (const t of texts) { const b = textBox(t); assert.ok(px(t) >= 11 && b.x >= -.01 && b.x + b.w <= w + .1 && t.y >= 4 && t.y <= h - 2, JSON.stringify(t)); }
});

test('PW4 Circuit gives busy traces more room and keeps its arrangement unless another is clearly better', () => {
  const m = model(), G = layout(m, 645, 815), alpha = sec(G, 'alpha');
  assert.ok(alpha.rows[1].h > alpha.rows[0].h, 'the busy lane trace is taller than the quiet main');
  // At this size three and two columns score within the margin; one column is clearly worse.
  const [w, h] = region(1000, 800), fresh = layout(m, w, h), score = (c, li) => fresh.candidates.find(x => x.c === c && x.li === li).score;
  assert.deepEqual(fresh.pick, { c: 3, li: 0 });
  assert.ok(score(2, 0) - score(3, 0) < 90 && score(1, 0) - score(3, 0) >= 90, 'precondition');
  assert.deepEqual(layout(m, w, h, { ...fresh, pick: { c: 2, li: 0 } }).pick, { c: 2, li: 0 }, 'a close alternative is kept');
  assert.deepEqual(layout(m, w, h, { ...fresh, pick: { c: 1, li: 0 } }).pick, { c: 3, li: 0 }, 'only a clear win rearranges');
  // A status flip does not reshuffle the boards.
  const s = viewState(); s.machines[0].agents[1].status = 'busy';
  const next = layout(model(s), 645, 815, G);
  assert.deepEqual([next.pick.c, next.pick.li], [G.pick.c, G.pick.li]);
  assert.deepEqual(next.sections.map(x => [x.machine.id, x.x]), G.sections.map(x => [x.machine.id, x.x]));
});

test('PW4 Circuit draws the MAIN bus, traces with jogs, chips with branches, pads and missing marks', () => {
  const m = model(), G = layout(m, 645, 815), calls = draw(m, G), texts = calls.filter(c => c.op === 'text');
  const bus = calls.find(c => c.op === 'stroke' && c.path.length === 2 && c.path[0].args[1] === G.busY && c.path[1].args[1] === G.busY && c.path[1].args[0] - c.path[0].args[0] > 600);
  assert.ok(bus, 'MAIN runs along the top edge');
  const alpha = sec(G, 'alpha'), lane = alpha.rows[1];
  const trace = calls.find(c => c.op === 'stroke' && c.path.length === 3 && c.path[0].args[0] === lane.sx && c.path[0].args[1] === lane.tapY
    && c.path[1].args[0] === lane.sx + lane.jog && c.path[1].args[1] === lane.cy && c.path[2].args[0] === lane.chip.x);
  assert.ok(trace, 'the trace forks off the spine, jogs 45 degrees and runs to the chip');
  assert.equal(trace.color, '#00e5ff', 'a busy trace is lit in the machine colour');
  assert.ok(texts.some(t => t.text === lane.label && lane.label.includes('p4/demo')), 'the branch is silkscreened');
  const parked = alpha.pads.find(p => p.entry.id === WT.parked), tmp = alpha.pads.find(p => p.entry.id === WT.tmp);
  const padText = p => texts.find(t => t.y >= p.y && t.y <= p.y + p.h && t.x >= p.x && t.x <= p.x + p.w);
  assert.match(padText(parked).text, /^! parked · no agent · 6m/); assert.equal(padText(parked).color, '#ff5a6e');
  assert.match(padText(tmp).text, /no agent · 10m/);
  const charlie = sec(G, 'charlie').pads[0];
  assert.doesNotMatch(padText(charlie).text, /no agent/, 'no orphan claim when links are not reported');
  const outline = p => calls.find(c => c.op === 'stroke' && c.path.some(q => q.op === 'roundRect' && q.args[0] === p.x && q.args[1] === p.y));
  assert.ok(outline(parked).dash.length > 0, 'an orphan pad is dashed'); assert.equal(outline(charlie).dash.length, 0, 'a neutral pad is solid');
  const hatch = calls.find(c => c.op === 'stroke' && c.color === '#1a2038' && c.path.filter(q => q.op === 'moveTo').length > 2);
  assert.ok(hatch, 'the unpowered zone behind the pads is hatched');
  const [m0, l0] = hatch.path; assert.equal(l0.args[0] - m0.args[0], m0.args[1] - l0.args[1], 'at 45 degrees');
});

test('PW4 Circuit LEDs: busy lit, waiting amber, idle dim; a tool sends a packet, a failure flashes red and fades', () => {
  const at = (s, now, reduced = false) => { const m = model(s, now), G = layout(m, 645, 815); return { m, G, calls: draw(m, G, now, reduced) }; };
  const led = (r, name) => sec(r.G, 'alpha').rows.flatMap(x => x.leds).find(l => l.entry.name === name);
  const dot = (r, name) => { const l = led(r, name);
    return r.calls.filter(c => c.op === 'fill' && c.path.some(p => p.op === 'arc' && p.args[0] === l.cx && p.args[1] === l.cy && p.args[2] >= 3 && p.args[2] <= 3.6)).at(-1); };
  const quiet = at(viewState(), NOW);
  assert.equal(dot(quiet, 'builder-1').color, '#00e5ff');
  assert.equal(dot(quiet, 'reviewer-1').color, '#ffbd55');
  assert.equal(dot(quiet, 'builder-2').color, '#5d678f');
  const lane = r => sec(r.G, 'alpha').rows[1];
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
  assert.deepEqual(alpha.loose.map(l => l.entry.name).sort(), ['builder-1', 'builder-2', 'person', 'planner-1', 'reviewer-1']);
});

test('PW4 Circuit draw functions allocate nothing per frame', () => {
  const src = readFileSync(new URL('../../skill/assets/ops/js/circuit.js', import.meta.url), 'utf8');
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

test('PW4 Circuit LEDs, chips, pads and operator tags open their cards through the tap guard only', () => {
  const x = mounted();
  try {
    const cv = x.el.querySelector('canvas'), G = x.handle.geometry(), alpha = sec(G, 'alpha'), lane = alpha.rows[1];
    const targets = [[lane.leds[0], lane.leds[0].entry.ref], [{ x: lane.chip.x + 4, y: lane.chip.y + 2, w: 8, h: 4 }, lane.entry.ref],
      [alpha.pads[0], alpha.pads[0].entry.ref], [G.top.op.tags[0], G.top.op.tags[0].entry.ref], [alpha.loose[0], alpha.loose[0].entry.ref]];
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
    const before = x.invalidated(); x.doc.hidden = true; x.handle.render(x.handle.state()); assert.equal(x.invalidated(), before);
  } finally { x.handle.destroy(); }
});

for (const [W, H] of SIZES) test(`PW4 Circuit caps a crowded chip's LEDs with +N at ${W}x${H}`, () => {
  const s = viewState(); // names never prefix one another, so each process joins its own agent
  s.machines[0].agents.push(...Array.from({ length: 30 }, (_, i) => ({ name: 'crowd-' + i + 'x', kind: 'codex', status: 'busy', procs: [{ wt: WT.lane }] })));
  s.hosts.alpha.sample.procs.push(...Array.from({ length: 30 }, (_, i) => ({ label: 'crowd-' + i + 'x', wt: WT.lane })));
  const [w, h] = region(W, H), m = model(s), G = layout(m, w, h), lane = sec(G, 'alpha').rows.find(r => r.entry.id === WT.lane);
  checkCircuit(G, w, h);
  assert.ok(lane.ledMore > 0, 'not every LED fits');
  assert.equal(lane.leds.length + lane.ledMore, 32);
  assert.ok(draw(m, G).some(t => t.op === 'text' && t.text === '+' + lane.ledMore));
});
