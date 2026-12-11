import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import * as board from '../../skill/assets/ops/js/board.js';

const NOW = 1000000;
const machines = ['alpha', 'beta', 'gamma'].map((id, i) => ({ id, name: ['Alpha', 'Beta', 'Gamma'][i],
  color: ['#00e5ff', '#ff8800', '#88ff00'][i], agents: [], unrecorded: [] }));
const source = () => ({ ...initial(), machines,
  hostMap: { wire: 'alpha', wire2: 'beta', wire3: 'gamma' },
  hosts: Object.fromEntries(machines.map(m => [m.id, { sample: { procs: [] } }])) });
const send = (s, e) => reduce(s, { type: 'event', id: e.id, env: e, now: e.ts_ingest * 1000 });
const snap = (s, events, last = 50) => reduce(s, { type: 'snapshot', seen: last, body: { last_id: last,
  hosts: { wire: { machine_id: 'alpha' }, wire2: { machine_id: 'beta' }, wire3: { machine_id: 'gamma' } }, handoffs: events } });
const CH = 'abcdef012345', CH2 = '0123456789ab';
const inf = (id, stage, host, to, extra = {}, lane = 'lane-1', time = NOW / 1000 + id) => ({
  id, kind: 'handoff', host_id: host, provenance: 'inferred', ts: time, ts_ingest: time,
  data: { to_host: to, label: stage + '-' + lane, inferred: true, ...extra } });
const chained = (id, stage, host, to, extra = {}, lane = 'lane-1') =>
  inf(id, stage, host, to, { chain: CH, repo: 'lab', ...extra }, lane);
const chainOf = (events, now = NOW + 100000) => board.buildBoard(events.reduce(send, source()), now).chains;
const proxy = calls => new Proxy({ measureText: s => ({ width: s.length * 6 }) }, {
  get: (o, k) => k in o ? o[k] : (...a) => calls.push([k, a, o.strokeStyle, o.globalAlpha]),
  set: (o, k, v) => { o[k] = v; return true; } });

test('store keeps chain and repo on an inferred hand-off, both or neither', () => {
  const kept = send(source(), chained(1, 'build', 'wire', 'wire2'));
  assert.deepEqual(kept.handoffs[0].data, { to_host: 'wire2', label: 'build-lane-1', inferred: true, chain: CH, repo: 'lab' });
  assert.equal(snap(source(), [chained(1, 'build', 'wire', 'wire2')]).handoffs[0].data.chain, CH);
  assert.deepEqual(send(source(), inf(1, 'build', 'wire', 'wire2')).handoffs[0].data,
    { to_host: 'wire2', label: 'build-lane-1', inferred: true });
});

test('store refuses malformed chain, repo, partial pairs and observed hand-offs carrying them', () => {
  const bad = [{ chain: CH }, { repo: 'lab' }, { chain: CH + '\n', repo: 'lab' }, { chain: 'ABCDEF012345', repo: 'lab' },
    { chain: 'abcdef01234', repo: 'lab' }, { chain: CH, repo: 'lab\n' }, { chain: CH, repo: '' }, { chain: CH, repo: 'a/b' },
    { chain: CH, repo: 'x'.repeat(65) }, { chain: 5, repo: 'lab' }, { chain: CH, repo: 7 }, { chain: CH, repo: 'lab', extra: 1 }, { chain: CH, foo: 1 }, { repo: 'lab', foo: 1 }, { foo: 1, bar: 2 }];
  for (const extra of bad) assert.deepEqual(send(source(), inf(1, 'build', 'wire', 'wire2', extra)).handoffs, [], JSON.stringify(extra));
  assert.equal(send(source(), inf(1, 'build', 'wire', 'wire2', { chain: CH, repo: 'a b.c_d-e'.replace('_', '.') })).handoffs.length, 1);
  assert.equal(send(source(), inf(1, 'build', 'wire', 'wire2', { chain: CH, repo: 'x'.repeat(64) })).handoffs.length, 1);
  const observed = { id: 1, kind: 'handoff', host_id: 'wire', provenance: 'observed', ts: 1, ts_ingest: 1,
    data: { from_pid: 42, from_tool: 'claude', to: 'beta', label: 'build-lane-1', chain: CH, repo: 'lab' } };
  assert.deepEqual(send(source(), observed).handoffs, []);
});

