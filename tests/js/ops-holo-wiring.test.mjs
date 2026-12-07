import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defaults, load, save, parseHash, keyAction, KEY } from '../../skill/assets/ops/js/ui-state.js';
import { autoMode, MODES } from '../../skill/assets/ops/js/tiers.js';
import { legendHTML } from '../../skill/assets/ops/js/legend.js';
const source = file => readFileSync(new URL('../../skill/assets/ops/' + file, import.meta.url), 'utf8');

test('LH3 legacy mode and height migrate in the existing record; hash aliases and new mode work', () => {
  const storage = { value: JSON.stringify({ mode: 'tree', chosen: true, h: { tree: 356, ring: 501 } }),
    getItem(k) { assert.equal(k, KEY); return this.value; }, setItem(k, v) { assert.equal(k, KEY); this.value = v; } };
  const s = load(storage, { w: 382, h: 562 });
  assert.equal(s.mode, 'holo'); assert.equal(s.chosen, true);
  assert.deepEqual(s.h, { holo: 356, ring: 501 });
  save(storage, s); assert.deepEqual(JSON.parse(storage.value).h, s.h);
  assert.equal(JSON.parse(storage.value).mode, 'holo');
  for (const hash of ['#graph=tree', '#graph=holo']) assert.equal(parseHash(hash).mode, 'holo');
  assert.deepEqual(parseHash('#graph=unknown'), {});
  storage.value = JSON.stringify({ mode: 'holo', chosen: true, h: { holo: 410, tree: 200 } });
  assert.equal(load(storage).h.holo, 410, 'new height wins when both exist');
  assert.equal(defaults().mode, 'holo');
});

test('LH3 defaults, keys and help expose Holo and Ring', () => {
  assert.deepEqual(MODES, ['holo', 'ring']);
  for (const [w,h,mode] of [[382,562,'ring'],[704,786,'ring'],[786,669,'holo'],[1440,900,'holo'],[1180,1400,'holo']])
    assert.equal(autoMode(w,h), mode);
  for (const key of ['h','H','t','T']) assert.equal(keyAction({ key }), 'holo');
  assert.equal(keyAction({ key: 'h', editable: true }), null);
  assert.match(legendHTML(), /Holo/); assert.doesNotMatch(legendHTML(), /Tree|command tree/);
});

test('LH3 switch and boot retire Tree modules and expose Holo labels and shortcuts', () => {
  const dock = source('js/dock.js'), index = source('index.html');
  assert.doesNotMatch(dock, /tree-view|tree-layout/);
  assert.match(dock, /holo-view\.js/);
  assert.doesNotMatch(index, /tree-view|tree-layout/);
  assert.match(index, /holo-view/);
  assert.match(dock, /data-mode="holo"/);
  assert.match(dock, /aria-keyshortcuts="H T"/);
  assert.doesNotMatch(dock, /Tree view|command tree|<kbd>T<\/kbd>tree/);
});


test('LH3 accessible Holo description explains clouds and retires Tree CSS', () => {
  const dock=source('js/dock.js');
  assert.ok(dock.includes('Holo: free-floating machine clouds'));
  assert.ok(!dock.includes('one row per machine'));
  for (const file of ['dock.css', 'chrome.css']) {
    assert.doesNotMatch(source(file), /\.(?:tr(?:-in|-nodes|-base|-fx)?|nd)(?=[\s.{:#,>+~)\[])/);
    assert.doesNotMatch(source(file), /\bk-trunk\b|\.dk-key\s+\.ch\b/);
  }
});
