import test from 'node:test';
import assert from 'node:assert/strict';
import { dom, fire } from './ops-fix-dom.mjs';
import { fixture, NOW } from './ops-pg-fixture.mjs';
import { mount } from '../../skill/assets/ops/js/machines-view.js';
import { networkHTML } from '../../skill/assets/ops/js/network.js';
import { headerHTML } from '../../skill/assets/ops/js/header.js';

const names = ['overview', 'telemetry', 'network'];
const ctx = { view: 'machines', now: () => NOW, reducedMotion: () => false, dpr: () => 1 };
function page(hash = '') {
  const p = dom(), win = p.doc.defaultView, calls = [], timers = new Map(), observers = new Set();
  let id = 0;
  Object.assign(win, {
    // The shared DOM treats every options object as capture=true; browsers use
    // only its capture field (Network's scroll listener is passive).
    addEventListener(type, fn, options) { p.doc.addEventListener(type, fn, typeof options === 'boolean' ? options : !!options?.capture); },
    removeEventListener(type, fn, options) { p.doc.removeEventListener(type, fn, typeof options === 'boolean' ? options : !!options?.capture); },
    location: { pathname: '/view/machines', search: '?k=fixture%2Bkey&extra=keep%20me', hash },
    history: { state: { fixture: 'kept' }, replaceState(state, title, url) {
      calls.push({ state, title, url }); win.location.hash = url.slice(url.indexOf('#'));
    } },
    setTimeout(fn) { timers.set(++id, fn); return id; },
    clearTimeout(key) { timers.delete(key); },
    ResizeObserver: class {
      observe(el) { this.el = el; observers.add(this); }
      disconnect() { observers.delete(this); }
    },
  });
  return { ...p, win, calls, timers, observers, hash(value) { win.location.hash = value; fire(p.doc, 'hashchange'); } };
}
const panel = (p, view) => p.el.querySelector(`[data-machines-panel="${view}"]`);
const select = (p, view) => fire(p.el.querySelector(`[data-machines-view="${view}"]`), 'click');
const tree = node => node.nodeType === 3 ? node.nodeValue : {
  tag: node.nodeName,
  attrs: node.attributes.filter(a => a.name !== 'style'),
  children: node.childNodes.map(tree),
};
function active(p, view) {
  for (const name of names) {
    assert.ok(panel(p, name), `${name} panel exists`);
    assert.equal(panel(p, name).hidden, name !== view, `${name} visibility`);
    assert.equal(p.el.querySelector(`[data-machines-view="${name}"]`).getAttribute('aria-pressed'), String(name === view));
  }
}

test('PG3 Machines has Overview | Telemetry | Network, reuses the Network content and modes', () => {
  const p = page(), h = mount(p.el, ctx), s = fixture();
  try {
    h.render(s);
    assert.deepEqual(p.el.querySelectorAll('[data-machines-view]').map(n => n.textContent), ['Overview', 'Telemetry', 'Network']);
    active(p, 'overview');
    select(p, 'network'); active(p, 'network');
    const expected = p.doc.createElement('div'); expected.innerHTML = networkHTML(s, 'both', NOW);
    assert.deepEqual(panel(p, 'network').childNodes.map(tree), expected.childNodes.map(tree));
    for (const mode of ['lan', 'tailnet', 'both']) {
      fire(p.el.querySelector(`[data-network-mode="${mode}"]`), 'click');
      assert.equal(p.el.querySelector(`[data-network-mode="${mode}"]`).getAttribute('aria-pressed'), 'true');
    }
    const changed = fixture(); changed.machines[0].name = 'Changed';
    h.render(changed, new Set(['machines']));
    assert.match(panel(p, 'network').textContent, /Changed/);
    select(p, 'telemetry'); active(p, 'telemetry'); assert.ok(panel(p, 'telemetry').querySelector('.pg-wave'));
    select(p, 'overview'); active(p, 'overview'); assert.ok(panel(p, 'overview').querySelector('.mc'));
  } finally { h.destroy(); }
});

for (const view of names) test(`PG3 reads #${view} on initial load`, () => {
  const p = page('#' + view), h = mount(p.el, ctx);
  try { h.render(fixture()); active(p, view); assert.equal(p.calls.length, 0); }
  finally { h.destroy(); }
});