const stagesOf = c => c.links.map(l => [l.fromMachine, l.fromStage, l.machine, l.stage]);

test('chains: two projects with the same lane name stay apart by chain key', () => {
  const cs = chainOf([chained(1, 'build', 'wire', 'wire2'), inf(2, 'build', 'wire3', 'wire', { chain: CH2, repo: 'other' }),
    chained(3, 'review', 'wire2', 'wire3')]);
  assert.equal(cs.length, 2);
  assert.deepEqual(cs.map(c => [c.lane, c.repo, c.links.length]), [['lane-1', 'lab', 2], ['lane-1', 'other', 1]]);
});

test('chains: an event without a key joins the single open chain of its lane name', () => {
  const unkeyed = inf(3, 'review', 'wire2', 'wire3');
  const joined = chainOf([chained(1, 'build', 'wire', 'wire2'), unkeyed]);
  assert.equal(joined.length, 1);
  assert.deepEqual(joined[0].links.map(l => l.stage), ['build', 'review']);
  assert.equal(joined[0].repo, 'lab');
});

test('chains: an event without a key keeps its own chain when zero or several chains are open', () => {
  const two = chainOf([chained(1, 'build', 'wire', 'wire2'), inf(2, 'build', 'wire3', 'wire', { chain: CH2, repo: 'other' }),
    inf(3, 'review', 'wire2', 'wire3')]);
  assert.equal(two.length, 3);
  assert.deepEqual(two.map(c => c.links.length), [1, 1, 1]);
  const none = chainOf([inf(1, 'build', 'wire', 'wire2')]);
  assert.equal(none.length, 1);
  assert.equal(none[0].repo, undefined);
  const again = chainOf([chained(1, 'build', 'wire', 'wire2'), chained(2, 'merge', 'wire2', 'wire'), inf(3, 'build', 'wire2', 'wire3')]);
  assert.equal(again.length, 2, 'a new build does not join a completed chain');
});

const rec = (id, stage, from, to, lane = 'lane-1') => ({ id, kind: 'handoff', host_id: 'wire', provenance: 'observed',
  ts: NOW / 1000 + id, ts_ingest: NOW / 1000 + id,
  data: { from_pid: 42, from_tool: 'claude', from, declared: true, to, label: stage + '-' + lane } });

test('chains: a step recorded before the hub infers it is one solid link in one chain, gone after the merge', () => {
  const events = [rec(1, 'build', 'alpha', 'beta'), chained(2, 'build', 'wire', 'wire2'), chained(3, 'review', 'wire2', 'wire3')];
  const [c, ...more] = chainOf(events);
  assert.equal(more.length, 0);
  assert.deepEqual([stagesOf(c).length, c.links[0].inferred, c.repo], [2, true, 'lab']);
  const s = [...events, chained(4, 'merge', 'wire3', 'wire')].reduce(send, source());
  assert.equal(board.buildBoard(s, NOW + 4000 + 120000).chains.length, 0);
  const apart = chainOf([rec(1, 'build', 'alpha', 'beta'), chained(2, 'build', 'wire', 'wire2'),
    inf(3, 'build', 'wire3', 'wire', { chain: CH2, repo: 'other' })]);
  assert.deepEqual(apart.map(c => c.repo), ['lab', 'other'], 'only the first keyed chain adopts it');
});

test('chains: an open keyed chain is not replaced by an unkeyed one of its name', () => {
  const two = chainOf([chained(1, 'build', 'wire', 'wire2'), inf(2, 'build', 'wire3', 'wire', { chain: CH2, repo: 'other' }),
    rec(3, 'review', 'beta', 'gamma'), chained(4, 'review', 'wire2', 'wire3')]);
  assert.deepEqual(two.map(c => [c.repo, c.links.length]), [['lab', 2], ['other', 1], [undefined, 1]]);
});

test('chains: a step recorded after the merge joins the finished chain instead of opening another', () => {
  const merged = [chained(1, 'build', 'wire', 'wire2'), chained(2, 'review', 'wire2', 'wire3'), chained(3, 'merge', 'wire3', 'wire')];
  for (const [stage, from, to] of [['merge', 'gamma', 'alpha'], ['review', 'beta', 'gamma']]) {
    const s = [...merged, rec(4, stage, from, to)].reduce(send, source());
    const chains = board.buildBoard(s, NOW + 10000).chains;
    assert.deepEqual(chains.map(c => c.links.length), [3], stage);
    assert.equal(board.buildBoard(s, NOW + 3000 + 120000).chains.length, 0, stage);
  }
});

