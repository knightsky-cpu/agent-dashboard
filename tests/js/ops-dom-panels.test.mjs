// Bottom-row panels (dom-panels): Run log, Dispatch, Tokens & context and the accounts slot.
// The HTML builders are pure and tested on fixture state; mount() is tested against a tiny fake element.
// Layout and visuals (grid, tiers, the wall column) are covered by the headless checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { PAL } from '../../skill/assets/ops/js/fmt.js';
import { emptyText, dispatch } from '../../skill/assets/ops/js/derive.js';
import {
  breakText, logItems, logHTML, logCount, dispatchHTML, tokensHTML, contextHTML, shellHTML, fmtTokens, mount, LOG_ROWS,
} from '../../skill/assets/ops/js/panels.js';

const read = name => readFileSync(new URL('../fixtures/p4/' + name, import.meta.url), 'utf8');
const json = name => JSON.parse(read(name));
const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
const deps = (() => {
  const begin = '// @pure:status begin', end = '// @pure:status end';
  const block = template.slice(template.indexOf(begin) + begin.length, template.indexOf(end));
  return vm.runInContext(block + '\n;({ liveStatus, liveBasis, badgeParts })', vm.createContext({ LIVE: true }));
})();

const NOW = Date.parse('2026-12-06T10:03:12Z');
const run = (s, a) => reduce(s, a, deps);
const live = () => run(initial(), { type: 'live', body: json('live-basic.json'), now: NOW - 12000 });
const full = () => {
  let s = live();
  s = run(s, { type: 'collector', on: true });
  s = run(s, { type: 'snapshot', body: json('snapshot-basic.json'), now: NOW });
  return run(s, { type: 'history', body: json('history-basic.json'), now: NOW });
};
const rowOf = (html, id) => {
  const i = html.indexOf('data-ev="' + id + '"');
  assert.ok(i >= 0, 'row ' + id + ' present');
  return html.slice(html.lastIndexOf('<', i), html.indexOf('</button>', i));
};

// ---------- run log ----------

test('breakText: gap names the missing seq range, collector.reset says restarted', () => {
  assert.equal(breakText({ kind: 'gap', from_seq: 8, to_seq: 10 }), 'data missing from seq 8 to 10');
  assert.equal(breakText({ kind: 'collector.reset' }), 'collector restarted');
  assert.equal(breakText({ kind: 'gap' }), 'data missing from seq ? to ?');
});

test('log: newest first, kind + machine + text, rows carry their event id', () => {
  const s = full(), items = logItems(s);
  const ids = items.map(x => x.id);
  assert.deepEqual(ids, ids.slice().sort((a, b) => b - a));
  assert.ok(!ids.includes(8), 'host.sample is not in the log');
  const html = logHTML(s, {});
  const r21 = rowOf(html, 21);
  assert.match(r21, /token\.usage/);
  assert.match(r21, /Charlie/);
  assert.match(r21, /codex tokens: 48000 total/);
  assert.ok(html.indexOf('data-ev="36"') < html.indexOf('data-ev="1"'));
  assert.doesNotMatch(html, /data-ev="37"/, 'heartbeat is not in the log');
  assert.doesNotMatch(html, /example-host/);
});

