/* Lab Operations Center workshop: SHARED ILLUSTRATIVE DATA and EVENT SIMULATOR.
 *
 * Everything in this file is made up for design review. Machine names and specs are the real
 * lab's; agent names follow the style of the coordinators' records; every status, metric, event,
 * file name and number is SAMPLE DATA generated below. Nothing here reads a real machine or agent.
 *
 * All four workshop options load this same file, so they differ only in layout and orientation.
 *
 * API (window.LAB):
 *   LAB.machines            [{id,name,os,role,color,cores,gpu,memGB,hw}]
 *   LAB.agents              [{id,name,kind,harness,machine,role,model,worktree,title,status,parent,stage,provenance}]
 *   LAB.edges               [{id,from,to,type,provenance}]   type: delegate|review|merge|approve|message
 *   LAB.stages              ['plan','build','review','merge','human']
 *   LAB.KIND, LAB.STATUS, LAB.EVENT_TYPES   label maps
 *   LAB.state               live sample state: {machines:{id:{cpu,gpu,mem,net:[rx,tx],cores:[...],temp,hist:{cpu:[],gpu:[],mem:[]}}},
 *                                               agents:{id:{status,cpu,rss,ctx,tokens,lastEvent}}}
 *   LAB.log                 ring buffer of the last 400 events (newest last)
 *   LAB.on(fn)              subscribe: fn(evt) for each event; evt.type === 'tick' once per second after metrics update
 *   LAB.start() / LAB.stop() / LAB.setSpeed(x)
 *   LAB.agent(id), LAB.machine(id), LAB.color(machineId)
 *
 * Event shape: {id, seq, t (ms epoch), type, agent, machine, to?, detail, provenance, dur?}
 *   type: turn_start | turn_end | tool | shell | file_edit | test | message | delegate | review_handoff |
 *         approval_wait | approval_done | compaction | error | retry | process_start | process_exit
 *   provenance: 'observed' (a hook/log event would have produced it), 'declared' (launch env vars),
 *               'reported' (coordinator records), 'inferred' (heuristic). Only observed events may
 *               animate packets in the prototypes; inferred items must be drawn dashed with a "≈".
 *
 * The simulator pauses while the page is hidden and honours prefers-reduced-motion by emitting at
 * the same rate (views decide how to show motion).
 */
