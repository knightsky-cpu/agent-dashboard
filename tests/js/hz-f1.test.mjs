import test from 'node:test';
import assert from 'node:assert/strict';
import { graphModel } from '../../skill/assets/ops/js/dock.js';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';

const NOW = 2000000;
const record = (name, status = 'busy', extra = {}) => ({ name, status, kind: 'codex', provenance: 'reported', ...extra });
const proc = (label, pid, act = 'busy') => ({ label, pids: [pid], tool: 'codex', act, cpu: 4 });
const state = (agents = [], procs) => ({ machines: [{ id: 'alpha', name: 'Alpha', agents, unrecorded: [] }],
  hosts: { alpha: { sample: { procs } } }, hostMap: { 'source-1': 'alpha' }, log: [], pulses: [], hookAgents: {}, lastId: 0 });
const live = (s, now = NOW, previous = null) => graphModel(s, { live: true, now, previous });

// LG-208-N15: zero-clamps on the fade opacity.
test('HZ-F1 a return after a gap longer than the fade starts at opacity 0, never negative', () => {
  const s = state([record('lab')]);
  let model = live(s);
  s.machines[0].agents[0].status = 'idle';
  model = live(s, NOW, model.selection);
  model = live(s, NOW + 60500, model.selection);
  assert.equal(model.agents[0].phase, 'leaving');
  assert.equal(model.selection.byId[model.agents[0].id].opacity, .5);
  // Next render is more than FADE after the deadline, with the agent busy again.
  s.machines[0].agents[0].status = 'busy';
  model = live(s, NOW + 64000, model.selection);
  assert.equal(model.agents.length, 1);
  assert.equal(model.agents[0].phase, 'entering');
  assert.equal(model.agents[0].opacity, 0, 'a long gap is the start of a fresh fade-in');
  assert.ok(Object.values(model.selection.byId).every(a => a.opacity >= 0 && a.opacity <= 1));
  // The fresh fade-in is anchored at the return, not pushed into the future by an unclamped gap.
  model = live(s, NOW + 64500, model.selection);
  assert.equal(model.agents[0].opacity, .5, 'half a fade after the return is half opaque');
});
test('HZ-F1 a render earlier than the node\'s birth never draws a negative opacity', () => {
  const s = state([record('lab')]);
  let model = live(s, NOW + 5000);
  model = live(s, NOW, model.selection);
  assert.ok(model.agents[0].opacity >= 0 && model.agents[0].opacity <= 1, 'opacity ' + model.agents[0].opacity);
  assert.ok(Object.values(model.selection.byId).every(a => a.opacity >= 0 && a.opacity <= 1));
});

// LG-209-F2: the graph status follows liveStatus for an unknown act.
test('HZ-F1 an exact group with an unknown act reads idle, like liveStatus', () => {
  const s = state([record('lab', 'busy')], [proc('lab', 42, 'busy')]);
  const first = live(s);
  s.hosts.alpha.sample.procs[0].act = 'zzz';
  const model = live(s, NOW + 1000, first.selection);
  assert.equal(model.agents[0].status, 'idle');
  const waiting = state([record('lab', 'wait')], [proc('lab', 42, 'busy')]);
  const w1 = live(waiting);
  waiting.hosts.alpha.sample.procs[0].act = 'zzz';
  assert.equal(live(waiting, NOW + 1000, w1.selection).agents[0].status, 'wait', 'a recorded wait still holds');
});

// LC-214-F8b: an explicit cap on state.sessions, newest-seen kept.
test('HZ-F1 thousands of live sessions inside the lifetime are capped, keeping the newest seen', () => {
  const NOW_MS = 1800000000000;
  const ev = (id, session, ms) => ({ id, kind: 'token.usage', host_id: 'alpha', ts: ms / 1000, ts_ingest: ms / 1000,
    provenance: 'observed', data: { harness: 'codex', session_id: session, total_tokens: 1, last_input_tokens: 1, context_window: 100 } });
  let s = initial();
  for (let i = 1; i <= 1200; i++) s = reduce(s, { type: 'event', id: i, env: ev(i, `s-${i}`, NOW_MS + i), now: NOW_MS + i });
  const keys = Object.keys(s.sessions);
  assert.equal(keys.length, 500);
  assert.ok(keys.includes('alpha|s-1200') && keys.includes('alpha|s-701'), 'the newest are kept');
  assert.ok(!keys.includes('alpha|s-700') && !keys.includes('alpha|s-1'), 'the oldest are dropped');
});

