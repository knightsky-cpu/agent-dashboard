// pipeline.js: the Agent Activity bus and the role columns. Pure helpers are tested here;
// canvas drawing and DOM wiring (mount) are covered by the headless checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { esc } from '../../skill/assets/ops/js/fmt.js';
import { emptyText } from '../../skill/assets/ops/js/derive.js';
import { ROLES } from '../../skill/assets/ops/js/tiers.js';
import {
  roleOf, harnessOf, agentId, buildModel, cardHTML, glyph, pulseTargets, busInfo, traces, traceHTML,
  arrangement, portPos, legendShown, rememberJoins, CAPTION, TITLE, inspectRef, selectedId,
} from '../../skill/assets/ops/js/pipeline.js';

const read = name => readFileSync(new URL('../fixtures/p4/' + name, import.meta.url), 'utf8');
const json = name => JSON.parse(read(name));
const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
const source = readFileSync(new URL('../../skill/assets/ops/js/pipeline.js', import.meta.url), 'utf8');
const deps = (() => {
  const begin = '// @pure:status begin', end = '// @pure:status end';
  const block = template.slice(template.indexOf(begin) + begin.length, template.indexOf(end));
  return vm.runInContext(block + '\n;({ liveStatus, liveBasis, badgeParts })', vm.createContext({ LIVE: true }));
})();

const NOW = 1796551400000;
const events = read('events-basic.jsonl').trim().split('\n').map(l => JSON.parse(l));
const byId = Object.fromEntries(events.map(e => [e.id, e]));
const live = (body = json('live-basic.json')) => reduce(initial(), { type: 'live', body, now: NOW }, deps);
const snap = (s = live()) => reduce(s, { type: 'snapshot', body: json('snapshot-basic.json'), now: NOW }, deps);
// Fixture lines are flat P1 envelopes (plus id, ts_ingest); feed.js sends them as {type: 'event', id, kind, env}.
const ev = (s, e, now = NOW) => reduce(s, { type: 'event', id: e.id, kind: e.kind, env: e, now }, deps);
const card = (m, name) => m.ports.find(c => c.name === name);

test('roles: the static kind-to-role mapping, unknown kinds build', () => {
  assert.equal(roleOf('coord'), 'plan');
  assert.equal(roleOf('plan'), 'plan');
  assert.equal(roleOf('build'), 'build');
  assert.equal(roleOf('codex'), 'build');
  assert.equal(roleOf('subagent'), 'build');
  assert.equal(roleOf('nonsense'), 'build');
  assert.equal(roleOf(undefined), 'build');
  assert.equal(roleOf('agy'), 'review');
  assert.equal(roleOf('verify'), 'review');
  assert.equal(roleOf('merge'), 'merge');
  assert.equal(roleOf('human'), 'approval');
  assert.equal(roleOf('__proto__'), 'build');
});

test('harness: circle Claude by default, Codex, agy, person', () => {
  assert.equal(harnessOf('codex'), 'codex');
  assert.equal(harnessOf('agy'), 'agy');
  assert.equal(harnessOf('human'), 'person');
  assert.equal(harnessOf('build'), 'claude');
  assert.equal(harnessOf(undefined, 'codex'), 'codex', 'an unrecorded proc uses its tool');
  assert.equal(harnessOf(undefined, 'agy'), 'agy');
  assert.equal(harnessOf(undefined, 'claude'), 'claude');
});

test('glyph shapes: circle, hexagon, diamond, square; inferred is dashed orange', () => {
  assert.match(glyph('claude', '#00e5ff'), /<circle /);
  assert.match(glyph('codex', '#00e5ff'), /<polygon points="([-\d.]+,[-\d.]+ ){5}[-\d.]+,[-\d.]+"/);
  assert.match(glyph('agy', '#00e5ff'), /<rect [^>]*rotate\(45\)/);
  assert.match(glyph('person', '#00e5ff'), /<rect (?![^>]*rotate)/);
  assert.match(glyph('claude', '#00e5ff', true), /stroke="#ff7a2f"[^>]*stroke-dasharray/);
  assert.doesNotMatch(glyph('claude', '#00e5ff', false), /dasharray/);
  assert.match(glyph('claude', 'red;x:"'), /fill="#00e5ff"/, 'colours go through hex');
});