(function () {
  'use strict';

  // Deterministic PRNG so every option shows the same story on load.
  let seed = 20261206;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const pick = a => a[Math.floor(rnd() * a.length)];
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  const machines = [
    {id: 'mac',    name: 'Alpha', os: 'macOS',   role: 'Example role',   color: '#00e5ff', cores: 8, gpu: 'Example GPU',                   memGB: 16.0, hw: 'Example hardware'},
    {id: 'bravo',    name: 'Bravo',    os: 'Ubuntu',  role: 'Example role', color: '#ff2bd6', cores: 8, gpu: 'Example GPU',     memGB: 16.0, hw: 'Example hardware'},
    {id: 'charlie', name: 'Charlie', os: 'Linux', role: 'Example role', color: '#a6ff00', cores: 8, gpu: 'Example GPU',     memGB: 16.0, hw: 'Example hardware'},
    {id: 'delta',  name: 'Delta',  os: 'Ubuntu',  role: 'Example role',                         color: '#9d7bff', cores: 8, gpu: 'Example GPU',       memGB: 16.0, hw: 'Example hardware'},
    {id: 'echo', name: 'Echo', os: 'macOS',   role: 'Example role',                   color: '#ff5a6e', cores: 8,  gpu: 'Example GPU',              memGB: 16.0,  hw: 'Example hardware'},
  ];

  const KIND = {coord: 'Claude coordinator', plan: 'Claude planning', merge: 'Claude merger', build: 'Claude builder',
    codex: 'Codex lane', agy: 'agy first pass', verify: 'Claude review', human: 'Person', agent: 'Agent'};
  const STATUS = {busy: 'busy', review: 'in review', wait: 'waiting', idle: 'idle', off: 'not running'};
  const STAGE_OF = {coord: 'plan', plan: 'plan', build: 'build', codex: 'build', agy: 'review', verify: 'review', merge: 'merge', human: 'human'};

  // harness: claude | codex | agy | person
  const A = (id, name, kind, machine, extra) => Object.assign({
    id, name, kind, machine,
    harness: kind === 'codex' ? 'codex' : kind === 'agy' ? 'agy' : kind === 'human' ? 'person' : 'claude',
    model: kind === 'codex' ? 'gpt-5.3-codex' : kind === 'agy' ? 'gemini-3-pro' : kind === 'human' ? '' : 'claude-opus-5-5',
    worktree: '', title: '', status: 'idle', parent: null, provenance: 'declared',
  }, extra || {});

  const agents = [
    A('owner',   'Owner',               'human',  'mac',    {title: 'Final review', status: 'idle', provenance: 'reported'}),
    A('coord',   'Main coordinator',    'coord',  'mac',    {title: 'Learning lanes and reviews', status: 'busy', worktree: 'continuity'}),
    A('plan',    'Planning',            'plan',   'mac',    {title: 'Learning push (540)', status: 'busy', parent: 'coord', worktree: 'continuity'}),
    A('hcoord',  'Harness coordinator', 'coord',  'mac',    {title: 'Linux lanes', status: 'idle', parent: 'coord', worktree: 'continuity'}),
    A('merger',  'Merger',              'merge',  'mac',    {title: 'Merging the A2 train', status: 'idle', parent: 'coord', worktree: 'continuity-merge'}),
    A('b99',     'Builder 99',          'build',  'mac',    {title: 'H1.17 settings sync', status: 'busy', parent: 'hcoord', worktree: 'wt/b99-h117'}),
    A('b100',    'Builder 100',         'build',  'mac',    {title: 'LH.2b import path', status: 'idle', parent: 'hcoord', worktree: 'wt/b100-lh2b'}),
    A('lverify', 'Light verifier',      'verify', 'mac',    {title: 'Real-app checks', status: 'idle', parent: 'coord', worktree: 'continuity'}),
    A('agy8',    'agy reviewer 8',      'agy',    'mac',    {title: 'Mac first passes', status: 'idle', parent: 'coord'}),
    A('b103',    'Builder 103',         'build',  'bravo',    {title: 'L2.9 offline cache', status: 'busy', parent: 'coord', worktree: 'wt/b103-l29'}),
    A('b104',    'Builder 104',         'build',  'bravo',    {title: 'L3.1 search index', status: 'busy', parent: 'coord', worktree: 'wt/b104-l31'}),
    A('cxl1',    'cx-l1',               'codex',  'bravo',    {title: 'L1.6 done; 324 items next', status: 'busy', parent: 'coord', worktree: 'wt/cx-l1'}),
    A('cxl2',    'cx-l2',               'codex',  'bravo',    {title: 'L2.7 review, then L2.8', status: 'review', parent: 'coord', worktree: 'wt/cx-l2'}),
    A('cxl3',    'cx-l3',               'codex',  'bravo',    {title: 'C2 to C4, switch-on', status: 'busy', parent: 'coord', worktree: 'wt/cx-l3'}),
    A('agyl',    'agy learning reviewers', 'agy', 'bravo',    {title: 'First pass on learning work', status: 'busy', parent: 'coord'}),
    A('rgmk2',   'reviewer-gmk2',       'verify', 'bravo',    {title: 'Verdicts for L2', status: 'wait', parent: 'coord'}),
    A('cx1',     'codex-1',             'codex',  'charlie', {title: 'Linux packaging', status: 'busy', parent: 'hcoord', worktree: 'wt/codex-1'}),
    A('cx2',     'codex-2',             'codex',  'charlie', {title: 'Linux installer', status: 'idle', parent: 'hcoord', worktree: 'wt/codex-2'}),
    A('cxla',    'cx-linux-a',          'codex',  'charlie', {title: 'Wayland capture fix', status: 'busy', parent: 'hcoord', worktree: 'wt/cx-linux-a'}),
    A('r88',     'reviewer-88',         'verify', 'charlie', {title: 'Claude verdicts', status: 'idle', parent: 'hcoord'}),
    A('agy5',    'agy reviewer 5',      'agy',    'charlie', {title: 'Linux first passes', status: 'idle', parent: 'hcoord'}),
    A('neo1',    'Product video editing', 'agent', 'echo', {harness: 'claude', model: 'claude-sonnet-5-5', title: 'Not in records', status: 'idle', provenance: 'inferred'}),
  ];
  agents.forEach(a => { a.stage = STAGE_OF[a.kind] || 'build'; });

  let eid = 0;
  const E = (from, to, type, provenance) => ({id: 'e' + (++eid), from, to, type, provenance: provenance || 'declared'});
  const edges = [
    E('coord', 'plan', 'delegate'), E('coord', 'hcoord', 'delegate'), E('coord', 'merger', 'delegate'),
    E('coord', 'lverify', 'delegate'), E('coord', 'agy8', 'delegate'),
    E('coord', 'b103', 'delegate'), E('coord', 'b104', 'delegate'), E('coord', 'cxl1', 'delegate'),
    E('coord', 'cxl2', 'delegate'), E('coord', 'cxl3', 'delegate'), E('coord', 'agyl', 'delegate'), E('coord', 'rgmk2', 'delegate'),
    E('hcoord', 'b99', 'delegate'), E('hcoord', 'b100', 'delegate'), E('hcoord', 'cx1', 'delegate'),
    E('hcoord', 'cx2', 'delegate'), E('hcoord', 'cxla', 'delegate'), E('hcoord', 'r88', 'delegate'), E('hcoord', 'agy5', 'delegate'),
    E('cxl1', 'agyl', 'review'), E('cxl2', 'agyl', 'review'), E('cxl3', 'agyl', 'review'),
    E('b103', 'rgmk2', 'review'), E('b104', 'rgmk2', 'review'), E('agyl', 'rgmk2', 'review'),
    E('b99', 'agy8', 'review'), E('b100', 'agy8', 'review'), E('agy8', 'lverify', 'review'),
    E('cx1', 'agy5', 'review'), E('cx2', 'agy5', 'review'), E('cxla', 'agy5', 'review'), E('agy5', 'r88', 'review'),
    E('rgmk2', 'merger', 'merge'), E('lverify', 'merger', 'merge'), E('r88', 'merger', 'merge'),
    E('merger', 'owner', 'approve'),
    E('plan', 'coord', 'message'),
    E('coord', 'neo1', 'message', 'inferred'), // deliberately inferred: shown dashed with "≈"
  ];

  const byId = Object.fromEntries(agents.map(a => [a.id, a]));
  const mById = Object.fromEntries(machines.map(m => [m.id, m]));

  // ---- live sample state ----
  const HIST = 120; // 2 minutes of 1 s samples
  const state = {machines: {}, agents: {}};
  machines.forEach(m => {
    const base = {mac: .22, bravo: .35, charlie: .18, delta: .05, echo: .2}[m.id];
    state.machines[m.id] = {
      base, cpu: base * 100, gpu: 5, mem: {mac: 52, bravo: 31, charlie: 22, delta: 27, echo: 54}[m.id],
      net: [20e3, 8e3], temp: m.os === 'macOS' ? null : 48, cores: Array.from({length: m.cores}, () => base * 100),
      hist: {cpu: [], gpu: [], mem: [], net: []}, online: true, tailnet: m.id === 'echo' ? 'relayed' : 'direct', rtt: 2 + Math.round(rnd() * 9),
    };
  });
  agents.forEach(a => {
    state.agents[a.id] = {status: a.status, cpu: 0, rss: a.harness === 'claude' ? 450e6 + rnd() * 400e6 : 180e6 + rnd() * 300e6,
      ctx: Math.round(15 + rnd() * 60), tokens: Math.round(rnd() * 4e6), lastEvent: null, procs: 1 + Math.floor(rnd() * 12)};
  });

  const log = [];
  const subs = [];
  let seq = 0;
  const emit = evt => {
    evt.seq = ++seq; evt.id = 'ev' + seq; evt.t = Date.now();
    if (evt.type !== 'tick') { log.push(evt); if (log.length > 400) log.shift(); if (evt.agent && state.agents[evt.agent]) state.agents[evt.agent].lastEvent = evt; }
    subs.forEach(fn => { try { fn(evt); } catch (e) { if (window.console) console.error(e); } });
  };

  // ---- event story generator ----
  const SHELL = ['pytest -q tests/learning', 'cargo test -p sync', 'npm test -- --run', 'git status', 'git diff --stat',
    'rg "offline_cache" src', 'make build', 'python3 -m mypy src', 'git commit -m "…"', 'ls docs/'];
  const FILES = ['src/learning/cache.ts', 'src/sync/queue.rs', 'docs/lanes/L2.md', 'src/search/index.ts', 'packaging/linux/PKGBUILD',
    'src/capture/wayland.rs', 'tests/test_cache.py', 'src/app/settings.tsx'];
  const TOOLS = {claude: ['Read', 'Edit', 'Bash', 'Grep', 'Write', 'Task'], codex: ['shell', 'apply_patch', 'read_file', 'update_plan'],
    agy: ['read_file', 'run_command', 'edit_file', 'invoke_subagent']};
  const active = () => agents.filter(a => a.harness !== 'person' && a.id !== 'neo1');

  function storyStep() {
    const r = rnd();
    const a = pick(active());
    const st = state.agents[a.id];
    const m = a.machine;
    if (r < 0.34) {
      const tool = pick(TOOLS[a.harness] || TOOLS.claude);
      const isShell = tool === 'Bash' || tool === 'shell' || tool === 'run_command';
      const isEdit = /edit|Write|apply_patch/i.test(tool);
      st.status = st.status === 'wait' ? 'wait' : 'busy';
      if (isShell) {
        const cmd = pick(SHELL);
        if (/test|pytest/.test(cmd)) {
          const fail = rnd() < 0.18 ? Math.ceil(rnd() * 3) : 0;
          emit({type: 'test', agent: a.id, machine: m, detail: cmd + ' → ' + (fail ? fail + ' failed, ' : '') + (40 + Math.floor(rnd() * 260)) + ' passed', ok: !fail,
            provenance: 'inferred', dur: 2000 + rnd() * 9000});
        } else emit({type: 'shell', agent: a.id, machine: m, detail: cmd, provenance: 'observed', dur: 300 + rnd() * 3000});
      } else if (isEdit) emit({type: 'file_edit', agent: a.id, machine: m, detail: pick(FILES) + ' (+' + Math.ceil(rnd() * 40) + ' −' + Math.floor(rnd() * 12) + ')', provenance: 'observed'});
      else emit({type: 'tool', agent: a.id, machine: m, detail: tool + (tool === 'Task' || tool === 'invoke_subagent' ? ' → subagent' : ''), provenance: 'observed', dur: 200 + rnd() * 1500});
    } else if (r < 0.52) {
      const out = edges.filter(e => e.from === a.id && e.type !== 'message');
      if (out.length) {
        const e = pick(out);
        const type = e.type === 'delegate' ? 'delegate' : e.type === 'review' ? 'review_handoff' : e.type === 'approve' ? 'approval_wait' : 'message';
        const detail = type === 'delegate' ? 'assigns ' + byId[e.to].title : type === 'review_handoff' ? 'ready for review: ' + a.title : type === 'approval_wait' ? 'merge train needs owner approval' : 'handoff';
        emit({type, agent: a.id, machine: m, to: e.to, edge: e.id, detail, provenance: 'observed'});
        if (type === 'review_handoff') state.agents[e.to].status = 'review';
        if (type === 'approval_wait') state.agents.owner.status = 'wait';
      } else {
        emit({type: 'message', agent: a.id, machine: m, to: 'coord', edge: null, detail: 'status report to coordinator', provenance: 'observed'});
      }
    } else if (r < 0.62) {
      emit({type: rnd() < 0.5 ? 'turn_start' : 'turn_end', agent: a.id, machine: m, detail: rnd() < 0.5 ? 'turn ' + (1 + Math.floor(rnd() * 80)) : 'turn complete · ' + Math.round(4 + rnd() * 90) + ' s', provenance: 'observed'});
      st.status = rnd() < 0.7 ? 'busy' : 'idle';
    } else if (r < 0.67) {
      if (st.ctx > 55) {
        const before = st.ctx; st.ctx = Math.round(18 + rnd() * 14);
        emit({type: 'compaction', agent: a.id, machine: m, detail: 'context ' + before + '% → ' + st.ctx + '%', provenance: a.harness === 'agy' ? 'inferred' : 'observed'});
      } else st.ctx = clamp(st.ctx + 6, 0, 99);
    } else if (r < 0.71) {
      emit({type: 'approval_wait', agent: a.id, machine: m, detail: 'permission: ' + pick(['run make release', 'write outside worktree', 'network access']), provenance: 'observed'});
      st.status = 'wait';
    } else if (r < 0.75) {
      emit({type: rnd() < 0.6 ? 'error' : 'retry', agent: a.id, machine: m, detail: pick(['API 529 overloaded, retry 1/5', 'tool failed: exit 1', 'rate limited, backing off 8 s']), provenance: 'observed'});
    } else if (r < 0.78) {
      const s = state.agents.owner;
      if (s.status === 'wait') { s.status = 'idle'; emit({type: 'approval_done', agent: 'owner', machine: 'mac', to: 'merger', detail: 'owner approved the merge train', provenance: 'observed'}); }
      if (st.status === 'wait') { st.status = 'busy'; emit({type: 'approval_done', agent: a.id, machine: m, detail: 'permission granted', provenance: 'observed'}); }
    } else {
      st.ctx = clamp(st.ctx + Math.round(rnd() * 3), 0, 99);
      st.tokens += Math.round(2e3 + rnd() * 3e4);
    }
  }

  function tick() {
    machines.forEach(m => {
      const s = state.machines[m.id];
      const busyHere = agents.filter(a => a.machine === m.id && ['busy', 'review'].includes(state.agents[a.id].status)).length;
      const target = clamp(s.base * 100 + busyHere * 7 + (rnd() - .5) * 14, 1, 99);
      s.cpu = s.cpu * .6 + target * .4;
      s.cores = s.cores.map(c => clamp(c * .5 + (s.cpu + (rnd() - .5) * 60) * .5, 0, 100));
      s.gpu = clamp(s.gpu * .7 + (m.id === 'bravo' ? 30 : m.id === 'charlie' ? 12 : 6) * rnd() * .9 + (rnd() < .05 ? 40 : 0), 0, 100);
      s.mem = clamp(s.mem + (rnd() - .5) * 1.2, 5, 95);
      s.net = [Math.max(0, s.net[0] * .7 + rnd() * 6e5 * .3), Math.max(0, s.net[1] * .7 + rnd() * 2e5 * .3)];
      if (s.temp != null) s.temp = clamp(s.temp * .8 + (40 + s.cpu * .4) * .2, 30, 95);
      ['cpu', 'gpu', 'mem'].forEach(k => { s.hist[k].push(s[k]); if (s.hist[k].length > HIST) s.hist[k].shift(); });
      s.hist.net.push(s.net[0]); if (s.hist.net.length > HIST) s.hist.net.shift();
    });
    agents.forEach(a => {
      const st = state.agents[a.id];
      st.cpu = st.status === 'busy' ? clamp(st.cpu * .5 + (20 + rnd() * 160) * .5, 0, 400) : st.cpu * .4;
    });
    emit({type: 'tick'});
  }

  let timers = [], speed = 1, running = false;
  const scheduleStory = () => {
    if (!running) return;
    timers.push(setTimeout(() => { if (!document.hidden) storyStep(); scheduleStory(); }, (350 + rnd() * 1100) / speed));
  };
  const start = () => {
    if (running) return; running = true;
    for (let i = 0; i < 30; i++) tick(); // pre-fill a little history
    for (let i = 0; i < 25; i++) storyStep(); // pre-fill the log
    timers.push(setInterval(() => { if (!document.hidden) tick(); }, 1000));
    scheduleStory();
  };
  const stop = () => { running = false; timers.forEach(t => { clearTimeout(t); clearInterval(t); }); timers = []; };

  window.LAB = {
    ILLUSTRATIVE: true, machines, agents, edges, stages: ['plan', 'build', 'review', 'merge', 'human'],
    KIND, STATUS, state, log,
    EVENT_TYPES: {turn_start: 'turn started', turn_end: 'turn ended', tool: 'tool call', shell: 'shell command', file_edit: 'file edit',
      test: 'test run (≈ from command)', message: 'message', delegate: 'delegation', review_handoff: 'review hand-off',
      approval_wait: 'waiting for approval', approval_done: 'approved', compaction: 'context compaction', error: 'error', retry: 'retry',
      process_start: 'process started', process_exit: 'process exited'},
    on: fn => subs.push(fn), start, stop, setSpeed: x => { speed = x; },
    agent: id => byId[id], machine: id => mById[id], color: id => (mById[id] || {}).color || '#00e5ff',
    reducedMotion: () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches,
  };
})();
