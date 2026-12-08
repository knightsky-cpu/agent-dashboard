// Synthetic DOM with node identity, text nodes and focus loss on removal; no network.
import { Element as BaseElement, fire } from './board-dom.mjs';
class Element extends BaseElement {}
class Text {
  constructor(value, doc) { this.nodeValue = value; this.ownerDocument = doc; this.nodeType = 3; this.children = []; }
  get textContent() { return this.nodeValue; }
  contains(node) { return node === this; }
  remove() { Element.prototype.remove.call(this); }
}
Object.defineProperties(Element.prototype, {
  nodeType: { get() { return 1; } },
  nodeName: { get() { return this.tagName; } },
  childNodes: { get() { return this.children; } },
  attributes: { get() { return Object.entries(this.attrs).map(([name, value]) => ({ name, value })); } },
  innerHTML: {
    get() { return this._html || ''; },
    set(html) {
      const doc = this.ownerDocument;
      if (this.contains(doc.activeElement)) doc.activeElement = doc.body;
      for (const c of this.children) c.parentNode = null;
      this.children = []; this._html = html; this._text = '';
      const stack = [this];
      for (const m of html.matchAll(/<\/?[^>]+>|[^<]+/g)) {
        const token = m[0];
        if (token.startsWith('</')) { if (stack.length > 1) stack.pop(); }
        else if (token.startsWith('<')) {
          const tag = token.match(/^<([\w-]+)/)?.[1]; if (!tag) continue;
          const el = doc.createElement(tag);
          for (const a of token.matchAll(/\s([\w-]+)(?:="([^"]*)")?/g)) el.setAttribute(a[1], a[2] ?? '');
          stack.at(-1).append(el);
          if (!/\/>$/.test(token) && !['input', 'br', 'hr'].includes(tag)) stack.push(el);
        } else stack.at(-1).append(new Text(token, doc));
      }
    }, configurable: true,
  },
});
Element.prototype.hasAttribute = function(k) { return this.getAttribute(k) !== null; };
const query = Element.prototype.querySelectorAll;
Element.prototype.querySelectorAll = function(sel) {
  // The existing test DOM walks element children only.
  const texts = [];
  const strip = n => { for (const c of n.children) if (c.nodeType === 1) strip(c);
    texts.push([n, n.children]); n.children = n.children.filter(c => c.nodeType === 1); };
  strip(this);
  try { return query.call(this, sel); } finally { for (const [n, children] of texts) n.children = children; }
};
Element.prototype.insertBefore = function(node, before) {
  if (node === before) return node;
  node.remove();
  const i = before == null ? this.children.length : this.children.indexOf(before);
  this.children.splice(i, 0, node); node.parentNode = this; return node;
};
const remove = Element.prototype.remove;
Element.prototype.remove = function() {
  if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
  remove.call(this);
};
function dom() {
  const doc = new Element('document', null); doc.ownerDocument = doc;
  doc.createElement = tag => new Element(tag, doc);
  doc.documentElement = doc.createElement('html'); doc.append(doc.documentElement);
  doc.body = doc.createElement('body'); doc.documentElement.append(doc.body);
  doc.defaultView = { innerWidth: 1000, innerHeight: 800, addEventListener: (...args) => doc.addEventListener(...args),
    removeEventListener: (...args) => doc.removeEventListener(...args), getComputedStyle: () => ({ fontSize: '16px' }) };
  const el = doc.createElement('div'); doc.body.append(el);
  return { doc, el };
}
export { dom, fire };