test('model: one numbered port per agent in role order, machine order inside a role', () => {
  const m = buildModel(live());
  assert.deepEqual(m.roles.map(r => r.id), ['plan', 'build', 'review', 'merge', 'approval']);
  assert.deepEqual(m.roles.map(r => r.label), ['Plan', 'Build', 'Review', 'Merge', 'Human approval']);
  assert.deepEqual(m.ports.map(c => c.name), ['Coordinator', 'Planning',
    'builder-1', 'builder-2', 'scratch-lane', 'lane-1', 'lane-2', 'lane-3', 'builder-3', 'lane-4',
    'reviewer-1', 'agy-reviewer', 'reviewer-2', 'Merger', 'Owner']);
  assert.deepEqual(m.ports.map(c => c.pn), m.ports.map((c, i) => String(i + 1).padStart(2, '0')));
  assert.deepEqual(m.ports.map(c => c.port), m.ports.map((c, i) => i));
  assert.deepEqual(m.roles.map(r => r.cards.length), [2, 8, 3, 1, 1]);
  assert.equal(card(m, 'builder-1').id, agentId('bravo', 'builder-1'));
  assert.notEqual(agentId('bravo', 'x'), agentId('bravo', 'x', true), 'a record and an unrecorded proc never share an id');
});

test('model: machines carry their ports, colour through hex, never the host field', () => {
  const body = json('live-basic.json');
  body.machines[1].color = 'url(javascript:1)';
  const m = buildModel(live(body));
  assert.deepEqual(m.machines.map(x => x.id), ['alpha', 'bravo', 'charlie', 'delta', 'echo']);
  assert.deepEqual(m.machines[0].ports, [0, 1, 13, 14]);
  assert.equal(m.machines[0].color, '#00e5ff');
  assert.match(m.machines[1].color, /^#[0-9a-f]{6}$/i);
  assert.equal(card(m, 'builder-1').color, m.machines[1].color);
  assert.doesNotMatch(JSON.stringify(m), /example-host/);
});

test('model: not-in-records cards are inferred, dashed and carry ≈', () => {
  const c = card(buildModel(live()), 'scratch-lane');
  assert.equal(c.inferred, true);
  assert.equal(c.notInRecords, true);
  assert.equal(c.role, 'build');
  assert.equal(c.harness, 'claude');
  const h = cardHTML(c, esc);
  assert.match(h, /class="ag[^"]*prov-inferred/);
  assert.match(h, /≈ inferred, not in records/);
  assert.match(h, /class="st inf"[^>]*title="[^"]+"/);
  assert.match(h, /stroke-dasharray/);
});

test('card: badge from badgeParts with ≈ and a reason tooltip for inferred status', () => {
  const m = buildModel(live());
  const h = cardHTML(card(m, 'lane-2'), esc);
  assert.match(h, /class="st inf" title="Inferred, not measured: Busy is guessed from CPU use; the agent&#39;s own log was quiet\.">≈ in review</);
  const b1 = cardHTML(card(m, 'builder-1'), esc);
  assert.match(b1, /class="st">busy</);
  assert.match(b1, /class="ag s-busy prov-reported/);
  assert.match(b1, /Pass A1 settings/);
  assert.match(b1, /Claude builder/);
  assert.match(b1, /class="pt"[^>]*>03</);
});

test('card: cpu and rss from matched procs; no process for a person; no context gauge in P1', () => {
  const m = buildModel(live());
  assert.equal(card(m, 'builder-1').procText, '18% · 360 MB');
  assert.equal(card(m, 'lane-2').procText, buildProcText(json('live-basic.json').metrics.charlie.procs.filter(p => p.label === 'lane-2')));
  assert.equal(card(m, 'Owner').procText, 'no process');
  assert.equal(card(m, 'reviewer-2').procText, 'no process');
  assert.equal(card(m, 'builder-3').procText, 'no sample', 'echo did not answer');
  for (const c of m.ports) {
    const h = cardHTML(c, esc);
    assert.doesNotMatch(h, /class="cx"|context/i, c.name);
  }
});

function buildProcText(ps) {
  const cpu = ps.reduce((t, p) => t + p.cpu, 0), rss = ps.reduce((t, p) => t + p.rss, 0);
  return Math.round(cpu) + '% · ' + (rss >= 2 ** 30 ? (rss / 2 ** 30).toFixed(1) + ' GB' : Math.round(rss / 2 ** 20) + ' MB');
}

test('card: every data string is escaped', () => {
  const body = json('live-basic.json');
  Object.assign(body.machines[0].agents[0], { name: '<img src=x onerror=1>', title: '"><script>', kindLabel: "it's<b>" });
  const m = buildModel(live(body));
  const h = cardHTML(m.ports[0], esc);
  assert.doesNotMatch(h, /<img|<script|<b>/);
  assert.match(h, /&lt;img src=x onerror=1&gt;/);
  assert.match(h, /&quot;&gt;&lt;script&gt;/);
});

test('stale hosts: cards dimmed with "stale since HH:MM", machine flagged', () => {
  const m = buildModel(snap());
  const echo = m.machines.find(x => x.id === 'echo');
  assert.equal(echo.stale, true);
  assert.match(echo.staleText, /^stale since \d\d:\d\d$/);
  const h = cardHTML(card(m, 'builder-3'), esc);
  assert.match(h, /class="ag[^"]* stale/);
  assert.match(h, /stale since \d\d:\d\d/);
  assert.equal(m.machines.find(x => x.id === 'alpha').stale, false);
});

