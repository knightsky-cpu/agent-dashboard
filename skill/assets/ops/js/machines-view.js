// Focused Machines only. The original renderer still owns Overview, including its
// details, provenance, layout and pulses; /ops continues mounting it directly.
import { mount as mountOverview } from './machines.js';
import { mount as mountTelemetry } from './telemetry.js';
import { mount as mountNetwork } from './network.js';
const views = ['overview', 'telemetry', 'network'];
const mounts = [mountOverview, mountTelemetry, mountNetwork];
const viewOf = hash => views.find(view => hash === '#' + view) || 'overview';
export function mount(el, ctx = {}) {
  const win = el.ownerDocument.defaultView;
  el.classList.add('pg-machines');
  el.innerHTML = '<nav class="pg-switch pg-view-switch" aria-label="Machines view"><button type="button" data-machines-view="overview" aria-pressed="true">Overview</button>'
    + '<button type="button" data-machines-view="telemetry" aria-pressed="false">Telemetry</button>'
    + '<button type="button" data-machines-view="network" aria-pressed="false">Network</button></nav>'
    + views.map(view => '<div data-machines-panel="' + view + '" hidden></div>').join('');
  const panels = views.map(view => el.querySelector('[data-machines-panel="' + view + '"]'));
  let current = null, active = null, state = null;
  const select = view => {
    if (view === current) return;
    active?.destroy();
    current = view;
    panels.forEach((panel, i) => { panel.hidden = views[i] !== view; });
    for (const n of el.querySelectorAll('[data-machines-view]')) n.setAttribute('aria-pressed', String(n.dataset.machinesView === view));
    const index = views.indexOf(view);
    active = mounts[index](panels[index], ctx);
    if (state) active.render(state);
    active.resize();
  };
  const hashchange = () => select(viewOf(win?.location?.hash));
  const click = e => {
    const button = e.target.closest('[data-machines-view]');
    if (!button || !el.contains(button) || !views.includes(button.dataset.machinesView)) return;
    const view = button.dataset.machinesView;
    if (win?.location && win?.history?.replaceState)
      win.history.replaceState(win.history.state, '', win.location.pathname + win.location.search + '#' + view);
    select(view);
  };
  el.addEventListener('click', click);
  win?.addEventListener?.('hashchange', hashchange);
  hashchange();
  return { render(s, dirty) { state = s; active.render(s, dirty); },
    resize(w, h) { active.resize(w, h); }, destroy() {
      active.destroy(); win?.removeEventListener?.('hashchange', hashchange);
      el.removeEventListener('click', click); el.classList.remove('pg-machines'); el.innerHTML = '';
    } };
}