test('labels: none sits on a machine line or its dots', () => {
  const events = [...lanes(3, 'wire', 'wire2'), ...lanes(3, 'wire', 'wire3', 'build', 11), ...lanes(2, 'wire2', 'wire3', 'review', 21)];
  for (const [w, h] of [[382, 562], [669, 951], [786, 669], [1440, 900]]) {
    const { G } = geo(events, w, h), lines = G.rows.map(r => r.y + r.h / 2);
    assert.ok(G.chainLinks.some(l => l.labelAt), w + 'x' + h);
    for (const l of G.chainLinks) if (l.labelAt) for (const y of lines)
      assert.ok(Math.abs(l.labelAt.y - y) >= 13, w + 'x' + h + ' ' + l.text);
  }
});

test('labels: each is drawn on a patch of the panel so a curve behind it cannot cut through the words', () => {
  const { m, G } = geo(lanes(1, 'wire', 'wire2'));
  const calls = []; board.drawBoard(proxy(calls), m, G, NOW + 100000, true);
  const l = G.chainLinks[0], words = calls.findIndex(c => c[0] === 'fillText' && c[1][0] === l.text);
  const patch = calls.slice(0, words).findLast(c => c[0] === 'fillRect');
  assert.ok(patch); const [x, y, w, h] = patch[1];
  assert.ok(x <= l.labelAt.x - l.text.length * 3.1 && x + w >= l.labelAt.x + l.text.length * 3.1);
  assert.ok(y <= l.labelAt.y - 6 && y + h >= l.labelAt.y + 6 && h <= 16);
});

test('labels: a long one is shortened before it is left off, at the phone size too', () => {
  const one = geo([inf(1, 'build', 'wire', 'wire2', { chain: CH, repo: 'lab' }, 'continuity-board-chain')], 382, 562).G.chainLinks[0];
  assert.ok(one.labelAt); assert.match(one.text, /^build continu.*…$/);
  const many = geo(['lane-bc3', 'lane-bc4', 'lane-bc5'].map((l, i) =>
    inf(i + 1, 'build', 'wire', 'wire2', { chain: String(i).repeat(12), repo: 'lab' }, l)), 382, 562).G.chainLinks[0];
  assert.ok(many.labelAt); assert.equal(many.text, 'build lane-bc3 +2');
});

test('chains: a new build after a merge restarts under the same chain key and the merge still clears after two minutes', () => {
  const s = [chained(1, 'build', 'wire', 'wire2'), chained(2, 'merge', 'wire2', 'wire'), chained(3, 'build', 'wire', 'wire2')]
    .reduce(send, source());
  const [c] = board.buildBoard(s, NOW + 1000000).chains;
  assert.equal(c.complete, false);
  assert.deepEqual(stagesOf(c), [['alpha', 'plan', 'beta', 'build']]);
  const done = [chained(1, 'build', 'wire', 'wire2'), chained(2, 'merge', 'wire2', 'wire')].reduce(send, source());
  assert.equal(board.buildBoard(done, NOW + 2000 + 119999).chains.length, 1);
  assert.equal(board.buildBoard(done, NOW + 2000 + 120000).chains.length, 0);
});

test('chains: a same-machine build link is dropped once a build link to another machine exists', () => {
  const home = chained(1, 'build', 'wire', 'wire');
  assert.deepEqual(stagesOf(chainOf([home])[0]), [['alpha', 'plan', 'alpha', 'build']], 'kept while it is the only build');
  const [c] = chainOf([home, chained(2, 'build', 'wire', 'wire2'), chained(3, 'review', 'wire2', 'wire3')]);
  assert.deepEqual(stagesOf(c), [['alpha', 'plan', 'beta', 'build'], ['beta', 'build', 'gamma', 'review']]);
  const [d] = chainOf([chained(1, 'build', 'wire', 'wire'), chained(2, 'build', 'wire', 'wire2'), chained(3, 'merge', 'wire2', 'wire')]);
  assert.deepEqual(stagesOf(d), [['alpha', 'plan', 'beta', 'build'], ['beta', 'build', 'alpha', 'merge']]);
  const [e] = chainOf([chained(1, 'build', 'wire', 'wire2'), chained(2, 'build', 'wire', 'wire3')]);
  assert.deepEqual(stagesOf(e), [['alpha', 'plan', 'beta', 'build'], ['alpha', 'plan', 'gamma', 'build']]);
  const [f] = chainOf([chained(1, 'build', 'wire', 'wire'), chained(2, 'review', 'wire', 'wire3')]);
  assert.deepEqual(stagesOf(f), [['alpha', 'plan', 'alpha', 'build'], ['alpha', 'build', 'gamma', 'review']], 'review is not a build');
});