// AC1-A3 and CX1-1: equal times keep the reading seen first.
const claudeReading = pct => ({ provider: 'claude', source: 'command', account: { state: 'signed_in' },
  meters: [{ group: 'weekly', label: 'all', window: '7d', used_percent: pct }], read_at: 1800000000, attempt_at: 1800000000 });
test('HZ-F1 two Claude readings with identical times keep the first (40, not 70), in either order', () => {
  const base = { ...initial(), machines: [{ id: 'alpha', name: 'Alpha' }] };
  const hosts = { w: { machine_id: 'alpha', accounts: {} } };
  const snap = (s, r) => reduce(s, { type: 'snapshot', now: 1800000000000, body: { hosts: { w: { ...hosts.w, accounts: { claude: { command: r } } } } } });
  let s = snap(snap(base, claudeReading(40)), claudeReading(70));
  assert.equal(s.claudeAccounts.alpha.command.meters[0].used_percent, 40);
  s = snap(snap(base, claudeReading(70)), claudeReading(40));
  assert.equal(s.claudeAccounts.alpha.command.meters[0].used_percent, 70);
});
const codexUsage = pct => ({ harness: 'codex', observed_at: 1800000000, rate_limits: { primary: { window_minutes: 10080, used_percent: pct } } });
test('HZ-F1 two Codex readings with the same read_at keep the first', () => {
  const base = { ...initial(), machines: [{ id: 'alpha', name: 'Alpha' }] };
  let s = reduce(base, { type: 'snapshot', now: 1800000000000, body: { hosts: { w: { machine_id: 'alpha' } } } });
  const ev = (id, pct) => reduce(s, { type: 'event', id, now: 1800000000000, env: { kind: 'token.usage', host_id: 'w', ts: 1800000000, data: codexUsage(pct) } });
  s = ev(1, 30);
  s = reduce(s, { type: 'event', id: 2, now: 1800000000000, env: { kind: 'token.usage', host_id: 'w', ts: 1800000000, data: codexUsage(80) } });
  assert.equal(s.codexAccounts.alpha.weekly.used_percent, 30);
});

// CX1-3: a millisecond resets_at is dropped like the command path.
test('HZ-F1 a Codex passive resets_at in milliseconds is dropped, not shown as a far-future reset', () => {
  const base = { ...initial(), machines: [{ id: 'alpha', name: 'Alpha' }] };
  let s = reduce(base, { type: 'snapshot', now: 1800000000000, body: { hosts: { w: { machine_id: 'alpha' } } } });
  const data = { harness: 'codex', observed_at: 1800000000, rate_limits: { primary: { window_minutes: 10080, used_percent: 50, resets_at: 1.7e12 } } };
  s = reduce(s, { type: 'event', id: 1, now: 1800000000000, env: { kind: 'token.usage', host_id: 'w', ts: 1800000000, data } });
  assert.equal(s.codexAccounts.alpha.weekly.used_percent, 50);
  assert.equal('resets_at' in s.codexAccounts.alpha.weekly, false);
  const ok = { ...data, observed_at: 1800000001, rate_limits: { primary: { window_minutes: 10080, used_percent: 51, resets_at: 1.8e9 } } };
  s = reduce(s, { type: 'event', id: 2, now: 1800000000000, env: { kind: 'token.usage', host_id: 'w', ts: 1800000001, data: ok } });
  assert.equal(s.codexAccounts.alpha.weekly.resets_at, 1.8e9);
});

// PV1-1: the fake DOM returns browser-shaped NodeLists by default.
import { dom as boardDom } from './board-dom.mjs';
test('HZ-F1 PV1-1 the board fake returns NodeList-shaped query results by default', () => {
  const x = boardDom();
  x.el.innerHTML = '<p class="a"></p><p class="a"></p>';
  const list = x.el.querySelectorAll('p');
  assert.equal(list.length, 2);
  assert.equal(typeof list.find, 'undefined', 'a NodeList has no Array.find');
  assert.equal(typeof list.map, 'undefined');
  assert.equal(typeof list.forEach, 'function');
  assert.equal([...list].length, 2);
  assert.ok(Array.isArray(boardDom({ nodeLists: false }).el.querySelectorAll('p')), 'opt-out still returns arrays');
});

