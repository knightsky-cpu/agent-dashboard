// Card openers share pointer eligibility; ordinary controls keep native clicks.
// Capture on the document sees scrolls from nested containers as well as the page.
export function bindTapGuard(root, targetOf) {
  const doc = root.ownerDocument, win = doc.defaultView;
  const now = () => win?.performance ? win.performance.now() : Date.now();
  const resolve = typeof targetOf === 'function' ? targetOf : e => {
    const target = e.target?.closest?.(targetOf);
    return target && root.contains(target) ? target : null;
  };
  const scrolledAt = new WeakMap();
  let press = null, release = null, destroyed = false;
  const recentScroll = origin => {
    for (let n = origin; n; n = n.parentNode) if (now() - (scrolledAt.get(n) ?? -Infinity) < 300) return true;
    return now() - (scrolledAt.get(win) ?? -Infinity) < 300;
  };
  const surrounds = (container, origin) => container === doc || container === win || !!container?.contains?.(origin);
  const moved = e => Math.hypot(e.clientX - press.x, e.clientY - press.y) >= 10;
  const down = e => {
    release = null;
    if (press) { press.cancelled = true; press.ids.add(e.pointerId); return; }
    const target = resolve(e);
    if (!target || e.isPrimary === false || (e.button !== undefined && e.button !== 0)) return;
    press = { target, origin: e.target, ids: new Set([e.pointerId]), x: e.clientX, y: e.clientY,
      at: now(), cancelled: recentScroll(e.target) };
  };
  const move = e => {
    if (press?.ids.has(e.pointerId) && (moved(e) || (e.buttons !== undefined && e.buttons !== 1))) press.cancelled = true;
  };
  const end = e => {
    if (!press?.ids.has(e.pointerId)) return;
    if (e.type === 'pointerup' && !press.cancelled && !moved(e) && now() - press.at < 700
      && e.isPrimary !== false && (e.button === undefined || e.button === 0)
      && resolve(e) === press.target && !recentScroll(press.origin)) {
      release = { target: press.target, origin: press.origin, at: now() };
    }
    press.ids.delete(e.pointerId);
    if (!press.ids.size) press = null;
  };
  const scroll = e => {
    scrolledAt.set(e.target, now());
    if (press && surrounds(e.target, press.origin)) press.cancelled = true;
    if (release && surrounds(e.target, release.origin)) release = null;
  };
  const bindings = [['pointerdown', down], ['pointermove', move], ['pointerup', end], ['pointercancel', end],
    ['scroll', scroll], ['scrollend', scroll]];
  for (const [name, handler] of bindings) doc.addEventListener(name, handler, true);
  return {
    accept(e, target = resolve(e)) {
      if (destroyed || !target) return false;
      if (e.type === 'click' && e.detail === 0) return true;
      const valid = release && release.target === target && now() - release.at < 700 && !recentScroll(release.origin);
      release = null;
      return !!valid;
    },
    destroy() {
      destroyed = true; press = null; release = null;
      for (const [name, handler] of bindings) doc.removeEventListener(name, handler, true);
    },
  };
}
