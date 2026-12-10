import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, reduce, hookMachines } from '../../skill/assets/ops/js/store.js';
import { createFeed } from '../../skill/assets/ops/js/feed.js';

const NOW = 100000000;
const run = (s, a) => reduce(s, a, {});
const event = (id, kind = 'approval.wait', extra = {}) => ({ id, kind, host_id: 'wire-a',
  ts: 99900 + id, ts_ingest: 99900 + id, provenance: 'observed',
  data: { harness: 'claude', session_id: 'session-1', hook_pid: 101, tool_name: 'Read', ...extra } });
const snap = (attention = [event(1)], attention_closers = [], last_id = 1000) => ({ store_id: 'store-a', last_id,
  hosts: { 'wire-a': { machine_id: 'alpha' } }, attention, attention_closers });
const load = body => run({ ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [] }] }, { type: 'snapshot', body, now: NOW });
const waiting = s => hookMachines(s)[0].agents.some(a => a.badge?.text === 'Waiting for approval');

test('AI1 D1 actual fresh feed backfills past 400 vitals ids and keeps approval badge', async () => {
  let state = { ...initial(), machines: [{ id: 'alpha', name: 'Alpha', agents: [] }] };
  const paths = [];
  const feed = createFeed({ fetch: async path => { paths.push(path); return { ok: true, json: async () =>
    path === '/snapshot' ? snap() : path.startsWith('/history') ? { events: Array.from({length:400}, (_,i) =>
      ({ ...event(601+i, 'host.vitals'), data: {} })), next: 1000 } : { machines: [] } }; },
    EventSource: class { addEventListener() {} close() {} }, onAction: a => { if (a.type !== 'live') state = run(state, a); },
    now: () => NOW, withKey: p => p, setTimeout: () => 1, clearTimeout() {} });
  feed.start();
  for (let i=0;i<30;i++) await Promise.resolve();
  feed.stop();
  assert.ok(paths.includes('/history?since=600&limit=1000'));
  assert.equal(state.lastId, 1000);
  assert.equal(waiting(state), true);
  assert.equal(state.awaiting[0].id, 1);
});

test('AI1 snapshot closer clears old wait without advancing feed cursor or adding log entries', () => {
  const s = load(snap([event(1)], [{wait_id:1, closer_id:900, closer_ts:99999}]));
  assert.equal(waiting(s), false);
  assert.equal(s.lastId, 0);
  assert.deepEqual(s.log, []);
});

test('AI1 live closer wins over a stale repeated snapshot; unrelated scopes never close', () => {
  let s = load(snap());
  for (const data of [{session_id:'session-2'}, {harness:'codex'}, {agent_id:'child-1'}]) {
    const e = event(s.lastId+1001, 'tool.start', data);
    s = run(s, {type:'event', id:e.id, env:e, now:NOW});
    assert.equal(waiting(s), true);
  }
  const e = event(5000, 'tool.end');
  s = run(s, {type:'event', id:e.id, env:e, now:NOW});
  assert.equal(waiting(s), false);
  s = run(s, {type:'snapshot', body:snap(), seen:0, now:NOW});
  assert.equal(waiting(s), false);
  assert.deepEqual(run(s, {type:'reset'}).attention, []);
});

test('AI1 snapshot attention expires, resets on store restart and rehomes when mapping arrives', () => {
  let s = load({...snap(), hosts:{}});
  assert.equal(s.awaiting.length, 1);
  s = run(s, {type:'snapshot', body:snap(), now:NOW});
  assert.equal(waiting(s), true);
  s = run(s, {type:'snapshot', body:snap([]), now:NOW});
  assert.equal(waiting(s), false);
  s = run(s, {type:'snapshot', body:{...snap([]), store_id:'store-b'}, now:NOW});
  assert.deepEqual(s.attention, []);
});

test('AI1 snapshot wait arriving after its live closer stays answered in both badge and inbox state', () => {
  let s = load(snap([]));
  const e = event(1001, 'tool.end');
  s = run(s, {type:'event',id:e.id,env:e,now:NOW});
  s = run(s, {type:'snapshot',body:snap(),seen:0,now:NOW});
  assert.equal(waiting(s),false);
  assert.equal(s.attentionClosers.find(c=>c.wait_id===1)?.closer_id,1001);
});

test('AI1 snapshot kind fields preserve lowercase structured error types', () => {
  const s = load(snap([event(1,'turn.stop',{ok:false,error_type:'tool-error'})]));
  assert.equal(s.attention[0].data.error_type,'tool-error');
});