// AI1-F3: a closer stamped the same instant as the wait, with a higher id, still closes it.
import { hookMachines } from '../../skill/assets/ops/js/store.js';
{
  const AN = 100000000;
  const run = (s, a) => reduce(s, a, {});
  const ev = (id, kind = 'approval.wait', extra = {}) => ({ id, kind, host_id: 'wire-a', ts: 99900, ts_ingest: 99900, provenance: 'observed',
    data: { harness: 'claude', session_id: 'session-1', hook_pid: 101, tool_name: 'Read', ...extra } });
  const snap = (attention, attention_closers = [], last_id = 1000) => ({ store_id: 'store-a', last_id,
    hosts: { 'wire-a': { machine_id: 'alpha' } }, attention, attention_closers });
  const load = body => run({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [] }] }, { type: 'snapshot', body, now: AN });
  const waiting = s => hookMachines(s)[0].agents.some(a => a.badge?.text === 'Waiting for approval');
  test('HZ-F1 AI1-F3 a snapshot closer with the wait\'s own timestamp and a higher id closes the wait', () => {
    const s = load(snap([ev(1)], [{ wait_id: 1, closer_id: 900, closer_ts: 99900 }]));
    assert.equal(waiting(s), false);
    assert.equal(s.awaiting.length, 0);
    assert.equal(s.attentionClosers.length, 1);
  });
  test('HZ-F1 AI1-F3 a live closer with the wait\'s own timestamp and a higher id closes the wait', () => {
    let s = load(snap([ev(1)]));
    assert.equal(s.awaiting.length, 1);
    const closer = ev(1001, 'tool.end');
    s = run(s, { type: 'event', id: closer.id, env: closer, now: AN });
    assert.equal(s.awaiting.length, 0);
    assert.deepEqual(s.attentionClosers.map(c => [c.wait_id, c.closer_id, c.closer_ts]), [[1, 1001, 99900]]);
    assert.equal(waiting(s), false);
  });
  test('HZ-F1 AI1-F3 one tick older still cannot close the wait', () => {
    let s = load(snap([ev(1)], [{ wait_id: 1, closer_id: 900, closer_ts: 99899 }]));
    assert.equal(s.awaiting.length, 1);
    s = run(s, { type: 'event', id: 1001, env: { ...ev(1001, 'tool.end'), ts: 99899 }, now: AN });
    assert.equal(s.awaiting.length, 1);
  });
}

// SP2-1: a closed minute is measured (0 events) only when the wire reported a sample or an event in it.
import * as spectrum from '../../skill/assets/ops/js/spectrum.js';
{
  const SNOW = 3600500;
  const quietWire = () => ({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [], unrecorded: [] }],
    hosts: { alpha: {} }, hostMap: { wire: 'alpha' }, activitySince: { wire: 3400 },
    activity: { wire: [[3480, 3]] }, busySamples: { wire: [[3540, 4, 2]] } });
  const minute = (m, bucket) => m.rows[0].minutes.find(x => x.bucket === bucket);
  test('HZ-F1 SP2-1 a closed minute with no sample and no event stays a gap, one with either is measured', () => {
    const m = spectrum.buildSpectrum(quietWire(), null, SNOW);
    assert.equal(minute(m, 3420).events, null, 'no sample and no event: a gap, not a zero');
    assert.equal(minute(m, 3420).busy, null);
    assert.equal(minute(m, 3480).events, 3, 'an event minute is measured');
    assert.deepEqual([minute(m, 3540).events, minute(m, 3540).busy], [0, 2], 'a sampled minute with no events is a measured zero');
  });
}

