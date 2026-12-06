import test from 'node:test';
import assert from 'node:assert/strict';
import * as fmt from '../../skill/assets/ops/js/fmt.js';

test('esc escapes the five HTML characters, including the single quote', () => {
  assert.equal(fmt.esc(`<a href="x" onclick='y'>&</a>`), '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  assert.equal(fmt.esc(null), '');
  assert.equal(fmt.esc(undefined), '');
  assert.equal(fmt.esc(0), '0');
});

test('hex accepts only #rgb and #rrggbb', () => {
  assert.equal(fmt.hex('#0af'), '#0af');
  assert.equal(fmt.hex('#00AAff'), '#00AAff');
});

test('hex falls back to the template palette by index for anything else', () => {
  assert.deepEqual(fmt.PAL, ['#00e5ff', '#ff2bd6', '#a6ff00', '#9d7bff', '#ff5a6e', '#00ffa3']);
  for (const bad of ['#00aaffcc', '#0afc', 'red', 'url(x)', '#12345g', '#fff;x', ' #fff', null, undefined, 5, {}])
    assert.equal(fmt.hex(bad), '#00e5ff', String(bad));
  assert.equal(fmt.hex('bad', 1), '#ff2bd6');
  assert.equal(fmt.hex('bad', 7), '#ff2bd6');
  assert.equal(fmt.hex('bad', -1), '#00e5ff');
  assert.equal(fmt.hex('bad', 'x'), '#00e5ff');
});

test('RATE matches the classic template', () => {
  assert.equal(fmt.RATE(0), '0 B/s');
  assert.equal(fmt.RATE(1023.4), '1023 B/s');
  assert.equal(fmt.RATE(1024), '1 KB/s');
  assert.equal(fmt.RATE(2 ** 20 - 1), '1024 KB/s');
  assert.equal(fmt.RATE(2 ** 20), '1.0 MB/s');
  assert.equal(fmt.RATE(3.25 * 2 ** 20), '3.3 MB/s');
});

test('GB and MB match the classic template', () => {
  assert.equal(fmt.GB(1.5 * 2 ** 30), '1.5');
  assert.equal(fmt.MB(0), '0 MB');
  assert.equal(fmt.MB(300 * 2 ** 20), '300 MB');
  assert.equal(fmt.MB(2 ** 30 - 1), '1024 MB');
  assert.equal(fmt.MB(2 ** 30), '1.0 GB');
  assert.equal(fmt.MB(2.25 * 2 ** 30), '2.3 GB');
});

test('dur matches the classic template, with a one-minute floor', () => {
  assert.equal(fmt.dur(0), '1 m');
  assert.equal(fmt.dur(59), '1 m');
  assert.equal(fmt.dur(150), '2 m');
  assert.equal(fmt.dur(3599), '59 m');
  assert.equal(fmt.dur(3600), '1 h 0 m');
  assert.equal(fmt.dur(86399), '23 h 59 m');
  assert.equal(fmt.dur(86400), '1 d 0 h');
  assert.equal(fmt.dur(2 * 86400 + 5 * 3600 + 59), '2 d 5 h');
});

test('ago uses seconds under a minute, else dur', () => {
  assert.equal(fmt.ago(0), '0 s ago');
  assert.equal(fmt.ago(59), '59 s ago');
  assert.equal(fmt.ago(60), '1 m ago');
  assert.equal(fmt.ago(7200), '2 h 0 m ago');
});

test('pct rounds finite numbers and shows ? for anything else', () => {
  assert.equal(fmt.pct(0), '0%');
  assert.equal(fmt.pct(42.6), '43%');
  assert.equal(fmt.pct(42.64, 1), '42.6%');
  for (const bad of [null, undefined, NaN, Infinity, '50', {}]) assert.equal(fmt.pct(bad), '?', String(bad));
});

test('withKey appends k from the search string, encoded', () => {
  assert.equal(fmt.withKey('/live.json', '?k=abc'), '/live.json?k=abc');
  assert.equal(fmt.withKey('/history?since=5', '?x=1&k=a%2Bb%20c'), '/history?since=5&k=a%2Bb%20c');
  assert.equal(fmt.withKey('/events', '?k=a&b'), '/events?k=a');
  assert.equal(fmt.withKey('/events', 'k=%26%3D%3F'), '/events?k=%26%3D%3F');
});

test('withKey never adds k= when there is no key', () => {
  for (const s of ['', '?', '?x=1', '?k=', '?kk=1', undefined, null])
    assert.equal(fmt.withKey('/live.json', s), '/live.json', String(s));
  assert.equal(fmt.withKey('/history?since=5', ''), '/history?since=5');
});

test('withKey keeps a #fragment last, with the key before it', () => {
  assert.equal(fmt.withKey('/ops#graph', '?k=abc'), '/ops?k=abc#graph');
  assert.equal(fmt.withKey('/history?since=5#x', '?k=a%2Bb'), '/history?since=5&k=a%2Bb#x');
  assert.equal(fmt.withKey('/ops#a?b', '?k=t'), '/ops?k=t#a?b');
  assert.equal(fmt.withKey('/ops#', '?k=t'), '/ops?k=t#');
  assert.equal(fmt.withKey('/ops#graph', ''), '/ops#graph');
});

test('maskEmail returns "" unless the local part and the domain label start with a letter or digit', () => {
  for (const bad of ['<x@example.com', '"a"@example.com', '.a@example.com', 'a@-x.com', 'a@<b.com', '&@example.com', '\u00e9t\u00e9@example.com', 'a@\u00e9xample.com', ' a@example.com'])
    assert.equal(fmt.maskEmail(bad), '', bad);
  assert.equal(fmt.maskEmail('9x@0host.test'), '9•••@0•••.test');
  assert.equal(fmt.maskEmail('Zed@Host.test'), 'Z•••@H•••.test');
});

test('PAL is frozen', () => {
  assert.ok(Object.isFrozen(fmt.PAL));
  assert.throws(() => { 'use strict'; fmt.PAL[0] = '#000000'; }, TypeError);
  assert.equal(fmt.hex('bad'), '#00e5ff');
});

test('maskEmail keeps the first letter of the local part and domain label, and the TLD', () => {
  assert.equal(fmt.maskEmail('user@example.com'), 'u•••@e•••.com');
  assert.equal(fmt.maskEmail('lane-1@alpha.test'), 'l•••@a•••.test');
  assert.equal(fmt.maskEmail('x@mail.example.org'), 'x•••@m•••.org');
});

test('maskEmail returns "" for non-strings and for strings that are not an address', () => {
  for (const bad of [null, undefined, 42, {}, ['a@b.c'], '', 'plain', '@example.com', 'user@', 'user@.com', 'user@example.'])
    assert.equal(fmt.maskEmail(bad), '', String(bad));
});

test('maskEmail output never contains the rest of the address', () => {
  const out = fmt.maskEmail('secretname@hiddenhost.test');
  assert.ok(!out.includes('ecretname') && !out.includes('iddenhost'), out);
});

test('byte, rate and duration helpers stay identical to the classic template', async () => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
  const line = name => {
    const m = template.match(new RegExp('^const ' + name + ' = .*$', 'm'));
    assert.ok(m, 'template defines ' + name);
    return m[0];
  };
  const src = ['GB', 'MB', 'RATE', 'dur', 'ago'].map(line).join('\n');
  const T = vm.runInContext(src + '\n;({ GB, MB, RATE, dur, ago })', vm.createContext({}));
  const values = [0, 1, 59, 60, 61, 1023, 1024, 3599, 3600, 86399, 86400, 2 ** 20 - 1, 2 ** 20, 2 ** 30 - 1, 2 ** 30, 123456789, 9.87e9];
  for (const name of ['GB', 'MB', 'RATE', 'dur', 'ago'])
    for (const v of values) assert.equal(fmt[name](v), T[name](v), name + '(' + v + ')');
});