// Review 226: snapshot history must seed only open waits, never old hook state.
test('AI1b closed waits and completed snapshot attention create no agents or counts', async () => {
  const { counters } = await import('../../skill/assets/ops/js/derive.js');
  const s = load(snap([event(1), event(2,'task.done',{session_id:'session-2'}),
    event(3,'turn.stop',{session_id:'session-3',ok:false}), event(4,'session.end')],
    [{wait_id:1,closer_id:5,closer_ts:99999}], 5000));
  assert.deepEqual(hookMachines(s)[0].agents, []);
  assert.equal(counters(s).all, 0);
  assert.deepEqual(s.hookAgents, {});
  assert.deepEqual(s.log, []);
});

test('AI1b new snapshot wait takes its own age after an old closed wait', () => {
  const old = {...event(1), ts:50000, ts_ingest:50000};
  const fresh = {...event(5000), ts:99990, ts_ingest:99990};
  const s = load(snap([old,fresh],[{wait_id:1,closer_id:2,closer_ts:50005}],5000));
  assert.equal(s.awaiting.length,1);
  assert.equal(s.awaiting[0].id,5000);
  assert.equal(s.awaiting[0].since,99990);
});

test('AI1b old snapshot failure cannot resurrect a last turn result on an active agent', () => {
  let s = load(snap([]));
  s.machines[0].agents = [{name:'lane-1',kind:'build',status:'busy',procs:[{pids:[101]}]}];
  const live = event(5000,'turn.stop',{ok:true});
  s = run(s,{type:'event',id:5000,env:live,now:NOW});
  const vital = {...event(5500,'host.vitals'),data:{}};
  s = run(s,{type:'event',id:5500,env:vital,now:NOW});
  s = run(s,{type:'snapshot',body:snap([{...event(1,'turn.stop',{ok:false}),ts:50000,ts_ingest:50000}],[],5500),now:NOW});
  assert.equal(Object.values(s.hookAgents).some(a=>a.lastTurnResult===false),false);
  assert.equal(s.awaiting.length,0);
});

test('AI1b snapshot rejects a higher-id closer older than the wait in host time', () => {
  const wait = event(1);
  let s = load(snap([wait]));
  const closer = {...event(1001,'tool.end'),ts:wait.ts-1};
  s = run(s,{type:'event',id:closer.id,env:closer,now:NOW});
  assert.equal(s.awaiting.length,1);
  assert.deepEqual(s.attentionClosers,[]);
  s = run(s,{type:'snapshot',body:snap([wait],[{wait_id:1,closer_id:1001,closer_ts:wait.ts-1}],1001),now:NOW});
  assert.equal(s.awaiting.length,1);
  assert.deepEqual(s.attentionClosers,[]);
});

for (const [label,waitData,kind,closerData] of [
  ['session end',{agent_id:'child-1'},'session.end',{}],
  ['child start',{},'subagent.start',{agent_id:'child-1'}],
  ['child stop',{},'subagent.stop',{agent_id:'child-1'}],
  ['explicit parent',{},'subagent.start',{session_id:'child-session',agent_id:'child-session',parent:'session-1'}],
]) test(`AI1b ${label} closes the same wait live, in the inbox and after reload`, async () => {
  const { items } = await import('../../skill/assets/ops/js/inbox.js');
  const wait = event(1,'approval.wait',waitData), closer = event(1001,kind,closerData);
  let s = load(snap([wait]));
  s = run(s,{type:'event',id:closer.id,env:closer,now:NOW});
  assert.equal(s.awaiting.length,0);
  assert.equal(items(s,NOW).some(r=>r.id===1),false);
  s = run(s,{type:'snapshot',body:snap([wait],s.attentionClosers,2000),now:NOW});
  assert.equal(s.awaiting.length,0);
  assert.equal(items(s,NOW).some(r=>r.id===1),false);
});

test('AI1b presence transition drops attention, seed ids and closers and ignores repeated snapshots', async () => {
  const { items } = await import('../../skill/assets/ops/js/inbox.js');
  const body = snap([event(1),event(2,'approval.wait',{session_id:'session-2'})],
    [{wait_id:2,closer_id:3,closer_ts:99999}]);
  let s = load(body);
  assert.equal(s.awaiting.length,1);
  s = run(s,{type:'live',body:{machines:[{id:'alpha',presence:{state:'online'}}]},now:NOW});
  const check = s => {
    assert.deepEqual(s.attention,[]); assert.deepEqual(s.attentionSeedIds,[]);
    assert.deepEqual(s.attentionClosers,[]); assert.deepEqual(s.hookAgents,{});
    assert.deepEqual(s.awaiting,[]); assert.deepEqual(items(s,NOW),[]);
  };
  check(s);
  s = run(s,{type:'snapshot',body,now:NOW}); check(s);
  const e = event(1001);
  s = run(s,{type:'event',id:e.id,env:e,now:NOW}); check(s);
});

