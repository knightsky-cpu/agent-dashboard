import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { initial, reduce, PACKET_KINDS } from '../../skill/assets/ops/js/store.js';

const read = name => readFileSync(new URL('../fixtures/p4/' + name, import.meta.url), 'utf8');
const json = name => JSON.parse(read(name));
const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');

// deps come from the classic template's @pure:status block with LIVE = true, as status.js will.
const deps = (() => {
  const begin = '// @pure:status begin', end = '// @pure:status end';
  const block = template.slice(template.indexOf(begin) + begin.length, template.indexOf(end));
  return vm.runInContext(block + '\n;({ liveStatus, liveBasis, badgeParts })', vm.createContext({ LIVE: true }));
})();

const freeze = o => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(freeze); }
  return o;
};
// Every reduce call in these tests runs on deeply frozen state and actions: a mutation throws.
const run = (state, action) => reduce(freeze(state), freeze(action), deps);

const NOW = 1796551400000;
const liveBody = () => json('live-basic.json');
const withLive = (body = liveBody()) => run(initial(), { type: 'live', body, now: NOW });
const agent = (s, mid, name) => s.machines.find(m => m.id === mid).agents.find(a => a.name === name);

test('initial: empty, no edges, nothing awaiting, collector unknown', () => {
  const s = initial();
  assert.deepEqual(s.machines, []);
  assert.deepEqual(s.edges, []);
  assert.deepEqual(s.awaiting, []);
  assert.deepEqual(s.log, []);
  assert.deepEqual(s.pulses, []);
  assert.equal(s.lastId, 0);
  assert.equal(s.collector, null);
  assert.notEqual(initial(), initial());
});

test('PACKET_KINDS permits observed hand-offs only and is frozen', () => {
  assert.deepEqual(PACKET_KINDS, ['message.send']);
  assert.ok(Object.isFrozen(PACKET_KINDS));
});

test('live: machines and agents from records, reported, host never copied', () => {
  const s = withLive();
  assert.deepEqual(s.machines.map(m => m.id), ['alpha', 'bravo', 'charlie', 'delta', 'echo']);
  assert.equal(s.machines.reduce((n, m) => n + m.agents.length, 0), 14);
  for (const m of s.machines) {
    assert.equal('host' in m, false);
    for (const a of m.agents) assert.equal(a.provenance, 'reported');
  }
  const c = agent(s, 'alpha', 'Coordinator');
  assert.equal(c.title, 'Lanes and reviews');
  assert.equal(c.record, 'busy');
  assert.equal(s.liveAt, NOW);
});

test('live: metrics looked up by machine id, the taken key is never a machine', () => {
  const body = liveBody();
  // Make `taken` look exactly like a machine's metrics: iterating metrics keys would surface it.
  body.metrics.taken = { ...body.metrics.alpha, cores: 99 };
  body.metrics.zulu = { ...body.metrics.alpha, cores: 77 };
  const s = withLive(body);
  assert.deepEqual(s.machines.map(m => m.id), ['alpha', 'bravo', 'charlie', 'delta', 'echo']);
  assert.equal(s.machines.find(m => m.id === 'alpha').metrics, body.metrics.alpha);
  assert.equal(s.machines.find(m => m.id === 'alpha').metrics.cores, 10);
  assert.equal(s.machines.find(m => m.id === 'echo').metrics, body.metrics.echo);
  assert.ok(!s.machines.some(m => m.metrics && (m.metrics.cores === 99 || m.metrics.cores === 77)),
    'metrics entries without a record (taken, zulu) never reach a machine');
  // A record with no metrics entry gets null, even when other keys exist.
  const more = liveBody();
  more.machines.push({ id: 'yankee', name: 'Yankee', agents: [{ name: 'lane-5', kind: 'codex', status: 'busy' }] });
  const y = withLive(more).machines.find(m => m.id === 'yankee');
  assert.equal(y.metrics, null);
  assert.equal(y.hasProcs, false);
  assert.equal(y.agents[0].status, 'busy');
});

test('live: status and basis per agent from status.js on matched procs', () => {
  const s = withLive();
  const want = {
    'alpha/Coordinator': ['busy', 'observed'], 'alpha/Owner': ['idle', 'reported'],
    'bravo/reviewer-1': ['wait', 'observed'], 'charlie/lane-2': ['review', 'inferred'],
    'charlie/lane-3': ['idle', 'inferred'], 'delta/reviewer-2': ['off', 'observed'],
    'echo/builder-3': ['busy', 'reported'], 'echo/lane-4': ['busy', 'reported'],
  };
  for (const [k, [status, basis]] of Object.entries(want)) {
    const a = agent(s, ...k.split('/'));
    assert.equal(a.status, status, k);
    assert.equal(a.basis.basis, basis, k);
  }
  assert.match(agent(s, 'charlie', 'lane-2').basis.reason, /CPU/);
  assert.equal(agent(s, 'alpha', 'Owner').procs, null);
  assert.deepEqual(agent(s, 'charlie', 'lane-2').procs.map(p => p.label), ['lane-2']);
  assert.deepEqual(agent(s, 'charlie', 'lane-2').badge, deps.badgeParts('in review', agent(s, 'charlie', 'lane-2').basis));
  assert.equal(agent(s, 'charlie', 'lane-2').badge.text, '≈ in review');
  assert.equal(agent(s, 'delta', 'reviewer-2').badge.text, 'not running');
});