const geo = (events, w = 900, h = 600, now = NOW + 100000) => {
  const m = board.buildBoard(events.reduce(send, source()), now);
  return { m, G: board.layoutBoard(m, w, h) };
};
const lanes = (n, from, to, stage = 'build', first = 1) => Array.from({ length: n }, (_, i) =>
  inf(first + i, stage, from, to, { chain: (i + first).toString(16).padStart(12, '0'), repo: 'lab' }, 'lane-' + (i + 1)));

test('layout: links with the same two end points draw once, with ids, lanes and a summary label', () => {
  const { G } = geo(lanes(1, 'wire', 'wire2'));
  assert.equal(G.chainLinks.length, 1);
  assert.deepEqual([G.chainLinks[0].text, G.chainLinks[0].ids, G.chainLinks[0].lanes, G.chainLinks[0].lane], ['build lane-1', [1], ['lane-1'], 'lane-1']);
  for (const [n, text] of [[2, 'build lane-1, lane-2'], [3, 'build lane-1, lane-2 +1'], [5, 'build lane-1, lane-2 +3']]) {
    const { G: g } = geo(lanes(n, 'wire', 'wire2'));
    assert.equal(g.chainLinks.length, 1);
    assert.equal(g.chainLinks[0].text, text);
    assert.deepEqual(g.chainLinks[0].ids, Array.from({ length: n }, (_, i) => i + 1));
    assert.deepEqual(g.chainLinks[0].lanes, Array.from({ length: n }, (_, i) => 'lane-' + (i + 1)));
  }
  const { G: other } = geo([...lanes(1, 'wire', 'wire2'), ...lanes(1, 'wire', 'wire3', 'build', 2).map(e => ({ ...e, id: 2 }))]);
  assert.equal(other.chainLinks.length, 2, 'different end points never combine');
  const { G: stages } = geo([...lanes(1, 'wire', 'wire2'), inf(2, 'review', 'wire', 'wire2', { chain: CH2, repo: 'lab' })]);
  assert.equal(stages.chainLinks.length, 2, 'different stages never combine');
});

test('layout: a combined line is solid if any link is inferred and stale only if all are', () => {
  const rec = (id, lane) => ({ id, kind: 'handoff', host_id: 'wire', provenance: 'observed', ts: NOW / 1000 + id, ts_ingest: NOW / 1000 + id,
    data: { from_pid: 42, from_tool: 'claude', to: 'beta', label: 'build-' + lane, from: 'alpha', declared: true } });
  const both = geo([rec(1, 'lane-1'), ...lanes(1, 'wire', 'wire2', 'build', 2).map(e => ({ ...e, data: { ...e.data, label: 'build-lane-2' } }))]);
  assert.equal(both.G.chainLinks.length, 1);
  assert.equal(both.G.chainLinks[0].inferred, true);
  const calls = []; board.drawBoard(proxy(calls), both.m, both.G, NOW + 100000, true);
  assert.equal(calls.filter(c => c[0] === 'setLineDash' && c[1][0].join(',') === '6,4').length, 0);
  const onlyRec = geo([rec(1, 'lane-1'), rec(2, 'lane-2')]);
  assert.equal(onlyRec.G.chainLinks.length, 1);
  assert.equal(onlyRec.G.chainLinks[0].inferred, false);
  const staleEvents = (hosts) => { const s = lanes(2, 'wire', 'wire2').reduce(send, source()); for (const h of hosts) s.hosts[h].stale = true; return board.layoutBoard(board.buildBoard(s, NOW + 100000), 900, 600); };
  assert.equal(staleEvents(['beta']).chainLinks[0].stale, true);
  assert.equal(staleEvents([]).chainLinks[0].stale, false);
});

