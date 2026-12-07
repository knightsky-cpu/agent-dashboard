import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createLoop, planFor } from '../../skill/assets/ops/js/views.js';

const source = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');

// Run the real frame wiring, without importing server-generated status.js or starting a feed.
// Geometry is synthetic: a region above the reader changes height, moving later containers.
function page(view = 'pipeline', { y = 900, header = 36, locked = false, max = false } = {}) {
  const frames = [], scrolls = [], nodes = [], classes = new Set(locked ? ['card-open'] : []);
  const win = {
    scrollY: y, scrollX: 7, innerHeight: 562,
    scrollBy(o) { scrolls.push(o); this.scrollY += o.top; this.scrollX += o.left || 0; },
    scrollTo(o) { scrolls.push(o); this.scrollY = o.top; this.scrollX = o.left; },
  };
  function node(top, height, cls = '', position = 'static') {
    const el = { top, height, position, classes: new Set(cls.split(' ')), isConnected: true,
      clientWidth: 366, clientHeight: height,
      getBoundingClientRect() { return { top: this.top - win.scrollY, bottom: this.top - win.scrollY + this.height,
        left: 0, right: 366, width: 366, height: this.height }; },
    };
    nodes.push(el);
    return el;
  }
  const above = node(50, 850, 'region');
  const container = node(900, 500, 'region');
  const anchor = node(940, 400, 'pn');
  const hdrEl = { getBoundingClientRect: () => ({ top: 0, bottom: header, height: header }) };
  const dirty = new Set(['machines']), plan = planFor(view);
  let change = 0, after = () => {}, headerRenders = 0, regionRenders = 0;
  const hdr = { render() { headerRenders++; } };
  const sandbox = {
    window: win, innerHeight: win.innerHeight, root: { classList: { contains: c => classes.has(c) } },
    app: { querySelectorAll: selector => nodes.filter(el => selector.split(',').some(s => el.classes.has(s.trim().slice(1)))) },
    doc: { hidden: false, contains: el => el.isConnected }, hdrEl, lgEl: null,
    plan, ui: { state: max ? 'max' : 'expanded' }, userRender: false,
    dirty, chrome: [hdr], hdr, rm: true, state: { pulses: [] }, PULSE_MS: 5000,
    createLoop, requestAnimationFrame: f => (frames.push(f), frames.length),
    getComputedStyle: el => ({ position: el.position }), fitGraph: () => false,
  };
  const start = source.indexOf('// ---------- the single rAF loop ----------');
  const end = source.indexOf('// ---------- sizes ----------', start);
  const api = vm.runInNewContext(source.slice(start, end) + `
    ({ setRegions(value) { regions = value; }, request() { loop.request(); } })`, sandbox);
  const regions = [
    { el: above, region: { id: plan.regions[0].id }, render() {
      regionRenders++;
      above.height += change; container.top += change; anchor.top += change;
    } },
    { el: container, region: { id: plan.regions.at(-1).id }, render() { regionRenders++; after(); } },
  ];
  api.setRegions(regions);
  return { win, scrolls, anchor, above, container, dirty, sandbox, node, regions, classes,
    get headerRenders() { return headerRenders; }, get regionRenders() { return regionRenders; },
    render(delta = 0, keys = ['machines']) {
      change = delta; keys.forEach(k => dirty.add(k)); api.request(); frames.shift()();
    },
    after(fn) { after = fn; },
    user(action) {
      // Evaluate the actual UI entry points, sharing their state with the actual frame.
      Object.assign(sandbox, { pageUi: v => v, store: null, applyUi() {},
        inspector: { sameRef: (a, b) => a === b }, loop: { request: api.request }, open: null });
      const uiStart = source.indexOf('function setUi(patch)');
      const uiEnd = source.indexOf('\napplyUi();', uiStart);
      const selStart = source.indexOf('function openInspector(ref)');
      const selEnd = source.indexOf('\nconst selected', selStart);
      vm.runInNewContext(source.slice(uiStart, uiEnd) + '\n' + source.slice(selStart, selEnd) + '\n' + action, sandbox);
    },
  };
}

for (const view of ['ops', 'machines', 'pipeline', 'graph', 'accounts', 'terminal']) {
  for (const delta of [295, -295]) test(`LP10: ${view} keeps its visible anchor through a ${delta}px data change`, () => {
    const p = page(view), before = p.anchor.getBoundingClientRect().top;
    p.render(delta);
    assert.equal(p.win.scrollY, 900 + delta);
    assert.equal(p.win.scrollX, 7);
    assert.equal(p.anchor.getBoundingClientRect().top, before);
    assert.equal(p.scrolls.length, 1, 'one correction after the complete frame');
    assert.equal(p.scrolls[0].behavior, 'instant', 'never animate the correction');
  });
}

