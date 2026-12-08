import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { dom, fire } from './board-dom.mjs';

const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
const script = template.match(/<script>\s*([\s\S]*?)<\/script>/)[1];

for (const [protocol, hostname, hash, live] of [
  ['http:', 'localhost', '', true],
  ['http:', '127.0.0.1', '#phone', true],
  ['http:', '[::1]', '#phone', true],
  ['https:', 'example.invalid', '#phone', true],
  ['file:', '', '#phone', false],
]) {
  test(`FS1b classic ${protocol} ${hostname} ${hash} keeps requests local without phone discovery`, async () => {
    const { doc, el } = dom(), requests = [], intervals = [], errors = [];
    el.innerHTML = template.slice(template.indexOf('<header class="wrap">'), template.indexOf('<script id="lab-data"'));
    doc.getElementById = id => doc.querySelector(`[id="${id}"]`);
    doc.head = doc.createElement('head'); doc.documentElement.append(doc.head);
    doc.head.appendChild = child => doc.head.append(child);
    const button = doc.getElementById('phoneBtn');
    if (button) button.click = () => fire(button, 'click');
    const data = doc.createElement('script'); data.setAttribute('id', 'lab-data');
    const payload = { machines: [], metrics: {}, live, chat: { title: 'Synthetic' } };
    data.textContent = JSON.stringify(payload); el.append(data);
    const base = `${protocol === 'file:' ? 'http:' : protocol}//${hostname || 'localhost'}/?k=invented-key${hash}`;
    vm.runInNewContext(script, {
      document: doc, window: { console: true },
      console: { error: (...args) => errors.push(args) },
      location: { protocol, hostname, hash, search: '?k=invented-key' },
      localStorage: { getItem: () => null, setItem() {} },
      ResizeObserver: class { observe() {} },
      setInterval: fn => intervals.push(fn),
      fetch: async url => {
        requests.push(new URL(url, base));
        return { ok: true, json: async () => ({ ...payload, items: [], url: 'http://example.invalid/?k=invented-key' }) };
      },
    }, { timeout: 1000 });
    await new Promise(resolve => setImmediate(resolve));
    const phoneButton = doc.getElementById('phoneBtn');
    if (phoneButton) fire(phoneButton, 'click');
    await Promise.all(intervals.map(fn => fn()));
    assert.deepEqual(errors, []);
    assert.equal(doc.head.querySelectorAll('script').length, 0, 'page loaded an external script');
    assert.ok(requests.every(url => url.origin === new URL(base).origin), 'page requested another origin');
    assert.deepEqual(requests.map(url => url.pathname).sort(),
      live ? ['/chat.json', '/chat.json', '/live.json'] : []);
    assert.ok(requests.every(url => url.search === '?k=invented-key'));
  });
}