test('live: unmatched procs become inferred "not in records" nodes', () => {
  const s = withLive();
  const byId = Object.fromEntries(s.machines.map(m => [m.id, m.unrecorded]));
  assert.deepEqual(byId.bravo.map(n => [n.name, n.tool, n.provenance]), [['scratch-lane', 'claude', 'inferred']]);
  for (const id of ['alpha', 'charlie', 'delta', 'echo']) assert.deepEqual(byId[id], [], id);
});

test('live: a body without a machines array keeps the previous state', () => {
  const s = withLive();
  for (const body of [json('live-bad.json'), null, {}, { machines: null }]) {
    assert.equal(run(s, { type: 'live', body, now: NOW + 1 }), s);
  }
  assert.deepEqual(run(initial(), { type: 'live', body: json('live-empty.json'), now: NOW }).machines, []);
});

// ---- snapshot and events (fixtures follow the committed P1 contract: flat envelopes, machine_id, store_id)

// Each fixture line is the flat stored envelope plus id and ts_ingest: an SSE data payload and a /history item.
const events = read('events-basic.jsonl').trim().split('\n').map(l => JSON.parse(l));
const byId = Object.fromEntries(events.map(e => [e.id, e]));
// The feed's event action: id and kind from the SSE frame, env the parsed data.
const ev = (e, now = NOW) => ({ type: 'event', id: e.id, kind: e.kind, env: e, now });
const SNAP = () => json('snapshot-basic.json');
const STORE_ID = SNAP().store_id;
const snap = (s = withLive(), body = SNAP()) => run(s, { type: 'snapshot', body, now: NOW });
const hist = (s = snap()) => run(s, { type: 'history', body: json('history-basic.json'), now: NOW });
const feed = (s, list, now = NOW) => list.reduce((st, e) => run(st, ev(e, now)), s);
const mk = (id, kind, host, data, provenance = 'observed') =>
  ({ v: 1, kind, host_id: host, ts: 1796551400 + id, ts_ingest: 1796551401 + id, provenance, source: { adapter: 'sampler', version: '1' }, data, id });
const CODEX = 'charlie|cccccccc-0000-4000-8000-000000000001';

test('fixtures are P1-shaped: flat envelopes, bravo-1 maps to bravo, foxtrot to no machine', () => {
  assert.equal('env' in events[0], false);
  assert.equal(typeof events[0].ts_ingest, 'number');
  assert.equal(SNAP().hosts['bravo-1'].machine_id, 'bravo');
  assert.equal(SNAP().hosts.foxtrot.machine_id, null);
  assert.match(STORE_ID, /^[0-9a-f]{16}$/);
});

test('snapshot: hosts keyed by machine id, with stale, staleSince, sampleFresh', () => {
  const s = snap();
  assert.deepEqual(Object.keys(s.hosts).sort(), ['alpha', 'bravo', 'charlie', 'delta', 'echo']);
  assert.equal(s.hosts.echo.stale, true);
  assert.equal(s.hosts.echo.staleSince, SNAP().hosts.echo.stale_since);
  assert.equal(s.hosts.echo.sampleFresh, false);
  for (const h of ['alpha', 'bravo', 'charlie', 'delta']) {
    assert.equal(s.hosts[h].stale, false, h);
    assert.equal(s.hosts[h].staleSince, null, h);
    assert.equal(s.hosts[h].sampleFresh, true, h);
  }
  assert.equal(s.hosts.bravo.hostId, 'bravo-1');
  assert.deepEqual(s.hosts.alpha.sample.procs.map(p => p.pids), [[4101], [4103], [4102]]);
  assert.equal(s.lastId, 0, 'the snapshot does not skip the history that follows');
  assert.equal(run(s, { type: 'snapshot', body: { last_id: 1 }, now: NOW }), s);
});

test('events: applied in id order, an id <= lastId is dropped', () => {
  const s = feed(snap(), [byId[12], byId[18], byId[13], byId[18], byId[1]]);
  assert.equal(s.lastId, 18);
  assert.deepEqual(s.log.map(l => l.id), [12, 18]);
  const h = run(snap(), { type: 'history', body: { events: [byId[18], byId[12], byId[13], byId[12]], next: 18 }, now: NOW });
  assert.deepEqual(h.log.map(l => l.id), [12, 13, 18]);
  assert.equal(h.lastId, 18);
  assert.deepEqual(run(h, ev(byId[13])).log.map(l => l.id), [12, 13, 18]);
});

