import test from 'node:test';
import assert from 'node:assert/strict';
import { mount } from '../../skill/assets/ops/js/machines.js';
import { dom, fire } from './ops-fix-dom.mjs';

const ids = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
const phone = id => ({ id, name: 'Pocket', presence: { state: 'online', os: 'iOS' } });
const state = () => ({ machines: ids.map(id => ({ id, agents: [] })), presenceMachines: [phone('phone')] });
const groups = el => el.children.map(col => col.children.map(n => n.dataset.m));
const expected = tracks => Array.from({ length: tracks }, (_, i) =>
  [...ids, 'phone'].filter((_, ordinal) => ordinal % tracks === i));

function setup(tracks, view = 'machines') {
  const { doc, el } = dom();
  let count = tracks;
  doc.defaultView.getComputedStyle = () => ({ gridTemplateColumns: Array(count).fill('300px').join(' ') });
  const api = mount(el, { view });
  const current = state();
  api.render(current);
  return { doc, el, api, current, tracks(n) { count = n; api.resize(); } };
}

for (const view of ['machines', 'ops']) for (const tracks of [1, 2, 3]) {
  test(`PG7 ${view}: five lab cards and a phone share exactly ${tracks} first-seen columns`, () => {
    const { el, api } = setup(tracks, view);
    try {
      assert.equal(el.children.length, tracks, 'no extra presence column');
      assert.deepEqual(groups(el), expected(tracks));
      assert.ok(el.children.every(col => col.className === 'mc-column'));
      const column = el.querySelector('[data-m="phone"]').parentElement;
      assert.equal(column, el.children[5 % tracks]);
      assert.equal(column.children.at(-1).dataset.m, 'phone');
    } finally { api.destroy(); }
  });
}

test('PG7 a reordered refresh preserves every column and phone order', () => {
  const { el, api, current } = setup(2);
  try {
    assert.deepEqual(groups(el), expected(2));
    current.machines.reverse();
    current.presenceMachines[0].presence.state = 'offline';
    api.render(current, new Set(['machines']));
    assert.deepEqual(groups(el), expected(2));
    const node = el.querySelector('[data-m="phone"]'), column = node.parentElement;
    assert.match(node.textContent, /Offline/);
    api.render(current, new Set(['machines']));
    api.resize();
    assert.equal(el.querySelector('[data-m="phone"]'), node);
    assert.equal(node.parentElement, column, 'unchanged stacks reuse their wrappers');
    assert.deepEqual(groups(el), expected(2));
  } finally { api.destroy(); }
});

test('PG7 lab expansion and height changes cannot move the phone to another stack', () => {
  const { el, api, current } = setup(2);
  try {
    assert.deepEqual(groups(el), expected(2));
    const node = el.querySelector('[data-m="phone"]'), column = node.parentElement;
    for (const card of el.querySelectorAll('[data-m]')) {
      for (const prop of ['offsetHeight', 'clientHeight']) Object.defineProperty(card, prop, {
        get() { assert.fail('assignment must never measure card height'); },
      });
      card.getBoundingClientRect = () => { assert.fail('assignment must never measure card bounds'); };
    }
    const lab = el.querySelector('[data-m="bravo"]');
    fire(lab, 'keydown', { key: 'Enter' });
    assert.equal(lab.getAttribute('aria-expanded'), 'true');
    assert.equal(lab.querySelector('.hd').hasAttribute('hidden'), false);
    api.resize();
    api.render(current, new Set(['machines']));
    assert.equal(el.querySelector('[data-m="phone"]'), node);
    assert.equal(node.parentElement, column);
    assert.deepEqual(groups(el), expected(2));
    fire(lab, 'keydown', { key: 'Enter' });
    api.resize();
    assert.equal(lab.getAttribute('aria-expanded'), 'false');
    assert.equal(node.parentElement, column);
  } finally { api.destroy(); }
});

test('PG7 resizing to one track restores first-seen reading order with the phone last', () => {
  const page = setup(2);
  try {
    for (const tracks of [3, 1, 2]) {
      page.tracks(tracks);
      assert.deepEqual(groups(page.el), expected(tracks));
    }
  } finally { page.api.destroy(); }
});

test('PG7 later arrivals and removals retain the phone ordinal and surviving stacks', () => {
  const { el, api, current } = setup(3);
  try {
    assert.deepEqual(groups(el), expected(3));
    current.machines.push({ id: 'foxtrot', agents: [] });
    current.presenceMachines.push(phone('phone-2'));
    api.render(current, new Set(['machines']));
    assert.deepEqual(groups(el), [['alpha', 'delta', 'foxtrot'], ['bravo', 'echo', 'phone-2'], ['charlie', 'phone']]);
    current.machines = current.machines.filter(m => ['charlie', 'foxtrot'].includes(m.id)).reverse();
    current.presenceMachines.reverse();
    api.render(current, new Set(['machines']));
    assert.deepEqual(groups(el), [['foxtrot'], ['phone-2'], ['charlie', 'phone']]);
    current.machines = current.machines.filter(m => m.id !== 'foxtrot');
    current.presenceMachines = current.presenceMachines.filter(m => m.id !== 'phone-2');
    api.render(current, new Set(['machines']));
    assert.deepEqual(groups(el), [['charlie', 'phone']], 'empty tracks compact without splitting survivors');
  } finally { api.destroy(); }
});