// SP4-236 m1..m3: live Spectrum model and twinkle test gaps.
{
  const LNOW = 3600000;
  const live = () => ({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [], unrecorded: [] }],
    hostMap: { wire: 'alpha', other: 'alpha' }, hosts: { alpha: { offset: 0 } } });
  const scene = (s, now = LNOW, reduced = false) => spectrum.layoutSpectrum(spectrum.buildLiveSpectrum(s, now), 1440, 900, now, reduced, now);
  const liveEvent = (id, ts = 3595, ingest = 3599) => ({ type: 'event', id, kind: 'session.start', now: LNOW,
    env: { kind: 'session.start', host_id: 'wire', ts, ts_ingest: ingest, data: {}, provenance: 'observed' } });

  // m1: the model draws one point per event id, even when rows repeat in one wire or across wires of one machine.
  test('HZ-F1 SP4-236m1 the live model draws one point per event id however the rows repeat', () => {
    const s = live();
    s.streamActivity = { wire: [[3595, 'session.start', 7], [3595, 'session.start', 7], [3596, 'tool.end', 8]],
      other: [[3595, 'session.start', 7], [3597, 'subagent.start', 9]] };
    const model = spectrum.buildLiveSpectrum(s, LNOW);
    assert.deepEqual(model.rows[0].events.map(e => e[2]), [7, 8, 9]);
    assert.deepEqual(model.events.map(e => e.id), [7, 8, 9]);
    assert.deepEqual(scene(s).ridges[0].points.map(p => p.id).sort((x, y) => x - y), [7, 9], 'start kinds only; the repeated id once');
  });
  // m1: through the store, a repeated or replayed id is one row (live echo and history echo).
  test('HZ-F1 SP4-236m1 the store keeps one stream row for a repeated or replayed event id', () => {
    let s = reduce(live(), liveEvent(5), {});
    s = reduce(s, liveEvent(5), {});
    s = reduce(s, { type: 'history', now: LNOW, body: { events: [{ ...liveEvent(5).env, id: 5 }] } }, {});
    assert.deepEqual(s.streamActivity.wire, [[3595, 'session.start', 5]]);
    assert.equal(scene(s).ridges[0].points.length, 1);
  });

  // m3: only events at or before the model's now are drawn.
  test('HZ-F1 SP4-236m3 an event after now is not drawn, one at now or just before is', () => {
    const s = live();
    s.streamActivity = { wire: [[3599.9, 'session.start', 1], [3600, 'session.start', 2], [3600.1, 'session.start', 3]] };
    const model = spectrum.buildLiveSpectrum(s, LNOW);
    assert.deepEqual(model.rows[0].events.map(e => e[2]), [1, 2]);
    assert.deepEqual(model.events.map(e => e.id), [1, 2]);
    assert.deepEqual(scene(s).ridges[0].points.map(p => p.id).sort((x, y) => x - y), [1, 2]);
  });

  // m2: the twinkle floor is .55 and its ceiling 1, over one full 1.6 s period.
  test('HZ-F1 SP4-236m2 the twinkle strength spans exactly .55 to 1 over a 1.6 s period', () => {
    const s = live(); s.streamActivity = { wire: [[3597, 'session.start', 1]] };
    const model = spectrum.buildLiveSpectrum(s, LNOW);
    const values = [];
    for (let t = 0; t < 1600; t += 10) values.push(spectrum.layoutSpectrum(model, 1440, 900, LNOW + 1000 + t, false, LNOW + 1000 + t).ridges[0].points[0].strength);
    assert.ok(Math.min(...values) < .5501, 'the dimmest phase reaches the .55 floor');
    assert.ok(Math.min(...values) >= .55 - 1e-12, 'never dimmer than the floor');
    assert.ok(Math.max(...values) > .9999 && Math.max(...values) <= 1 + 1e-12, 'the brightest phase reaches 1');
  });
}

