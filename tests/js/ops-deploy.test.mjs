// DV1: invented deployment snapshots, DOM identity and the fourth Machines tab.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dom, fire } from './ops-fix-dom.mjs';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { dirtyOf, paint } from '../../skill/assets/ops/js/views.js';
import { mount as mountMachines } from '../../skill/assets/ops/js/machines-view.js';

const url = new URL('../../skill/assets/ops/js/deploy-view.js', import.meta.url);
const deploy = existsSync(url) ? await import(url) : {};
const NOW = 2000000, CODE = '012345abcdef';
const snapshot = () => ({ last_id: 0, deploy: { collector_code: CODE }, hosts: {
  'wire-a': { machine_id: 'alpha', stale: false,
    collector: { code: CODE, python: '3.9', os: 'Linux', started_at: 1940 },
    harness: { claude: { version: '2.9', seen_at: 1970 }, codex: { version: '0.100', seen_at: 1980 } } },
  'wire-b': { machine_id: 'bravo', stale: true,
    collector: { code: 'abcdef012345', python: '3.10', os: 'Darwin', started_at: 1900 },
    harness: { claude: { version: '2.10', seen_at: 1960 }, codex: { version: 'dev', seen_at: 1980 } } },
} });
const seed = () => ({ ...initial(), machines: [{ id: 'bravo', name: 'Bravo' }, { id: 'alpha', name: 'Alpha' }] });
const state = (body = snapshot()) => reduce(seed(), { type: 'snapshot', body });
const need = name => { assert.equal(typeof deploy[name], 'function', `DV1 needs ${name}`); return deploy[name]; };

test('DV1 store keeps deployment expectation and mapped per-machine readings, clears absent/reset data', () => {
  const body = snapshot(), s = state(body);
  assert.deepEqual(s.deploy, { collector_code: CODE });
  assert.deepEqual(s.hosts.alpha.collector, body.hosts['wire-a'].collector);
  assert.deepEqual(s.hosts.alpha.harness, body.hosts['wire-a'].harness);
  assert.equal(s.hosts.bravo.collector.code, 'abcdef012345');
  assert.equal(s.hosts['wire-a'], undefined);
  const next = reduce(s, { type: 'snapshot', body: { last_id: 0, hosts: { 'wire-a': { machine_id: 'alpha' } } } });
  assert.equal(next.deploy, null);
  assert.equal(next.hosts.alpha.collector, null);
  assert.deepEqual(next.hosts.alpha.harness, {});
  assert.equal(reduce(s, { type: 'reset' }).deploy, null);
  assert.ok(dirtyOf(s, { ...s, deploy: { collector_code: 'abcdef012345' } }).has('hosts'));
});

test('DV1 rows follow machine order and show collector comparison, environment, ages and stale state', () => {
  const html = need('deployHTML')(state(), NOW), { el } = dom(); el.innerHTML = html;
  assert.deepEqual(el.querySelectorAll('[data-deploy-machine]').map(n => n.dataset.deployMachine), ['bravo', 'alpha']);
  const a = el.querySelector('[data-deploy-machine="alpha"]'), b = el.querySelector('[data-deploy-machine="bravo"]');
  assert.match(a.textContent, /matches/); assert.match(a.textContent, /Python 3\.9.*Linux.*started 1 m ago/);
  assert.match(a.textContent, /2\.9.*seen 30 s ago/);
  assert.match(b.textContent, /differs \(abcdef012345\)/); assert.match(b.textContent, /Python 3\.10.*Darwin/);
  assert.ok(b.classList.contains('stale')); assert.ok(b.querySelector('.deploy-differs'));
  assert.equal(a.classList.contains('stale'), false);
  assert.match(el.querySelector('.deploy-summary').textContent, /^1 collectors differ$/);
  assert.equal(el.querySelectorAll('button,a,input,[tabindex]').length, 0, 'all rows are read-only');
});

test('DV1 unknown, absent and legacy collector states are explicit; only full matches claim all match', () => {
  const render = need('deployHTML');
  for (const [value, text] of [[null, 'unknown'], ['unknown', 'unknown'], ['1', 'old collector']]) {
    const body = snapshot(); body.hosts['wire-a'].collector = value === null ? null : { code: value };
    assert.match(render(state(body), NOW), new RegExp(text));
  }
  const body = snapshot(); body.hosts['wire-b'].collector.code = CODE;
  assert.match(render(state(body), NOW), /All collectors match the hub/);
  body.hosts['wire-a'].collector = null;
  assert.doesNotMatch(render(state(body), NOW), /All collectors match/);
  body.deploy.collector_code = 'unknown'; body.hosts['wire-a'].collector = { code: 'unknown' };
  assert.doesNotMatch(render(state(body), NOW), /All collectors match/);
  assert.match(render(initial(), NOW), /No machines configured/);
});