test('breaks: gap and collector.reset mark their machine', () => {
  const s = reduce(snap(), { type: 'history', body: json('history-basic.json'), now: NOW }, deps);
  const m = buildModel(s);
  assert.equal(m.machines.find(x => x.id === 'alpha').breaks, 1);
  assert.equal(m.machines.find(x => x.id === 'bravo').breaks, 1);
  assert.equal(m.machines.find(x => x.id === 'charlie').breaks, 0);
});

test('pulses: a pid-joined pulse lights its card; machine-level ones light the machine; old or seen ones nothing', () => {
  let s = snap();
  s = ev(s, byId[13]);
  const joined = s.pulses.find(p => p.agent);
  assert.ok(joined, 'fixture has a pid join');
  const t = pulseTargets(s, 0, NOW + 100);
  assert.deepEqual(t.cards, [agentId(joined.host, joined.agent)]);
  assert.deepEqual(t.machines, []);
  assert.equal(t.last, joined.id);
  assert.deepEqual(pulseTargets(s, t.last, NOW + 100).cards, [], 'already seen');
  assert.deepEqual(pulseTargets(s, 0, NOW + 60000).cards, [], 'too old to light');
  const codex = events.find(e => e.kind === 'turn.start');
  const s2 = ev(s, codex);
  const t2 = pulseTargets(s2, t.last, NOW + 100);
  assert.deepEqual(t2.cards, []);
  assert.deepEqual(t2.machines, ['charlie'], 'Codex events attach to the machine, never a card');
});

test('pulses: a stale host never lights, an unjoined Claude pid stays at machine level', () => {
  const s = snap();
  const fake = { ...s, pulses: [{ id: 99, kind: 'proc.start', host: 'echo', agent: null, at: NOW }] };
  assert.deepEqual(pulseTargets(fake, 0, NOW), { cards: [], machines: [], last: 99 });
  const lane9 = ev(s, byId[28]);
  const p = lane9.pulses[lane9.pulses.length - 1];
  assert.equal(p.agent, null);
  assert.deepEqual(pulseTargets(lane9, 0, NOW).machines, ['alpha']);
});

test('bus: title, port count and a rate that says "No recent events" instead of 0', () => {
  assert.equal(TITLE, 'Agent Activity');
  const s = live();
  const b = busInfo(s, NOW, 15);
  assert.equal(b.ports, '15 ports');
  assert.equal(b.rate, emptyText.events);
  assert.equal(b.notice, null);
  const h = reduce(s, { type: 'history', body: json('history-basic.json'), now: NOW }, deps);
  const lastTs = Math.max(...h.log.map(l => l.ts));
  assert.match(busInfo(h, lastTs * 1000, 15).rate, /^\d+(\.\d)?\/min$/);
});

test('bus: collector off shows the contract text', () => {
  const s = reduce(live(), { type: 'collector', on: false }, deps);
  assert.equal(busInfo(s, NOW, 15).notice, 'Event feed not enabled yet: showing 15-second snapshots');
  assert.equal(busInfo(live(), NOW, 0).ports, 'no ports');
});

test('traces: "No recent events" until an event is pid-joined to a card in that role', () => {
  let s = snap();
  const m0 = buildModel(s);
  const joins = new Map();
  const empty = traces(s, joins, m0);
  for (const r of m0.roles) assert.deepEqual(empty[r.id], []);
  assert.equal(traceHTML([], esc), '<li class="none">No recent events</li>');
  s = ev(s, byId[13]);
  rememberJoins(joins, s);
  const p = s.pulses.find(x => x.agent);
  const t = traces(s, joins, buildModel(s));
  const role = buildModel(s).ports.find(c => c.id === agentId(p.host, p.agent)).role;
  assert.equal(t[role].length, 1);
  assert.equal(t[role][0].name, p.agent);
  assert.match(traceHTML(t[role], esc), /<b>[^<]+<\/b>/);
  for (const r of m0.roles) if (r.id !== role) assert.deepEqual(t[r.id], []);
});