// SP4b-M26M33M11: focus restore after a card patch, and the live arrival window edge.
import * as boardView from '../../skill/assets/ops/js/board.js';
import { dom as fixDom, fire as fixFire } from './ops-fix-dom.mjs';
{
  const cardState = order => ({ ...initial(), machines: [{ id: 'alpha', name: 'alpha', agents:
    order.map(([name, status]) => ({ name, kind: 'codex', status, procs: [] })), unrecorded: [] }], hosts: { alpha: {} } });
  const A = ['lane-a', 'busy'], B = ['lane-b', 'busy'], O1 = ['lane-c', 'off'], O2 = ['lane-d', 'idle'];
  function mountedCard(view) {
    const x = fixDom(); let id = 0;
    x.el.clientWidth = 669; x.el.clientHeight = 700;
    x.doc.defaultView.setTimeout = () => ++id; x.doc.defaultView.clearTimeout = () => {};
    const handle = view.mount(x.el, { now: () => 3600000, reducedMotion: () => true, openInspector() {} });
    handle.render(cardState([A, B, O1, O2]));
    const isSpectrum = view === spectrum;
    fixFire(x.el.querySelector(isSpectrum ? '[data-spectrum-key="alpha"]' : '[data-board-key="machine:alpha"]'), 'click');
    return { ...x, handle, content: x.el.querySelector(isSpectrum ? '[data-spectrum-card]' : '[data-board-card]') };
  }
  for (const [name, view] of [['Board', boardView], ['Spectrum', spectrum]]) {
    // M26: the focused Inspect button follows its agent when a re-render reorders the rows.
    test(`HZ-F1 SP4b-M26 ${name} focus stays on the same agent's Inspect button when the rows reorder`, () => {
      const x = mountedCard(view);
      try {
        const buttons = () => [...x.content.querySelectorAll('[data-board-inspect]')];
        const target = buttons().find(b => b.parentNode.querySelector('b').textContent === 'lane-a');
        const key = target.dataset.boardInspect; target.focus();
        assert.equal(x.doc.activeElement, target);
        x.handle.render(cardState([B, A, O1, O2]));
        assert.equal(x.doc.activeElement.dataset.boardInspect, key, 'focus is on the same agent after the reorder');
        assert.equal(x.doc.activeElement.parentNode.querySelector('b').textContent, 'lane-a');
      } finally { x.handle.destroy(); }
    });
    // M33: the focused off-toggle is still focused after a patch that changes the card.
    test(`HZ-F1 SP4b-M33 ${name} the focused idle/off toggle keeps focus after a patch that changes the card`, () => {
      const x = mountedCard(view);
      try {
        const toggle = x.content.querySelector('[data-board-off-toggle]'); toggle.focus();
        x.handle.render(cardState([A, B, O1, ['lane-d', 'off']]));
        const after = x.content.querySelector('[data-board-off-toggle]');
        assert.ok(after && x.doc.activeElement === after, 'the toggle holds focus');
      } finally { x.handle.destroy(); }
    });
  }

  // M11: the live model keeps events up to 3 s before the 90 s window (their waves reach in); older ones are dropped.
  test('HZ-F1 SP4b-M11 the live row keeps an event exactly 3 s before the window edge and drops one just older', () => {
    const LNOW = 3600000, first = 3600 - 90;
    const s = { ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [], unrecorded: [] }],
      hostMap: { wire: 'alpha' }, hosts: { alpha: { offset: 0 } } };
    s.streamActivity = { wire: [[first - 3.001, 'session.start', 1], [first - 3, 'session.start', 2], [first - .001, 'session.start', 3], [first, 'session.start', 4]] };
    const model = spectrum.buildLiveSpectrum(s, LNOW);
    assert.deepEqual(model.rows[0].events.map(e => e[2]), [2, 3, 4], 'the 3 s margin is inclusive');
    assert.deepEqual(model.events.map(e => e.id), [4], 'only events inside the window are drawn points');
  });
}

// BC1-R3: snapshot handoffs from a presence-only host are filtered, new and already retained.
{
  const PNOW = 1000000;
  const handoff = (id, host) => ({ id, kind: 'handoff', host_id: host, provenance: 'observed', ts: PNOW / 1000 + id, ts_ingest: PNOW / 1000 + id,
    data: { from_pid: 42, from_tool: 'claude', to: 'beta', label: 'build-lane-1' } });
  const base = () => ({ ...initial(), machines: ['alpha', 'beta'].map(id => ({ id, name: id, agents: [], unrecorded: [] })),
    presenceMachines: [{ id: 'phone', name: 'Phone', agents: [] }], hostMap: { wire: 'alpha' }, hosts: { alpha: {} } });
  const hosts = { wire: { machine_id: 'alpha' }, wirep: { machine_id: 'phone' } };
  const snapshot = (s, handoffs, last = 10) => reduce(s, { type: 'snapshot', seen: last, body: { last_id: last, hosts, handoffs } });
  test('HZ-F1 BC1-R3 a snapshot drops handoffs from a presence-only host and keeps the machine ones', () => {
    const s = snapshot(base(), [handoff(1, 'wire'), handoff(2, 'wirep'), handoff(3, 'wire')]);
    assert.deepEqual(s.handoffs.map(e => e.id).sort((a, b) => a - b), [1, 3]);
    assert.ok(s.handoffs.every(e => e.host_id === 'wire'));
  });
  test('HZ-F1 BC1-R3 a handoff already retained from a host that later maps to presence is dropped by the next snapshot', () => {
    const before = reduce(base(), { type: 'snapshot', seen: 5, body: { last_id: 5, hosts: { wire: { machine_id: 'alpha' } }, handoffs: [] } });
    const kept = { ...before, handoffs: [handoff(1, 'wirep'), handoff(2, 'wire')] };
    const s = snapshot(kept, []);
    assert.deepEqual(s.handoffs.map(e => e.id), [2]);
  });
}