test('DV1 dotted versions compare numerically, zero-pad, and exclude nonnumeric text', () => {
  const compare = need('compareVersions');
  for (const [a, b, expected] of [['2.9', '2.10', -1], ['2.10', '2.9', 1], ['1', '1.0.0', 0],
    ['01.2', '1.2', 0], ['2.10.1', '2.10', 1], ['999999999999999999999', '999999999999999999998', 1],
    ['dev', '2.10', null], ['v2.10', '2.10', null], ['1.2-beta', '1.2', null], ['', '1', null]])
    assert.equal(compare(a, b), expected, `${a} / ${b}`);
});

test('DV1b Deploy excludes presence-only devices from rows and matching summary', () => {
  const body = snapshot(); body.hosts['wire-b'].collector.code = CODE;
  const s = state(body); s.presenceMachines = [{ id: 'phone', name: 'Phone' }];
  const { el } = dom(); el.innerHTML = need('deployHTML')(s, NOW);
  assert.deepEqual(el.querySelectorAll('[data-deploy-machine]').map(n => n.dataset.deployMachine), ['bravo', 'alpha']);
  assert.equal(el.querySelector('.deploy-summary').textContent, 'All collectors match the hub');
});

test('DV1b presence-only configuration has no deployment rows or comparison summary', () => {
  const s = { ...initial(), presenceMachines: [{ id: 'phone', name: 'Phone' }] };
  const { el } = dom(); el.innerHTML = need('deployHTML')(s, NOW);
  assert.equal(el.querySelectorAll('[data-deploy-machine]').length, 0);
  assert.equal(el.querySelector('.deploy-summary').textContent, 'No machines configured.');
  assert.equal(el.textContent.match(/No machines configured\./g)?.length, 1, 'show the empty message once');
  assert.doesNotMatch(el.textContent, /collectors differ|All collectors match/);
});

test('DV1b unknown or absent hub expectation makes valid collector rows unknown', () => {
  for (const expectation of [{ collector_code: 'unknown' }, {}, null]) {
    const body = snapshot(); body.deploy = expectation;
    const { el } = dom(); el.innerHTML = need('deployHTML')(state(body), NOW);
    for (const row of el.querySelectorAll('[data-deploy-machine]')) {
      assert.equal(row.querySelector('.deploy-collector b').textContent, 'unknown');
      assert.ok(row.querySelector('.deploy-unknown'));
      assert.equal(row.querySelector('.deploy-differs'), null);
    }
    assert.equal(el.querySelector('.deploy-summary').textContent, '0 collectors differ');
  }
});

test('DV1b escapes metadata and machine attribute injections', () => {
  const body = snapshot();
  body.hosts['wire-a'].collector.python = '<img src=x onerror="bad">';
  body.hosts['wire-a'].collector.os = '<svg onload="bad">';
  const s = state(body), injected = 'alpha" data-injected="yes';
  s.machines[1].id = injected; s.hosts[injected] = s.hosts.alpha;
  const html = need('deployHTML')(s, NOW), { el } = dom(); el.innerHTML = html;
  assert.doesNotMatch(html, /<img|<svg|data-injected="yes/);
  assert.match(html, /&lt;img src=x onerror=&quot;bad&quot;&gt;/);
  assert.match(html, /&lt;svg onload=&quot;bad&quot;&gt;/);
  const row = el.querySelectorAll('[data-deploy-machine]')[1];
  // This lightweight DOM retains entities in attributes; the raw markup must escape quotes.
  assert.equal(row.getAttribute('data-deploy-machine'), 'alpha&quot; data-injected=&quot;yes');
  assert.equal(row.hasAttribute('data-injected'), false);
});

test('DV1b suppresses a planted agy harness reading', () => {
  const body = snapshot(); body.hosts['wire-a'].harness.agy = { version: '99.123', seen_at: 1900 };
  const html = need('deployHTML')(state(body), NOW), { el } = dom(); el.innerHTML = html;
  const row = el.querySelector('[data-deploy-machine="alpha"]');
  assert.equal(row.querySelector('[data-harness="agy"]').textContent, 'agy—');
  assert.doesNotMatch(html, /99\.123/);
});

test('DV1 soft warning marks only older numeric versions of the same harness; agy and missing show dash', () => {
  const html = need('deployHTML')(state(), NOW), { el } = dom(); el.innerHTML = html;
  const a = el.querySelector('[data-deploy-machine="alpha"]'), b = el.querySelector('[data-deploy-machine="bravo"]');
  assert.ok(a.querySelector('[data-harness="claude"]').classList.contains('deploy-older'));
  assert.equal(b.querySelector('[data-harness="claude"]').classList.contains('deploy-older'), false);
  assert.equal(a.querySelector('[data-harness="codex"]').classList.contains('deploy-older'), false);
  assert.match(b.querySelector('[data-harness="codex"]').textContent, /dev/);
  for (const row of [a, b]) assert.equal(row.querySelector('[data-harness="agy"]').textContent, 'agy—');
  const body = snapshot(); body.hosts['wire-a'].harness = {};
  el.innerHTML = deploy.deployHTML(state(body), NOW);
  assert.equal(el.querySelector('[data-deploy-machine="alpha"] [data-harness="claude"]').textContent, 'Claude—');
  const css = readFileSync(new URL('../../skill/assets/ops/network.css', import.meta.url), 'utf8');
  assert.match(css, /\.deploy-older\s*\{[^}]*color:[^}]*var\(--wait\)/);
  assert.match(css, /\.deploy-row\.stale\s*\{[^}]*opacity:/);
});

