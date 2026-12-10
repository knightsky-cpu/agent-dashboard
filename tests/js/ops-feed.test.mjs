import test from 'node:test';
import assert from 'node:assert/strict';
import { createFeed, SSE_KINDS } from '../../skill/assets/ops/js/feed.js';
import { planFor } from '../../skill/assets/ops/js/views.js';
import { withKey as fmtWithKey } from '../../skill/assets/ops/js/fmt.js';

const NOW = 1796551400000;
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };
const res = (status, body) => ({ status, body });

// A feed wired to fakes: routes map a pathname to a reply (or a function of the URL and the hub),
// timers are virtual and only move through advance(ms). hub.max is the newest id the fake hub holds:
// every id a test sends over SSE raises it, so /snapshot last_id never lags what the page has seen.
function harness(routes = {}, opts = {}) {
  const hub = { max: 0 };
  const timers = new Map();
  let seq = 0, clock = 0;
  const setTimeout = (fn, ms) => { timers.set(++seq, { at: clock + ms, fn }); return seq; };
  const clearTimeout = id => { timers.delete(id); };
  const advance = async ms => {
    const end = clock + ms;
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      timers.delete(due[0]);
      clock = due[1].at;
      due[1].fn();
      await flush();
    }
    clock = end;
    await flush();
  };
  const calls = [];
  const fetch = async url => {
    calls.push(url);
    const u = new URL(url, 'http://h');
    const h = routes[u.pathname];
    const r = await (typeof h === 'function' ? h(u, hub) : h || res(404));
    if (r instanceof Error) throw r;
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
  const sources = [];
  class FakeES {
    constructor(url) { this.url = url; this.listeners = {}; this.closed = false; sources.push(this); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    close() { this.closed = true; }
    // Like a browser, an event with no data line is never dispatched.
    emit(type, id, data) {
      if (Number.isInteger(Number(id)) && id !== null && id !== '') hub.max = Math.max(hub.max, Number(id));
      if (data === undefined || data === null) return;
      for (const fn of this.listeners[type] || []) fn({ type, lastEventId: id == null ? '' : String(id), data });
    }
  }
  const actions = [];
  const feed = createFeed({
    ...(opts.events === undefined ? {} : { events: opts.events }),
    fetch, EventSource: FakeES, now: () => NOW + clock, setTimeout, clearTimeout,
    onAction: a => { actions.push(a); if (opts.onAction) opts.onAction(a); },
    withKey: opts.withKey || (p => p + (p.includes('?') ? '&' : '?') + 'k=t'), search: opts.search,
  });
  const paths = () => calls.map(c => new URL(c, 'http://h').pathname);
  const types = () => actions.map(a => a.type);
  return { feed, actions, calls, paths, types, sources, advance, timers, hub, now: () => NOW + clock };
}

const LIVE = { machines: [] };

test('live: polls /live.json with the key at start and every 5 s', async () => {
  const h = harness({ '/live.json': res(200, LIVE) });
  h.feed.start();
  await flush();
  assert.equal(h.calls[0], '/live.json?k=t');
  assert.deepEqual(h.actions.filter(a => a.type === 'live'), [{ type: 'live', body: LIVE, now: NOW }]);
  await h.advance(4999);
  assert.equal(h.actions.filter(a => a.type === 'live').length, 1);
  await h.advance(1);
  const lives = h.actions.filter(a => a.type === 'live');
  assert.equal(lives.length, 2);
  assert.equal(lives[1].now, NOW + 5000);
  h.feed.stop();
});

test('live: a failed or throwing poll is an error action and polling continues', async () => {
  let n = 0;
  const h = harness({ '/live.json': () => (++n === 1 ? res(500) : n === 2 ? new Error('net') : res(200, LIVE)) });
  h.feed.start();
  await flush();
  await h.advance(5000);
  await h.advance(5000);
  const live = h.actions.filter(a => a.what === 'live' || a.type === 'live');
  assert.deepEqual(live, [
    { type: 'error', what: 'live', now: NOW },
    { type: 'error', what: 'live', now: NOW + 5000 },
    { type: 'live', body: LIVE, now: NOW + 10000 },
  ]);
  h.feed.stop();
});

const STORE = '0123456789abcdef';
const SNAP = { last_id: 1500, store_id: STORE, hosts: {} };
// The fake hub holds ids up to max(1500, hub.max); /history pages end on multiples of 1000.
const top = hub => Math.max(SNAP.last_id, hub.max);
const p1 = (extra = {}) => ({
  '/live.json': res(200, LIVE),
  '/snapshot': (u, hub) => res(200, { ...SNAP, last_id: top(hub) }),
  '/history': (u, hub) => {
    const since = Number(u.searchParams.get('since'));
    const next = since >= top(hub) ? since : Math.min(top(hub), (Math.floor(since / 1000) + 1) * 1000);
    return res(200, { events: since === next ? [] : [{ id: next }], next });
  },
  ...extra,
});
const p1Paths = h => h.paths().filter(p => p !== '/live.json');

test('load: snapshot, then history pages from last_id - 400 until next stops advancing, then /events from there', async () => {
  const h = harness(p1({ '/snapshot': res(200, { ...SNAP, last_id: 2500 }) }));
  h.hub.max = 2500;
  h.feed.start();
  await flush();
  assert.deepEqual(h.calls.filter(c => !c.startsWith('/live.json')), [
    '/snapshot?k=t',
    '/history?since=2100&limit=1000&k=t',
    '/history?since=2500&limit=1000&k=t',
  ]);
  assert.deepEqual(h.actions.filter(a => a.type !== 'live'), [
    { type: 'collector', on: true },
    { type: 'snapshot', body: { ...SNAP, last_id: 2500 }, now: NOW, seen: 0 },
    { type: 'history', body: { events: [{ id: 2500 }], next: 2500 }, now: NOW },
    { type: 'history', body: { events: [], next: 2500 }, now: NOW },
  ]);
  assert.equal(h.sources.length, 1);
  assert.equal(h.sources[0].url, '/events?since=2500&k=t');
  h.feed.stop();
});

test('load: history pages from id 0 when the hub holds fewer than 400 ids, and pages on through next', async () => {
  const h = harness(p1({ '/snapshot': res(200, { ...SNAP, last_id: 350 }), '/history': u => {
    const since = Number(u.searchParams.get('since'));
    const next = since < 200 ? 200 : since < 350 ? 350 : since;
    return res(200, { events: since === next ? [] : [{ id: next }], next });
  } }));
  h.feed.start();
  await flush();
  assert.deepEqual(h.calls.filter(c => c.startsWith('/history')),
    ['/history?since=0&limit=1000&k=t', '/history?since=200&limit=1000&k=t', '/history?since=350&limit=1000&k=t']);
  assert.equal(h.sources[0].url, '/events?since=350&k=t');
  h.feed.stop();
});

test('load: a history reply without a numeric next ends paging', async () => {
  const h = harness(p1({ '/history': res(200, { events: [] }) }));
  h.feed.start();
  await flush();
  assert.equal(p1Paths(h).filter(p => p === '/history').length, 1);
  assert.equal(h.sources[0].url, '/events?since=1100&k=t');
  h.feed.stop();
});

test('collector off: snapshot 404 => {collector, on:false}, no history or SSE, retry every 60 s', async () => {
  const h = harness({ '/live.json': res(200, LIVE) });
  h.feed.start();
  await flush();
  assert.deepEqual(h.actions.filter(a => a.type !== 'live'), [{ type: 'collector', on: false }]);
  assert.deepEqual(p1Paths(h), ['/snapshot']);
  assert.equal(h.sources.length, 0);
  await h.advance(59999);
  assert.deepEqual(p1Paths(h), ['/snapshot']);
  await h.advance(1);
  assert.deepEqual(p1Paths(h), ['/snapshot', '/snapshot']);
  h.feed.stop();
});

test('collector off: history 404 is collector off too, and the retry starts over from /snapshot', async () => {
  const h = harness(p1({ '/history': res(404) }));
  h.feed.start();
  await flush();
  assert.deepEqual(h.actions.filter(a => a.type === 'collector'), [{ type: 'collector', on: true }, { type: 'collector', on: false }]);
  assert.equal(h.sources.length, 0);
  await h.advance(60000);
  assert.deepEqual(p1Paths(h), ['/snapshot', '/history', '/snapshot', '/history']);
  h.feed.stop();
});

test('collector comes on later: the 60 s retry finds /snapshot and opens the stream', async () => {
  let up = false;
  const h = harness(p1({ '/snapshot': () => (up ? res(200, SNAP) : res(404)) }));
  h.feed.start();
  await flush();
  up = true;
  await h.advance(60000);
  assert.deepEqual(h.actions.filter(a => a.type === 'collector'), [{ type: 'collector', on: false }, { type: 'collector', on: true }]);
  assert.equal(h.sources.length, 1);
  h.feed.stop();
});

test('400 on a P1 route is an error, not collector off, and is retried with backoff', async () => {
  const h = harness(p1({ '/snapshot': res(400) }));
  h.feed.start();
  await flush();
  assert.deepEqual(h.actions.filter(a => a.type !== 'live'), [{ type: 'error', what: 'snapshot', now: NOW }]);
  await h.advance(3000);
  assert.deepEqual(p1Paths(h), ['/snapshot', '/snapshot']);
  await h.advance(5999);
  assert.equal(p1Paths(h).length, 2);
  await h.advance(1);
  assert.equal(p1Paths(h).length, 3);
  h.feed.stop();
});

for (const what of ['snapshot', 'history']) {
  for (const [name, reply] of [['400', res(400)], ['500', res(500)], ['throw', new Error('net')]]) {
    test(`${what} ${name} is {error, what:${what}}, never collector off, retried after 3 s`, async () => {
      const h = harness(p1({ ['/' + what]: () => reply }));
      h.feed.start();
      await flush();
      assert.deepEqual(h.actions.filter(a => a.type === 'error'), [{ type: 'error', what, now: NOW }]);
      assert.ok(!h.actions.some(a => a.type === 'collector' && !a.on));
      assert.equal(h.sources.length, 0);
      const n = p1Paths(h).filter(p => p === '/snapshot').length;
      await h.advance(2999);
      assert.equal(p1Paths(h).filter(p => p === '/snapshot').length, n);
      await h.advance(1);
      assert.equal(p1Paths(h).filter(p => p === '/snapshot').length, n + 1);
      h.feed.stop();
    });
  }
}

// F15: the 15 kinds of the committed P1 design §4 (main 37e50ad): 13 collector kinds plus the
// hub-only gap and collector.reset. P1 sends each as `event: <kind>`, and a browser only hears the
// names it listens for, so this list (and SSE_KINDS) MUST change with every change to P1 §4.
const P1_KINDS = [
  'collector.start', 'heartbeat', 'host.sample', 'proc.start', 'proc.exit',
  'session.start', 'session.update', 'session.end', 'turn.start', 'turn.end',
  'token.usage', 'compaction', 'adapter.unsupported',
  'gap', 'collector.reset',
];
const env = (kind, host = 'alpha') => ({ v: 1, kind, host_id: host, provenance: 'observed', data: {} });
const streaming = async (extra) => {
  const h = harness(p1(extra));
  h.feed.start();
  await flush();
  h.actions.length = 0;
  return h;
};
const es = h => h.sources[h.sources.length - 1];

test('AC1 SSE_KINDS includes all P1, P2, vitals, context and accounts kinds exactly once', () => {
  assert.equal(P1_KINDS.length, 15);
  assert.equal(SSE_KINDS.length, 28);
  assert.equal(new Set(SSE_KINDS).size, 28);
  assert.ok(SSE_KINDS.includes('accounts.reading'));
  assert.ok(SSE_KINDS.includes('context.reading'));
  assert.ok(SSE_KINDS.includes('handoff'));
  assert.ok(SSE_KINDS.includes('host.vitals'));
  assert.deepEqual(SSE_KINDS.filter(k => P1_KINDS.includes(k)).sort(), [...P1_KINDS].sort());
});

test('SSE: a listener for every P1 kind, the default message and reset', async () => {
  assert.deepEqual(SSE_KINDS.filter(k => P1_KINDS.includes(k)).sort(), [...P1_KINDS].sort());
  assert.ok(Object.isFrozen(SSE_KINDS));
  const h = await streaming();
  for (const k of [...P1_KINDS, 'message', 'reset']) assert.equal(es(h).listeners[k]?.length, 1, k);
  h.feed.stop();
});

test('SSE: each message is {type:event, id, kind, env, now}', async () => {
  const h = await streaming();
  const e = env('proc.start');
  es(h).emit('proc.start', 1501, JSON.stringify(e));
  es(h).emit('gap', '1502', JSON.stringify(env('gap', 'bravo')));
  assert.deepEqual(h.actions, [
    { type: 'event', id: 1501, kind: 'proc.start', env: e, now: NOW },
    { type: 'event', id: 1502, kind: 'gap', env: env('gap', 'bravo'), now: NOW },
  ]);
  h.feed.stop();
});

test('SSE: ids at or below the last seen id are dropped', async () => {
  const h = await streaming();
  es(h).emit('heartbeat', 1500, '{}');
  es(h).emit('heartbeat', 1503, '{}');
  es(h).emit('heartbeat', 1503, '{}');
  es(h).emit('heartbeat', 1502, '{}');
  assert.deepEqual(h.actions.map(a => a.id), [1503]);
  h.feed.stop();
});

test('SSE: bad JSON or a bad id is skipped and counted, never thrown', async () => {
  const h = await streaming();
  assert.doesNotThrow(() => {
    es(h).emit('host.sample', 1501, '{not json');
    es(h).emit('host.sample', 1502, undefined);   // dropped before dispatch, like a browser
    es(h).emit('host.sample', null, '{}');
    es(h).emit('host.sample', 'x', '{}');
  });
  es(h).emit('heartbeat', 1503, '{}');
  assert.deepEqual(h.actions.map(a => a.id), [1503]);
  assert.equal(h.feed.stats().skipped, 3);
  h.feed.stop();
});

// P1 §7: `event: reset`, `id: <max_id>`, `data: {"store_id": ...}`.
test('SSE reset: {type:reset}, the stream closes and everything reloads from last_id - 400', async () => {
  const h = await streaming();
  es(h).emit('heartbeat', 1600, '{}');
  const first = es(h);
  const before = h.calls.length;
  first.emit('reset', 1600, JSON.stringify({ store_id: STORE }));
  await flush();
  assert.equal(first.closed, true);
  assert.deepEqual(h.actions.slice(1, 3), [{ type: 'reset' }, { type: 'collector', on: true }]);
  assert.deepEqual(h.calls.slice(before, before + 2), ['/snapshot?k=t', '/history?since=1200&limit=1000&k=t']);
  assert.equal(h.actions.filter(a => a.type === 'reset').length, 1, 'the same store_id in the snapshot is no second reset');
  assert.equal(h.sources.length, 2);
  assert.equal(es(h).url, '/events?since=1600&k=t');
  h.feed.stop();
});

test('SSE reset without a data line is never dispatched (browsers drop it)', async () => {
  const h = await streaming();
  es(h).emit('reset', 1600, undefined);
  await flush();
  assert.deepEqual(h.actions, []);
  assert.equal(es(h).closed, false);
  h.feed.stop();
});

test('SSE error: close, then reconnect from the last id after 3, 6, 12, 24, 48, 60, 60 s', async () => {
  const h = await streaming();
  es(h).emit('heartbeat', 1510, '{}');
  const gaps = [];
  for (let i = 0; i < 7; i++) {
    const cur = es(h), n = h.sources.length;
    cur.onerror({});
    assert.equal(cur.closed, true);
    let waited = 0;
    while (h.sources.length === n) { await h.advance(1000); waited++; assert.ok(waited <= 60); }
    gaps.push(waited);
    assert.equal(es(h).url, '/events?since=1510&k=t');
  }
  assert.deepEqual(gaps, [3, 6, 12, 24, 48, 60, 60]);
  assert.deepEqual(h.actions.filter(a => a.type === 'error').map(a => a.what), Array(7).fill('events'));
  h.feed.stop();
});

test('SSE error: a message after reconnecting resets the backoff', async () => {
  const h = await streaming();
  es(h).onerror({});
  await h.advance(3000);
  es(h).onerror({});
  await h.advance(6000);
  es(h).emit('heartbeat', 1501, '{}');
  const n = h.sources.length;
  es(h).onerror({});
  await h.advance(3000);
  assert.equal(h.sources.length, n + 1);
  h.feed.stop();
});

test('stop: clears every timer, closes the stream, and late replies dispatch nothing', async () => {
  const h = await streaming();
  es(h).onerror({});
  h.feed.stop();
  assert.equal(h.timers.size, 0);
  assert.ok(h.sources.every(s => s.closed));

  let release;
  const h2 = harness(p1({ '/snapshot': () => new Promise(r => { release = r; }) }));
  h2.feed.start();
  await flush();
  h2.feed.stop();
  const n = h2.actions.length;
  release(res(200, SNAP));
  await h2.advance(120000);
  assert.equal(h2.actions.length, n);
  assert.equal(h2.sources.length, 0);
  assert.equal(h2.timers.size, 0);
});

test('SSE: a closed stream that still fires (queued task) dispatches nothing and cannot reset', async () => {
  const h = await streaming();
  const old = es(h);
  old.onerror({});
  h.actions.length = 0;
  old.emit('heartbeat', 1600, '{}');
  old.emit('reset', 1600, JSON.stringify({ store_id: STORE }));
  old.onerror({});
  await flush();
  assert.deepEqual(h.actions, []);
  assert.equal(h.feed.stats().lastId, 1500);
  h.feed.stop();
});

test('stop then start while a poll is in flight keeps one live poll chain', async () => {
  let release;
  let n = 0;
  const h = harness({ '/live.json': () => (++n === 1 ? new Promise(r => { release = r; }) : res(200, LIVE)) });
  h.feed.start();
  await flush();
  h.feed.stop();
  h.feed.start();
  await flush();
  release(res(200, LIVE));
  await flush();
  const before = h.paths().filter(p => p === '/live.json').length;
  await h.advance(5000);
  assert.equal(h.paths().filter(p => p === '/live.json').length, before + 1);
  h.feed.stop();
});

// Fix round (review findings).

const unhandled = () => {
  const seen = [];
  const on = e => seen.push(e);
  process.on('unhandledRejection', on);
  return { seen, off: () => process.off('unhandledRejection', on) };
};

test('a throwing onAction on a live action does not stop polling or reject', async () => {
  const u = unhandled();
  let n = 0;
  const h = harness({ '/live.json': res(200, LIVE) }, { onAction: a => { if (a.type === 'live' && ++n === 1) throw new Error('render'); } });
  h.feed.start();
  await flush();
  await h.advance(5000);
  u.off();
  assert.equal(h.paths().filter(p => p === '/live.json').length, 2);
  assert.deepEqual(u.seen, []);
  assert.equal(h.feed.stats().consumerErrors, 1);
  h.feed.stop();
});

test('a throwing onAction during load is not reported as an IO error and the load completes', async () => {
  const h = harness(p1(), { onAction: a => { if (a.type === 'snapshot') throw new Error('render'); } });
  h.feed.start();
  await flush();
  assert.deepEqual(h.actions.filter(a => a.type === 'error'), []);
  assert.equal(h.sources.length, 1);
  assert.equal(es(h).url, '/events?since=1500&k=t');
  h.feed.stop();
});

test('SSE error reconnects through /snapshot and /history from the last id', async () => {
  const h = await streaming();
  es(h).emit('heartbeat', 1510, '{}');
  const before = h.calls.length;
  es(h).onerror({});
  await h.advance(3000);
  assert.deepEqual(h.calls.slice(before).filter(c => !c.startsWith('/live.json')),
    ['/snapshot?k=t', '/history?since=1510&limit=1000&k=t']);
  assert.equal(es(h).url, '/events?since=1510&k=t');
  h.feed.stop();
});

test('collector switched off after the stream opened: an SSE error leads to collector off and 60 s retries', async () => {
  let up = true;
  const h = await streaming({ '/snapshot': () => (up ? res(200, SNAP) : res(404)) });
  up = false;
  const n = h.sources.length;
  es(h).onerror({});
  await h.advance(3000);
  assert.deepEqual(h.actions.filter(a => a.type === 'collector'), [{ type: 'collector', on: false }]);
  assert.equal(h.sources.length, n);
  const snaps = () => p1Paths(h).filter(p => p === '/snapshot').length;
  const k = snaps();
  await h.advance(59999);
  assert.equal(snaps(), k);
  await h.advance(1);
  assert.equal(snaps(), k + 1);
  h.feed.stop();
});

test('collector off resets the load backoff: the next error retries after 3 s', async () => {
  let n = 0;
  const h = harness(p1({ '/snapshot': () => (++n <= 3 ? res(500) : n === 4 ? res(404) : res(500)) }));
  h.feed.start();
  await flush();
  await h.advance(3000 + 6000 + 12000);   // three errors, then the 404
  assert.equal(n, 4);
  await h.advance(60000);                 // fifth try: 500
  assert.equal(n, 5);
  await h.advance(3000);
  assert.equal(n, 6);
  h.feed.stop();
});

test('withKey is called as withKey(path, search): fmt.withKey puts k= on every URL', async () => {
  const h = harness(p1(), { withKey: fmtWithKey, search: '?k=s3cret' });
  h.feed.start();
  await flush();
  const urls = [...h.calls, ...h.sources.map(s => s.url)];
  assert.ok(urls.length >= 4);
  for (const u of urls) assert.match(u, /[?&]k=s3cret$/, u);
  h.feed.stop();
});

// ---- alignment with the committed P1 contract (compat report F6, F7, F8, F10)

const snaps = h => h.actions.filter(a => a.type === 'snapshot');

test('F6 /snapshot is re-polled every 5 s with /live.json once loaded; history is not re-read', async () => {
  const h = await streaming();
  const hist = () => p1Paths(h).filter(p => p === '/history').length;
  const n = hist();
  await h.advance(5000);
  assert.deepEqual(h.actions.map(a => a.type).sort(), ['live', 'snapshot']);
  assert.deepEqual(snaps(h), [{ type: 'snapshot', body: SNAP, now: NOW + 5000, seen: 1500 }]);
  await h.advance(5000);
  assert.equal(snaps(h).length, 2);
  assert.equal(hist(), n);
  assert.equal(h.sources.length, 1);
  assert.equal(es(h).closed, false);
  h.feed.stop();
});

test('F6 the snapshot poll carries seen = lastId when the request left, so SSE events meanwhile are no reset', async () => {
  let release;
  const h = await streaming({ '/snapshot': (u, hub) => (hub.max > 1500 ? new Promise(r => { release = r; }) : res(200, SNAP)) });
  es(h).emit('heartbeat', 1501, '{}');
  await h.advance(5000);
  es(h).emit('heartbeat', 1502, '{}');
  release(res(200, { ...SNAP, last_id: 1501 }));
  await flush();
  assert.deepEqual(snaps(h).map(a => a.seen), [1501]);
  assert.ok(!h.actions.some(a => a.type === 'reset'));
  h.feed.stop();
});

test('F6 a snapshot poll error is reported and polling goes on; a 404 there is collector off', async () => {
  let mode = 'ok';
  const h = await streaming({ '/snapshot': () => (mode === 'ok' ? res(200, SNAP) : mode === '500' ? res(500) : res(404)) });
  mode = '500';
  await h.advance(5000);
  assert.deepEqual(h.actions.filter(a => a.type === 'error'), [{ type: 'error', what: 'snapshot', now: NOW + 5000 }]);
  assert.equal(es(h).closed, false, 'the stream stays up');
  mode = '404';
  await h.advance(5000);
  assert.deepEqual(h.actions.filter(a => a.type === 'collector'), [{ type: 'collector', on: false }]);
  assert.equal(es(h).closed, true);
  mode = 'ok';
  const k = h.sources.length;
  await h.advance(60000);
  assert.equal(h.sources.length, k + 1, 'the 60 s retry reloads and reopens');
  h.feed.stop();
});

test('F8 a snapshot poll with a new store_id is a reset and a reload from last_id - 400', async () => {
  let id = STORE;
  const h = await streaming({ '/snapshot': () => res(200, { ...SNAP, store_id: id, last_id: id === STORE ? 1500 : 900 }) });
  const first = es(h);
  id = 'fedcba9876543210';
  const before = h.calls.length;
  await h.advance(5000);
  assert.equal(first.closed, true);
  assert.deepEqual(h.actions.filter(a => a.type !== 'live').map(a => a.type).slice(0, 4), ['reset', 'collector', 'snapshot', 'history']);
  assert.deepEqual(h.calls.slice(before).filter(c => !c.startsWith('/live.json')).slice(0, 3),
    ['/snapshot?k=t', '/snapshot?k=t', '/history?since=500&limit=1000&k=t']);
  assert.equal(h.actions.filter(a => a.type === 'reset').length, 1);
  assert.equal(snaps(h)[0].seen, 0);
  h.feed.stop();
});

test('F8 a snapshot last_id below the last id seen is a reset (store recreated)', async () => {
  let low = false;
  const h = await streaming({ '/snapshot': () => res(200, { ...SNAP, last_id: low ? 300 : 1500 }) });
  low = true;
  await h.advance(5000);
  assert.ok(h.actions.some(a => a.type === 'reset'));
  assert.ok(h.calls.includes('/history?since=0&limit=1000&k=t'));
  h.feed.stop();
});

test('F8 reconnecting after an SSE error to a hub with a new store_id resets before backfilling', async () => {
  let id = STORE;
  const h = await streaming({ '/snapshot': () => res(200, { ...SNAP, store_id: id }) });
  id = 'fedcba9876543210';
  es(h).onerror({});
  h.actions.length = 0;
  await h.advance(3000);
  assert.deepEqual(h.actions.filter(a => a.type !== 'live').map(a => a.type).slice(0, 3), ['reset', 'collector', 'snapshot']);
  assert.ok(h.calls.includes('/history?since=1100&limit=1000&k=t'));
  h.feed.stop();
});

test('F7 a reconnect more than 10000 ids behind is a reset and starts at last_id - 400, like the hub', async () => {
  let far = false;
  const h = await streaming({ '/snapshot': () => res(200, { ...SNAP, last_id: far ? 20000 : 1500 }) });
  far = true;
  h.hub.max = 20000;
  es(h).onerror({});
  h.actions.length = 0;
  await h.advance(3000);
  assert.equal(h.actions.filter(a => a.type === 'reset').length, 1);
  assert.ok(h.calls.includes('/history?since=19600&limit=1000&k=t'));
  assert.equal(es(h).url, '/events?since=20000&k=t');
  h.feed.stop();
});

test('LP1 accounts polls bounded history with snapshots every 5 s and never opens /events', async () => {
  const h = harness(p1(), planFor('accounts'));
  h.feed.start();
  await flush();
  await h.advance(10000);
  assert.equal(h.sources.length, 0);
  assert.deepEqual(h.calls.filter(c => c.startsWith('/history')), [
    '/history?since=1100&limit=1000&k=t', '/history?since=1500&limit=1000&k=t',
    '/history?since=1500&limit=1000&k=t', '/history?since=1500&limit=1000&k=t']);
  assert.equal(p1Paths(h).filter(p => p === '/snapshot').length, 3);
  assert.equal(h.paths().filter(p => p === '/live.json').length, 3);
  assert.ok(h.actions.filter(a => a.type === 'collector').every(a => a.on));
  h.feed.stop();
});

test('F10 events:false still reports collector off on a 404 and retries every 60 s', async () => {
  const h = harness({ '/live.json': res(200, LIVE) }, { events: false });
  h.feed.start();
  await flush();
  assert.deepEqual(h.actions.filter(a => a.type === 'collector'), [{ type: 'collector', on: false }]);
  await h.advance(60000);
  assert.equal(p1Paths(h).filter(p => p === '/snapshot').length, 2);
  h.feed.stop();
});

test('F10 pause closes the stream and stops every poll; resume reloads /snapshot, backfills from lastId and reopens', async () => {
  const h = await streaming();
  es(h).emit('heartbeat', 1510, '{}');
  const first = es(h);
  h.feed.pause();
  assert.equal(first.closed, true);
  assert.equal(h.timers.size, 0);
  const n = h.calls.length;
  await h.advance(120000);
  assert.equal(h.calls.length, n, 'nothing is fetched while paused');
  first.emit('heartbeat', 1511, '{}');
  assert.equal(h.feed.stats().lastId, 1510);
  h.actions.length = 0;
  h.feed.resume();
  await flush();
  assert.deepEqual(h.calls.slice(n), ['/live.json?k=t', '/snapshot?k=t', '/history?since=1510&limit=1000&k=t', '/history?since=1511&limit=1000&k=t']);
  assert.equal(h.sources.length, 2);
  assert.equal(es(h).url, '/events?since=1511&k=t');
  assert.ok(!h.actions.some(a => a.type === 'reset'));
  await h.advance(5000);
  assert.equal(h.paths().filter(p => p === '/live.json').length, 2 + 1, 'live polling is back on its 5 s beat');
  h.feed.stop();
});

test('F10 pause during an in-flight load dispatches nothing late; resume and pause are no-ops when not running', async () => {
  let release;
  const h = harness(p1({ '/snapshot': () => new Promise(r => { release = r; }) }));
  h.feed.resume();
  await flush();
  assert.equal(h.calls.length, 0, 'resume before start does nothing');
  h.feed.start();
  await flush();
  h.feed.pause();
  h.feed.pause();
  const k = h.actions.length;
  release(res(200, SNAP));
  await h.advance(60000);
  assert.equal(h.actions.length, k);
  assert.equal(h.sources.length, 0);
  h.feed.stop();
  h.feed.resume();
  await flush();
  assert.equal(h.timers.size, 0, 'resume after stop does nothing');
});

for (const [label, topId, from] of [['small', 30, 0], ['large', 2500, 2100]]) {
  test(`LP1 history-only ${label} store pages and catches up on the next cycle`, async () => {
    let topIdNow = topId;
    const h = harness(p1({ '/snapshot': () => res(200, { ...SNAP, last_id: topIdNow }),
      '/history': u => {
        const since = Number(u.searchParams.get('since'));
        const next = Math.min(topIdNow, since + 200);
        return res(200, { events: next > since ? [{ id: next }] : [], next });
      } }), { events: false });
    h.feed.start(); await flush();
    assert.equal(h.calls.find(c => c.startsWith('/history')), `/history?since=${from}&limit=1000&k=t`);
    assert.equal(h.feed.stats().lastId, topId);
    topIdNow += 10;
    await h.advance(5000);
    assert.equal(h.feed.stats().lastId, topIdNow);
    assert.ok(h.actions.some(a => a.type === 'history' && a.body.events.some(e => e.id === topIdNow)));
    assert.equal(h.sources.length, 0);
    h.feed.stop();
  });
}

for (const [label, status, delay] of [['off', 404, 60000], ['error', 500, 3000]]) {
  test(`LP1 history-only history ${label} retries without opening a stream`, async () => {
    let failing = true;
    const h = harness(p1({ '/history': (u, hub) => failing ? res(status) : p1()['/history'](u, hub) }), { events: false });
    h.feed.start(); await flush();
    assert.ok(h.actions.some(a => status === 404 ? a.type === 'collector' && !a.on : a.type === 'error' && a.what === 'history'));
    failing = false;
    await h.advance(delay);
    assert.equal(h.feed.stats().lastId, 1500);
    assert.equal(h.sources.length, 0);
    h.feed.stop();
  });
}

for (const [label, newTop, newStore] of [['recreated', 300, 'fedcba9876543210'], ['far behind', 20000, STORE]]) {
  test(`LP1 history-only ${label} store resets and bounds the new backfill`, async () => {
    let snap = SNAP;
    const h = harness(p1({ '/snapshot': () => res(200, snap), '/history': u => {
      const since = Number(u.searchParams.get('since'));
      return res(200, { events: [], next: Math.max(since, snap.last_id) });
    } }), { events: false });
    h.feed.start(); await flush();
    snap = { ...SNAP, last_id: newTop, store_id: newStore };
    await h.advance(5000);
    assert.equal(h.actions.filter(a => a.type === 'reset').length, 1);
    assert.ok(h.calls.includes(`/history?since=${Math.max(0, newTop - 400)}&limit=1000&k=t`));
    assert.equal(h.sources.length, 0);
    h.feed.stop();
  });
}

test('LP1 history-only pause/stop discard late history and resume from the last id', async () => {
  let release, pending = false;
  const h = harness(p1({ '/history': (u, hub) => pending ? new Promise(r => { release = r; }) : p1()['/history'](u, hub) }), { events: false });
  h.feed.start(); await flush();
  pending = true;
  await h.advance(5000);
  assert.equal(typeof release, 'function', 'the polling cycle must request history');
  h.feed.pause();
  const n = h.actions.length, calls = h.calls.length;
  release(res(200, { events: [{ id: 1501 }], next: 1501 }));
  await h.advance(30000);
  assert.equal(h.actions.length, n);
  assert.equal(h.calls.length, calls);
  pending = false;
  h.feed.resume(); await flush();
  assert.equal(h.calls.at(-1), '/history?since=1500&limit=1000&k=t');
  pending = true;
  await h.advance(5000);
  h.feed.stop();
  const stopped = h.actions.length;
  release(res(200, { events: [{ id: 1501 }], next: 1501 }));
  await h.advance(30000);
  assert.equal(h.actions.length, stopped);
  assert.equal(h.timers.size, 0);
  assert.equal(h.sources.length, 0);
});


test('LP1 integration coverage: accounts feed backfills passive Codex usage into the store and refreshes it', async () => {
  const { initial, reduce } = await import('../../skill/assets/ops/js/store.js');
  const { cards, contexts } = await import('../../skill/assets/ops/js/accounts-model.js');
  let state = initial(), last = 1500;
  const h = harness(p1({
    '/live.json': res(200, { machines: [{ id: 'alpha', name: 'Alpha display' }] }),
    '/snapshot': () => res(200, { ...SNAP, last_id: last, hosts: { 'h-alpha': { machine_id: 'alpha' } } }),
    '/history': u => {
      const since = Number(u.searchParams.get('since'));
      return res(200, { next: Math.max(since, last), events: since >= last ? [] : [{
        id: last, v: 1, kind: 'token.usage', host_id: 'h-alpha', ts: NOW / 1000, ts_ingest: NOW / 1000,
        provenance: 'observed', data: { harness: 'codex', session_id: 'session-synthetic',
          last_input_tokens: last === 1500 ? 25 : 50, context_window: 100,
          rate_limits: { primary: { used_percent: 12, window_minutes: 10080 } } },
      }] });
    },
  }), { ...planFor('accounts'), onAction: a => { state = reduce(state, a, {}); } });
  h.feed.start(); await flush();
  assert.equal(h.feed.stats().consumerErrors, 0);
  assert.equal(cards(null, state, NOW)[0].status, 'ok');
  assert.match(cards(null, state, NOW)[0].asOfText, /on Alpha display,/);
  assert.equal(contexts(state)[0].text, '≈ 25%');
  last++;
  await h.advance(5000);
  assert.equal(contexts(state)[0].text, '≈ 50%');
  assert.equal(state.pulses.length, 0);
  assert.equal(h.sources.length, 0);
  h.feed.stop();
});

test('AC1 integration coverage: named accounts SSE updates collector cards and an older snapshot cannot undo it', async () => {
  const { initial, reduce } = await import('../../skill/assets/ops/js/store.js');
  const { cards, chip } = await import('../../skill/assets/ops/js/accounts-model.js');
  const reading = percent => ({ provider: 'claude', source: 'command', account: {
    state: 'signed_in', email_masked: 'x•••@y•••.example', plan: 'pro' },
    meters: [{ group: 'weekly', label: 'all', window: '7d', used_percent: percent }],
    read_at: NOW / 1000 + (percent === 83 ? 1 : 0), attempt_at: NOW / 1000 + 1, error: 'identity_unverified' });
  let state = { ...initial(), machines: [{ id: 'alpha', name: 'Alpha' }] };
  const h = harness(p1({ '/snapshot': (u, hub) => res(200, { ...SNAP, last_id: Math.max(1500, hub.max),
    hosts: { 'wire-a': { machine_id: 'alpha', accounts: { claude: { command: reading(22) } } } } }) }),
  { onAction: a => { state = reduce(state, a, {}); } });
  h.feed.start(); await flush();
  // The live fixture carries no inventory: restore the page's synthetic machine list.
  state = { ...state, machines: [{ id: 'alpha', name: 'Alpha' }] };
  try {
    assert.equal(chip(cards(null, state, NOW)), 'Claude 22% wk');
    h.sources.at(-1).emit('accounts.reading', 1501, JSON.stringify({ kind: 'accounts.reading',
      host_id: 'wire-a', ts: NOW / 1000, data: reading(83) }));
    assert.equal(chip(cards(null, state, NOW)), 'Claude 83% wk');
    await h.advance(5000);
    state = { ...state, machines: [{ id: 'alpha', name: 'Alpha' }] };
    assert.equal(chip(cards(null, state, NOW)), 'Claude 83% wk');
    assert.equal(h.feed.stats().consumerErrors, 0);
  } finally { h.feed.stop(); }
});

test('P2 SSE receives every real hook event name for all harnesses, then history backfills the same envelopes', async () => {
  const kinds = ['tool.start', 'tool.end', 'subagent.start', 'subagent.stop', 'message.send', 'approval.wait', 'task.create', 'task.done', 'turn.stop'];
  const h = harness(p1());
  h.feed.start(); await flush();
  let id = 1600;
  for (const harness of ['claude', 'codex', 'agy']) for (const kind of kinds) {
    const env = { id: ++id, kind, host_id: 'alpha', provenance: 'observed', data: { harness, session_id: 'session-1' } };
    const before = h.actions.length;
    h.sources.at(-1).emit(kind, id, JSON.stringify(env));
    assert.equal(h.actions.length, before + 1, harness + ' ' + kind);
    assert.deepEqual(h.actions.at(-1).env, env);
    assert.equal(h.actions.at(-1).kind, kind);
  }
  const envelopes = h.actions.filter(a => a.type === 'event').map(a => a.env);
  h.feed.stop();
  const reloaded = harness(p1({
    '/snapshot': res(200, { ...SNAP, last_id: id }),
    '/history': u => res(200, { events: envelopes.filter(e => e.id > Number(u.searchParams.get('since'))), next: id }),
  }));
  reloaded.feed.start(); await flush();
  assert.deepEqual(reloaded.actions.filter(a => a.type === 'history').flatMap(a => a.body.events), envelopes);
  reloaded.feed.stop();
});

test('LG3b named handoff SSE reaches the store and fires one graph trace immediately', async () => {
  const { initial, reduce } = await import('../../skill/assets/ops/js/store.js');
  const { graphModel, pulseFx } = await import('../../skill/assets/ops/js/dock.js');
  let state = initial();
  const h = harness(p1({
    '/live.json': res(200, { machines: [{ id: 'alpha' }, { id: 'beta' }] }),
    '/snapshot': res(200, { ...SNAP, hosts: { 'source-1': { machine_id: 'alpha' }, 'source-2': { machine_id: 'beta' } } }),
  }), { onAction: a => { state = reduce(state, a, {}); } });
  h.feed.start(); await flush();
  const env = { kind: 'handoff', host_id: 'source-1', ts: NOW / 1000, ts_ingest: NOW / 1000,
    provenance: 'observed', data: { from_pid: 42, from_tool: 'codex', to: 'beta', label: 'lane-1' } };
  es(h).emit('handoff', 1600, JSON.stringify(env));
  assert.equal(state.lastId, 1600);
  assert.equal(state.log.at(-1).kind, 'handoff');
  const model = graphModel(state, { live: true, now: NOW });
  const effects = pulseFx(state, model, NOW, false);
  assert.deepEqual(effects.map(e => e.kind), ['trace']);
  assert.equal(effects[0].fromMachine, 'alpha'); assert.equal(effects[0].machine, 'beta');
  es(h).emit('handoff', 1600, JSON.stringify(env));
  assert.equal(pulseFx(state, model, NOW, false).length, 1);
  assert.equal(h.feed.stats().consumerErrors, 0);
  h.feed.stop();
});
