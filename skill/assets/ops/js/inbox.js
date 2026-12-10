// Read-only attention glance. Dismissal is local to this browser and hub identity.
import { hookMachines } from './store.js';
import { ago, waitDur } from './fmt.js';

const GROUPS = ['Waiting for approval', 'Stopped with an error', 'Finished'];
const field = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(v) ? v : null;
export function items(state, now, dismissed = new Set()) {
  const machines = hookMachines(state), out = [];
  const closed = new Set((state?.attentionClosers || []).map(c => c.wait_id));
  for (const e of state?.attention || []) {
    if (dismissed.has(e.id) || !Number.isFinite(e.ts_ingest) || now / 1000 - e.ts_ingest > 86400) continue;
    const d = e.data || {}, wait = e.kind === 'approval.wait';
    if (wait && closed.has(e.id)) continue;
    const error = e.kind === 'turn.stop' && d.ok === false;
    if (!wait && !error && !['task.done', 'session.end'].includes(e.kind)) continue;
    const machine = machines.find(m => m.id === state.hostMap?.[e.host_id]);
    const key = JSON.stringify([e.host_id, d.harness, d.session_id, d.parent && d.agent_id === d.session_id ? '' : d.agent_id || '']);
    const agent = [...(machine?.agents || []), ...(machine?.unrecorded || [])].find(a => a.hookKeys?.includes(key));
    // Use the existing card name when joined; hook-only fallback never prints a session identifier.
    const label = agent && !agent.hookOnly ? agent.name : ['claude','codex','agy'].includes(d.harness)
      ? d.harness + ' hook #' + (state.hookAgents?.[key]?.firstId ?? e.id) : 'agent';
    const age = Math.max(0, Math.floor(now / 1000 - e.ts_ingest));
    const detail = wait ? (field(d.tool_name) || 'approval') + ' · waiting ' + waitDur(age) + (now / 1000 - e.ts_ingest > 600 ? ' · stalled' : '')
      : error ? (field(d.error_type) || 'error') + ' · ' + ago(age) : 'finished · ' + ago(age);
    out.push({ id:e.id, group:GROUPS[wait ? 0 : error ? 1 : 2], at:e.ts_ingest,
      text:(machine?.name || 'Unknown machine') + ' · ' + label + ' · ' + detail });
  }
  return out.sort((a,b) => GROUPS.indexOf(a.group)-GROUPS.indexOf(b.group)
    || (a.group === GROUPS[0] ? a.at-b.at || a.id-b.id : b.at-a.at || b.id-a.id));
}

export function dismissals(storage, storeId) {
  const key = 'ops-inbox-dismissed:' + (storeId || 'unknown');
  let saved;
  try { saved = JSON.parse(storage?.getItem(key) || '[]'); } catch { saved = []; }
  const ids = new Set((Array.isArray(saved) ? saved : []).filter(n => Number.isSafeInteger(n) && n > 0).slice(-500));
  return { ids, add(values) {
    for (const id of values) if (Number.isSafeInteger(id) && id > 0) { ids.delete(id); ids.add(id); }
    while (ids.size > 500) ids.delete(ids.values().next().value);
    try { storage?.setItem(key, JSON.stringify([...ids])); } catch { /* Storage can be unavailable. */ }
  } };
}