test('LP10: correction measures the final layout after chrome, all regions and graph resizing', () => {
  const p = page('graph');
  p.sandbox.chrome.push({ render() { p.anchor.top += 11; } });
  p.after(() => { p.anchor.top += 23; });
  p.sandbox.fitGraph = () => true;
  p.regions.forEach(r => { r.resize = () => { p.anchor.top += 17; }; });
  p.render(295);
  assert.equal(p.scrolls.length, 1);
  assert.equal(p.win.scrollY, 900 + 295 + 11 + 23 + 34);
  assert.equal(p.anchor.getBoundingClientRect().top, 40);
});

test('LP10: the nearest visible stable container below the header wins over a nearer covered container', () => {
  const p = page('pipeline', { header: 60 });
  const covered = p.node(910, 25, 'sg'); // entirely under the sticky header
  const hidden = p.node(961, 0, 'sg');
  const fixed = p.node(962, 100, 'pn', 'fixed');
  p.anchor.top = 965;
  p.after(() => { covered.top += 5; hidden.top += 7; fixed.top += 9; });
  p.render(295);
  assert.equal(p.win.scrollY, 1195);
  assert.equal(p.anchor.getBoundingClientRect().top, 65);
});

test('LP10: persistent bus and role columns can anchor reading inside the pipeline region', () => {
  for (const cls of ['pl-bus', 'sg']) {
    const p = page();
    p.container.top = p.anchor.top = 1700;
    const target = p.node(940, 600, cls);
    p.after(() => { target.top += 295; });
    p.render(0);
    assert.equal(p.win.scrollY, 1195, cls);
    assert.equal(target.getBoundingClientRect().top, 40);
  }
});

for (const [name, options] of [['top', { y: 0 }], ['scroll lock', { locked: true }], ['expanded dock', { max: true }]]) {
  test(`LP10: no correction at ${name}`, () => {
    const p = page('pipeline', options);
    p.render(295);
    assert.equal(p.scrolls.length, 0);
    assert.equal(p.win.scrollY, options.y ?? 900);
  });
}

test('LP10: header-only and unchanged frames never measure or correct the page', () => {
  const p = page(); p.dirty.clear();
  p.anchor.getBoundingClientRect = () => { throw new Error('header-only frame measured an anchor'); };
  p.render(295, []);
  assert.equal(p.headerRenders, 1);
  assert.equal(p.regionRenders, 0);
  assert.equal(p.scrolls.length, 0);
});

test('LP10: unchanged geometry and no visible candidate produce no scroll call', () => {
  const p = page(); p.render(0);
  assert.equal(p.scrolls.length, 0);
  p.win.scrollY = 2500; p.render(295);
  assert.equal(p.scrolls.length, 0);
});

test('LP10: a removed anchor or a lock acquired during rendering prevents correction', () => {
  for (const change of [p => { p.anchor.isConnected = false; }, p => { p.classes.add('card-open'); },
    p => { p.sandbox.ui.state = 'max'; }]) {
    const p = page(); p.after(() => change(p)); p.render(295);
    assert.equal(p.scrolls.length, 0);
  }
});

for (const action of ["setUi({ activityCollapsed: true })", "setUi({ logCollapsed: true })", "setUi({ role: 'build' })",
  "openInspector({ type: 'agent', id: 'lane-1' })", "select({ type: 'machine', id: 'alpha' })"]) {
  test(`LP10: a user render from ${action} keeps its existing scroll behavior, then data anchoring resumes`, () => {
    const p = page(); p.user(action); p.render(295);
    assert.equal(p.scrolls.length, 0, 'do not cancel a user-driven layout change');
    const before = p.anchor.getBoundingClientRect().top;
    p.render(-295);
    assert.equal(p.scrolls.length, 1, 'next data render anchors normally');
    assert.equal(p.anchor.getBoundingClientRect().top, before);
  });
}

test('LP10: document native anchoring is disabled so it cannot double-correct', () => {
  const chrome = readFileSync(new URL('../../skill/assets/ops/chrome.css', import.meta.url), 'utf8');
  assert.match(chrome, /(?:^|\n)(?::root|html)\{[^}]*overflow-anchor:\s*none\s*[;}]/);
});