test('events: run log excludes heartbeat and host.sample', () => {
  const s = hist();
  assert.equal(s.lastId, 45);
  const skipped = events.filter(e => e.kind === 'heartbeat' || e.kind === 'host.sample').map(e => e.id);
  assert.deepEqual(skipped, [6, 7, 8, 9, 10, 11, 35, 37, 45]);
  assert.deepEqual(s.log.map(l => l.id), events.map(e => e.id).filter(id => !skipped.includes(id)));
});

test('events: run log keeps the newest 400', () => {
  const many = Array.from({ length: 450 }, (_, i) => mk(i + 1, 'proc.start', 'alpha', { pid: 9000 + i, start: 1, tool: 'claude', label: 'lane-1' }));
  const s = run(snap(), { type: 'history', body: { events: many, next: 450 }, now: NOW });
  assert.equal(s.log.length, 400);
  assert.equal(s.log[0].id, 51);
  assert.equal(s.log[399].id, 450);
});

test('events: log text is composed from data fields', () => {
  const s = hist();
  const text = Object.fromEntries(s.log.map(l => [l.id, l.text]));
  assert.deepEqual([1, 12, 13, 21, 22, 23, 24, 26, 32, 33].map(id => text[id]), [
    'collector start: v1, Darwin',
    'claude coordinator started (pid 4101)',
    'claude session start: coordinator, busy',
    'codex tokens: 48000 total',
    'codex turn end: turn-1, 42 s',
    'codex compaction: window 2',
    'codex-rollout unsupported: first line not session_meta',
    'gap: host events 8 to 10 missing',
    'agy agy-helper exited (pid 7402)',
    'collector reset: new epoch',
  ]);
  const e13 = s.log.find(l => l.id === 13);
  assert.deepEqual([e13.host, e13.hostId, e13.kind, e13.provenance, e13.ts], ['alpha', 'alpha', 'session.start', 'observed', byId[13].ts]);
  for (const l of s.log) assert.doesNotMatch(l.text, /aaaaaaaa|cccccccc/, 'no session ids in the log');
});

const PULSED = ['proc.start', 'proc.exit', 'session.start', 'session.update', 'session.end',
  'turn.start', 'turn.end', 'compaction', 'gap', 'collector.reset'];

test('pulses: only observed envelopes of the listed kinds, on mapped hosts that are not stale', () => {
  const s = feed(snap(), events);
  const want = events.filter(e => e.provenance === 'observed' && PULSED.includes(e.kind) && !['echo', 'foxtrot'].includes(e.host_id));
  assert.ok(want.length > 20);
  assert.deepEqual(s.pulses.map(p => p.id), want.map(e => e.id));
  assert.ok(!s.pulses.some(p => p.id === 32), 'inferred proc.exit does not pulse');
  for (const p of s.pulses) assert.equal(p.at, NOW);
});

test('pulses: history backfills the log but never animates', () => {
  assert.deepEqual(hist().pulses, []);
});

test('pulses: a stale host never animates', () => {
  const s = feed(snap(), [mk(100, 'proc.start', 'echo', { pid: 8601, start: 1, tool: 'claude', label: 'builder-3' })]);
  assert.deepEqual(s.pulses, []);
  assert.deepEqual(s.log.map(l => l.id), [100]);
});

test('pulses: old pulses are pruned as time moves on', () => {
  const s = feed(feed(snap(), [byId[12]], NOW), [byId[18]], NOW + 60000);
  assert.deepEqual(s.pulses.map(p => p.id), [18]);
});

test('claude: an exact pid join puts the pulse on the card', () => {
  const s = feed(snap(), [12, 13, 14, 15, 16, 17, 28, 29, 30, 31].map(i => byId[i]));
  const target = Object.fromEntries(s.pulses.map(p => [p.id, [p.host, p.agent]]));
  assert.deepEqual(target, {
    12: ['alpha', null], 13: ['alpha', 'Coordinator'], 14: ['alpha', 'Planning'], 15: ['bravo', 'builder-1'],
    16: ['bravo', 'reviewer-1'], 17: ['bravo', 'reviewer-1'],
    28: ['alpha', null], 29: ['alpha', null], 30: ['alpha', null], 31: ['alpha', null],
  });
  assert.equal(s.sessions['alpha|aaaaaaaa-0000-4000-8000-000000000001'].agent, 'Coordinator');
  assert.equal(s.sessions['bravo-1|aaaaaaaa-0000-4000-8000-000000000004'].status, 'waiting');
  assert.equal(s.sessions['alpha|aaaaaaaa-0000-4000-8000-000000000009'], undefined, 'finished sessions are pruned');
});

