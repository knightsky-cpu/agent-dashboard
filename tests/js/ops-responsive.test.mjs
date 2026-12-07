// LP4/LP5 source contracts and sizing arithmetic; rendered layout is checked by the lead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as views from '../../skill/assets/ops/js/views.js';
import * as dock from '../../skill/assets/ops/js/dock.js';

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

test('LP4: intermediate machine columns auto-fit any count and retain five compact cards at 669px', () => {
  const css = sheet('machines');
  const compact = media(css, '(min-width:521px) and (max-width:1180px)');
  assert.match(rule(compact, '.mcol.mstack'), /grid-template-columns:repeat\(auto-fit,minmax\(min\(7\.5rem,100%\),1fr\)\)/);
  for (const [, selectors, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selectors.includes('.mcol.mstack')) assert.doesNotMatch(declarations, /grid-template-columns:repeat\([35],/);
  }
  assert.doesNotMatch(compact, /\.mstack \.mc\[aria-expanded="true"\]\{[^}]*grid-column:/);
  assert.match(rule(compact, '.mcol.mstack'), /align-items:start/);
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

test('LP5: only the three growing data views opt into page scrolling; terminal and ops keep their plans', () => {
  for (const view of ['machines', 'graph', 'accounts']) assert.equal(views.planFor(view).scroll, true, view);
  for (const view of ['ops', 'pipeline', 'terminal']) assert.equal(views.planFor(view).scroll, false, view);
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

test('LH3: graph page height follows width and Holo keeps its natural reading flow', () => {
  for (const width of [320,382,562,669,786,951,1440]) {
    assert.equal(views.graphFrame(width,0,16).height, Math.max(320,width*.65), 'Ring geometry unchanged');
  }
  const h = sheet('holo');
  assert.match(rule(h, '.hv-scene'), /aspect-ratio:1 \/ 1/);
  assert.match(h, /min-width:520px[^}]*aspect-ratio:16 \/ 10/);
  assert.match(rule(h, '.app.scroll-view .dk-view[data-v="holo"].hv-host'), /height:auto[^}]*overflow:visible/);
  const source = readFileSync(new URL('../../skill/assets/ops/js/main.js', import.meta.url),'utf8');
  const start=source.indexOf('function fitGraph('), end=source.indexOf('const sized =',start);
  const fit=vm.runInNewContext(source.slice(start,end)+'\nfitGraph', {
    plan:{view:'graph'},root:{},getComputedStyle:()=>({fontSize:'16px'}),graphFrame:views.graphFrame,
  });
  const props=new Map();
  const region={region:{id:'dock'},el:{clientWidth:1440,style:{getPropertyValue:k=>props.get(k)||'',setProperty:(k,v)=>props.set(k,v)}},frame:w=>views.graphFrame(w,0,16)};
  for(const w of [1440,382,786,320]) {region.el.clientWidth=w; fit(region); assert.equal(props.get('--graph-height'),Math.max(320,w*.65)+'px');}
  assert.equal(fit(region),false,'unchanged geometry writes nothing');
  assert.deepEqual([...props.keys()],['--graph-height'],'no retired Tree sizing');
});

test('LP5b F3: region mounting preserves the graph frame method and its handle binding', async () => {
  const handle = { rem: 20, frame(w, rem) { assert.equal(this, handle); return [w, rem]; } };
  const [region] = await views.mountRegions(views.planFor('graph'), {
    el: () => ({}), importer: async () => ({ mount: () => handle }), addSheet() {}, ctx: () => ({}),
  });
  assert.equal(typeof region.frame, 'function');
  assert.deepEqual(region.frame(669, handle.rem), [669, 20]);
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

test('FX1: card stacks and role traces cannot stretch into shared grid rows', () => {
  const m = sheet('machines'), p = sheet('pipeline');
  for (const [css, selector] of [[m,'.mc-column'],[p,'.pl-column,.ag-column']]) {
    assert.match(rule(css,selector), /display:flex;flex-direction:column;gap:inherit/);
    assert.match(rule(css,selector), /align-self:start/);
  }
  assert.match(rule(m,'.mcol.mstack .mc-column'), /align-self:auto/);
  assert.match(rule(p,'.pl .cards'), /gap:.75rem/);
  assert.match(rule(p,'.pl .cards'), /align-items:start/);
  assert.doesNotMatch(p, /grid-template-rows:repeat\(2,minmax\(0,1fr\)\)|grid-area:(?:plan|build|review|merge|approval)/);
  for (const [,sel,decl] of p.matchAll(/([^{}]+)\{([^{}]*)\}/g)) if (/\.trace(?:\s|$|\{)/.test(sel)) {
    assert.doesNotMatch(decl, /flex:1|position:absolute|height:auto|min-height:/);
  }
  assert.match(rule(p,'.pl .trace ol'), /position:static/);
});

test('FX1b F6: band roles use two tracks with a double-width Build lane', () => {
  assert.match(rule(sheet('pipeline'), '.pl[data-mode="band"] .pl-cols'),
    /(?:^|;)\s*grid-template-columns:\s*minmax\(0,1fr\) minmax\(0,2fr\)\s*(?:;|$)/);
});

test('FX1b F6: role columns start at natural height rather than stretching', () => {
  assert.match(rule(sheet('pipeline'), '.pl-cols'), /(?:^|;)\s*align-items:\s*start\s*(?:;|$)/);
});

// FX1c F4 / M-css-stack-cols: flex with align-self:start would shrink the role stack horizontally.
test('FX1c F4: stack mode keeps role columns in a single grid track', () => {
  const stack = rule(sheet('pipeline'), '.pl[data-mode="stack"] .pl-cols');
  assert.match(stack, /(?:^|;)\s*display:\s*grid\s*(?:;|$)/);
  assert.match(stack, /(?:^|;)\s*grid-template-columns:\s*minmax\(0,1fr\)\s*(?:;|$)/);
});
