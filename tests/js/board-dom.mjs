// Synthetic DOM for Board mount tests; no browser or network.
// Browser-shaped query results (the default) expose accidental reliance on Array methods; pass nodeLists: false to opt out.
class NodeListLike {
  constructor(items) { this.length = items.length; Object.assign(this, items); }
  item(i) { return this[i] ?? null; }
  *[Symbol.iterator]() { for (let i = 0; i < this.length; i++) yield this[i]; }
  forEach(fn, receiver) { for (let i = 0; i < this.length; i++) fn.call(receiver, this[i], i, this); }
}
class Element {
  getContext() { return null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase(); this.ownerDocument = doc; this.children = []; this.attrs = {}; this.dataset = {};
    this.handlers = {}; this.captureHandlers = {}; this.hidden = false; this.inert = false; this.clientWidth = 0; this.clientHeight = 0; this._text = '';
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; }, getPropertyValue(k) { return this[k] || ''; } };
    this.classList = { contains: c => this.className.split(/\s+/).includes(c),
      add: c => { if (!this.classList.contains(c)) this.className += ' ' + c; },
      remove: c => { this.className = this.className.split(/\s+/).filter(x => x !== c).join(' '); },
      toggle: (c, yes) => { if (yes) this.classList.add(c); else this.classList.remove(c); } };
  }
  set className(v) { this.attrs.class = v; } get className() { return this.attrs.class || ''; }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    if (k === 'hidden') this.hidden = true;
  }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  get parentElement() { return this.parentNode; }
  get offsetWidth() { return this.clientWidth; }
  get offsetHeight() { return this.clientHeight; }
  append(...xs) { for (const x of xs) { x.parentNode = this; this.children.push(x); } }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(x => x !== this); this.parentNode = null; }
  contains(x) { return this === x || this.children.some(c => c.contains(x)); }
  matches(sel) {
    if (sel.includes(',')) return sel.split(',').some(s => this.matches(s.trim()));
    const attrs = [...sel.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)];
    if (!attrs.every(([, k, v]) => this.getAttribute(k) !== null && (v === undefined || this.getAttribute(k) === v))) return false;
    const plain = sel.replace(/\[[^\]]+\]/g, '');
    const tag = plain.match(/^[\w-]+/);
    if (tag && tag[0].toUpperCase() !== this.tagName) return false;
    return [...plain.matchAll(/\.([\w-]+)/g)].every(([, c]) => this.classList.contains(c));
  }
  closest(sel) { return this.matches(sel) ? this : this.parentNode?.closest(sel) || null; }
  querySelectorAll(sel) {
    const parts = sel.trim().split(/\s+/), end = parts.pop(), out = [];
    const visit = n => { for (const c of n.children) {
      if (c.matches(end) && (!parts.length || c.parentNode?.closest(parts.join(' ')))) out.push(c);
      visit(c);
    } };
    visit(this); return this.ownerDocument.nodeLists ? new NodeListLike(out) : out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  set innerHTML(html) {
    for (const c of this.children) c.parentNode = null;
    this.children = []; this._html = html; this._text = '';
    const stack = [this];
    for (const m of html.matchAll(/<\/?[^>]+>|[^<]+/g)) {
      const token = m[0];
      if (token.startsWith('</')) { if (stack.length > 1) stack.pop(); }
      else if (token.startsWith('<')) {
        const tag = token.match(/^<([\w-]+)/)?.[1]; if (!tag) continue;
        const el = new Element(tag, this.ownerDocument);
        for (const a of token.matchAll(/\s([\w-]+)(?:="([^"]*)")?/g)) el.setAttribute(a[1], a[2] ?? '');
        stack.at(-1).append(el);
        if (!/\/>$/.test(token) && !['input', 'br', 'hr'].includes(tag)) stack.push(el);
      } else stack.at(-1)._text += token;
    }
  }
  get innerHTML() { return this._html || ''; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  addEventListener(k, fn, capture = false) { ((capture ? this.captureHandlers : this.handlers)[k] ||= new Set()).add(fn); }
  removeEventListener(k, fn, capture = false) { (capture ? this.captureHandlers : this.handlers)[k]?.delete(fn); }
  focus(options) { this.ownerDocument.activeElement = this; this.focusOptions = options; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
}
function dom({ nodeLists = true } = {}) {
  const doc = new Element('document', null); doc.ownerDocument = doc;
  doc.nodeLists = nodeLists;
  doc.createElement = tag => new Element(tag, doc);
  doc.documentElement = doc.createElement('html'); doc.append(doc.documentElement);
  doc.body = doc.createElement('body'); doc.documentElement.append(doc.body);
  doc.defaultView = { scrollX: 0, scrollY: 375, scrollTo(o) { this.scrollX = o.left; this.scrollY = o.top; }, addEventListener: (...args) => doc.addEventListener(...args), removeEventListener: (...args) => doc.removeEventListener(...args), innerWidth: 669, setTimeout, clearTimeout, getComputedStyle: () => ({ fontSize: '16px', getPropertyValue: () => '' }) };
  const el = doc.createElement('div'); doc.body.append(el);
  return { doc, el };
}
function fire(target, type, extra = {}) {
  const e = { target, type, detail: 0, key: '', preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...extra };
  const path = [];
  for (let n = target; n; n = n.parentNode) path.push(n);
  for (const n of path.slice().reverse()) {
    for (const fn of n.captureHandlers[type] || []) fn(e);
    if (e.stopped) return e;
  }
  for (const n of path) {
    for (const fn of n.handlers[type] || []) fn(e);
    if (e.stopped) break;
  }
  return e;
}
export { Element, dom, fire };