// BC1-R5: a link whose two ends are the same point draws neither a curve nor an arrowhead.
{
  const drawn = chainLinks => {
    const agents = [{ name: 'builder-1', kind: 'codex', status: 'busy', procs: [] }];
    const model = boardView.buildBoard({ machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff', agents, unrecorded: [] }],
      hosts: { alpha: {} }, log: [], pulses: [] }, 1000000);
    const G = boardView.layoutBoard(model, 669, 700);
    const [a, b] = [G.rows[0].nodes[0], G.rows[0].nodes[1]];
    G.chainLinks = chainLinks(a, b);
    const calls = [], g = new Proxy({}, { get: (_, k) => k === 'measureText' ? () => ({ width: 0 }) : (...args) => { calls.push(k); return undefined; },
      set: () => true });
    boardView.drawBoard(g, model, G, 1000000, true);
    return calls;
  };
  const link = (from, to) => ({ from, to, color: '#00e5ff', stale: false, declared: true, inferred: false, text: 'build lane-1', labelAt: null, lanes: ['lane-1'], ids: [1] });
  test('HZ-F1 BC1-R5 a link between two different stage points draws one curve and one arrowhead', () => {
    const none = drawn(() => []), calls = drawn((a, b) => [link(a, b)]);
    const count = (list, name) => list.filter(c => c === name).length;
    assert.equal(count(calls, 'bezierCurveTo') - count(none, 'bezierCurveTo'), 1);
    assert.equal(count(calls, 'closePath') - count(none, 'closePath'), 1, 'the arrowhead is a closed triangle');
    const upright = drawn(a => [link(a, { ...a, y: a.y + 60 })]);
    assert.equal(count(upright, 'bezierCurveTo') - count(none, 'bezierCurveTo'), 1, 'same stage, different machine row, is still drawn');
    assert.equal(count(upright, 'closePath') - count(none, 'closePath'), 1);
  });
  test('HZ-F1 BC1-R5 a link whose two ends are the same stage point draws no curve and no arrowhead', () => {
    const none = drawn(() => []);
    for (const calls of [drawn(a => [link(a, a)]), drawn(a => [link(a, { ...a })])]) {
      assert.equal(calls.filter(c => c === 'bezierCurveTo').length, none.filter(c => c === 'bezierCurveTo').length, 'no curve');
      assert.equal(calls.filter(c => c === 'closePath').length, none.filter(c => c === 'closePath').length, 'no arrowhead');
    }
  });
}

