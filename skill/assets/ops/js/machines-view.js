// Focused Machines only. The original renderer still owns Overview, including its
// details, provenance, layout and pulses; /ops continues mounting it directly.
import { mount as mountOverview } from './machines.js';
import { mount as mountTelemetry } from './telemetry.js';
export function mount(el, ctx = {}) {
  const doc = el.ownerDocument;
  el.classList.add('pg-machines');
  el.innerHTML = '<nav class="pg-switch pg-view-switch" aria-label="Machines view"><button type="button" data-machines-view="overview" aria-pressed="true">Overview</button>'
    + '<button type="button" data-machines-view="telemetry" aria-pressed="false">Telemetry</button></nav><div data-machines-panel="overview"></div><div data-machines-panel="telemetry" hidden></div>';
  const overview = el.querySelector('[data-machines-panel="overview"]'), telemetry = el.querySelector('[data-machines-panel="telemetry"]');
  const old = mountOverview(overview, ctx);
  let current = 'overview', next = null, state = null;
  const click = e => {
    const button = e.target.closest('[data-machines-view]');
    if (!button || !el.contains(button) || button.dataset.machinesView === current) return;
    current = button.dataset.machinesView;
    overview.hidden = current !== 'overview'; telemetry.hidden = current !== 'telemetry';
    for (const n of el.querySelectorAll('[data-machines-view]')) n.setAttribute('aria-pressed', String(n.dataset.machinesView === current));
    if (current === 'telemetry') { next = mountTelemetry(telemetry, ctx); if (state) next.render(state); }
    else { next?.destroy(); next = null; if (state) old.render(state); old.resize(); }
  };
  el.addEventListener('click', click);
  return { render(s, dirty) { state = s; if (current === 'overview') old.render(s, dirty); else next?.render(s, dirty); },
    resize(w, h) { (current === 'overview' ? old : next)?.resize(w, h); }, destroy() {
      next?.destroy(); old.destroy(); el.removeEventListener('click', click); el.classList.remove('pg-machines'); el.innerHTML = '';
    } };
}
