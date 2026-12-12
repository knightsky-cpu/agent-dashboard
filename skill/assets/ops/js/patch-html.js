// Patch generated markup while retaining action/row nodes used by focus and pointer presses.
// Keys (data-act, data-ev or data-key) are local to siblings; unkeyed layout nodes are matched by position and type.
const key = n => n.nodeType === 1 ? n.getAttribute('data-act') || n.getAttribute('data-ev') || n.getAttribute('data-key') : null;
const same = (a, b) => a && a.nodeType === b.nodeType && a.nodeName === b.nodeName;
function children(parent, next) {
  const before = [...parent.childNodes];
  const keyed = new Map(before.filter(key).map(n => [key(n), n]));
  let index = 0;
  for (const fresh of [...next.childNodes]) {
    const cursor = parent.childNodes[index];
    const id = key(fresh);
    // A canvas holds the painter's pixels: match it by type among the remaining siblings, not by position.
    const canvas = fresh.nodeName === 'CANVAS' && !id ? [...parent.childNodes].slice(index).find(n => n.nodeName === 'CANVAS' && !key(n)) : null;
    const old = id ? keyed.get(id) : canvas || (!key(cursor || {}) && same(cursor, fresh) ? cursor : null);
    if (same(old, fresh)) {
      if (old.nodeType === 1) {
        // The old declaration owns this patch; fresh defaults apply only on insertion.
        const animated = new Set((old.getAttribute('data-anim') || '').split(/\s+/));
        animated.delete('data-anim'); // Ownership declarations themselves always patch normally.
        // Generated markup omits styles for CSP; the painter owns CSSOM styles on reused nodes.
        // Canvas backing dimensions also belong to the painter: removing either clears its pixels.
        for (const a of [...old.attributes]) {
          if (animated.has(a.name) || a.name === 'style' || (old.nodeName === 'CANVAS' && (a.name === 'width' || a.name === 'height'))) continue;
          if (!fresh.hasAttribute(a.name)) old.removeAttribute(a.name);
        }
        for (const a of [...fresh.attributes]) if (!animated.has(a.name) && old.getAttribute(a.name) !== a.value) old.setAttribute(a.name, a.value);
        children(old, fresh);
      } else if (old.nodeValue !== fresh.nodeValue) old.nodeValue = fresh.nodeValue;
      if (old !== cursor) parent.insertBefore(old, cursor || null);
    } else parent.insertBefore(fresh, cursor || null);
    index++;
  }
  while (parent.childNodes.length > index) parent.childNodes[index].remove();
}
export function patchHTML(el, html) {
  if (!el.childNodes || !el.ownerDocument?.createElement) { el.innerHTML = html; return; }
  const next = el.ownerDocument.createElement('div');
  next.innerHTML = html;
  const focused = el.contains(el.ownerDocument.activeElement) ? el.ownerDocument.activeElement : null;
  children(el, next);
  if (focused && el.contains(focused) && el.ownerDocument.activeElement !== focused) focused.focus({ preventScroll: true });
}
