// The accounts slot (contract §5): loads the optional P4b module accounts-panel.js by dynamic import.
// p4/ops must work without it: the panel shows "Accounts panel not installed", the header chip stays empty.
// accounts.css is linked only after the import succeeds, so a branch without P4b requests no stylesheet.
export const MISSING = 'Accounts panel not installed';

// One attempt per page: the chip and the panel share it, so a missing module is requested once.
let once = null;
const defaultImporter = () => once || (once = import('./accounts-panel.js'));
const NOOP = { update() {}, destroy() {} };

// ctx: the shell ctx plus {fetchJSON, getState, subscribe, openPanel, esc}; injectable {importer, addSheet}.
function slot(el, ctx, exportName, onMissing) {
  let handle = null, dead = false;
  const sub = { fetchJSON: ctx.fetchJSON, getState: ctx.getState, subscribe: ctx.subscribe, openPanel: ctx.openPanel, keepPlace: ctx.keepPlace };
  const ready = (async () => {
    let mod;
    try {
      mod = await (ctx.importer || defaultImporter)();
      if (!mod || typeof mod[exportName] !== 'function') throw new Error('no ' + exportName);
    } catch (e) {
      if (!dead) onMissing(el);
      return false;
    }
    if (dead) return false;
    if (typeof ctx.addSheet === 'function') ctx.addSheet('accounts');
    try {
      handle = mod[exportName](el, sub) || NOOP;
    } catch (e) {
      handle = null;
      onMissing(el);
      return false;
    }
    return true;
  })();
  return {
    ready,
    render() { if (handle && typeof handle.update === 'function') { try { handle.update(); } catch (e) { /* the panel owns its errors */ } } },
    resize() {},
    destroy() {
      dead = true;
      if (handle && typeof handle.destroy === 'function') handle.destroy();
      handle = null;
    },
  };
}

const emptyState = el => {
  el.innerHTML = '<div class="empty-state" role="status"><b>' + MISSING + '</b>'
    + '<span>Install the P4b accounts module to see subscription usage here.</span></div>';
};

// The panel: /view/accounts and the slot in the bottom row next to "Tokens & context".
export const mount = (el, ctx) => slot(el, ctx, 'mountAccountsPanel', emptyState);
export const mountPanel = mount;
// The header chip: nothing at all when the module is missing.
export const mountChip = (el, ctx) => slot(el, ctx, 'mountAccountsChip', e => { e.innerHTML = ''; });