test('PG3 hashchange switches all views using the latest state without writing history', () => {
  const p = page(), h = mount(p.el, ctx);
  try {
    h.render(fixture());
    for (const view of ['network', 'telemetry', 'overview', 'network']) {
      const changed = fixture(); changed.machines[0].name = 'Latest';
      h.render(changed, new Set(['hosts']));
      p.hash('#' + view); active(p, view);
      assert.ok(panel(p, view).querySelector({ overview: '.mc', telemetry: '.pg-wave', network: '.tn-fabric' }[view]));
      assert.match(panel(p, view).textContent, /Latest/);
    }
    assert.equal(p.calls.length, 0);
  } finally { h.destroy(); }
});

test('PG3 buttons replace only the fragment, retaining the exact path, query and history state', () => {
  const p = page(), h = mount(p.el, ctx), state = p.win.history.state;
  try {
    h.render(fixture());
    for (const view of ['telemetry', 'network', 'overview', 'overview']) {
      select(p, view);
      assert.deepEqual(p.calls.at(-1), { state, title: '', url: '/view/machines?k=fixture%2Bkey&extra=keep%20me#' + view });
      assert.equal(p.win.location.hash, '#' + view); active(p, view);
    }
    assert.equal(p.calls.length, 4);
  } finally { h.destroy(); }
});

test('PG3 empty or unknown fragments mean Overview on load and hashchange, with no interpretation', () => {
  for (const hash of ['', '#unknown', '#NETWORK', '#network?mode=lan', '#%6eetwork', '#telemetry/alpha', '#__proto__', '#<img>']) {
    const p = page(hash), h = mount(p.el, ctx);
    try {
      h.render(fixture()); active(p, 'overview');
      p.hash('#telemetry'); active(p, 'telemetry');
      p.hash(hash); active(p, 'overview');
      assert.equal(p.calls.length, 0);
      assert.equal(p.el.querySelector('img'), null);
    } finally { h.destroy(); }
  }
});

test('PG3 switching destroys previous view listeners, observers and animation; destroy unbinds hashchange', () => {
  const p = page(), h = mount(p.el, ctx);
  const count = event => p.doc.handlers[event]?.size || 0;
  h.render(fixture());
  assert.equal(count('hashchange'), 1);
  assert.equal(p.observers.size, 1);
  for (let i = 0; i < 2; i++) {
    select(p, 'telemetry');
    assert.equal(p.observers.size, 0, 'Overview observer disconnected');
    assert.equal(panel(p, 'overview').innerHTML, '');
    assert.equal(panel(p, 'overview').handlers.click.size, 0);
    assert.equal(panel(p, 'overview').handlers.keydown.size, 0);
    assert.equal(p.timers.size, 1); assert.equal(count('visibilitychange'), 1);
    const oldTimer = [...p.timers.keys()][0];
    select(p, 'network');
    assert.equal(panel(p, 'telemetry').innerHTML, '');
    assert.equal(panel(p, 'telemetry').handlers.click.size, 0);
    assert.equal(p.timers.has(oldTimer), false, 'Telemetry timer cancelled');
    assert.equal(p.timers.size, 1); assert.equal(count('visibilitychange'), 1); assert.equal(count('scroll'), 1);
    p.hash('#overview');
    assert.equal(panel(p, 'network').innerHTML, '');
    assert.equal(panel(p, 'network').handlers.click.size, 0);
    assert.equal(p.timers.size, 0); assert.equal(count('visibilitychange'), 0); assert.equal(count('scroll'), 0);
    assert.equal(p.observers.size, 1);
  }
  p.hash('#network');
  const timer = [...p.timers.keys()][0];
  select(p, 'network');
  assert.equal([...p.timers.keys()][0], timer, 'same view does not restart animation');
  h.destroy();
  assert.equal(p.timers.size, 0); assert.equal(p.observers.size, 0);
  for (const event of ['hashchange', 'visibilitychange', 'scroll']) assert.equal(count(event), 0, event);
  assert.equal(p.el.handlers.click.size, 0); assert.equal(p.el.innerHTML, '');
  p.hash('#telemetry'); assert.equal(p.el.innerHTML, '');
});

test('PG3 header Network link enters Machines Network and keeps existing key-only link rules', () => {
  const p = page();
  for (const [search, expected] of [
    ['?k=fixture%2Bkey&extra=discard', '/view/machines?k=fixture%2Bkey#network'],
    ['', '/view/machines#network'],
  ]) {
    p.el.innerHTML = headerHTML(fixture(), NOW, { search });
    const links = p.el.querySelectorAll('.lk a');
    assert.equal(links.find(a => a.textContent === 'network').getAttribute('href'), expected);
    assert.equal(links.find(a => a.textContent === 'machines').getAttribute('href'), search ? '/view/machines?k=fixture%2Bkey' : '/view/machines');
  }
});
