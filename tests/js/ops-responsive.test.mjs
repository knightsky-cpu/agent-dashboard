// LP4/LP5 source contracts and sizing arithmetic; rendered layout is checked by the lead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as views from '../../skill/assets/ops/js/views.js';
import * as dock from '../../skill/assets/ops/js/dock.js';
import { layoutTree } from '../../skill/assets/ops/js/tree-layout.js';

const sheet = name => readFileSync(new URL('../../skill/assets/ops/' + name + '.css', import.meta.url), 'utf8');

// Read a named media block including nested selector rules, without a CSS dependency.
function media(css, query) {
  const start = css.indexOf('@media ' + query + '{');
  assert.ok(start >= 0, 'media block exists: ' + query);
  const open = css.indexOf('{', start);
  let depth = 1, end = open + 1;
  for (; depth && end < css.length; end++) {
    if (css[end] === '{') depth++;
    if (css[end] === '}') depth--;
  }
  assert.equal(depth, 0, 'balanced media block');
  return css.slice(open + 1, end - 1);
}
function rule(css, selector) {
  const hit = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .find(([, selectors]) => selectors.trim() === selector);
  assert.ok(hit, 'selector exists: ' + selector);
  return hit[2];
}

test('LP4: folded machine stack has no horizontal scroller or snap rule', () => {
  const css = sheet('machines');
  const fold = media(css, '(max-width:520px)');
  const stack = rule(fold, '.mcol.mstack');
  assert.match(stack, /flex-direction:column/);
  assert.match(stack, /align-items:stretch/);
  // Check every rule targeting the stack, including its base and other media blocks.
  for (const [, selectors, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.includes('.mcol.mstack')) continue;
    assert.doesNotMatch(declarations, /overflow(?:-x)?:\s*(?:auto|scroll)|scroll-snap-type:/);
  }
  assert.doesNotMatch(fold, /scroll-snap-align:|flex-basis:|flex:0 0 8\.6rem/);
});

test('LP4: folded collapsed metrics share one row in three groups; expanded metrics keep details', () => {
  const fold = media(sheet('machines'), '(max-width:520px)');
  const collapsed = '.mstack .mc:not([aria-expanded="true"])';
  assert.match(rule(fold, collapsed + ' .kv'), /grid-template-columns:repeat\(3,minmax\(0,1fr\) auto\)/);
  assert.match(rule(fold, collapsed + ' .kv .k,' + collapsed + ' .kv .v'), /grid-row:1/);
  for (const [child, span] of [[2, '1/3'], [6, '3/5'], [10, '5/7']]) {
    assert.match(rule(fold, collapsed + ' .kv .bar:nth-child(' + child + ')'), new RegExp('grid-column:' + span));
  }
  assert.match(rule(fold, collapsed + ' .kv .bar'), /grid-row:2/);
  assert.match(rule(fold, '.mstack .mc[aria-expanded="true"] .kv'), /grid-template-columns:1\.8rem minmax\(0,1fr\) 2\.3rem 5\.6rem/);
  assert.match(rule(fold, '.mstack .mc[aria-expanded="true"] .kv .x'), /display:block/);
});

test('LP4: intermediate machine rows auto-fit any count and retain five compact cards at 669px', () => {
  const css = sheet('machines');
  const compact = media(css, '(min-width:521px) and (max-width:1180px)');
  assert.match(rule(compact, '.mcol.mstack'), /grid-template-columns:repeat\(auto-fit,minmax\(min\(7\.5rem,100%\),1fr\)\)/);
  for (const [, selectors, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selectors.includes('.mcol.mstack')) assert.doesNotMatch(declarations, /grid-template-columns:repeat\([35],/);
  }
  assert.match(rule(compact, '.mstack .mc[aria-expanded="true"]'), /grid-column:1\/-1/);
  // Source-level arithmetic at the default 16px root, not a rendered-layout claim.
  const available = 669 - 2 * 0.75 * 16, min = 7.5 * 16, gap = 0.45 * 16;
  assert.equal(Math.floor((available + gap) / (min + gap)), 5);
});

test('LP6c: activity containers use content height in every arrangement and viewport', () => {
  const css = sheet('pipeline');
  assert.match(rule(css, '.pl[data-mode="band"],.pl[data-mode="stack"]'), /grid-template-rows:auto auto/);
  const bus = rule(css, '.pl-bus');
  assert.match(bus, /overflow:visible/);
  assert.match(bus, /align-self:start/);
  assert.match(rule(css, '.pl .pl-activity'), /flex:none/);
  // No viewport-dependent override can reintroduce the old clipping row.
  assert.doesNotMatch(css, /grid-template-rows:[^;}]*var\(--ah/);
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/(?:\.pl-bus|\.pl-activity)/.test(selector)) {
      assert.doesNotMatch(body, /overflow(?:-y)?:hidden|(?:max-)?height:var\(--ah/);
    }
  }
  // The columns-tier rail sizing and its vertical draw algorithm stay unchanged.
  assert.match(rule(css, '.pl:not(.fit)[data-mode="columns"] .pl-rail'), /min-height:calc\(var\(--np,8\)/);
});

test('LP5: only the four data views opt into page scrolling; terminal and ops keep their plans', () => {
  for (const view of ['machines', 'pipeline', 'graph', 'accounts']) assert.equal(views.planFor(view).scroll, true, view);
  for (const view of ['ops', 'terminal']) assert.equal(views.planFor(view).scroll, false, view);
  const main = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
  assert.match(main, /root\.classList\.toggle\('is-scroll-view', plan\.scroll\)/);
  assert.match(main, /app\.classList\.toggle\('scroll-view', plan\.scroll\)/);
});

test('LP5: focused pages fit the containing width and let the document grow vertically', () => {
  const css = sheet('chrome');
  const page = rule(css, 'html.is-scroll-view,html.is-scroll-view body');
  assert.match(page, /height:auto/);
  assert.match(page, /overflow-x:clip/);
  assert.match(page, /overflow-y:visible/);
  const app = rule(css, '.app.view.scroll-view');
  assert.match(app, /position:relative/);
  assert.match(app, /width:100%/);
  assert.match(app, /height:auto/);
  assert.match(app, /grid-template-rows:none/);
  assert.match(rule(css, '.app.view.scroll-view .board'), /height:auto/);
  for (const name of ['chrome', 'dock']) {
    for (const [, selectors, declarations] of sheet(name).replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/(?:^|,)\s*html[^,]*?(?:\s+body)?\s*(?:,|$)/.test(selectors)) continue;
      if (/overflow(?:-y)?:\s*hidden/.test(declarations)) {
        assert.ok(selectors.split(',').every(s => s.includes(':not(.is-scroll-view)') || s.includes('.card-open')), selectors);
      }
    }
  }
});