// PW4-N1: buildBoard reads the pulse list once per log event, not twice.
{
  const PW_NOW = 1000000;
  const agent = { name: 'lane-1', kind: 'codex', status: 'busy', procs: [], hooks: [{ key: 'hook-1', currentTool: 'Read' }], hookKeys: ['hook-1'] };
  const scene = (events, pulses) => ({ machines: [{ id: 'alpha', name: 'Alpha', color: '#00e5ff', agents: [{ ...agent }], unrecorded: [] }],
    hosts: { alpha: { sample: { procs: [{ label: 'lane-1' }] } } }, pulses, breaks: [], log: events, hookAgents: {} });
  const event = id => ({ id, kind: 'tool.start', host: 'alpha', ts: PW_NOW / 1000 - 5, ts_ingest: PW_NOW / 1000 - 5, provenance: 'observed',
    joinKey: { hookKey: 'hook-1' }, hook: { tool_name: 'Read' } });
  const counted = list => { const stats = { reads: 0 };
    return { stats, list: new Proxy(list, { get(t, k, r) { if (typeof k === 'string' && /^\d+$/.test(k)) stats.reads++; return Reflect.get(t, k, r); } }) }; };
  test('HZ-F1 PW4-N1 the pulse list is read once per log event', () => {
    const E = 40, P = 30;
    const pulses = Array.from({ length: P }, (_, i) => ({ id: 100000 + i, at: PW_NOW - 100, host: 'alpha' }));
    const c = counted(pulses);
    boardView.buildBoard(scene(Array.from({ length: E }, (_, i) => event(i + 1)), c.list), PW_NOW);
    assert.ok(c.stats.reads >= E * P, 'every pulse is still examined for each event');
    assert.ok(c.stats.reads <= E * P + E, 'reads: ' + c.stats.reads + ' (one scan per event; two would be ' + 2 * E * P + ')');
  });
  test('HZ-F1 PW4-N1 the single scan still sets the flash, the tool and the newest flare time', () => {
    const pulses = [{ id: 7, at: PW_NOW - 200, host: 'alpha' }, { id: 7, at: PW_NOW - 900, host: 'alpha' }, { id: 8, at: PW_NOW - 100, host: 'alpha' }];
    const pod = m => m.rows[0].pods[0];
    let m = boardView.buildBoard(scene([event(7)], pulses), PW_NOW);
    assert.equal(pod(m).flash, true, 'a pulse under 650 ms old flashes');
    assert.equal(pod(m).flareAt, PW_NOW - 200, 'the newest pulse of this event, not of another event');
    m = boardView.buildBoard(scene([event(7)], [pulses[1]]), PW_NOW);
    assert.equal(pod(m).flash, false, 'a pulse over 650 ms old does not flash');
    assert.equal(pod(m).flareAt, PW_NOW - 900, 'but it is still the flare time');
    m = boardView.buildBoard(scene([event(7)], [{ id: 7, at: PW_NOW + 50, host: 'alpha' }]), PW_NOW);
    assert.equal(pod(m).flash, false, 'a pulse in the future does not flash');
  });
}

// FP1b-2: two slots whose fetch boundary is not a function each own a separate source (the sentinel is never shared).
// The source lives in accounts-panel.js; only its public mounts are used here, and no source file is changed.
import { mountAccountsChip, mountAccountsPanel } from '../../skill/assets/ops/js/accounts-panel.js';
{
  const ctxOf = fetchJSON => {
    const calls = { si: [], ci: [] };
    return { calls, ctx: { fetchJSON, getState: () => initial(), subscribe: () => () => {}, keepPlace: f => f(),
      setInterval: (f, ms) => { calls.si.push(ms); return calls.si.length; }, clearInterval: id => calls.ci.push(id),
      setTimeout: () => 1, clearTimeout() {} } };
  };
  for (const bad of [undefined, 'not a function', null]) {
    test(`HZ-F1 FP1b-2 two slots with an invalid fetchJSON (${String(bad)}) poll and release separately`, () => {
      const a = ctxOf(bad), b = ctxOf(bad), elA = fixDom().el, elB = fixDom().el;
      const chip = mountAccountsChip(elA, a.ctx), panel = mountAccountsPanel(elB, b.ctx);
      try {
        assert.deepEqual([a.calls.si.length, b.calls.si.length], [1, 1], 'each slot owns its own poller, none is shared');
        panel.destroy();
        assert.equal(b.calls.ci.length, 1, 'the second slot\'s own source is released with it');
        assert.equal(a.calls.ci.length, 0, 'the first slot\'s source is untouched');
        chip.destroy();
        assert.equal(a.calls.ci.length, 1, 'the first slot releases its own source');
      } finally { chip.destroy(); panel.destroy(); }
    });
  }
  test('HZ-F1 FP1b-2 slots sharing one valid fetchJSON still share a single source', () => {
    const fetchJSON = async () => ({ enabled: false }), a = ctxOf(fetchJSON), b = ctxOf(fetchJSON);
    const chip = mountAccountsChip(fixDom().el, a.ctx), panel = mountAccountsPanel(fixDom().el, b.ctx);
    try { assert.equal(a.calls.si.length + b.calls.si.length, 1, 'one poller for the shared boundary'); }
    finally { panel.destroy(); chip.destroy(); }
  });
}