test('layout: the travelling-trace mapping finds a combined link by any of its ids', () => {
  const rec = (id, lane) => ({ id, kind: 'handoff', host_id: 'wire', provenance: 'observed', ts: NOW / 1000 + id, ts_ingest: NOW / 1000 + id,
    data: { from_pid: 42, from_tool: 'claude', to: 'beta', label: 'build-' + lane, from: 'alpha', declared: true } });
  const { m, G } = geo([rec(1, 'lane-1'), rec(2, 'lane-2')], 900, 600, NOW + 2500);
  assert.equal(G.chainLinks.length, 1);
  assert.ok(m.handoffs.length >= 1);
  for (const h of G.handoffs) { assert.equal(h.from, G.chainLinks[0].from); assert.equal(h.to, G.chainLinks[0].to); }
  assert.deepEqual(G.handoffs.map(h => h.id).sort(), m.handoffs.map(h => h.id).sort());
});

const hosts = ['wire', 'wire2', 'wire3'];
const dense = () => {
  const events = []; let id = 0;
  for (const stage of ['build', 'review', 'merge']) for (const a of hosts) for (const b of hosts) {
    id += 1; events.push(inf(id, stage, a, b, { chain: id.toString(16).padStart(12, '0'), repo: 'lab' }, 'lane-' + id));
  }
  return events;
};
const box = l => { const half = l.text.length * 6.2 / 2; return { x0: l.labelAt.x - half, x1: l.labelAt.x + half, y0: l.labelAt.y - 6, y1: l.labelAt.y + 6 }; };
const meets = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

test('labels: none overlap, all stay inside the board, and layout is deterministic', () => {
  for (const [w, h] of [[900, 600], [1200, 400], [640, 500], [420, 700]]) {
    const { G } = geo(dense(), w, h);
    const placed = G.chainLinks.filter(l => l.labelAt);
    assert.ok(placed.length >= 5, 'dense case still places labels at ' + w);
    for (const l of placed) {
      const b = box(l);
      assert.ok(b.x0 >= G.left && b.x1 <= w - 8 && b.y0 >= G.top - 12 && b.y1 <= G.bottom, 'inside ' + l.text + ' at ' + w);
    }
    for (let i = 0; i < placed.length; i++) for (let j = 0; j < i; j++) assert.ok(!meets(box(placed[i]), box(placed[j])), placed[i].text + ' vs ' + placed[j].text);
    assert.deepEqual(geo(dense(), w, h).G.chainLinks.map(l => l.labelAt), G.chainLinks.map(l => l.labelAt));
  }
});

test('labels: a clash moves the later label to the other side of the same point, in chain order', () => {
  const { G } = geo([inf(1, 'build', 'wire', 'wire2', { chain: CH, repo: 'lab' }), inf(2, 'build', 'wire2', 'wire', { chain: CH2, repo: 'lab' })]);
  const [a, b] = G.chainLinks, mid = { x: (a.from.x + a.to.x) / 2, y: (a.from.y + a.to.y) / 2 };
  assert.deepEqual(a.labelAt, { x: mid.x, y: mid.y - 14 }, 'first goes above the middle');
  assert.deepEqual(b.labelAt, { x: mid.x, y: mid.y + 14 }, 'second goes below the same point');
});

test('labels: one that fits nowhere is left off but stays in the keyboard list; a straight same-row link is labelled', () => {
  const long = 'a'.repeat(40), { m, G } = geo([inf(1, 'build', 'wire', 'wire2', { chain: CH, repo: 'lab' }, long)], 200, 500);
  assert.equal(G.chainLinks[0].labelAt, null);
  assert.match(board.accessibleHTML(m), new RegExp('Chain ' + long));
  const calls = []; board.drawBoard(proxy(calls), m, G, NOW + 100000, true);
  assert.equal(calls.filter(c => c[0] === 'fillText' && String(c[1][0]).includes(long)).length, 0);
  const { G: flat } = geo([inf(1, 'build', 'wire', 'wire', { chain: CH, repo: 'lab' })]);
  assert.equal(flat.chainLinks[0].from.y, flat.chainLinks[0].to.y);
  assert.deepEqual(flat.chainLinks[0].labelAt, { x: (flat.chainLinks[0].from.x + flat.chainLinks[0].to.x) / 2, y: flat.chainLinks[0].from.y - 14 });
});

