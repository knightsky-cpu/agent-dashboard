// The page legend (prototype #lgCard), collapsible with L or its tab (contract §5, §8).
// Link notes follow the observed edges; empty history retains the P1 explanation.
import { shapeSVG } from './inspector.js';
import { drawnHookEdges } from './store.js';

const shape = h => shapeSVG(h, '#c9d0f0', false);

export function legendHTML(state) {
  const links = drawnHookEdges(state).length > 0;
  const html = '<div class="legend">'
    + '<div class="grp"><b>Status</b><span><i class="sw-busy"></i>busy, in its machine colour</span>'
    + '<span><i class="sw-review"></i>in review</span><span><i class="sw-wait"></i>waiting</span>'
    + '<span><i class="sw-idle"></i>idle</span><span><i class="sw-check"></i>check</span>'
    + '<span><i class="sw-off"></i>not running</span></div>'
    + '<div class="grp"><b>Harness</b><span>' + shape('claude') + 'Claude</span><span>' + shape('codex') + 'Codex</span><span>'
    + shape('agy') + 'agy</span><span>' + shape('person') + 'person</span></div>'
    + '<div class="grp"><b>Provenance</b><span><span class="line-obs"></span>observed, solid</span>'
    + '<span><span class="box decl"></span>reported, outlined (from the records)</span>'
    + '<span><span class="line-inf"></span><span class="box dsh"></span>≈ inferred, not in records, dashed</span>'
    + '<span>only observed events animate</span></div>'
    + '<div class="grp"><b>Agent Activity</b><span>port nn = one agent\'s port on the activity line</span>'
    + '<span><span class="pk"></span>a lit port = one observed process or session event</span>'
    + '<span>observed hand-off, subagent and message traces; retained history window only</span></div>'
    + '<div class="grp"><b>Machines</b><span>bars: cpu, gpu, memory from the latest sample</span>'
    + '<span class="lg-dim">dimmed with "stale since HH:MM": the host stopped reporting; it never animates</span>'
    + '<span><span class="brk"></span>break marker: a gap or a collector reset, never filled in</span></div>'
    + '<div class="grp"><b>Mission graph dock</b><span>one panel, two views: <kbd class="mgk">H</kbd> Holo (T alias) · <kbd class="mgk">R</kbd> ring</span>'
    + '<span><kbd class="mgk">G</kbd> collapse · <kbd class="mgk">F</kbd> maximise · <kbd class="mgk">Esc</kbd> back · <kbd class="mgk">L</kbd> legend</span>'
    + '<span>selecting a node or card opens its card or inspector</span></div>'
    + '<div class="grp" data-lg="holo"><b>Holo Space · 3D clouds</b><span>one cloud per machine; height = role or kind; distance = observed idle time; size = CPU or no-sample floor; glow = status</span>'
    + '<span>observed events send comets from the machine core; event-order ribbons are not messages between agents</span>'
    + '<span>drag to orbit; pinch or engaged wheel to zoom; right drag or two fingers to pan; double-tap or choose a machine to fly in; Reset view shows all</span></div>'
    + '<div class="grp" data-lg="ring"><b>Ring view · Signal matrix</b><span>ring = every agent in its machine\'s arc, port numbers outside</span>'
    + '<span>an arc pulses once per observed event on that machine</span><span>hand-off traces and observed delegate and message chords</span></div>'
    + '</div>';
  return links ? html.replace('observed hand-off, subagent and message traces; retained history window only', 'observed delegate links (cyan), message links (amber) and hand-off traces; retained history window only')
    .replace('hand-off traces and observed delegate and message chords', 'chords: observed delegate and message links; hand-off traces') : html;
}

const tabHTML = shown => '<span class="lgb-c"><span class="ic" aria-hidden="true">' + (shown ? '▾' : '▸') + '</span><span class="t">'
  + (shown ? 'Hide legend' : 'Legend') + '</span><kbd aria-hidden="true">L</kbd></span>';

// DOM: el is #legend. The visibility itself is the html.lg-off class main.js sets from ui.legend.
export function mount(el, ctx) {
  el.innerHTML = '<section class="pn lg" id="lgCard" aria-label="Legend">' + legendHTML() + '</section>'
    + '<button type="button" class="lgb" id="lgTg" aria-controls="lgCard" aria-keyshortcuts="L"></button>';
  const tab = el.querySelector('#lgTg');
  const onClick = () => ctx.setUi({ legend: !ctx.ui.legend });
  tab.addEventListener('click', onClick);
  let last = null, links = false;
  const render = () => {
    const shown = ctx.ui.legend !== false, mode = ctx.ui.mode === 'ring' ? 'ring' : 'holo';
    const key = shown + mode;
    if (key === last) return;
    last = key;
    tab.innerHTML = tabHTML(shown);
    tab.classList.toggle('show', !shown);
    tab.setAttribute('aria-expanded', String(shown));
    tab.title = shown ? 'Hide every legend and key (L)' : 'Show the legends (L)';
    el.querySelectorAll('[data-lg]').forEach(g => { g.hidden = g.dataset.lg !== mode; });
  };
  render();
  return {
    render(state, dirty) {
      const next = drawnHookEdges(state).length > 0;
      if (next !== links) { links = next; el.querySelector('.legend').innerHTML = legendHTML(state).replace(/^<div class="legend">|<\/div>$/g, ''); last = null; }
      if (!dirty || dirty.has('ui') || dirty.has('agents') || dirty.has('log') || dirty.has('hosts')) render();
    },
    resize() {},
    destroy() { tab.removeEventListener('click', onClick); el.innerHTML = ''; },
  };
}