test('claude: a pid in an unmatched sample group never attaches to a card', () => {
  const s0 = snap();
  const group = s0.hosts.bravo.sample.procs.find(p => p.label === 'scratch-lane');
  assert.deepEqual(group.pids, [5299], 'fixture: pid 5299 is in the sample');
  assert.deepEqual(s0.machines.find(m => m.id === 'bravo').unrecorded.map(n => n.name), ['scratch-lane'], 'fixture: group is unmatched');
  const sid = 'aaaaaaaa-0000-4000-8000-000000000099';
  const s = feed(s0, [mk(100, 'session.start', 'bravo-1', { harness: 'claude', session_id: sid, pid: 5299, name: 'scratch-lane', status: 'busy' })]);
  assert.deepEqual(s.pulses.map(p => [p.host, p.agent]), [['bravo', null]]);
  assert.equal(s.sessions['bravo-1|' + sid].agent, null);
});

test('claude: no sample means no join, machine level only', () => {
  const body = SNAP();
  for (const h of Object.values(body.hosts)) h.latest_sample = null;
  const s = feed(snap(withLive(), body), [byId[13]]);
  assert.deepEqual([s.pulses[0].host, s.pulses[0].agent], ['alpha', null]);
});

test('claude: host.sample refreshes the join after a collector reset', () => {
  const s = feed(snap(), [33, 34, 35, 36].map(i => byId[i]));
  assert.deepEqual(s.hosts.bravo.sample, byId[35].data);
  assert.deepEqual(s.pulses.filter(p => p.id === 36).map(p => p.agent), ['builder-1']);
});

test('codex: attaches to machine and session, never to a card', () => {
  const s = feed(snap(), [18, 19, 20, 21, 22, 23].map(i => byId[i]));
  for (const p of s.pulses.filter(p => p.id >= 19)) {
    assert.deepEqual([p.host, p.agent, p.session], ['charlie', null, 'cccccccc-0000-4000-8000-000000000001'], String(p.id));
  }
  const x = s.sessions[CODEX];
  assert.equal(x.harness, 'codex');
  assert.equal(x.agent, null);
  assert.equal(x.usage.total_tokens, 48000);
  assert.equal(x.usage.context_window, 200000);
  assert.equal(x.usage.last_input_tokens, 23000);
  assert.equal(x.usage.rate_limits.primary.used_percent, 31.5);
  assert.equal(x.turns, 1);
  assert.equal(x.lastTurnMs, 42000);
  assert.equal(x.compactions, 1);
  const all = feed(s, events.filter(e => e.id > 23));
  assert.deepEqual([all.sessions[CODEX].turns, all.sessions[CODEX].usage.total_tokens], [3, 277000]);
});

test('gap and collector.reset add a break marker for that host', () => {
  assert.deepEqual(hist().breaks, [
    { id: 26, host: 'alpha', hostId: 'alpha', kind: 'gap', ts: byId[26].ts, from_seq: 8, to_seq: 10 },
    { id: 33, host: 'bravo', hostId: 'bravo-1', kind: 'collector.reset', ts: byId[33].ts, from_seq: null, to_seq: null },
  ]);
});

test('edges stay empty and nothing awaits after every event', () => {
  const s = feed(snap(), events);
  assert.deepEqual(s.edges, []);
  assert.deepEqual(s.awaiting, []);
});

// ---- reset, collector, errors

const OFF = 'Event feed not enabled yet: showing 15-second snapshots';

test('reset: back to initial() for everything the event feed built, records and collector kept', () => {
  const before = feed(snap(run(withLive(), { type: 'collector', on: true })), events);
  const s = run(before, { type: 'reset' });
  const fresh = initial();
  for (const k of ['hosts', 'unknown', 'hostMap', 'storeId', 'lastId', 'log', 'pulses', 'breaks', 'sessions', 'edges', 'awaiting', 'errors']) {
    assert.deepEqual(s[k], fresh[k], k);
  }
  assert.equal(s.machines, before.machines);
  assert.equal(s.liveAt, before.liveAt);
  assert.equal(s.collector, true);
  assert.deepEqual(Object.keys(s).sort(), Object.keys(fresh).sort());
  assert.deepEqual(feed(snap(s), [byId[12]]).log.map(l => l.id), [12], 'ids replay after a reset');
});

test('collector off: notice shown, polling keeps working', () => {
  const off = run(initial(), { type: 'collector', on: false });
  assert.equal(off.collector, false);
  assert.equal(off.notice, OFF);
  const s = run(off, { type: 'live', body: liveBody(), now: NOW });
  assert.equal(s.machines.length, 5);
  assert.equal(s.notice, OFF);
  const on = run(s, { type: 'collector', on: true });
  assert.equal(on.collector, true);
  assert.equal(on.notice, null);
});

test('error: recorded with its time, cleared by the next good body, state kept', () => {
  const ok = withLive();
  const s = run(ok, { type: 'error', what: 'live', now: NOW + 5 });
  assert.deepEqual(s.errors, { live: NOW + 5 });
  assert.equal(s.machines, ok.machines);
  assert.deepEqual(run(s, { type: 'live', body: liveBody(), now: NOW + 6 }).errors, {});
  const h = run(run(initial(), { type: 'error', what: 'history', now: 1 }), { type: 'history', body: { events: [], next: 0 }, now: 2 });
  assert.deepEqual(h.errors, {});
});