test('log: gap and collector.reset are visible break lines, not ordinary rows', () => {
  const html = logHTML(full(), {});
  const gap = rowOf(html, 26), reset = rowOf(html, 33);
  assert.match(gap, /class="lr brk/);
  assert.match(gap, /data missing from seq 8 to 10/);
  assert.match(gap, /Alpha/);
  assert.match(reset, /class="lr brk/);
  assert.match(reset, /collector restarted/);
  assert.match(reset, /Bravo/);
});

test('log: inferred entries are dashed and marked ≈, observed ones are not', () => {
  const html = logHTML(full(), {});
  const inf = rowOf(html, 32), obs = rowOf(html, 21);
  assert.match(inf, /class="lr dsh/);
  // Not the theme's .inf class: its ::before would add a stray grid cell.
  assert.doesNotMatch(logHTML(full(), {}), /\binf\b"/);
  assert.match(inf, /≈ inferred/);
  assert.doesNotMatch(obs, /≈/);
  assert.doesNotMatch(obs, /class="lr dsh/);
});

test('log: collector off shows the contract text; empty log says No recent events', () => {
  const off = run(live(), { type: 'collector', on: false });
  assert.match(logHTML(off, {}), new RegExp(emptyText.collectorOff));
  assert.equal(emptyText.collectorOff, 'Event feed not enabled yet: showing 15-second snapshots');
  assert.match(logHTML(live(), {}), /No recent events/);
  assert.match(logHTML(run(live(), { type: 'collector', on: true }), {}), /No recent events/);
  assert.doesNotMatch(logHTML(live(), {}), /data-ev/);
});

test('log: rows are capped and the count says so', () => {
  const s = full();
  const many = { ...s, log: Array.from({ length: 300 }, (_, i) => ({ id: i + 1, ts: 1796551205 + i, host: 'alpha', kind: 'proc.start', provenance: 'observed', text: 't' })) };
  assert.equal((logHTML(many, {}).match(/data-ev=/g) || []).length, LOG_ROWS);
  assert.equal(logCount(many), LOG_ROWS + ' of 300 · newest first');
  assert.equal(logCount(full()), logItems(full()).length + ' events · newest first');
});

test('log: data text and colours go through esc and hex', () => {
  const s = full();
  const bad = {
    ...s,
    machines: s.machines.map(m => m.id === 'alpha' ? { ...m, name: '<b>A</b>', color: 'red;background:url(x)' } : m),
    log: [{ id: 99, ts: 1796551400, host: 'alpha', kind: '<script>', provenance: 'observed', text: '<img src=x onerror=1>' },
      { id: 100, ts: 1796551401, host: '"><i>', kind: 'proc.start', provenance: 'weird', text: 'x' }],
  };
  const html = logHTML(bad, {});
  assert.doesNotMatch(html, /<img|<script>|<b>A<\/b>|url\(x\)|"><i>/);
  assert.match(html, /&lt;img src=x onerror=1&gt;/);
  assert.match(html, new RegExp('data-c="' + PAL[0] + '"'));
  // Unknown provenance normalises to inferred.
  assert.match(rowOf(html, 100), /class="lr dsh/);
});

test('log: only rows that pulsed flash, only once, never with reduced motion', () => {
  const s = full();
  const pulsed = { ...s, pulses: [{ id: 36, kind: 'proc.start', host: 'alpha', agent: null, session: null, at: NOW }] };
  assert.match(rowOf(logHTML(pulsed, { flashAfter: 35 }), 36), /\bnw\b/);
  assert.doesNotMatch(rowOf(logHTML(pulsed, { flashAfter: 36 }), 36), /\bnw\b/);
  assert.doesNotMatch(rowOf(logHTML(pulsed, { flashAfter: 35, reduced: true }), 36), /\bnw\b/);
  assert.doesNotMatch(rowOf(logHTML(s, { flashAfter: 0 }), 36), /\bnw\b/, 'history backfill never flashes');
});

// ---------- dispatch ----------

test('dispatch: par is the busy count, ser the review+wait count, per machine and in total', () => {
  const s = full(), d = dispatch(s), html = dispatchHTML(s);
  for (const m of d.machines) {
    const i = html.indexOf('data-m="' + m.machine + '"');
    assert.ok(i >= 0, m.machine);
    const row = html.slice(i, html.indexOf('</div>', html.indexOf('class="dn"', i)));
    assert.match(row, new RegExp('<b>' + m.par + '</b> par · <b>' + m.ser + '</b> ser'));
  }
  assert.match(html, new RegExp('<b>' + d.par + '</b> busy'));
  assert.match(html, new RegExp('<b>' + d.ser + '</b> in review or waiting'));
  assert.doesNotMatch(html, /queue/i);
  assert.doesNotMatch(html, /example-host/);
});

test('dispatch: one block per agent, status classes, unrecorded dashed, colours through hex', () => {
  const s = full(), html = dispatchHTML(s);
  assert.match(html, /data-m="bravo"[^]*?class="u dsh"/, 'bravo scratch-lane is not in records');
  assert.match(html, /data-c="#ff2bd6"/);
  const bad = { ...s, machines: [{ ...s.machines[0], name: '<x>', color: 'url(x)' }] };
  const b = dispatchHTML(bad);
  assert.doesNotMatch(b, /<x>|url\(x\)/);
  assert.match(b, new RegExp('data-c="' + PAL[0] + '"'));
  assert.match(dispatchHTML(initial()), /No machines yet/);
});

// ---------- tokens and context ----------

test('tokens: Codex total with ≈, Claude and agy not available until P2', () => {
  const html = tokensHTML(full());
  // The newest token.usage total of the one Codex session (id 43: 277000; totals are not summed across events).
  assert.match(html, /data-hn="codex"[^]*?≈ 277\.0k/);
  assert.match(html, /data-hn="claude"[^]*?not available until P2/);
  assert.match(html, /data-hn="agy"[^]*?not available until P2/);
  assert.match(tokensHTML(live()), /No Codex sessions yet/);
  assert.equal(fmtTokens(950), '950');
  assert.equal(fmtTokens(48000), '48.0k');
  assert.equal(fmtTokens(2500000), '2.5M');
});

test('context: Codex rows carry ≈ and a dashed gauge; no session ids rendered', () => {
  const html = contextHTML(full());
  // last_input_tokens / context_window of the newest turn (88000 / 200000), never the cumulative input_tokens (246000).
  assert.match(html, /≈ 44%/);
  assert.match(html, /data-w="44"/);
  assert.doesNotMatch(html, /≈ 100%/);
  assert.match(html, /class="cr dsh"/);
  assert.match(html, /Charlie/);
  assert.doesNotMatch(html, /cccccccc-0000/);
  assert.match(html, /Claude[^]*?not available until P2/);
  assert.match(html, /agy[^]*?not available until P2/);
});

// ---------- shell and mount ----------

test('shell: all panels plus an empty #acctSlot; compact pipeline view keeps only the log', () => {
  const h = shellHTML({});
  for (const p of ['log', 'logn', 'disp', 'tok', 'ctx']) assert.match(h, new RegExp('data-part="' + p + '"'));
  assert.match(h, /<div id="acctSlot" class="acct-slot" data-acct-panel><\/div>/);
  assert.match(h, /Run log/);
  assert.match(h, /Tokens &amp; context/);
  const c = shellHTML({ only: ['log'], compact: true });
  assert.match(c, /class="side compact"/);
  assert.match(c, /data-part="log"/);
  assert.doesNotMatch(c, /data-part="disp"|acctSlot|data-part="tok"/);
});

const fakeEl = () => {
  const parts = {}, handlers = {};
  const part = sel => (parts[sel] = parts[sel] || { innerHTML: '', textContent: '', set: 0, setAttribute() {} });
  return {
    parts, handlers, _html: '', writes: 0,
    ownerDocument: { defaultView: {}, addEventListener() {}, removeEventListener() {} },
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = v; this.writes++; },
    querySelector(sel) { return /data-part|#acctSlot/.test(sel) && this._html.includes(sel.replace(/^#/, 'id="').replace(/^\[data-part="(\w+)"\]$/, 'data-part="$1"')) ? part(sel) : null; },
    addEventListener(t, f) { handlers[t] = f; },
    removeEventListener(t, f) { if (handlers[t] === f) delete handlers[t]; },
  };
};
const ctxOf = extra => ({ openInspector(ref) { this.opened.push(ref); }, opened: [], reducedMotion: () => false, ...extra });

test('mount: renders each part, never rewrites the shell or the accounts slot', () => {
  const el = fakeEl(), ctx = ctxOf();
  const h = mount(el, ctx);
  assert.equal(typeof h.render, 'function');
  assert.equal(typeof h.resize, 'function');
  assert.equal(typeof h.destroy, 'function');
  const s = full();
  h.render(s, new Set(['machines', 'agents', 'log', 'hosts']));
  assert.match(el.parts['[data-part="log"]'].innerHTML, /data-ev="36"/);
  assert.match(el.parts['[data-part="disp"]'].innerHTML, /data-m="alpha"/);
  assert.match(el.parts['[data-part="tok"]'].innerHTML, /data-hn="codex"/);
  assert.match(el.parts['[data-part="ctx"]'].innerHTML, /≈ 44%/);
  const slot = el.querySelector('#acctSlot');
  slot.innerHTML = '<p>panel</p>';
  h.render(s, new Set(['log', 'machines', 'agents', 'hosts', 'ui']));
  assert.equal(el.writes, 1, 'shell written once');
  assert.equal(slot.innerHTML, '<p>panel</p>');
  assert.equal(h.slot, slot);
});

test('mount: log changes refresh dispatch link notes and leave token panels alone', () => {
  const el = fakeEl(), h = mount(el, ctxOf()), s = full();
  h.render(s, new Set(['log']));
  assert.match(el.parts['[data-part="disp"]'].innerHTML, /Status counts only/);
  assert.equal(el.parts['[data-part="tok"]'].innerHTML, '');
  const before = el.parts['[data-part="log"]'].innerHTML;
  el.parts['[data-part="log"]'].innerHTML = 'kept';
  h.render(s, new Set(['agents']));
  assert.equal(el.parts['[data-part="log"]'].innerHTML, 'kept');
  assert.ok(before.length > 0);
});

test('mount: clicking a log row with an id opens the inspector with that event', () => {
  const el = fakeEl(), ctx = ctxOf(), h = mount(el, ctx);
  h.render(full(), new Set(['log']));
  const row = id => ({ closest: sel => (sel === '[data-ev]' && id !== null ? { dataset: { ev: String(id) } } : null) });
  el.handlers.click({ type: 'click', detail: 0, target: row(21) });
  el.handlers.click({ type: 'click', detail: 0, target: row(null) });
  el.handlers.click({ type: 'click', detail: 0, target: { closest: () => ({ dataset: { ev: 'abc' } }) } });
  assert.deepEqual(ctx.opened, [{ type: 'event', id: 21 }]);
  h.destroy();
  assert.equal(el.handlers.click, undefined);
});

test('mount: pipeline view gets the compact log-only shell from ctx.opts', () => {
  const el = fakeEl(), h = mount(el, ctxOf({ opts: { only: ['log'], compact: true } }));
  assert.match(el.innerHTML, /class="side compact"/);
  h.render(full(), new Set(['machines', 'agents', 'log']));
  assert.equal(el.querySelector('[data-part="disp"]'), null);
  assert.equal(h.slot, null);
});

test('mount: the first render never flashes; a new pulsed row flashes once; reduced motion never', () => {
  const s = full();
  const p = (st, id) => ({ ...st, pulses: [{ id, kind: 'proc.start', host: 'alpha', agent: null, session: null, at: NOW }] });
  const add = (st, id) => p({ ...st, log: st.log.concat({ id, ts: 1796551400, host: 'alpha', kind: 'proc.start', provenance: 'observed', text: 'x' }) }, id);
  const el = fakeEl(), h = mount(el, ctxOf());
  h.render(p(s, 36), new Set(['log']));
  assert.doesNotMatch(el.parts['[data-part="log"]'].innerHTML, /\bnw\b/);
  const s2 = add(s, 100); // history holds ids 1..45; a live event comes after
  h.render(s2, new Set(['log']));
  assert.match(el.parts['[data-part="log"]'].innerHTML, /class="lr nw" data-ev="100"/);
  h.render(s2, new Set(['ui']));
  assert.doesNotMatch(el.parts['[data-part="log"]'].innerHTML, /\bnw\b/);
  const el2 = fakeEl(), h2 = mount(el2, ctxOf({ reducedMotion: () => true }));
  h2.render(s, new Set(['log']));
  h2.render(add(s, 100), new Set(['log']));
  assert.doesNotMatch(el2.parts['[data-part="log"]'].innerHTML, /\bnw\b/);
});

test('mount: fills #acctSlot through ctx.accounts.mountPanel and destroys it; a throwing panel is contained', () => {
  const calls = [];
  const accounts = { mountPanel(el) { calls.push(['mount', el]); return { render() {}, destroy() { calls.push(['destroy']); } }; } };
  const el = fakeEl(), h = mount(el, ctxOf({ accounts }));
  assert.match(el.innerHTML, /<div id="acctSlot" class="acct-slot" data-acct-panel><\/div>/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], el.querySelector('#acctSlot'));
  h.render(full(), new Set(['agents']));
  h.destroy();
  assert.deepEqual(calls.map(c => c[0]), ['mount', 'destroy']);
  const bad = mount(fakeEl(), ctxOf({ accounts: { mountPanel() { throw new Error('boom'); } } }));
  assert.equal(typeof bad.render, 'function');
  bad.destroy();
  // No accounts in ctx, or the compact log-only strip: nothing to fill.
  mount(fakeEl(), ctxOf());
  const c = [];
  mount(fakeEl(), ctxOf({ opts: { only: ['log'] }, accounts: { mountPanel: () => c.push(1) } }));
  assert.equal(c.length, 0);
});

test('log (coverage, F8): a host with no machine (foxtrot, machine_id null) is "unknown machine"; bravo-1 shows as Bravo', () => {
  const html = logHTML(full(), {});
  const row = id => { const i = html.indexOf('data-ev="' + id + '"'); assert.ok(i >= 0, 'row ' + id); return html.slice(i, html.indexOf('</button>', i)); };
  assert.match(row(41), /<span class="a">unknown machine<\/span>/);
  assert.match(row(33), /<span class="a">Bravo<\/span>/);
  assert.doesNotMatch(html, /bravo-1|example-host/);
});