for (const closer_id of [0,1]) test(`AI1b snapshot closer id ${closer_id} cannot answer wait 1`, () => {
  const s = load(snap([event(1)],[{wait_id:1,closer_id,closer_ts:99999}]));
  assert.equal(s.awaiting.length,1); assert.deepEqual(s.attentionClosers,[]);
});

for (const mode of ['snapshot','live']) test(`AI1b successful turn is never attention in ${mode}`, () => {
  const e = event(1,'turn.stop',{ok:true});
  const s = mode==='snapshot' ? load(snap([e])) : run(load(snap([])),{type:'event',id:1,env:e,now:NOW});
  assert.deepEqual(s.attention,[]);
});

for (const kind of ['tool.end','session.end','subagent.start','subagent.stop'])
  test(`AI1b ${kind} from another host never closes a wait`, () => {
    const e = {...event(1001,kind,kind.startsWith('subagent.') ? {agent_id:'child-1'} : {}),host_id:'wire-b'};
    let s = load(snap());
    s = run(s,{type:'event',id:e.id,env:e,now:NOW});
    assert.equal(s.awaiting.length,1); assert.deepEqual(s.attentionClosers,[]);
    s = run(s,{type:'snapshot',body:snap(),seen:0,now:NOW});
    assert.equal(s.awaiting.length,1); assert.deepEqual(s.attentionClosers,[]);
  });

for (const provenance of ['inferred','declared',undefined])
  test(`AI1b unobserved ${provenance} closer cannot answer snapshot wait`, async () => {
    const { items } = await import('../../skill/assets/ops/js/inbox.js');
    const e = {...event(1001,'tool.end'),provenance};
    let s = load(snap());
    s = run(s,{type:'event',id:e.id,env:e,now:NOW});
    assert.equal(s.awaiting.length,1); assert.deepEqual(s.attentionClosers,[]);
    assert.equal(items(s,NOW).some(r=>r.id===1),true);
    s = run(s,{type:'snapshot',body:snap(),seen:0,now:NOW});
    assert.equal(s.awaiting.length,1); assert.deepEqual(s.attentionClosers,[]);
  });

test('AI1b attention metadata drops unstructured tool and error fields before display', () => {
  for (const mode of ['snapshot','live']) {
    const e = event(1,'turn.stop',{ok:false,tool_name:'invented free text',error_type:'invented free text'});
    const s = mode==='snapshot' ? load(snap([e])) : run(load(snap([])),{type:'event',id:1,env:e,now:NOW});
    assert.equal(s.attention[0].data.tool_name,undefined);
    assert.equal(s.attention[0].data.error_type,undefined);
  }
  const s = load(snap([event(1,'turn.stop',{ok:false,tool_name:'Read',error_type:'tool-error'})]));
  assert.equal(s.attention[0].data.tool_name,'Read'); assert.equal(s.attention[0].data.error_type,'tool-error');
});

test('AI1b closed wait still in live log cannot lend its age to a fresh snapshot wait', () => {
  const old = {...event(1),ts:50000,ts_ingest:50000};
  const fresh = {...event(3),ts:99990,ts_ingest:99990};
  let s = load(snap([]));
  s = run(s,{type:'event',id:old.id,env:old,now:NOW});
  s = run(s,{type:'snapshot',body:snap([old,fresh],[{wait_id:1,closer_id:2,closer_ts:50005}],3),now:NOW});
  assert.equal(s.awaiting.length,1); assert.equal(s.awaiting[0].id,3);
  assert.equal(s.awaiting[0].since,99990);
});

test('AI1b reset cannot reapply attention on a formerly mapped presence host', () => {
  let s = load(snap());
  s = run(s,{type:'live',body:{machines:[{id:'alpha',presence:{state:'online'}}]},now:NOW});
  s = run(s,{type:'reset'});
  const e = event(1001);
  s = run(s,{type:'event',id:e.id,env:e,now:NOW});
  assert.deepEqual(s.attention,[]); assert.deepEqual(s.awaiting,[]); assert.deepEqual(s.hookAgents,{});
});