test('unknown or missing action returns the same state', () => {
  const s = withLive();
  assert.equal(run(s, { type: 'tick', now: NOW }), s);
  assert.equal(reduce(s, undefined, deps), s);
});

// ---- hardening

test('events: a kind that is not a non-empty string drops the event, state unchanged', () => {
  const s = snap();
  const env = kind => ({ v: 1, host_id: 'alpha', ts: 1796551500, provenance: 'observed', data: { pid: 4101 }, id: 50, ...(kind === undefined ? {} : { kind }) });
  for (const k of [undefined, null, '', 7, {}, ['proc.start']]) {
    assert.equal(run(s, { type: 'event', id: 50, kind: k, env: env(k), now: NOW }), s, String(k));
    assert.equal(run(s, { type: 'history', body: { events: [env(k)] }, now: NOW }).lastId, 0, String(k));
    assert.equal(run(s, { type: 'history', body: { events: [{ id: 50, kind: k, env: env(k) }] }, now: NOW }).lastId, 0, String(k));
  }
  // A good kind on either the action or the envelope is still accepted.
  assert.equal(run(s, { type: 'event', id: 50, kind: 'proc.start', env: env(undefined), now: NOW }).lastId, 50);
  assert.equal(run(s, { type: 'event', id: 50, kind: undefined, env: env('proc.start'), now: NOW }).lastId, 50);
});

test('history: only objects with integer ids are applied, in id order', () => {
  const bad = [null, 5, 'x', [], { ...byId[13], id: '13' }, { ...byId[13], id: 13.5 }, { ...byId[13], id: NaN },
    { ...byId[13], id: Infinity }, { ...byId[13], id: null }, (({ id, ...rest }) => rest)(byId[13])];
  const s = run(snap(), { type: 'history', body: { events: [...bad, byId[12], byId[18]] }, now: NOW });
  assert.deepEqual(s.log.map(l => l.id), [12, 18]);
  assert.equal(s.lastId, 18);
  for (const id of [13.5, NaN, Infinity, -Infinity]) {
    const t = snap();
    assert.equal(run(t, { type: 'event', id, kind: 'proc.start', env: byId[12], now: NOW }), t, String(id));
  }
});

test('history: the older {id, kind, env} wrapper is still accepted', () => {
  const wrapped = { events: events.map(e => ({ id: e.id, kind: e.kind, env: e })), next: 45 };
  const a = run(snap(), { type: 'history', body: wrapped, now: NOW });
  assert.deepEqual(a, hist());
});

test('prototype-safe: data ids like __proto__ and constructor cannot corrupt the maps', () => {
  const body = JSON.parse('{"last_id":0,"hosts":{"__proto__":{"machine_id":"__proto__","stale":true,"sample_fresh":false},' +
    '"constructor":{"machine_id":"constructor","stale":false,"sample_fresh":true},"alpha":{"machine_id":"alpha","stale":false,"sample_fresh":true},' +
    '"toString":{"machine_id":null,"stale":true},"hasOwnProperty":{"machine_id":"hasOwnProperty"}}}');
  const s = run(withLive(), { type: 'snapshot', body, now: NOW });
  for (const m of [s.hosts, s.unknown, s.hostMap]) assert.equal(Object.getPrototypeOf(m), Object.prototype);
  assert.deepEqual(Object.keys(s.hosts).sort(), ['__proto__', 'alpha', 'constructor', 'hasOwnProperty']);
  assert.deepEqual(Object.keys(s.unknown), ['toString']);
  assert.equal(Object.getOwnPropertyDescriptor(s.hosts, '__proto__').value.stale, true);
  assert.equal(s.hosts.alpha.stale, false);
  assert.equal(({}).stale, undefined, 'Object.prototype untouched');
  // Events for such hosts land as own entries and never read inherited members.
  const e = run(s, { type: 'event', id: 1, kind: 'host.sample', env: { v: 1, kind: 'host.sample', host_id: 'toString', ts: 1, provenance: 'observed', data: { procs: [] } }, now: NOW });
  assert.deepEqual(e.unknown.toString.sample, { procs: [] });
  assert.deepEqual(Object.keys(e.hosts).sort(), Object.keys(s.hosts).sort());
  const p = run(s, ev(mk(1, 'proc.start', 'constructor', { pid: 1, tool: 'claude', label: 'x' })));
  assert.deepEqual(p.pulses.map(x => x.host), ['constructor'], 'inherited "constructor" is not read as a stale host');
  const q = run(s, ev(mk(1, 'session.start', 'hasOwnProperty', { harness: 'claude', session_id: '__proto__', pid: 1 })));
  assert.equal(Object.getPrototypeOf(q.sessions), Object.prototype);
  assert.deepEqual(Object.keys(q.sessions), ['hasOwnProperty|__proto__']);
  // An unmapped proto-ish host_id is never mapped through an inherited member.
  const r = run(initial(), ev(mk(1, 'proc.start', 'valueOf', { pid: 1, tool: 'claude', label: 'x' })));
  assert.equal(r.log[0].host, null);
});

