// Data feed for the ops page: polls /live.json and follows the P1 event spine. All IO is injected.
// withKey(path, search) is fmt.withKey: every URL is built as withKey(path, search), search = location.search.
// onAction is the consumer; a throw from it is counted and never changes the feed's control flow.
// stats() is a diagnostic/test hook beyond the contract's {start, stop, pause, resume}.
// /history items and SSE data are the flat P1 stored envelope plus id and ts_ingest (P1 §7);
// the store reads them as they are.
// Every P1 and P2 kind sent as `event: <kind>`. A browser hears only the names it
// listens for; keep this list aligned with the documented event kinds.
export const SSE_KINDS = Object.freeze(['collector.start', 'heartbeat', 'host.sample', 'host.vitals', 'proc.start', 'proc.exit',
  'session.start', 'session.update', 'session.end', 'turn.start', 'turn.end', 'token.usage', 'compaction',
  'adapter.unsupported', 'gap', 'collector.reset', 'tool.start', 'tool.end', 'subagent.start', 'subagent.stop',
  'message.send', 'approval.wait', 'task.create', 'task.done', 'turn.stop', 'handoff', 'context.reading', 'accounts.reading']);

export const LIVE_MS = 5000;
// Spectrum owns this small history poller only while mounted. getJSON is the page's
// keyed, no-store fetch helper; visibility and teardown invalidate in-flight replies.
export function createRollupFeed({ getJSON, now, onData, onError, setTimeout, clearTimeout }) {
  let running = false, paused = false, generation = 0, timer = null;
  const halt = () => { generation++; clearTimeout(timer); timer = null; };
  async function poll() {
    const mine = generation;
    try {
      const since = Math.max(0, Math.floor(now() / 60000) * 60 - 3600);
      const body = await getJSON('/rollups?since=' + since + '&res=60');
      if (mine !== generation) return;
      onData(body);
    } catch (e) { if (mine !== generation) return; onError?.(); }
    if (running && !paused && mine === generation) timer = setTimeout(poll, 60000);
  }
  return {
    start() { if (running) return; running = true; paused = false; poll(); },
    stop() { running = false; paused = false; halt(); },
    pause() { if (!running || paused) return; paused = true; halt(); },
    resume() { if (!running || !paused) return; paused = false; poll(); },
  };
}
const OFF_RETRY_MS = 60000, PAGE = 1000;
// A fresh load backfills only the newest BACKFILL ids; a reconnect further behind than FAR (the
// hub's own SSE reset rule, P1 §7) starts over the same way, as a reset.
const BACKFILL = 400, FAR = 10000;
const BACKOFF_S = [3, 6, 12, 24, 48, 60];

// P1 §7 /snapshot and SSE reset: store_id is 16 hex; anything else is treated as absent.
const storeIdOf = b => (b && typeof b.store_id === 'string' && b.store_id ? b.store_id : null);

