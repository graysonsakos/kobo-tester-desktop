// Minimal, dependency-free XML parser/serializer.
// Produces a simple tree that the XPath evaluator and form engine work on.
// Works in the browser and in Node (used by the tests).

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return String.fromCodePoint(code);
    }
    return e in ENTITIES ? ENTITIES[e] : m;
  });
}

export function escapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeAttr(s) {
  return escapeText(s).replace(/"/g, '&quot;');
}

export class Element {
  constructor(name, attrs = {}, parent = null) {
    this.type = 'element';
    this.name = name;           // qualified name as written, e.g. "h:html"
    this.attrs = attrs;         // { qualifiedName: value }
    this.children = [];         // Element | Text
    this.parent = parent;
  }
  // Cached: element names never change and this is hot in XPath evaluation.
  get localName() {
    if (this._local === undefined || this._localOf !== this.name) {
      const i = this.name.indexOf(':');
      this._local = i === -1 ? this.name : this.name.slice(i + 1);
      this._localOf = this.name;
    }
    return this._local;
  }
  get elements() {
    return this.children.filter((c) => c.type === 'element');
  }
  // Find attribute by local name (ignores prefix), e.g. attr('constraintMsg') matches jr:constraintMsg.
  attr(local) {
    if (local in this.attrs) return this.attrs[local];
    for (const k of Object.keys(this.attrs)) {
      const i = k.indexOf(':');
      if (i !== -1 && k.slice(i + 1) === local) return this.attrs[k];
    }
    return undefined;
  }
  child(local) {
    return this.elements.find((e) => e.localName === local) || null;
  }
  childrenNamed(local) {
    return this.elements.filter((e) => e.localName === local);
  }
  get textContent() {
    let s = '';
    for (const c of this.children) s += c.type === 'text' ? c.value : c.textContent;
    return s;
  }
  set textContent(v) {
    this.children = v === '' || v == null ? [] : [new Text(String(v), this)];
  }
  // Leaf nodes in a form instance hold the answer as their only text child.
  get value() {
    return this.textContent;
  }
  set value(v) {
    this.textContent = v;
  }
  appendChild(node) {
    node.parent = this;
    this.children.push(node);
    return node;
  }
  insertAfter(node, ref) {
    node.parent = this;
    const i = this.children.indexOf(ref);
    this.children.splice(i + 1, 0, node);
    return node;
  }
  removeChild(node) {
    const i = this.children.indexOf(node);
    if (i !== -1) this.children.splice(i, 1);
    node.parent = null;
  }
  clone(parent = null) {
    const e = new Element(this.name, { ...this.attrs }, parent);
    for (const c of this.children) e.children.push(c.clone(e));
    return e;
  }
  // Document-ordered list of descendant elements (not including self).
  descendants() {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (c.type === 'element') {
          out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
}

export class Text {
  constructor(value, parent = null) {
    this.type = 'text';
    this.value = value;
    this.parent = parent;
  }
  get textContent() {
    return this.value;
  }
  clone(parent = null) {
    return new Text(this.value, parent);
  }
}

export function parseXML(src) {
  const root = new Element('#document');
  let cur = root;
  let i = 0;
  const n = src.length;

  const fail = (msg) => {
    throw new Error(`XML parse error at ${i}: ${msg}`);
  };

  while (i < n) {
    if (src[i] === '<') {
      if (src.startsWith('<!--', i)) {
        const end = src.indexOf('-->', i + 4);
        if (end === -1) fail('unterminated comment');
        i = end + 3;
      } else if (src.startsWith('<![CDATA[', i)) {
        const end = src.indexOf(']]>', i + 9);
        if (end === -1) fail('unterminated CDATA');
        cur.appendChild(new Text(src.slice(i + 9, end)));
        i = end + 3;
      } else if (src.startsWith('<?', i)) {
        const end = src.indexOf('?>', i + 2);
        if (end === -1) fail('unterminated processing instruction');
        i = end + 2;
      } else if (src.startsWith('<!', i)) {
        // DOCTYPE or similar; skip (no internal subset support)
        const end = src.indexOf('>', i + 2);
        if (end === -1) fail('unterminated declaration');
        i = end + 1;
      } else if (src[i + 1] === '/') {
        const end = src.indexOf('>', i);
        if (end === -1) fail('unterminated end tag');
        const name = src.slice(i + 2, end).trim();
        if (name !== cur.name) fail(`expected </${cur.name}> but found </${name}>`);
        cur = cur.parent;
        i = end + 1;
      } else {
        // start tag
        i++;
        const nameMatch = /^[^\s/>]+/.exec(src.slice(i, i + 256));
        if (!nameMatch) fail('bad tag name');
        const name = nameMatch[0];
        i += name.length;
        const attrs = {};
        for (;;) {
          while (i < n && /\s/.test(src[i])) i++;
          if (src[i] === '/' && src[i + 1] === '>') {
            cur.appendChild(new Element(name, attrs));
            i += 2;
            break;
          }
          if (src[i] === '>') {
            const el = new Element(name, attrs);
            cur.appendChild(el);
            cur = el;
            i++;
            break;
          }
          const eq = src.indexOf('=', i);
          if (eq === -1) fail('bad attribute');
          const aname = src.slice(i, eq).trim();
          i = eq + 1;
          while (/\s/.test(src[i])) i++;
          const q = src[i];
          if (q !== '"' && q !== "'") fail('attribute value must be quoted');
          const close = src.indexOf(q, i + 1);
          if (close === -1) fail('unterminated attribute value');
          attrs[aname] = decodeEntities(src.slice(i + 1, close));
          i = close + 1;
        }
      }
    } else {
      const next = src.indexOf('<', i);
      const end = next === -1 ? n : next;
      const text = src.slice(i, end);
      if (cur !== root) cur.appendChild(new Text(decodeEntities(text)));
      i = end;
    }
  }
  if (cur !== root) throw new Error(`XML parse error: unclosed <${cur.name}>`);
  const docEl = root.elements[0];
  if (!docEl) throw new Error('XML parse error: no root element');
  docEl.parent = null;
  return docEl;
}

// Remove whitespace-only text nodes (used for instance trees, where they are noise).
export function stripWhitespace(el) {
  const hasElements = el.children.some((c) => c.type === 'element');
  if (hasElements) {
    el.children = el.children.filter((c) => c.type === 'element' || c.value.trim() !== '');
  }
  for (const c of el.children) if (c.type === 'element') stripWhitespace(c);
  return el;
}

export function serialize(node, { indent = '  ', level = 0, pretty = true } = {}) {
  if (node.type === 'text') return escapeText(node.value);
  const pad = pretty ? indent.repeat(level) : '';
  const nl = pretty ? '\n' : '';
  const attrs = Object.entries(node.attrs)
    .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
    .join('');
  if (node.children.length === 0) return `${pad}<${node.name}${attrs}/>`;
  const onlyText = node.children.every((c) => c.type === 'text');
  if (onlyText) {
    return `${pad}<${node.name}${attrs}>${node.children.map((c) => escapeText(c.value)).join('')}</${node.name}>`;
  }
  const inner = node.children
    .filter((c) => c.type === 'element' || c.value.trim() !== '')
    .map((c) => (c.type === 'element' ? serialize(c, { indent, level: level + 1, pretty }) : pad + indent + escapeText(c.value.trim())))
    .join(nl);
  return `${pad}<${node.name}${attrs}>${nl}${inner}${nl}${pad}</${node.name}>`;
}
