import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initial, reduce } from '../../skill/assets/ops/js/store.js';
import { headerHTML, stripHTML, mount as mountHeader } from '../../skill/assets/ops/js/header.js';
import { dom, fire } from './ops-fix-dom.mjs';
const NOW = 100000000;
const event = (id, kind, age, extra = {}) => ({ id, kind, host_id:'wire-a', ts:NOW/1000-age,
  ts_ingest:NOW/1000-age, provenance:'observed', data:{harness:'claude', session_id:'private-session',
    hook_pid:101, tool_name:'Read', ...extra} });
function state() {
  return reduce({...initial(), machines:[{id:'alpha', name:'Alpha', agents:[]}]}, {type:'snapshot', now:NOW,
    body:{store_id:'store-a', last_id:10, hosts:{'wire-a':{machine_id:'alpha'}}, attention:[
      event(1,'approval.wait',601), event(2,'approval.wait',600, {session_id:'other-session', tool_name:undefined}),
      event(3,'turn.stop',40,{session_id:'error-session',ok:false,error_type:'ERROR'}),
      event(4,'task.done',30,{session_id:'done-session'}), event(5,'session.end',20,{session_id:'end-session'})], attention_closers:[]}}, {});
}
const storage = () => { const data = new Map(); return {getItem:k=>data.get(k)??null, setItem:(k,v)=>data.set(k,v)}; };
const click = n => { assert.ok(n); fire(n, 'click'); };

test('AI1 Inbox appears in full, focused and data-free headers', () => {
  for (const html of [headerHTML(state(),NOW),stripHTML(state(),NOW),stripHTML(null,NOW,{feed:false})])
    assert.match(html, /class="inbox-slot"/);
});

test('AI1 three groups, wording, oldest waits and strict stalled boundary; no free text or raw ids', async () => {
  const { items } = await import('../../skill/assets/ops/js/inbox.js');
  const rows = items(state(), NOW, new Set());
  assert.deepEqual(rows.map(r=>r.group), ['Waiting for approval','Waiting for approval','Stopped with an error','Finished','Finished']);
  assert.deepEqual(rows.slice(0,2).map(r=>r.id), [1,2]);
  assert.match(rows[0].text, /^Alpha · claude hook #1 · Read · waiting 10 m 01 s · stalled$/);
  assert.match(rows[1].text, / · approval · waiting 10 m 00 s$/);
  assert.match(rows[2].text, / · ERROR · 40 s ago$/);
  assert.match(rows[3].text, / · finished · /);
  assert.doesNotMatch(JSON.stringify(rows), /private-session|other-session|error-session|done-session|end-session/);
  const bad = state();
  bad.attention[0].data = {...bad.attention[0].data, tool_name:'invented free text', prompt:'SECRET', input:'SECRET'};
  bad.attention[2].data.error_type='invented free text';
  assert.doesNotMatch(JSON.stringify(items(bad,NOW,new Set())), /invented free text|SECRET/);
});

test('AI1 dismissals persist, retain newest 500 and tolerate unavailable or malformed storage', async () => {
  const { dismissals } = await import('../../skill/assets/ops/js/inbox.js');
  const s = storage(), d = dismissals(s,'store-a');
  for(let i=1;i<=502;i++) d.add([i]);
  const loaded = dismissals(s,'store-a');
  assert.equal(loaded.ids.size,500); assert.equal(loaded.ids.has(1),false); assert.equal(loaded.ids.has(2),false); assert.equal(loaded.ids.has(3),true); assert.equal(loaded.ids.has(502),true);
  assert.equal(dismissals(s,'store-b').ids.size,0);
  assert.doesNotThrow(()=>dismissals({getItem(){throw Error();},setItem(){throw Error();}},'store-a').add([1]));
  assert.equal(dismissals({getItem:()=>'{broken'},'store-a').ids.size,0);
});

test('AI1 header dialog counts, focuses, traps Tab, Escape returns, dismisses persist and no flicker', async () => {
  const {el,doc} = dom(), s = storage();
  doc.defaultView.localStorage=s;
  let current=state();
  const ctx={now:()=>NOW,getState:()=>current};
  const h=mountHeader(el,ctx); h.render(current);
  const button=el.querySelector('[data-inbox-open]'); assert.ok(button);
  assert.equal(button.textContent,'Inbox 5');
  button.focus(); click(button);
  const card=doc.querySelector('[data-inbox-dialog]');
  assert.equal(card.hidden,false); assert.equal(card.getAttribute('role'),'dialog');
  assert.match(card.textContent,/While you were away/);
  assert.equal(doc.activeElement,card.querySelector('[data-inbox-close]'));
  const row=card.querySelector('[data-inbox-id="1"]'), dismiss=row.querySelector('button');
  const oldCard=card;
  h.render(current); assert.equal(doc.querySelector('[data-inbox-dialog]'),oldCard);
  assert.equal(card.querySelector('[data-inbox-id="1"]'),row);
  assert.equal(card.hidden,false); assert.match(card.getAttribute('data-anim'),/hidden/);
  fire(doc.activeElement,'keydown',{key:'Tab',shiftKey:true});
  assert.equal(doc.activeElement,[...card.querySelectorAll('button')].at(-1));
  fire(doc.activeElement,'keydown',{key:'Escape'});
  assert.equal(card.hidden,true); assert.equal(doc.activeElement,button);
  click(button); click(dismiss);
  assert.equal(button.textContent,'Inbox 4');
  current=reduce(current,{type:'snapshot',now:NOW,body:{hosts:{'wire-a':{machine_id:'alpha'}}, attention:current.attention,
    attention_closers:[{wait_id:2,closer_id:11,closer_ts:100000}]}},{});
  h.render(current); assert.equal(button.textContent,'Inbox 3');
  click(card.querySelector('[data-inbox-all]')); assert.equal(button.textContent,'Inbox');
  h.destroy();
  const h2=mountHeader(el,ctx); h2.render(current);
  assert.equal(el.querySelector('[data-inbox-open]').textContent,'Inbox');
  h2.destroy(); assert.equal(doc.querySelector('[data-inbox-dialog]'),null);
});

test('AI1 card CSS anchors top centre, constrains height and width and has no motion', () => {
  const css=readFileSync(new URL('../../skill/assets/ops/chrome.css',import.meta.url),'utf8');
  assert.match(css,/\.inbox-card\{[^}]*position:fixed[^}]*top:[^;]+;[^}]*left:50%[^}]*transform:translateX\(-50%\)/);
  assert.match(css,/\.inbox-card\{[^}]*max-height:[^;]+;[^}]*overflow:auto/);
  assert.doesNotMatch(css.match(/\.inbox[^}]+\}/g)?.join('')||'',/animation:|transition:/);
});