// events: false backfills /history with each snapshot cycle, without /events.
// This keeps passive usage available in accounts without holding a stream client.
// pause()/resume() follow page visibility: pause closes the stream and stops polling;
// resume reloads /snapshot, backfills from lastId and reopens only when events is true.
export function createFeed({ fetch, EventSource, onAction, now, withKey, search, setTimeout, clearTimeout, events = true }) {
  let running = false, paused = false, liveTimer = null, p1Timer = null;
  let run = 0;      // bumped by start(), stop(), pause() and resume(), so a poll from an earlier run cannot reschedule
  let gen = 0;      // bumped by stop(), pause() and reloads, so stale async work dispatches nothing
  let lastId = 0, loadFails = 0, streamFails = 0, es = null, skipped = 0, consumerErrors = 0;
  let storeId = null, ready = false;   // ready: the last load finished and nothing has failed since

  const emit = a => { try { onAction(a); } catch (e) { consumerErrors++; } };
  const url = path => withKey(path, search);
  const getJSON = async path => {
    const r = await fetch(url(path), { cache: 'no-store' });
    if (!r.ok) throw Object.assign(new Error(path), { status: r.status });
    return r.json();
  };

  async function pollLive() {
    const my = run;
    if (ready) { if (events) pollSnapshot(); else load(); }
    let action;
    try {
      action = { type: 'live', body: await getJSON('/live.json') };
    } catch (e) {
      action = { type: 'error', what: 'live' };
    }
    if (my !== run) return;
    liveTimer = setTimeout(pollLive, LIVE_MS);
    emit({ ...action, now: now() });
  }

  const backoffMs = n => BACKOFF_S[Math.min(n, BACKOFF_S.length - 1)] * 1000;
  const retryLoad = ms => { clearTimeout(p1Timer); p1Timer = setTimeout(load, ms); };

  // The hub's ids restarted (new store_id, or a last_id below what this page has seen).
  const restarted = (snap, seen) => {
    const sid = storeIdOf(snap);
    return (storeId !== null && sid !== null && sid !== storeId)
      || (Number.isInteger(snap && snap.last_id) && snap.last_id < seen);
  };

  function collectorOff() {
    ready = false;
    closeStream();
    loadFails = 0;
    emit({ type: 'collector', on: false });
    retryLoad(OFF_RETRY_MS);
  }

  // F6: P1 derives staleness only when /snapshot is read, so it is re-read with every /live.json.
  async function pollSnapshot() {
    const my = gen, seen = lastId;
    let snap;
    try {
      snap = await getJSON('/snapshot');
    } catch (e) {
      if (my !== gen) return;
      if (e.status === 404) collectorOff();
      else emit({ type: 'error', what: 'snapshot', now: now() });
      return;
    }
    if (my !== gen) return;
    if (restarted(snap, seen)) { reset(null); return; }
    storeId = storeIdOf(snap) ?? storeId;
    emit({ type: 'snapshot', body: snap, now: now(), seen });
  }

  async function load() {
    clearTimeout(p1Timer);
    const my = ++gen;
    ready = false;
    let what = 'snapshot';
    try {
      const seen = lastId;
      const snap = await getJSON('/snapshot');
      if (my !== gen) return;
      const top = Number.isInteger(snap && snap.last_id) ? snap.last_id : null;
      if (lastId > 0 && (restarted(snap, seen) || (top !== null && top - lastId > FAR))) {
        lastId = 0;
        emit({ type: 'reset' });
      }
      storeId = storeIdOf(snap);
      emit({ type: 'collector', on: true });
      emit({ type: 'snapshot', body: snap, now: now(), seen: lastId });
      what = 'history';
      if (lastId === 0 && top !== null) lastId = Math.max(0, top - BACKFILL);
      for (;;) {
        const body = await getJSON('/history?since=' + lastId + '&limit=' + PAGE);
        if (my !== gen) return;
        emit({ type: 'history', body, now: now() });
        const next = body && body.next;
        if (!Number.isInteger(next) || next <= lastId) break;
        lastId = next;
      }
      loadFails = 0;
      ready = true;
      if (events) openStream();
    } catch (e) {
      if (my !== gen) return;
      if (e.status === 404) {
        collectorOff();
      } else {
        emit({ type: 'error', what, now: now() });
        retryLoad(backoffMs(loadFails++));
      }
    }
  }

  const closeStream = () => { if (es) es.close(); es = null; };

  function onMessage(evt) {
    const id = Number(evt.lastEventId);
    let env;
    try { env = JSON.parse(evt.data); } catch (e) { env = undefined; }
    if (!evt.lastEventId || !Number.isInteger(id) || env === undefined) { skipped++; return; }
    streamFails = 0;
    if (id <= lastId) return;
    lastId = id;
    emit({ type: 'event', id, kind: evt.type, env, now: now() });
  }

  // Everything restarts: the store goes back to initial() and the next load backfills the newest ids.
  function reset(newStoreId) {
    closeStream();
    ready = false;
    lastId = 0;
    storeId = newStoreId;
    emit({ type: 'reset' });
    load();
  }

  // P1 §7: `event: reset` with data {"store_id"} (a browser never dispatches it without data).
  function onReset(evt) {
    let data = null;
    try { data = JSON.parse(evt.data); } catch (e) { data = null; }
    reset(storeIdOf(data));
  }

  // EventSource cannot see a 404, so reconnect through load(): /snapshot detects collector off,
  // /history?since=lastId backfills what the dead stream missed.
  function onError() {
    closeStream();
    ready = false;
    emit({ type: 'error', what: 'events', now: now() });
    retryLoad(backoffMs(streamFails++));
  }

  function openStream() {
    closeStream();
    const mine = es = new EventSource(url('/events?since=' + lastId));
    // A closed stream may still deliver a queued event; only the current one is heard.
    const own = fn => evt => { if (es === mine) fn(evt); };
    for (const k of [...SSE_KINDS, 'message']) es.addEventListener(k, own(onMessage));
    es.addEventListener('reset', own(onReset));
    es.onerror = own(onError);
  }

  function halt() {
    run++;
    gen++;
    ready = false;
    clearTimeout(liveTimer);
    clearTimeout(p1Timer);
    closeStream();
  }

  function go() {
    run++;
    pollLive();
    load();
  }

  return {
    stats: () => ({ skipped, lastId, consumerErrors }),
    start() {
      if (running) return;
      running = true;
      paused = false;
      go();
    },
    stop() {
      running = false;
      paused = false;
      halt();
    },
    pause() {
      if (!running || paused) return;
      paused = true;
      halt();
    },
    resume() {
      if (!running || !paused) return;
      paused = false;
      go();
    },
  };
}
