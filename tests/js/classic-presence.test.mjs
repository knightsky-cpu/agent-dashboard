import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { dom } from './board-dom.mjs';

const template = readFileSync(new URL('../../skill/assets/template.html', import.meta.url), 'utf8');
const script = template.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
const lab = { id: 'alpha', name: 'Alpha', agents: [{ name: 'lane-1', kind: 'codex', status: 'busy' }] };
const phone = { id: 'phone', name: 'Pocket', presence: { state: 'online', os: 'iOS', last_seen: null, checked: 1800000000 } };

function classic(machines, live) {
  const { doc, el } = dom(), errors = [], intervals = [];
  // No network or layout engine: execute the complete inline application against its real DOM writes.
  el.innerHTML = template.slice(template.indexOf('<header class="wrap">'), template.indexOf('<script id="lab-data"'));
  doc.getElementById = id => doc.querySelector(`[id="${id}"]`);
  const data = doc.createElement('script'); data.setAttribute('id', 'lab-data');
  data.textContent = JSON.stringify({ machines, metrics: {}, live, updated: '2027-01-15T08:00:00Z' });
  el.append(data);
  const ctx = vm.createContext({ document: doc, window: { console: true },
    console: { error: (...args) => errors.push(args) },
    location: { protocol: 'https:', hostname: 'example.invalid', search: '' },
    localStorage: { getItem: () => null, setItem() {} },
    ResizeObserver: class { observe() {} },
    setInterval: fn => intervals.push(fn),
    fetch: async () => ({ ok: true, json: async () => ({ machines: [phone, lab], metrics: {}, updated: '2027-01-15T09:00:00Z' }) }),
  });
  vm.runInContext(script, ctx, { timeout: 1000 });
  return { doc, errors, intervals };
}

function assertLabOnly({ doc, errors }) {
  assert.deepEqual(errors, [], 'classic render must finish without a caught error');
  assert.equal(doc.getElementById('h1').textContent, '1 agents on the network');
  assert.equal(doc.getElementById('cols').dataset.n, 1);
  assert.match(doc.getElementById('cols').innerHTML, /Alpha|lane-1/);
  assert.doesNotMatch(doc.getElementById('cols').innerHTML, /Pocket|data-m="phone"/);
  assert.equal(doc.getElementById('cols').querySelectorAll('.hub').length, 1);
  assert.doesNotMatch(doc.getElementById('stamp').innerHTML, /Loading snapshot/);
}

test('PH1c classic initial render skips presence entries without agents', () => {
  assertLabOnly(classic([phone, lab], true));
});
test('PH1d a preceding phone does not shift an uncoloured lab machine palette slot', () => {
  const alone = classic([structuredClone(lab)], true);
  const mixed = classic([structuredClone(phone), structuredClone(lab)], true);
  assertLabOnly(alone);
  assertLabOnly(mixed);
  const colour = app => app.doc.querySelector('[data-c="alpha"]').getAttribute('style');
  assert.equal(colour(alone), '--c:#00e5ff');
  assert.equal(colour(mixed), colour(alone));
});
test('PH1c classic live refresh also skips presence entries', async () => {
  const app = classic([lab], true);
  assertLabOnly(app);
  assert.equal(app.intervals.length, 1);
  const before = app.doc.getElementById('stamp').innerHTML;
  await app.intervals[0]();
  assertLabOnly(app);
  assert.notEqual(app.doc.getElementById('stamp').innerHTML, before);
});