export function mount(el, ctx) {
  const doc = el.ownerDocument, win = doc.defaultView;
  let storage;
  try { storage = win?.localStorage; } catch { /* Browser privacy mode. */ }
  const button = doc.createElement('button');
  button.type = 'button'; button.className = 'inbox-button'; button.textContent = 'Inbox';
  button.setAttribute('data-inbox-open', ''); button.setAttribute('aria-haspopup','dialog');
  button.setAttribute('aria-expanded','false'); button.setAttribute('data-anim','aria-expanded');
  el.append(button);
  const card = doc.createElement('section'); card.className = 'inbox-card';
  card.setAttribute('data-inbox-dialog',''); card.setAttribute('role','dialog'); card.setAttribute('aria-modal','true');
  card.setAttribute('aria-labelledby','inbox-title'); card.setAttribute('data-anim','hidden style'); card.hidden = true;
  card.innerHTML = '<div class="inbox-heading"><h2 id="inbox-title">While you were away</h2><button type="button" data-inbox-close aria-label="Close inbox">Close</button></div>'
    + '<button type="button" data-inbox-all>Dismiss all</button><div data-inbox-groups></div>';
  doc.body.append(card);
  const groups = card.querySelector('[data-inbox-groups]'), sections = new Map(), rows = new Map();
  for (const title of GROUPS) {
    const section = doc.createElement('section'), h = doc.createElement('h3'), list = doc.createElement('ul');
    h.textContent = title; section.append(h,list); groups.append(section); sections.set(title,list);
  }
  let state = null, shown = [], identity = null, dismissed = dismissals(storage, null), returnFocus = null;
  function close() { card.hidden = true; button.setAttribute('aria-expanded','false'); returnFocus?.focus({preventScroll:true}); }
  function render(next) {
    state = next;
    if (identity !== state?.storeId) { identity = state?.storeId; dismissed = dismissals(storage,identity); }
    shown = items(state, ctx.now(), dismissed.ids);
    const text = 'Inbox' + (shown.length ? ' ' + shown.length : '');
    if (button.textContent !== text) button.textContent = text;
    const ids = new Set(shown.map(r=>r.id));
    for (const [id,row] of rows) if (!ids.has(id)) { row.remove(); rows.delete(id); }
    for (const value of shown) {
      let row = rows.get(value.id);
      if (!row) {
        row = doc.createElement('li'); row.setAttribute('data-inbox-id',String(value.id));
        const span = doc.createElement('span'), dismiss = doc.createElement('button');
        dismiss.type = 'button'; dismiss.textContent = 'Dismiss'; dismiss.setAttribute('data-inbox-dismiss',String(value.id));
        row.append(span,dismiss); rows.set(value.id,row);
      }
      if (row.querySelector('span').textContent !== value.text) row.querySelector('span').textContent = value.text;
      const list = sections.get(value.group), index = shown.filter(v=>v.group===value.group).findIndex(v=>v.id===value.id);
      if (list.children[index] !== row) list.insertBefore(row,list.children[index] || null);
    }
  }
  function open() {
    returnFocus = doc.activeElement || button; render(ctx.getState?.() || state);
    card.hidden = false; button.setAttribute('aria-expanded','true'); card.querySelector('[data-inbox-close]').focus({preventScroll:true});
  }
  function click(e) {
    const target = e.target?.closest?.('button');
    if (!target || !card.contains(target)) return;
    if (target.hasAttribute('data-inbox-close')) { close(); return; }
    const id = Number(target.getAttribute('data-inbox-dismiss'));
    if (target.hasAttribute('data-inbox-all')) dismissed.add(shown.map(r=>r.id));
    else if (target.hasAttribute('data-inbox-dismiss')) dismissed.add([id]);
    else return;
    const focused = doc.activeElement;
    render(state);
    if (!card.contains(focused)) card.querySelector('[data-inbox-close]').focus({preventScroll:true});
  }
  function key(e) {
    if (card.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    if (e.key === 'Tab') {
      const buttons = [...card.querySelectorAll('button')], first = buttons[0], last = buttons.at(-1);
      if (e.shiftKey && (doc.activeElement === first || !card.contains(doc.activeElement))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (doc.activeElement === last || !card.contains(doc.activeElement))) { e.preventDefault(); first.focus(); }
    }
  }
  button.addEventListener('click',open); card.addEventListener('click',click); doc.addEventListener('keydown',key);
  return { render, destroy() { doc.removeEventListener('keydown',key); card.removeEventListener('click',click); button.removeEventListener('click',open); card.remove(); button.remove(); } };
}