test('sessions: token.usage records usageTs, the envelope ts in epoch seconds', () => {
  const s = feed(snap(), [18, 19, 20].map(i => byId[i]));
  assert.equal(s.sessions[CODEX].usageTs, null);
  const u = feed(s, [byId[21]]);
  assert.equal(u.sessions[CODEX].usageTs, byId[21].ts);
  assert.equal(u.sessions[CODEX].usage, byId[21].data);
  const later = feed(u, [byId[22], byId[23]]);
  assert.equal(later.sessions[CODEX].usageTs, byId[21].ts, 'other kinds keep the usage time');
  const more = run(u, ev(mk(50, 'token.usage', 'charlie', { harness: 'codex', session_id: 'cccccccc-0000-4000-8000-000000000001', total_tokens: 1 })));
  assert.equal(more.sessions[CODEX].usageTs, 1796551400 + 50);
  const noTs = run(u, { type: 'event', id: 51, kind: 'token.usage', env: { ...byId[21], ts: 'soon' }, now: NOW });
  assert.equal(noTs.sessions[CODEX].usageTs, null, 'a non-numeric ts is not recorded');
});

test('reconnect: repeated snapshot and history after SSE events are idempotent', () => {
  const live = feed(snap(), events.slice(0, 25));
  // A repeated snapshot and its backfill describe the same sample, including
  // PW3's new optional worktree links in the dev snapshot fixture.
  const history = json('history-basic.json');
  for (const e of history.events) if (e.kind === 'host.sample') e.data = SNAP().hosts[e.host_id].latest_sample;
  const reconnect = (s, now) => {
    const a = run(s, { type: 'snapshot', body: SNAP(), now, seen: s.lastId });
    return run(a, { type: 'history', body: history, now });
  };
  const once = reconnect(live, NOW + 1000);
  const twice = reconnect(once, NOW + 2000);
  const thrice = reconnect(reconnect(twice, NOW + 3000), NOW + 4000);
  assert.deepEqual(twice, once);
  assert.deepEqual(thrice, once);
  const ids = once.log.map(l => l.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate log entries');
  assert.deepEqual(once.breaks.map(b => b.id), [26, 33]);
  assert.equal(once.lastId, 45);
  assert.deepEqual(once.pulses, live.pulses, 'backfill never adds pulses');
  assert.deepEqual([once.sessions[CODEX].turns, once.sessions[CODEX].compactions], [3, 1], 'turns and compactions are not counted twice');
  const clean = hist();
  assert.deepEqual(once.log, clean.log);
  assert.deepEqual(once.sessions, clean.sessions);
  assert.deepEqual(once.breaks, clean.breaks);
});

// ---- alignment with the committed P1 contract (p1-design.md at 37e50ad; compat report F1-F15)

test('F1 history: P1 flat envelopes (stored envelope + id + ts_ingest, no env wrapper) are applied', () => {
  const body = json('history-basic.json');
  assert.equal('env' in body.events[0], false, 'P1 shape: no wrapper');
  const s = hist();
  assert.equal(s.lastId, 45);
  assert.equal(s.log.length, 36);
  assert.deepEqual(s.breaks.map(b => b.id), [26, 33]);
  assert.deepEqual(s.hosts.bravo.sample, byId[35].data);
  assert.equal(s.sessions[CODEX].usage.total_tokens, 277000);
  assert.equal(s.sessions[CODEX].usageTs, byId[43].ts);
  assert.deepEqual(s.pulses, [], 'history never animates');
});

test('F1 SSE: an event action whose env is the flat P1 data (with id and ts_ingest) is applied', () => {
  const s = feed(snap(), [byId[12], byId[13]]);
  assert.deepEqual(s.log.map(l => l.id), [12, 13]);
  assert.deepEqual(s.pulses.map(p => [p.host, p.agent]), [['alpha', null], ['alpha', 'Coordinator']]);
});

test('F14 log entries keep ts_ingest (epoch seconds), null when absent or not finite', () => {
  const s = hist();
  const e13 = s.log.find(l => l.id === 13);
  assert.equal(e13.ts, byId[13].ts);
  assert.equal(e13.ts_ingest, byId[13].ts_ingest);
  const { ts_ingest, ...noIngest } = byId[12];
  assert.equal(feed(snap(), [noIngest]).log[0].ts_ingest, null);
  assert.equal(feed(snap(), [{ ...byId[12], ts_ingest: 'x' }]).log[0].ts_ingest, null);
});

test('F14 snapshot: stale_since (epoch seconds) is kept in seconds and converted to ms; anything else is null', () => {
  const s = snap();
  const sec = SNAP().hosts.echo.stale_since;
  assert.equal(typeof sec, 'number');
  assert.equal(s.hosts.echo.staleSince, sec);
  assert.equal(s.hosts.echo.staleSinceMs, sec * 1000);
  assert.equal(s.unknown.foxtrot.staleSinceMs, SNAP().hosts.foxtrot.stale_since * 1000);
  assert.equal(s.hosts.alpha.staleSince, null);
  assert.equal(s.hosts.alpha.staleSinceMs, null);
  const body = SNAP();
  body.hosts.echo.stale_since = '1796551260';
  const t = snap(withLive(), body);
  assert.equal(t.hosts.echo.staleSince, null);
  assert.equal(t.hosts.echo.staleSinceMs, null);
});

test('F6 snapshot re-poll updates only the host flags and never touches history', () => {
  const s = hist();
  const body = SNAP();
  Object.assign(body.hosts.alpha, { stale: true, stale_since: 1796551500.5, sample_fresh: false, offset_s: 2.5, latest_sample: null });
  Object.assign(body.hosts.echo, { stale: false, stale_since: null, sample_fresh: true });
  const t = run(s, { type: 'snapshot', body, now: NOW + 15000, seen: 45 });
  for (const k of ['log', 'breaks', 'sessions', 'pulses', 'lastId', 'machines']) assert.equal(t[k], s[k], k);
  assert.deepEqual([t.hosts.alpha.stale, t.hosts.alpha.staleSince, t.hosts.alpha.sampleFresh, t.hosts.alpha.offset, t.hosts.alpha.sample],
    [true, 1796551500.5, false, 2.5, null]);
  assert.deepEqual([t.hosts.echo.stale, t.hosts.echo.staleSince, t.hosts.echo.sampleFresh], [false, null, true]);
  assert.deepEqual([t.hosts.alpha.machine, t.hosts.alpha.hostId], ['alpha', 'alpha']);
  // The recovered host animates again; the newly stale one does not.
  const u = feed(t, [mk(50, 'proc.start', 'echo', { pid: 1, tool: 'claude', label: 'x' }), mk(51, 'proc.start', 'alpha', { pid: 2, tool: 'claude', label: 'y' })]);
  assert.deepEqual(u.pulses.map(p => p.host), ['echo']);
});

test('F8 host_id maps to a machine only through /snapshot machine_id (bravo-1 -> bravo)', () => {
  const s = snap();
  assert.equal(s.hostMap['bravo-1'], 'bravo');
  assert.equal('bravo-1' in s.hosts, false);
  const t = feed(s, [15, 16, 33].map(i => byId[i]));
  assert.deepEqual(t.log.map(l => [l.host, l.hostId]), [['bravo', 'bravo-1'], ['bravo', 'bravo-1'], ['bravo', 'bravo-1']]);
  assert.deepEqual(t.pulses.map(p => [p.host, p.hostId, p.agent]),
    [['bravo', 'bravo-1', 'builder-1'], ['bravo', 'bravo-1', 'reviewer-1'], ['bravo', 'bravo-1', null]]);
  const x = t.sessions['bravo-1|aaaaaaaa-0000-4000-8000-000000000003'];
  assert.deepEqual([x.host, x.hostId, x.agent], ['bravo', 'bravo-1', 'builder-1']);
});

test('F8 machine_id null puts the host in the "unknown machine" bucket keyed by host_id; its events reach no machine', () => {
  const s = snap();
  assert.equal('foxtrot' in s.hosts, false);
  assert.deepEqual(Object.keys(s.unknown), ['foxtrot']);
  assert.deepEqual([s.unknown.foxtrot.hostId, s.unknown.foxtrot.machine, s.unknown.foxtrot.stale], ['foxtrot', null, true]);
  const t = feed(s, [byId[41], mk(50, 'proc.start', 'foxtrot', { pid: 1, tool: 'claude', label: 'x' }),
    mk(51, 'gap', 'foxtrot', { from_seq: 1, to_seq: 2 }), mk(52, 'host.sample', 'foxtrot', { procs: [{ label: 'x', pids: [1] }] })]);
  assert.deepEqual(t.log.map(l => [l.host, l.hostId]), [[null, 'foxtrot'], [null, 'foxtrot'], [null, 'foxtrot']]);
  assert.deepEqual(t.breaks.map(b => [b.host, b.hostId]), [[null, 'foxtrot']]);
  assert.deepEqual(t.pulses, [], 'no machine, nothing to light');
  assert.deepEqual(t.unknown.foxtrot.sample, { procs: [{ label: 'x', pids: [1] }] });
  assert.equal(t.hosts, s.hosts);
});

test('F8 without a snapshot mapping an event never joins a machine, even when host_id equals a machine id', () => {
  const s = feed(withLive(), [byId[12], byId[13]]);
  assert.deepEqual(s.log.map(l => [l.host, l.hostId]), [[null, 'alpha'], [null, 'alpha']]);
  assert.deepEqual(s.pulses, []);
});

test('F8 a later snapshot that maps the host re-homes its log, breaks and sessions', () => {
  const s = run(withLive(), { type: 'history', body: json('history-basic.json'), now: NOW });
  assert.ok(s.log.every(l => l.host === null));
  const t = run(s, { type: 'snapshot', body: SNAP(), now: NOW, seen: 45 });
  const want = { 'bravo-1': 'bravo', foxtrot: null };
  assert.deepEqual(t.log.map(l => l.host), t.log.map(l => (l.hostId in want ? want[l.hostId] : l.hostId)));
  assert.deepEqual(t.breaks.map(b => b.host), ['alpha', 'bravo']);
  assert.equal(t.sessions[CODEX].host, 'charlie');
  assert.equal(t.lastId, 45);
  assert.deepEqual(t.log, hist().log, 'the log matches snapshot-then-history');
  // Card joins are not replayed: a Claude session's agent waits for its next session event.
  assert.equal(t.sessions['alpha|aaaaaaaa-0000-4000-8000-000000000001'].agent, null);
});

test('F8 the /live.json collector block is never read: a collector.host_id there maps nothing', () => {
  const body = liveBody();
  body.machines = body.machines.map(m => (m.id === 'alpha' ? { ...m, collector: { enabled: true, host_id: 'h-x' } } : m));
  const s = snap(run(initial(), { type: 'live', body, now: NOW }));
  assert.equal('collector' in s.machines.find(m => m.id === 'alpha'), false);
  const t = feed(s, [{ ...byId[12], host_id: 'h-x' }]);
  assert.deepEqual(t.log.map(l => [l.host, l.hostId]), [[null, 'h-x']]);
});

test('store_id: kept from the snapshot; a changed store_id is a reset before the snapshot applies', () => {
  const s = hist();
  assert.equal(s.storeId, STORE_ID);
  const same = run(s, { type: 'snapshot', body: SNAP(), now: NOW, seen: 45 });
  assert.equal(same.log, s.log);
  const body = { ...SNAP(), store_id: 'fedcba9876543210', last_id: 50 };
  const t = run(s, { type: 'snapshot', body, now: NOW, seen: 45 });
  assert.equal(t.storeId, 'fedcba9876543210');
  assert.deepEqual([t.log, t.breaks, t.sessions, t.lastId], [[], [], {}, 0]);
  assert.equal(t.hosts.echo.stale, true, 'the new snapshot still applies');
  assert.equal(t.machines, s.machines);
});

test('store_id: a snapshot last_id below the ids already seen is a reset', () => {
  const s = hist();
  const body = { ...SNAP(), last_id: 5 };
  assert.equal(run(s, { type: 'snapshot', body, now: NOW, seen: 45 }).lastId, 0);
  assert.equal(run(s, { type: 'snapshot', body, now: NOW }).lastId, 0, 'without seen, the store lastId is the mark');
  // The feed passes seen = its lastId when the request left, so SSE events applied meanwhile are no reset.
  const later = feed(s, [mk(46, 'proc.start', 'alpha', { pid: 1 })]);
  const t = run(later, { type: 'snapshot', body: SNAP(), now: NOW, seen: 45 });
  assert.equal(t.lastId, 46);
  assert.equal(t.log, later.log);
});

test('F7 heartbeats from history are skipped (only lastId moves)', () => {
  const s = snap();
  const hb = [1, 2, 3].map(i => mk(i, 'heartbeat', 'alpha', {}));
  const t = run(s, { type: 'history', body: { events: hb, next: 3 }, now: NOW });
  assert.equal(t.lastId, 3);
  for (const k of ['log', 'breaks', 'sessions', 'pulses', 'hosts', 'unknown']) assert.equal(t[k], s[k], k);
});

test('LH1b log retains only event-supplied join keys, independent of snapshot arrival', () => {
  const input = [
    mk(50, 'session.update', 'alpha', { harness: 'claude', pid: 42, name: 'lane-1', status: 'busy' }),
    mk(51, 'turn.end', 'charlie', { harness: 'codex', session_id: 'synthetic-turn' }),
    mk(52, 'gap', 'alpha', {}),
    mk(53, 'session.update', 'alpha', { harness: 'claude', name: 'lane-1' }),
  ];
  const before = run(withLive(), { type: 'history', body: { events: input }, now: NOW });
  assert.deepEqual(before.log.map(e => e.joinKey), [
    { hostId: 'alpha', harness: 'claude', pid: 42 },
    { hostId: 'charlie', harness: 'codex', sessionId: 'synthetic-turn' }, null, null,
  ]);
  assert.ok(before.log.every(e => !('agent' in e)), 'store never retains a snapshot-dependent resolved agent');
  const after = run(before, { type: 'snapshot', body: { ...SNAP(), last_id: 53 }, seen: 53 });
  const first = snap(withLive(), { ...SNAP(), last_id: 53 });
  const history = run(first, { type: 'history', body: { events: input }, now: NOW });
  assert.deepEqual(after.log, history.log);
  assert.deepEqual(feed(first, input).log, history.log, 'live and history retain identical structured evidence');
});