test('LP5: machines and role lists take natural height without internal vertical scrollers', () => {
  const machines = rule(sheet('machines'), '.mcol.mgrid');
  assert.match(machines, /height:auto/);
  assert.match(machines, /overflow:visible/);
  assert.doesNotMatch(machines, /(?:max-)?height:100%|overflow(?:-y)?:auto/);
  const css = sheet('pipeline');
  for (const selector of ['.pl.fit', '.pl.fit[data-mode="columns"]']) {
    assert.match(rule(css, selector), /grid-template-(?:rows|columns):(?:auto auto|minmax\(0,1fr\))/);
  }
  assert.match(rule(css, '.pl.fit'), /height:auto;overflow:visible/);
  assert.match(rule(css, '.pl.fit .pl-rail'), /height:2\.75rem/);
  assert.match(rule(css, '.pl.fit[data-mode="columns"] .pl-cols'), /repeat\(auto-fit,minmax\(min\(12rem,100%\),1fr\)\)/);
  for (const [, selectors, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selectors.includes('.fit')) assert.doesNotMatch(declarations, /overflow(?:-y)?:\s*(?:auto|scroll)|height:100%|var\(--ah/);
  }
});

test('LP5: the pipeline log grows naturally up to its allowed 60vh cap', () => {
  const css = sheet('panels');
  for (const selector of ['.side-wrap:has(>.side.compact)', '.side.compact']) {
    assert.match(rule(css, selector), /height:auto/);
  }
  const log = rule(css, '.side.compact .log');
  assert.match(log, /height:auto/);
  assert.match(log, /max-height:60vh;max-height:60dvh/);
  assert.doesNotMatch(log, /flex:1/);
});

test('LP5: graph frames derive from width, including a scaled tree that fits all its columns', () => {
  assert.equal(typeof views.graphFrame, 'function');
  for (const width of [320, 382, 562, 669, 786, 951, 1440]) {
    for (const contentWidth of [0, 1216, 2400]) {
      const f = views.graphFrame(width, contentWidth, 16);
      assert.ok(f.height >= 320 && f.height >= width * .65);
      assert.ok(Math.abs(f.treeWidth * f.scale - width) < .001);
      assert.ok(Math.abs(f.treeHeight * f.scale - f.height) < .001);
      assert.ok(f.treeWidth >= contentWidth);
    }
  }
  for (const width of [0, undefined, NaN, Infinity, -1]) {
    for (const n of Object.values(views.graphFrame(width, NaN, NaN))) assert.ok(Number.isFinite(n) && n > 0);
  }
  const css = sheet('dock');
  assert.match(rule(css, '.app.scroll-view .tr-in'), /transform:scale\(var\(--tree-scale\)\)/);
  assert.match(rule(css, '.app.scroll-view .tr'), /overflow:clip/);
  assert.match(rule(css, '.app.scroll-view .dk-view[data-v="ring"]'), /height:auto/);
  assert.match(rule(css, '.app.scroll-view .rg-side'), /overflow:visible/);
  assert.match(rule(css, '.app.scroll-view .rg'), /height:auto!important/);
  const main = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
  assert.match(main, /graphFrame\(/);
  assert.match(main, /r\.frame\(/);
  assert.match(main, /setProperty\('--tree-scale'/);
});

test('LP5b F3: graph fitting shrinks after a wide layout and after a large roster is removed', () => {
  const source = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
  const start = source.indexOf('function fitGraph('), end = source.indexOf('const sized =', start);
  const fit = vm.runInNewContext(source.slice(start, end) + '\nfitGraph', {
    plan: { view: 'graph' }, root: {}, getComputedStyle: () => ({ fontSize: '16px' }), graphFrame: views.graphFrame,
  });
  const props = new Map(), small = { machines: [{ id: 'alpha' }], agents: [], edges: [] };
  let model = small;
  const style = { getPropertyValue: k => props.get(k) || '', setProperty: (k, v) => props.set(k, v) };
  // scrollWidth includes the assigned CSS width, reproducing the LP5 feedback without a browser.
  const tree = { get scrollWidth() { return Math.max(parseFloat(props.get('--tree-width')) || 0,
    layoutTree(model, 1216, 320, 1, {}).contentW); } };
  const region = { region: { id: 'dock' }, el: { clientWidth: 1416, style, querySelector: () => tree },
    frame(w, rem) { return dock.treeFrame(model, w, rem, { touch: w < 1180 }); } };
  fit(region);
  assert.equal(parseFloat(props.get('--tree-width')), 1416);
  for (const width of [366, 762, 645, 927, 538, 1416, 304]) {
    region.el.clientWidth = width;
    fit(region);
    assert.equal(parseFloat(props.get('--tree-width')), Math.max(width, 1216), 'fresh natural width at ' + width);
    assert.ok(Math.abs(Number(props.get('--tree-scale')) * parseFloat(props.get('--tree-width')) - width) < .001);
  }
  model = { ...small, agents: Array.from({ length: 80 }, (_, i) => ({ id: 'lane-' + i, kind: 'build', machine: 'alpha' })) };
  fit(region);
  const large = parseFloat(props.get('--tree-width'));
  assert.ok(large > 1216, 'large rosters retain every tree column');
  const laid = layoutTree(model, large, parseFloat(props.get('--tree-height')), 1, { touch: true });
  assert.ok(laid.contentW <= large + .01, 'the model fits the independently measured frame');
  model = small;
  fit(region);
  assert.equal(parseFloat(props.get('--tree-width')), 1216, 'removing roster columns shrinks the frame');
  assert.equal(fit(region), false, 'stable frames cause no repeated CSS writes');
});

test('LP5b F3: region mounting preserves the graph frame method and its handle binding', async () => {
  const handle = { rem: 20, frame(w, rem) { assert.equal(this, handle); return [w, rem]; } };
  const [region] = await views.mountRegions(views.planFor('graph'), {
    el: () => ({}), importer: async () => ({ mount: () => handle }), addSheet() {}, ctx: () => ({}),
  });
  assert.equal(typeof region.frame, 'function');
  assert.deepEqual(region.frame(669, handle.rem), [669, 20]);
});

test('LP5b F3 coverage: model frames fit current columns at both root font sizes without mutating the model', () => {
  for (const rem of [16, 20]) for (const count of [0, 5, 30, 80]) {
    const model = { machines: [{ id: 'alpha' }], edges: [], agents: Array.from({ length: count }, (_, i) => ({
      id: 'lane-' + i, kind: ['build', 'agy', 'verify'][i % 3], machine: 'alpha',
    })) };
    const before = JSON.stringify(model);
    for (const width of [304, 366, 538, 645, 762, 927, 1416, 2300]) {
      const opts = { touch: width < 1180 }, f = dock.treeFrame(model, width, rem, opts);
      const g = layoutTree(model, f.treeWidth, f.treeHeight, rem / 16, opts);
      assert.ok(g.contentW <= f.treeWidth + .01);
      assert.ok(f.treeWidth >= 76 * rem);
      assert.ok(Math.abs(f.treeWidth * f.scale - width) < .001);
      assert.deepEqual(dock.treeFrame(model, width, rem, opts), f, 'deterministic geometry');
    }
    assert.equal(JSON.stringify(model), before);
  }
});

test('LP8: F maximises graph and ops, while dock-less views ignore it', () => {
  const source = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url), 'utf8');
  const start = source.indexOf("doc.addEventListener('keydown',"), end = source.indexOf("addEventListener('hashchange'", start);
  for (const view of ['graph', 'ops', 'pipeline', 'machines', 'accounts', 'terminal']) {
    let handler, changed = 0, prevented = 0;
    vm.runInNewContext(source.slice(start, end), {
      doc: { addEventListener: (_, fn) => { handler = fn; }, querySelectorAll: () => [] }, plan: { view },
      keyAction: () => 'max', step: () => ({ state: 'max' }), ui: { state: 'expanded' },
      setUi: () => changed++,
    });
    handler({ key: 'f', preventDefault: () => prevented++ });
    const enabled = view === 'graph' || view === 'ops';
    assert.equal(changed, enabled ? 1 : 0, view);
    assert.equal(prevented, enabled ? 1 : 0, view);
  }
});
