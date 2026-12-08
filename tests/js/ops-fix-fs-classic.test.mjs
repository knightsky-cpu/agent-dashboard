import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { dom } from './board-dom.mjs';

const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
const script = template.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
test('FS server-1 classic count escapes an untrusted sample even without boundary filtering', () => {
  const { doc, el } = dom(), errors = [];
  el.innerHTML = template.slice(template.indexOf('<header class="wrap">'), template.indexOf('<script id="lab-data"'));
  doc.getElementById = id => doc.querySelector(`[id="${id}"]`);
  const data = doc.createElement('script'); data.setAttribute('id', 'lab-data');
  data.textContent = JSON.stringify({ machines: [{ id: 'alpha', name: 'Alpha', agents: [] }],
    metrics: { alpha: { ok: false, procs: [{ tool: 'codex', label: 'lane-1', n: '<img src=x onerror=alert(1)>' }] } } });
  el.append(data);
  vm.runInNewContext(script, { document: doc, window: {},
    console: { error: (...args) => errors.push(args) },
    location: { protocol: 'https:', hostname: 'example.invalid', search: '' },
    localStorage: { getItem: () => null, setItem() {} },
    ResizeObserver: class { observe() {} }, setInterval() {},
  }, { timeout: 1000 });
  assert.deepEqual(errors, []);
  assert.equal(doc.getElementById('cols').querySelectorAll('img').length, 0);
  assert.match(doc.getElementById('cols').innerHTML, /&lt;img/);
});