test('DV1 data text is escaped and fingerprints display at most their valid 12 characters', () => {
  const body = snapshot(); body.hosts['wire-a'].collector.code = CODE + 'ffff';
  body.hosts['wire-a'].harness.claude.version = '<img src=x>';
  const s = state(body); s.machines[0].name = '<script>bad</script>';
  const html = need('deployHTML')(s, NOW);
  assert.doesNotMatch(html, /<img|<script|012345abcdefffff/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.match(html, /&lt;script&gt;bad&lt;\/script&gt;/);
});

test('DV1 mount patches unchanged row/cell/text identities, then updates readings, ages and expectation', () => {
  const mount = need('mount'), { el } = dom(); let now = NOW;
  const h = mount(el, { now: () => now });
  try {
    h.render(state()); paint(el);
    const row = el.querySelector('[data-deploy-machine="alpha"]'), cell = row.querySelector('[data-harness="claude"]');
    const label = cell.querySelector('b'), text = label.childNodes[0];
    const changed = snapshot(); changed.hosts['wire-a'].harness.claude.version = '2.11';
    now += 10000; h.render(state(changed), new Set(['hosts']));
    assert.ok(el.querySelector('[data-deploy-machine="alpha"]') === row, 'preserve row identity');
    assert.ok(row.querySelector('[data-harness="claude"]') === cell, 'preserve harness cell identity');
    assert.ok(cell.querySelector('b') === label, 'preserve version label identity');
    assert.ok(label.childNodes[0] === text, 'preserve version text identity');
    assert.equal(label.textContent, '2.11'); assert.match(cell.textContent, /seen 40 s ago/);
    assert.equal(cell.classList.contains('deploy-older'), false);
    changed.deploy.collector_code = 'abcdef012345'; h.render(state(changed), new Set(['hosts']));
    assert.match(row.textContent, /differs \(012345abcdef\)/);
    h.render(state(changed), new Set(['machines']));
    assert.ok(row.querySelector('[data-harness="claude"]') === cell, 'preserve cell after machines update');
    // Any future painter hints must declare ownership on the node they mutate.
    for (const n of el.querySelectorAll('[data-c],[data-w],[data-h],[data-bg],[data-cc]'))
      assert.ok(n.hasAttribute('data-anim'));
  } finally { h.destroy(); }
  assert.equal(el.childNodes.length, 0);
});

test('DV1 fourth tab opens by hash and click, preserves earlier tabs and mounts the latest snapshot', () => {
  const { el, doc } = dom(), win = doc.defaultView;
  win.location = { pathname: '/view/machines', search: '?k=invented', hash: '#deploy' };
  const urls = []; win.history = { replaceState(s, t, url) { urls.push(url); win.location.hash = '#deploy'; } };
  const h = mountMachines(el, { now: () => NOW, view: 'machines' });
  try {
    h.render(state());
    assert.deepEqual(el.querySelectorAll('[data-machines-view]').map(n => n.textContent), ['Overview', 'Network', 'Accounts', 'Deploy']);
    const panel = el.querySelector('[data-machines-panel="deploy"]');
    assert.equal(panel.hidden, false); assert.match(panel.textContent, /1 collectors differ/);
    fire(el.querySelector('[data-machines-view="overview"]'), 'click');
    const changed = snapshot(); changed.hosts['wire-b'].collector.code = CODE; h.render(state(changed));
    fire(el.querySelector('[data-machines-view="deploy"]'), 'click');
    assert.equal(panel.hidden, false); assert.match(panel.textContent, /All collectors match the hub/);
    assert.equal(urls.at(-1), '/view/machines?k=invented#deploy');
  } finally { h.destroy(); }
});