test('labels: drawing writes each placed label at its spot, once, without clipping', () => {
  const { m, G } = geo(lanes(3, 'wire', 'wire2'));
  const calls = []; board.drawBoard(proxy(calls), m, G, NOW + 100000, true);
  const texts = calls.filter(c => c[0] === 'fillText' && c[1][0] === G.chainLinks[0].text);
  assert.equal(texts.length, 1);
  assert.deepEqual([texts[0][1][1], texts[0][1][2]], [G.chainLinks[0].labelAt.x, G.chainLinks[0].labelAt.y]);
  const g = proxy([]); g.measureText = s => ({ width: s.length * 6 });
  assert.equal(calls.filter(c => c[0] === 'closePath').length, 1, 'one arrowhead for one drawn line');
});

test('keyboard list names the repo only when two listed chains share a lane name', () => {
  const two = board.accessibleHTML(board.buildBoard([chained(1, 'build', 'wire', 'wire2'),
    inf(2, 'build', 'wire3', 'wire', { chain: CH2, repo: 'x y.z' })].reduce(send, source()), NOW + 100000));
  assert.match(two, /Chain lane-1 \(lab\): Alpha plan → Beta build \(incomplete\)/);
  assert.match(two, /Chain lane-1 \(x y\.z\): Gamma plan → Alpha build \(incomplete\)/);
  const noRepo = board.accessibleHTML(board.buildBoard([chained(1, 'build', 'wire', 'wire2'),
    inf(2, 'build', 'wire3', 'wire', { chain: CH2, repo: 'other' }), inf(3, 'build', 'wire2', 'wire3')].reduce(send, source()), NOW + 100000));
  assert.match(noRepo, /Chain lane-1 \(lab\): /);
  assert.match(noRepo, /Chain lane-1 \(other\): /);
  assert.match(noRepo, /Chain lane-1: Beta plan/, 'a chain without a repo is not named');
  const distinct = board.accessibleHTML(board.buildBoard([chained(1, 'build', 'wire', 'wire2'),
    inf(2, 'build', 'wire3', 'wire', { chain: CH2, repo: 'other' }, 'lane-2')].reduce(send, source()), NOW + 100000));
  assert.match(distinct, /Chain lane-1: /);
  assert.match(distinct, /Chain lane-2: /);
});

test('chains: a same-machine review or merge stays when a build went to another machine', () => {
  const [c] = chainOf([chained(1, 'build', 'wire', 'wire2'), chained(2, 'review', 'wire2', 'wire2'), chained(3, 'merge', 'wire2', 'wire2')]);
  assert.deepEqual(stagesOf(c), [['alpha', 'plan', 'beta', 'build'], ['beta', 'build', 'beta', 'review'], ['beta', 'review', 'beta', 'merge']]);
});

test('layout: a lane name shared by two chains on one line is listed once', () => {
  const { G } = geo([chained(1, 'build', 'wire', 'wire2'), inf(2, 'build', 'wire', 'wire2', { chain: CH2, repo: 'other' })]);
  assert.equal(G.chainLinks.length, 1);
  assert.deepEqual(G.chainLinks[0].lanes, ['lane-1']);
  assert.equal(G.chainLinks[0].text, 'build lane-1');
});

test('labels: more clashes than two sides fall back to other points along the curve', () => {
  const ev = [inf(1, 'build', 'wire', 'wire3', { chain: CH, repo: 'lab' }), inf(2, 'build', 'wire3', 'wire', { chain: CH2, repo: 'lab' }),
    inf(3, 'build', 'wire2', 'wire2', { chain: '000000000003', repo: 'lab' })];
  const { G } = geo(ev, 2000, 600), [a, b, c] = G.chainLinks;
  assert.equal(a.labelAt.x, b.labelAt.x);
  assert.notEqual(c.labelAt, null);
  assert.notEqual(c.labelAt.x, a.labelAt.x, 'third label moves along the curve');
});

test('labels: a label that would pass the right edge is moved inside it', () => {
  const lane = 'a'.repeat(20), { G } = geo([inf(1, 'review', 'wire', 'wire2', { chain: CH, repo: 'lab' }, lane),
    inf(2, 'merge', 'wire2', 'wire3', { chain: CH, repo: 'lab' }, lane)], 420, 600);
  for (const l of G.chainLinks.filter(l => l.labelAt)) assert.ok(box(l).x1 <= 420 - 8 && box(l).x0 >= G.left, l.text);
  assert.ok(G.chainLinks.some(l => l.stage === 'merge' && l.labelAt), 'merge label still found a free place');
});