test('rememberJoins is bounded and forgets after a reset', () => {
  const joins = new Map();
  for (let i = 1; i <= 700; i++) rememberJoins(joins, { lastId: i, pulses: [{ id: i, host: 'a', agent: 'b', at: 0 }] });
  assert.ok(joins.size > 0 && joins.size <= 400, String(joins.size));
  assert.ok(joins.has(700) && !joins.has(1), 'the newest are kept');
  rememberJoins(joins, { lastId: 0, pulses: [] });
  assert.equal(joins.size, 0);
});

test('caption and labels: roles, not live stages', () => {
  assert.equal(CAPTION, 'by role, not live stage');
  assert.doesNotMatch(source, /PACKET|packet\(/, 'nothing travels along edges in P1');
});

test('arrangement: columns from 900 px, a strip bus with stacked roles at fold width', () => {
  const fold = arrangement('pipeline', 382, 562);
  assert.equal(fold.mode, 'stack');
  assert.equal(fold.strip, true);
  const narrow = arrangement('pipeline', 669, 786);
  assert.equal(narrow.mode, 'band');
  assert.equal(narrow.strip, true);
  const mid = arrangement('pipeline', 951, 669);
  assert.equal(mid.mode, 'columns');
  assert.equal(mid.strip, false);
  assert.ok(arrangement('ops', 951, 669).activityW > 0);
  assert.equal(arrangement('ops', 1440, 900).mode, 'columns');
  assert.equal(arrangement('pipeline', NaN, NaN).mode, 'stack');
});

test('LP5b F5: focused pipeline arrangement depends only on width, with no height allocations', () => {
  for (const w of [320, 382, 519, 520, 669, 899, 900, 951, 1180, 1440, 2300, NaN]) {
    const short = arrangement('pipeline', w, 200), tall = arrangement('pipeline', w, 1800);
    assert.deepEqual(short, tall, 'height-independent arrangement at ' + w);
    assert.equal(short.activityH, undefined);
    assert.equal(short.roles, undefined, 'focused CSS owns role widths and natural heights');
  }
});

test('LP5b F5: focused pipeline layout never reads height or writes --ah; ops retains its dimensions', () => {
  const start = source.indexOf('function layout()'), end = source.indexOf('/* ---- canvas:', start);
  const code = source.slice(start, end) + '\nlayout()';
  for (const view of ['pipeline', 'ops']) {
    const props = new Map(), win = { innerWidth: 669 };
    Object.defineProperty(win, 'innerHeight', { get() { throw new Error('focused viewport height was read'); } });
    const root = { dataset: {}, classList: { toggle() {} }, style: { setProperty: (k, v) => props.set(k, v) } };
    vm.runInNewContext(code, { ctx: { view }, win, size: { w: 669, h: 786 }, el: {}, root, arrangement, ROLES });
    assert.equal(root.dataset.mode, 'band');
    assert.equal(props.has('--ah'), view === 'ops');
    assert.equal(props.has('--aw'), view === 'ops');
    assert.ok(props.has('--rw'));
  }
});

test('portPos: evenly spaced, inside the span, finite for degenerate input', () => {
  assert.deepEqual(portPos(4, 100, 10), [22.5, 47.5, 72.5, 97.5]);
  assert.deepEqual(portPos(0, 100, 0), []);
  assert.ok(portPos(3, NaN, 0).every(Number.isFinite));
  assert.ok(portPos(3, -5, 0).every(Number.isFinite));
});

test('legend: shown unless the UI says hidden', () => {
  assert.equal(legendShown({ legend: false }), false);
  assert.equal(legendShown({ legend: true }), true);
  assert.equal(legendShown(undefined), true);
  assert.equal(legendShown(() => ({ legend: false })), false);
});

test('inspector refs: the shape inspector.js reads, with the source event id of a pulsed card', () => {
  const m = buildModel(live());
  assert.deepEqual(inspectRef(card(m, 'builder-1')), { type: 'agent', machine: 'bravo', name: 'builder-1' });
  assert.deepEqual(inspectRef(card(m, 'scratch-lane'), 41, true), { type: 'unrecorded', machine: 'bravo', name: 'scratch-lane', eventId: 41, kbd: true });
  assert.equal(selectedId({ type: 'agent', machine: 'bravo', name: 'builder-1' }), card(m, 'builder-1').id);
  assert.equal(selectedId({ type: 'unrecorded', machine: 'bravo', name: 'scratch-lane' }), card(m, 'scratch-lane').id);
  assert.equal(selectedId({ type: 'machine', id: 'bravo' }), null);
  assert.equal(selectedId(null), null);
  assert.equal(selectedId(card(m, 'lane-1').id), card(m, 'lane-1').id, 'a plain id is accepted too');
});
