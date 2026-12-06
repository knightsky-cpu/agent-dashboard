import test from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../../skill/assets/ops/js/provenance.js';

const ORANGE = '#ff7a2f';
const UNKNOWN = ['', 'guess', 'OBSERVED', 'Reported', null, undefined, 0, {}, ['observed']];

test('norm keeps observed and reported, maps declared to reported and anything else to inferred', () => {
  assert.equal(P.norm('observed'), 'observed');
  assert.equal(P.norm('reported'), 'reported');
  assert.equal(P.norm('declared'), 'reported');
  assert.equal(P.norm('inferred'), 'inferred');
  for (const u of UNKNOWN) assert.equal(P.norm(u), 'inferred', String(u));
});

test('PROV has a label and an explanation for each of the three kinds', () => {
  assert.deepEqual(Object.keys(P.PROV).sort(), ['inferred', 'observed', 'reported']);
  for (const [k, v] of Object.entries(P.PROV)) {
    assert.equal(typeof v.label, 'string', k);
    assert.ok(v.label.includes(k), k);
    assert.ok(typeof v.text === 'string' && v.text.length > 10, k);
  }
  assert.ok(P.PROV.inferred.label.startsWith('≈ '));
  assert.ok(!P.PROV.observed.label.includes('≈') && !P.PROV.reported.label.includes('≈'));
});

test('PROV is deep-frozen', () => {
  assert.ok(Object.isFrozen(P.PROV));
  for (const v of Object.values(P.PROV)) assert.ok(Object.isFrozen(v));
  assert.throws(() => { P.PROV.observed.label = 'x'; }, TypeError);
  assert.throws(() => { P.PROV.extra = {}; }, TypeError);
  assert.equal(P.PROV.observed.label, 'observed');
});

test('style: inferred (and anything unknown) is dashed, orange and prefixed', () => {
  for (const p of ['inferred', ...UNKNOWN]) {
    const s = P.style(p);
    assert.equal(s.prov, 'inferred');
    assert.ok(s.dash.length > 0, String(p));
    assert.equal(s.color, ORANGE);
    assert.equal(s.prefix, '≈ ');
    assert.equal(s.cls, 'prov-inferred');
  }
});

test('style: observed is solid and filled; reported and declared are solid and outlined', () => {
  const o = P.style('observed');
  assert.deepEqual([o.prov, o.dash, o.outline, o.prefix, o.color, o.cls], ['observed', [], false, '', null, 'prov-observed']);
  for (const p of ['reported', 'declared']) {
    const r = P.style(p);
    assert.deepEqual([r.prov, r.dash, r.outline, r.prefix, r.color, r.cls], ['reported', [], true, '', null, 'prov-reported']);
  }
});

test('style returns a fresh object each call', () => {
  P.style('observed').dash.push(9);
  assert.deepEqual(P.style('observed').dash, []);
});

const LANES = {delegate: '#8f9cff', review: '#ffd21f', merge: '#00ffa3', approve: '#ffd21f', message: '#8d96bf'};

test('edgeStyle: observed and reported edges are solid in the prototype lane colours', () => {
  for (const p of ['observed', 'reported', 'declared'])
    for (const [type, color] of Object.entries(LANES)) {
      const s = P.edgeStyle(type, p);
      assert.deepEqual(s.dash, [], type + '/' + p);
      assert.equal(s.color, color, type + '/' + p);
      assert.ok(s.width > 0, type);
    }
});

test('edgeStyle: merge and approve are heavier than the hairline lanes', () => {
  const w = t => P.edgeStyle(t, 'observed').width;
  assert.ok(w('approve') > w('merge') && w('merge') > w('review'));
  assert.ok(w('review') > w('delegate'));
});

test('edgeStyle: inferred edges are dashed orange whatever the type', () => {
  for (const type of Object.keys(LANES))
    for (const p of ['inferred', 'guess', undefined]) {
      const s = P.edgeStyle(type, p);
      assert.ok(s.dash.length > 0, type);
      assert.equal(s.color, ORANGE, type);
    }
});

test('edgeStyle: approve is double only when not inferred', () => {
  assert.equal(P.edgeStyle('approve', 'observed').double, true);
  assert.equal(P.edgeStyle('approve', 'reported').double, true);
  assert.equal(P.edgeStyle('approve', 'inferred').double, false);
  for (const type of ['delegate', 'review', 'merge', 'message']) assert.equal(P.edgeStyle(type, 'observed').double, false);
});

test('edgeStyle: an unknown type draws as a message', () => {
  assert.deepEqual(P.edgeStyle('teleport', 'observed'), P.edgeStyle('message', 'observed'));
  assert.deepEqual(P.edgeStyle(undefined, 'inferred'), P.edgeStyle('message', 'inferred'));
  assert.deepEqual(P.edgeStyle('__proto__', 'observed'), P.edgeStyle('message', 'observed'));
});

test('edgeStyle returns a fresh object each call', () => {
  P.edgeStyle('delegate', 'inferred').dash.length = 0;
  assert.ok(P.edgeStyle('delegate', 'inferred').dash.length > 0);
});