// LG3-211-F3: a hand-off that reaches a node mid-fade reverses the fade and moves the wake-up (B2, B3).
{
  const T0 = 2000000;
  const two = () => {
    const s = { ...initial(), machines: [
      { id: 'alpha', name: 'Alpha', agents: [record('sender')], unrecorded: [] },
      { id: 'beta', name: 'Beta', agents: [record('lane-1')], unrecorded: [] }],
    hosts: { alpha: {}, beta: {} }, hostMap: { 'source-1': 'alpha', 'source-2': 'beta' } };
    return s;
  };
  const handoffAt = (s, id, at) => reduce(s, { type: 'event', id, now: at, env: { kind: 'handoff', host_id: 'source-1',
    ts: at / 1000, ts_ingest: at / 1000, provenance: 'observed', data: { from_pid: 42, from_tool: 'codex', to: 'beta', label: 'lane-1' } } });
  const prepared = () => {
    let s = two();
    let model = live(s, T0);
    s.machines[1].agents[0].status = 'idle';
    model = live(s, T0, model.selection);
    model = live(s, T0 + 60500, model.selection);
    const lane = () => Object.values(model.selection.byId).find(a => a.name === 'lane-1');
    return { s, model, lane, get m() { return model; }, set m(v) { model = v; } };
  };
  test('HZ-F1 LG3-211-F3 a hand-off reaching a node mid-fade reverses the fade from its current opacity (B2)', () => {
    const p = prepared();
    assert.equal(p.lane().phase, 'leaving');
    assert.equal(p.lane().opacity, .5);
    p.s = handoffAt(p.s, 1, T0 + 60500);
    p.m = live(p.s, T0 + 60500, p.m.selection);
    assert.equal(p.lane().phase, 'entering', 'the fade now runs the other way');
    assert.equal(p.lane().opacity, .5, 'it starts from the opacity it had reached');
    p.m = live(p.s, T0 + 60750, p.m.selection);
    assert.equal(p.lane().opacity, .75, 'and rises, instead of continuing to fade out');
    assert.equal(p.lane().leavingAt, T0 + 60500 + 60000);
  });
  test('HZ-F1 LG3-211-F3 the wake-up after such a hand-off is the end of the fade-in, then the new deadline (B3)', () => {
    const p = prepared();
    p.s = handoffAt(p.s, 1, T0 + 60500);
    p.m = live(p.s, T0 + 60500, p.m.selection);
    assert.equal(p.m.selection.fading, true);
    assert.equal(p.m.selection.nextAt, T0 + 60500 + 500, 'wake when the reversed fade-in is complete');
    p.m = live(p.s, T0 + 61000, p.m.selection);
    assert.equal(p.lane().phase, 'steady');
    assert.equal(p.m.selection.fading, false);
    assert.equal(p.m.selection.nextAt, T0 + 60500 + 60000, 'then at the extended deadline, not the old one');
  });
  test('HZ-F1 LG3-211-F3 the wake-up is recalculated from the reversed fade, not kept from the first pass (B3)', () => {
    const p = prepared();
    p.m = live(p.s, T0 + 60750, p.m.selection);
    assert.equal(p.lane().opacity, .25);
    p.s = handoffAt(p.s, 1, T0 + 60750);
    p.m = live(p.s, T0 + 60750, p.m.selection);
    assert.equal(p.lane().phase, 'entering');
    assert.equal(p.m.selection.nextAt, T0 + 60750 + 750, 'the fade-in is three quarters to go, not the old fade-out end');
  });
  test('HZ-F1 LG3-211-F3 a hand-off too old to revive the node leaves it leaving, with the fade-out wake-up (B3)', () => {
    const p = prepared();
    p.s = handoffAt(p.s, 1, T0);
    p.m = live(p.s, T0 + 60500, p.m.selection);
    assert.equal(p.lane().phase, 'leaving');
    assert.equal(p.lane().opacity, .5);
    assert.equal(p.m.selection.nextAt, T0 + 60000 + 1000);
  });
}
