// Provenance vocabulary and how each kind is drawn (p4-design §4, §8).
// P1 envelopes carry observed/inferred; records are reported; the prototype's "declared" has no source yet.

export const norm = p => p === 'observed' || p === 'reported' ? p : p === 'declared' ? 'reported' : 'inferred';

export const INFERRED = '#ff7a2f';
const DASH = [4, 3]; // in layout units u; the caller multiplies

// Deep-frozen: shared by every view, so no caller can change a label or explanation.
export const PROV = Object.freeze({
  observed: Object.freeze({label: 'observed', text: 'Seen directly: a process sample or an event from the collector.'}),
  reported: Object.freeze({label: 'reported', text: 'From the coordinator records (dashboard.json), not measured.'}),
  inferred: Object.freeze({label: '≈ inferred', text: 'Guessed by a heuristic: not in the records and not measured.'}),
});

// color null means "use the element's own colour".
export const style = p => {
  const prov = norm(p), inf = prov === 'inferred';
  return {prov, cls: 'prov-' + prov, dash: inf ? DASH.slice() : [], outline: prov === 'reported',
    color: inf ? INFERRED : null, prefix: inf ? '≈ ' : ''};
};

// Lane colours (prototype LANEC/TR) and chord widths (prototype Ring CH), widths in units u.
const LANE = {
  delegate: {color: '#8f9cff', width: 0.8},
  message: {color: '#8d96bf', width: 0.9},
  review: {color: '#ffd21f', width: 1.05},
  merge: {color: '#00ffa3', width: 2.6},
  approve: {color: '#ffd21f', width: 3.3},
};
const INFERRED_WIDTH = 1.1;

export const edgeStyle = (type, p) => {
  const lane = Object.hasOwn(LANE, type) ? LANE[type] : LANE.message;
  if (norm(p) === 'inferred') return {dash: DASH.slice(), color: INFERRED, width: INFERRED_WIDTH, double: false};
  return {dash: [], color: lane.color, width: lane.width, double: type === 'approve'};
};