test('AI1b inbox expires items only after the 24-hour ingest boundary', async () => {
  const { items } = await import('../../skill/assets/ops/js/inbox.js');
  const s = state();
  s.attention = [event(1,'approval.wait',86400),event(2,'task.done',86401)];
  assert.deepEqual(items(s,NOW).map(r=>r.id),[1]);
  assert.deepEqual(items(s,NOW+1000),[]);
});

test('AI1b dismissal bound applies to memory and every storage write', async () => {
  const { dismissals } = await import('../../skill/assets/ops/js/inbox.js');
  const writes = [], d = dismissals({getItem:()=>null,setItem:(k,v)=>writes.push(JSON.parse(v))},'store-a');
  for(let i=1;i<=502;i++) {
    d.add([i]);
    assert.ok(d.ids.size<=500); assert.ok(writes.at(-1).length<=500);
  }
  assert.deepEqual(writes.at(-1).slice(0,3),[3,4,5]);
});

test('AI1b empty accounts cannot hide the Inbox ancestor in the phone header', () => {
  const {el} = dom();
  el.innerHTML=headerHTML(null,NOW);
  assert.ok(el.querySelector('.ttlblk .inbox-slot'));
  assert.equal(el.querySelector('.opt .inbox-slot'), null);
  const css=readFileSync(new URL('../../skill/assets/ops/chrome.css',import.meta.url),'utf8');
  // Source layout contract, following the responsive suite; lead verifies actual pixels.
  const hidden = [...css.matchAll(/([^{}]+)\{([^{}]*display:none[^{}]*)\}/g)]
    .filter(([,selector])=>selector.includes('.opt .oh') && !selector.includes('.inbox-slot'));
  assert.deepEqual(hidden.map(([,selector])=>selector.trim()),[]);
});

test('TR1 wide strip clock does not push status text to the right', () => {
  const css=readFileSync(new URL('../../skill/assets/ops/chrome.css',import.meta.url),'utf8');
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g,'').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const clock = rules.filter(([,sel])=>sel.trim()==='.hdr-strip .clock').at(-1)[2];
  const slot = rules.find(([,sel])=>sel.trim()==='.inbox-slot')[2];
  assert.equal([clock,slot].filter(body=>/margin-left:auto/.test(body)).length,0);
});
