// A small XPath 1.0 evaluator with the ODK/OpenRosa function library.
// Operates on the tree produced by xml.js.
//
// Usage:
//   const ast = parseXPath('selected(/data/q, "a") and /data/age > 18');
//   const value = evaluate(ast, { node, instances, ... });
//
// Values are: number | string | boolean | Date | Node[] (a node-set).

import { Element } from './xml.js';

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

const OPERATOR_NAMES = new Set(['and', 'or', 'div', 'mod']);
const NODE_TYPES = new Set(['node', 'text', 'comment', 'processing-instruction']);

function tokenize(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;
  const prevAllowsOperator = () => {
    const p = tokens[tokens.length - 1];
    if (!p) return false;
    if (p.t === 'op') return [')', ']', '.', '..'].includes(p.v);
    if (p.t === 'opname') return false;
    return true; // num, str, name
  };
  while (i < n) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const end = src.indexOf(c, i + 1);
      if (end === -1) throw new Error(`Unterminated string in: ${src}`);
      tokens.push({ t: 'str', v: src.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      const m = /^[0-9]*\.?[0-9]*/.exec(src.slice(i));
      tokens.push({ t: 'num', v: parseFloat(m[0]) });
      i += m[0].length;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['//', '!=', '<=', '>=', '..', '::'].includes(two)) {
      tokens.push({ t: 'op', v: two });
      i += 2;
      continue;
    }
    if ('/()[].@,|+-=<>$'.includes(c)) {
      tokens.push({ t: 'op', v: c });
      i++;
      continue;
    }
    if (c === '*') {
      tokens.push(prevAllowsOperator() ? { t: 'opname', v: '*' } : { t: 'name', v: '*' });
      i++;
      continue;
    }
    // NCName / QName (allow prefix:local and prefix:*)
    const m = /^[A-Za-z_À-￿][\w.\-·À-￿]*(?::(?:[A-Za-z_À-￿][\w.\-·À-￿]*|\*))?/.exec(
      src.slice(i)
    );
    if (m) {
      let name = m[0];
      // Don't swallow an axis separator "::" as part of a QName.
      if (src.slice(i + name.length - 1, i + name.length + 1) === '::' && name.endsWith(':')) name = name.slice(0, -1);
      if (OPERATOR_NAMES.has(name) && prevAllowsOperator()) tokens.push({ t: 'opname', v: name });
      else tokens.push({ t: 'name', v: name });
      i += name.length;
      continue;
    }
    throw new Error(`Unexpected character "${c}" in XPath: ${src}`);
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

export function parseXPath(src) {
  const tokens = tokenize(src);
  let p = 0;
  const peek = (o = 0) => tokens[p + o];
  const isOp = (v, o = 0) => {
    const t = peek(o);
    return t && (t.t === 'op' || t.t === 'opname') && t.v === v;
  };
  const expect = (v) => {
    if (!isOp(v)) throw new Error(`Expected "${v}" in XPath: ${src}`);
    p++;
  };

  const binary = (next, ops) => () => {
    let l = next();
    while (peek() && ops.some((o) => isOp(o))) {
      const op = tokens[p++].v;
      l = { t: 'bin', op, l, r: next() };
    }
    return l;
  };

  const parseExpr = () => parseOr();
  const parseUnary = () => {
    if (isOp('-')) {
      p++;
      return { t: 'neg', e: parseUnary() };
    }
    return parseUnion();
  };
  const parseMult = binary(parseUnary, ['*', 'div', 'mod']);
  const parseAdd = binary(parseMult, ['+', '-']);
  const parseRel = binary(parseAdd, ['<', '>', '<=', '>=']);
  const parseEq = binary(parseRel, ['=', '!=']);
  const parseAnd = binary(parseEq, ['and']);
  const parseOr = binary(parseAnd, ['or']);

  function parseUnion() {
    let l = parsePathExpr();
    while (isOp('|')) {
      p++;
      l = { t: 'union', l, r: parsePathExpr() };
    }
    return l;
  }

  function parsePredicates() {
    const preds = [];
    while (isOp('[')) {
      p++;
      preds.push(parseExpr());
      expect(']');
    }
    return preds;
  }

  function startsStep() {
    const t = peek();
    if (!t) return false;
    if (t.t === 'name') return true;
    return t.t === 'op' && ['.', '..', '@'].includes(t.v);
  }

  function parseStep() {
    if (isOp('.')) {
      p++;
      return { axis: 'self', test: { kind: 'node' }, preds: [] };
    }
    if (isOp('..')) {
      p++;
      return { axis: 'parent', test: { kind: 'node' }, preds: [] };
    }
    let axis = 'child';
    if (isOp('@')) {
      p++;
      axis = 'attribute';
    } else if (peek()?.t === 'name' && isOp('::', 1)) {
      axis = tokens[p].v;
      p += 2;
    }
    const t = peek();
    if (!t || t.t !== 'name') throw new Error(`Expected node test in XPath: ${src}`);
    p++;
    let test;
    if (NODE_TYPES.has(t.v) && isOp('(')) {
      p++;
      expect(')');
      test = { kind: t.v };
    } else {
      test = { kind: 'name', name: t.v };
    }
    return { axis, test, preds: parsePredicates() };
  }

  function parseRelativeSteps(steps) {
    steps.push(parseStep());
    while (isOp('/') || isOp('//')) {
      if (tokens[p++].v === '//') steps.push({ axis: 'descendant-or-self', test: { kind: 'node' }, preds: [] });
      steps.push(parseStep());
    }
    return steps;
  }

  function parsePathExpr() {
    if (isOp('/')) {
      p++;
      const steps = startsStep() ? parseRelativeSteps([]) : [];
      return { t: 'path', abs: true, steps };
    }
    if (isOp('//')) {
      p++;
      return { t: 'path', abs: true, steps: parseRelativeSteps([{ axis: 'descendant-or-self', test: { kind: 'node' }, preds: [] }]) };
    }
    const t = peek();
    if (!t) throw new Error(`Unexpected end of XPath: ${src}`);
    // Filter expression (primary)
    let primary = null;
    if (t.t === 'num') {
      p++;
      primary = { t: 'num', v: t.v };
    } else if (t.t === 'str') {
      p++;
      primary = { t: 'str', v: t.v };
    } else if (isOp('(')) {
      p++;
      primary = parseExpr();
      expect(')');
    } else if (isOp('$')) {
      p++;
      const name = tokens[p++].v;
      primary = { t: 'var', name };
    } else if (t.t === 'name' && isOp('(', 1) && !NODE_TYPES.has(t.v)) {
      p += 2;
      const args = [];
      if (!isOp(')')) {
        args.push(parseExpr());
        while (isOp(',')) {
          p++;
          args.push(parseExpr());
        }
      }
      expect(')');
      primary = { t: 'fn', name: t.v, args };
    }
    if (primary) {
      const preds = parsePredicates();
      if (isOp('/') || isOp('//')) {
        const steps = [];
        if (tokens[p++].v === '//') steps.push({ axis: 'descendant-or-self', test: { kind: 'node' }, preds: [] });
        parseRelativeSteps(steps);
        return { t: 'path', abs: false, filter: primary, filterPreds: preds, steps };
      }
      return preds.length ? { t: 'path', abs: false, filter: primary, filterPreds: preds, steps: [] } : primary;
    }
    return { t: 'path', abs: false, steps: parseRelativeSteps([]) };
  }

  const ast = parseExpr();
  if (p < tokens.length) throw new Error(`Unexpected "${tokens[p].v}" in XPath: ${src}`);
  return ast;
}

// ---------------------------------------------------------------------------
// Value helpers
// ---------------------------------------------------------------------------

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const MS_PER_DAY = 86400000;

function stringValue(node) {
  if (node.type === 'attr') return node.value;
  return node.textContent;
}

export function parseDate(s) {
  const m = DATE_RE.exec(String(s).trim());
  if (!m) return null;
  if (!m[4]) return new Date(+m[1], +m[2] - 1, +m[3]); // local midnight
  const d = new Date(String(s).trim().replace(' ', 'T'));
  return isNaN(d) ? null : d;
}

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

export function formatDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatDateTime(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return (
    `${formatDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`
  );
}

// Days since 1970-01-01 (local), with a fractional part for the time of day.
function dateToDays(d) {
  const utcMidnight = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const msIntoDay = d.getHours() * 3600000 + d.getMinutes() * 60000 + d.getSeconds() * 1000 + d.getMilliseconds();
  return utcMidnight / MS_PER_DAY + msIntoDay / MS_PER_DAY;
}

function daysToDate(days) {
  const whole = Math.floor(days);
  const base = new Date(whole * MS_PER_DAY);
  const d = new Date(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate());
  return new Date(d.getTime() + Math.round((days - whole) * MS_PER_DAY));
}

const isNodeSet = (v) => Array.isArray(v);

export function toStr(v) {
  if (isNodeSet(v)) return v.length ? stringValue(v[0]) : '';
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return 'NaN';
    if (!Number.isFinite(v)) return v > 0 ? 'Infinity' : '-Infinity';
    if (Number.isInteger(v)) return String(v);
    return String(parseFloat(v.toPrecision(15)));
  }
  if (v instanceof Date) {
    const midnight = v.getHours() === 0 && v.getMinutes() === 0 && v.getSeconds() === 0 && v.getMilliseconds() === 0;
    return midnight && v._dateOnly !== false ? formatDate(v) : formatDateTime(v);
  }
  return String(v ?? '');
}

export function toNum(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return dateToDays(v);
  const s = toStr(v).trim();
  if (s === '') return NaN;
  if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return Number(s);
  const d = parseDate(s);
  if (d) return dateToDays(d);
  return NaN;
}

export function toBool(v) {
  if (isNodeSet(v)) return v.length > 0;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  if (v instanceof Date) return true;
  return String(v).length > 0;
}

function toDate(v) {
  if (v instanceof Date) return v;
  if (typeof v === 'number') return daysToDate(v);
  const s = toStr(v);
  if (s.trim() === '') return null;
  if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s.trim())) return daysToDate(Number(s));
  return parseDate(s);
}

function compareAtomic(op, a, b) {
  if (op === '=' || op === '!=') {
    let eq;
    if (typeof a === 'boolean' || typeof b === 'boolean') eq = toBool(a) === toBool(b);
    else if (typeof a === 'number' || typeof b === 'number' || a instanceof Date || b instanceof Date) {
      eq = toNum(a) === toNum(b);
    } else eq = toStr(a) === toStr(b);
    return op === '=' ? eq : !eq;
  }
  const x = toNum(a);
  const y = toNum(b);
  switch (op) {
    case '<':
      return x < y;
    case '>':
      return x > y;
    case '<=':
      return x <= y;
    case '>=':
      return x >= y;
  }
  return false;
}

function compare(op, a, b) {
  if (isNodeSet(a) && isNodeSet(b)) {
    return a.some((x) => b.some((y) => compareAtomic(op, stringValue(x), stringValue(y))));
  }
  if (isNodeSet(a)) {
    if (typeof b === 'boolean') return compareAtomic(op, toBool(a), b);
    return a.some((x) => compareAtomic(op, stringValue(x), b));
  }
  if (isNodeSet(b)) {
    if (typeof a === 'boolean') return compareAtomic(op, a, toBool(b));
    return b.some((y) => compareAtomic(op, a, stringValue(y)));
  }
  return compareAtomic(op, a, b);
}

// ---------------------------------------------------------------------------
// Axes
// ---------------------------------------------------------------------------

function topOf(node) {
  let n = node;
  while (n.parent) n = n.parent;
  return n;
}

function localOf(name) {
  const i = name.indexOf(':');
  return i === -1 ? name : name.slice(i + 1);
}

function attrNodes(el) {
  if (el.type !== 'element') return [];
  return Object.entries(el.attrs).map(([name, value]) => ({ type: 'attr', name, value, parent: el }));
}

function axisNodes(axis, node) {
  switch (axis) {
    case 'child':
      return node.type === 'element' ? node.children : [];
    case 'self':
      return [node];
    case 'parent':
      return node.parent ? [node.parent] : [];
    case 'attribute':
      return attrNodes(node);
    case 'descendant':
      return node.type === 'element' ? allDescendants(node) : [];
    case 'descendant-or-self':
      return [node, ...(node.type === 'element' ? allDescendants(node) : [])];
    case 'ancestor': {
      const out = [];
      for (let n = node.parent; n; n = n.parent) out.push(n);
      return out;
    }
    case 'ancestor-or-self': {
      const out = [];
      for (let n = node; n; n = n.parent) out.push(n);
      return out;
    }
    case 'following-sibling': {
      if (!node.parent || node.type === 'attr') return [];
      const sibs = node.parent.children;
      return sibs.slice(sibs.indexOf(node) + 1);
    }
    case 'preceding-sibling': {
      if (!node.parent || node.type === 'attr') return [];
      const sibs = node.parent.children;
      return sibs.slice(0, sibs.indexOf(node)).reverse();
    }
    default:
      throw new Error(`Unsupported XPath axis: ${axis}`);
  }
}

function allDescendants(el) {
  const out = [];
  const walk = (n) => {
    for (const c of n.children) {
      out.push(c);
      if (c.type === 'element') walk(c);
    }
  };
  walk(el);
  return out;
}

function matchesTest(node, test, axis) {
  switch (test.kind) {
    case 'node':
      return true;
    case 'text':
      return node.type === 'text';
    case 'comment':
    case 'processing-instruction':
      return false;
    case 'name': {
      const wantType = axis === 'attribute' ? 'attr' : 'element';
      if (node.type !== wantType) return false;
      if (test.local === undefined) test.local = test.name === '*' || test.name.endsWith(':*') ? '*' : localOf(test.name);
      if (test.local === '*') return true;
      return (node.type === 'element' ? node.localName : localOf(node.name)) === test.local;
    }
  }
  return false;
}

function dedupe(nodes) {
  const seen = new Set();
  const out = [];
  const seenAttrs = new Map(); // parent element -> Set of attribute names
  for (const n of nodes) {
    // Attribute nodes are created fresh on each axis walk, so key them on (parent, name).
    if (n.type === 'attr') {
      let names = seenAttrs.get(n.parent);
      if (!names) seenAttrs.set(n.parent, (names = new Set()));
      if (names.has(n.name)) continue;
      names.add(n.name);
    } else {
      if (seen.has(n)) continue;
      seen.add(n);
    }
    out.push(n);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

// ctx: {
//   node        context node
//   position, size
//   current     node that current() returns (defaults to node)
//   instances   { id: documentWrapperElement } for instance('id')
//   choiceName(value, path) -> label        (jr:choice-name)
//   itext(id) -> string                    (jr:itext)
//   pulldata(...args) -> string
//   now()       -> Date (overridable for tests)
// }

export function evaluate(ast, ctx) {
  ctx = { position: 1, size: 1, ...ctx };
  if (!ctx.current) ctx.current = ctx.node;
  // Absolute paths ("/data/q") always refer to the primary instance, even inside a predicate
  // on a secondary instance, e.g. instance('list')/root/item[filter = /data/q].
  if (!ctx.root) ctx.root = topOf(ctx.current);
  return ev(ast, ctx);
}

function ev(ast, ctx) {
  switch (ast.t) {
    case 'num':
      return ast.v;
    case 'str':
      return ast.v;
    case 'var':
      return ctx.vars?.[ast.name] ?? '';
    case 'neg':
      return -toNum(ev(ast.e, ctx));
    case 'union': {
      const a = ev(ast.l, ctx);
      const b = ev(ast.r, ctx);
      if (!isNodeSet(a) || !isNodeSet(b)) throw new Error('Union of non-node-sets');
      return dedupe([...a, ...b]);
    }
    case 'bin':
      return evBinary(ast, ctx);
    case 'fn':
      return callFunction(ast, ctx);
    case 'path':
      return evPath(ast, ctx);
  }
  throw new Error(`Unknown AST node ${ast.t}`);
}

function evBinary(ast, ctx) {
  const { op } = ast;
  if (op === 'or') return toBool(ev(ast.l, ctx)) || toBool(ev(ast.r, ctx));
  if (op === 'and') return toBool(ev(ast.l, ctx)) && toBool(ev(ast.r, ctx));
  const a = ev(ast.l, ctx);
  const b = ev(ast.r, ctx);
  switch (op) {
    case '=':
    case '!=':
    case '<':
    case '>':
    case '<=':
    case '>=':
      return compare(op, a, b);
    case '+':
      return toNum(a) + toNum(b);
    case '-':
      return toNum(a) - toNum(b);
    case '*':
      return toNum(a) * toNum(b);
    case 'div':
      return toNum(a) / toNum(b);
    case 'mod':
      return toNum(a) % toNum(b);
  }
  throw new Error(`Unknown operator ${op}`);
}

function applyPredicates(nodes, preds, ctx, reverse = false) {
  for (const pred of preds) {
    const size = nodes.length;
    nodes = nodes.filter((node, i) => {
      const position = reverse ? size - i : i + 1;
      const r = ev(pred, { ...ctx, node, position, size });
      return typeof r === 'number' ? r === position : toBool(r);
    });
  }
  return nodes;
}

const REVERSE_AXES = new Set(['ancestor', 'ancestor-or-self', 'preceding-sibling']);

function evPath(ast, ctx) {
  let nodes;
  if (ast.filter) {
    const v = ev(ast.filter, ctx);
    if (!isNodeSet(v)) {
      if (ast.steps.length || ast.filterPreds?.length) throw new Error('Path step applied to non-node-set');
      return v;
    }
    nodes = applyPredicates(v, ast.filterPreds || [], ctx);
  } else if (ast.abs) {
    nodes = [ctx.root];
  } else {
    nodes = [ctx.node];
  }

  // For absolute paths, XForms "contextualizes" repeat references: when an
  // absolute path walks through an ancestor of the context node, only that
  // ancestor (not all its repeat siblings) is used.
  // Contextualize against the expression's original context (current()), not a predicate's item.
  const ancestry = ast.abs && !ast.filter ? new Set(axisNodes('ancestor-or-self', ctx.current)) : null;

  ast.steps.forEach((step, stepIndex) => {
    const next = [];
    for (const n of nodes) {
      let found = axisNodes(step.axis, n).filter((c) => matchesTest(c, step.test, step.axis));
      if (step.preds.length) found = applyPredicates(found, step.preds, ctx, REVERSE_AXES.has(step.axis));
      next.push(...found);
    }
    nodes = dedupe(next);
    // Only intermediate steps are narrowed, so count(/data/rep) inside a repeat still counts all instances.
    const isLast = stepIndex === ast.steps.length - 1;
    if (ancestry && !isLast && nodes.length > 1 && step.preds.length === 0) {
      const mine = nodes.find((n) => ancestry.has(n));
      if (mine) nodes = [mine];
    }
  });
  return nodes;
}

// Convert a simple absolute path AST back into a list of element names.
function simplePathNames(ast) {
  if (ast.t !== 'path' || !ast.abs || ast.filter) return null;
  const names = [];
  for (const s of ast.steps) {
    if (s.axis !== 'child' || s.test.kind !== 'name' || s.preds.length) return null;
    names.push(localOf(s.test.name));
  }
  return names;
}

function selectChildPath(base, names) {
  let nodes = [base];
  for (const name of names) {
    nodes = nodes.flatMap((n) => n.elements?.filter((c) => c.localName === name) || []);
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// Function library
// ---------------------------------------------------------------------------

function flattenNums(args) {
  const out = [];
  for (const a of args) {
    if (isNodeSet(a)) for (const n of a) out.push(toNum(stringValue(n)));
    else out.push(toNum(a));
  }
  return out;
}

function splitSelected(v) {
  return toStr(v)
    .split(/\s+/)
    .filter((x) => x !== '');
}

function uuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function formatDatePattern(d, fmt) {
  if (!d) return '';
  return fmt.replace(/%(.)/g, (m, c) => {
    switch (c) {
      case 'Y':
        return String(d.getFullYear());
      case 'y':
        return pad(d.getFullYear() % 100);
      case 'm':
        return pad(d.getMonth() + 1);
      case 'n':
        return String(d.getMonth() + 1);
      case 'b':
        return MONTHS[d.getMonth()];
      case 'd':
        return pad(d.getDate());
      case 'e':
        return String(d.getDate());
      case 'H':
        return pad(d.getHours());
      case 'h':
        return String(d.getHours());
      case 'M':
        return pad(d.getMinutes());
      case 'S':
        return pad(d.getSeconds());
      case '3':
        return pad(d.getMilliseconds(), 3);
      case 'a':
        return DAYS[d.getDay()];
      case '%':
        return '%';
    }
    return m;
  });
}

function haversine(a, b) {
  const R = 6378100;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLon = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function parsePoints(args) {
  const parts = [];
  for (const a of args) {
    if (isNodeSet(a) && a.length > 1) parts.push(...a.map(stringValue));
    else parts.push(...toStr(a).split(';'));
  }
  return parts
    .map((s) => s.trim().split(/\s+/).map(Number))
    .filter((p) => p.length >= 2 && !p.slice(0, 2).some(Number.isNaN));
}

function callFunction(ast, ctx) {
  const name = localOf(ast.name);
  const argAsts = ast.args;
  const A = () => argAsts.map((a) => ev(a, ctx));
  const arg = (i) => ev(argAsts[i], ctx);

  switch (name) {
    // --- lazy / special -----------------------------------------------------
    case 'if':
      return toBool(arg(0)) ? arg(1) : arg(2);
    case 'coalesce': {
      const a = toStr(arg(0));
      return a !== '' ? a : toStr(arg(1));
    }
    case 'once': {
      const cur = ctx.current && ctx.current.type === 'element' ? ctx.current.value : '';
      return cur !== '' ? cur : toStr(arg(0));
    }
    case 'current':
      return [ctx.current];
    case 'instance': {
      const id = toStr(arg(0));
      const inst = ctx.instances?.[id];
      if (!inst) throw new Error(`instance('${id}') not found (external CSV/XML instances are not supported)`);
      return [inst];
    }
    case 'indexed-repeat': {
      const targetNames = simplePathNames(argAsts[0]);
      if (!targetNames) throw new Error('indexed-repeat: first argument must be an absolute path');
      let base = ctx.root;
      let consumed = 0;
      for (let i = 1; i + 1 < argAsts.length; i += 2) {
        const rNames = simplePathNames(argAsts[i]);
        if (!rNames) throw new Error('indexed-repeat: repeat arguments must be absolute paths');
        const idx = Math.round(toNum(arg(i + 1)));
        const candidates = selectChildPath(base, rNames.slice(consumed));
        base = candidates[idx - 1];
        if (!base) return [];
        consumed = rNames.length;
      }
      return selectChildPath(base, targetNames.slice(consumed));
    }

    // --- node-set ------------------------------------------------------------
    case 'last':
      return ctx.size;
    case 'position': {
      if (argAsts.length === 0) return ctx.position;
      const ns = arg(0);
      const node = isNodeSet(ns) ? ns[0] : null;
      if (!node || !node.parent) return NaN;
      const sibs = node.parent.elements.filter((e) => e.name === node.name);
      return sibs.indexOf(node) + 1;
    }
    case 'count': {
      const ns = arg(0);
      return isNodeSet(ns) ? ns.length : 0;
    }
    case 'count-non-empty': {
      const ns = arg(0);
      return isNodeSet(ns) ? ns.filter((n) => stringValue(n) !== '').length : 0;
    }
    case 'name':
    case 'local-name': {
      const ns = argAsts.length ? arg(0) : [ctx.node];
      if (!isNodeSet(ns) || !ns.length) return '';
      return name === 'name' ? ns[0].name : localOf(ns[0].name);
    }
    case 'sum': {
      const ns = arg(0);
      return isNodeSet(ns) ? ns.reduce((s, n) => s + toNum(stringValue(n)), 0) : toNum(ns);
    }

    // --- string --------------------------------------------------------------
    case 'string':
      return toStr(argAsts.length ? arg(0) : [ctx.node]);
    case 'concat':
      return A()
        .map((v) => (isNodeSet(v) ? v.map(stringValue).join('') : toStr(v)))
        .join('');
    case 'join': {
      const [sep, ...rest] = A();
      const parts = [];
      for (const v of rest) {
        if (isNodeSet(v)) parts.push(...v.map(stringValue));
        else parts.push(toStr(v));
      }
      return parts.join(toStr(sep));
    }
    case 'starts-with':
      return toStr(arg(0)).startsWith(toStr(arg(1)));
    case 'ends-with':
      return toStr(arg(0)).endsWith(toStr(arg(1)));
    case 'contains':
      return toStr(arg(0)).includes(toStr(arg(1)));
    case 'substring-before': {
      const s = toStr(arg(0));
      const i = s.indexOf(toStr(arg(1)));
      return i === -1 ? '' : s.slice(0, i);
    }
    case 'substring-after': {
      const s = toStr(arg(0));
      const t = toStr(arg(1));
      const i = s.indexOf(t);
      return i === -1 ? '' : s.slice(i + t.length);
    }
    case 'substring': {
      // XPath 1.0: 1-based, rounding rules
      const s = [...toStr(arg(0))];
      const start = Math.round(toNum(arg(1)));
      const len = argAsts.length > 2 ? Math.round(toNum(arg(2))) : Infinity;
      return s.filter((_, i) => i + 1 >= start && i + 1 < start + len).join('');
    }
    case 'substr': {
      // ODK: 0-based start, optional end index
      const s = [...toStr(arg(0))];
      const start = toNum(arg(1));
      const end = argAsts.length > 2 ? toNum(arg(2)) : s.length;
      return s.slice(start, end).join('');
    }
    case 'string-length':
      return [...toStr(argAsts.length ? arg(0) : [ctx.node])].length;
    case 'normalize-space':
      return toStr(argAsts.length ? arg(0) : [ctx.node]).trim().replace(/\s+/g, ' ');
    case 'trim':
      return toStr(arg(0)).trim();
    case 'translate': {
      const s = toStr(arg(0));
      const from = [...toStr(arg(1))];
      const to = [...toStr(arg(2))];
      return [...s]
        .map((ch) => {
          const i = from.indexOf(ch);
          return i === -1 ? ch : to[i] ?? '';
        })
        .join('');
    }
    case 'lower-case':
      return toStr(arg(0)).toLowerCase();
    case 'upper-case':
      return toStr(arg(0)).toUpperCase();
    case 'regex':
      return new RegExp(toStr(arg(1))).test(toStr(arg(0)));
    case 'uuid':
      return uuid();
    case 'digest':
      return '';

    // --- boolean -------------------------------------------------------------
    case 'boolean':
      return toBool(arg(0));
    case 'not':
      return !toBool(arg(0));
    case 'true':
      return true;
    case 'false':
      return false;
    case 'lang':
      return false;
    case 'boolean-from-string': {
      const s = toStr(arg(0));
      return s === 'true' || s === '1';
    }
    case 'selected':
      return splitSelected(arg(0)).includes(toStr(arg(1)).trim());
    case 'count-selected':
      return splitSelected(arg(0)).length;
    case 'selected-at':
      return splitSelected(arg(0))[toNum(arg(1))] ?? '';
    case 'checklist': {
      const [min, max, ...rest] = A();
      const n = rest
        .flatMap((v) => (isNodeSet(v) ? v.map(stringValue) : [v]))
        .filter((v) => (typeof v === 'string' ? v === 'true' || v === '1' : toBool(v))).length;
      const lo = toNum(min);
      const hi = toNum(max);
      return (lo === -1 || n >= lo) && (hi === -1 || n <= hi);
    }

    // --- number --------------------------------------------------------------
    case 'number':
      return toNum(argAsts.length ? arg(0) : [ctx.node]);
    case 'int': {
      const x = toNum(arg(0));
      return x < 0 ? Math.ceil(x) : Math.floor(x);
    }
    case 'floor':
      return Math.floor(toNum(arg(0)));
    case 'ceiling':
      return Math.ceil(toNum(arg(0)));
    case 'round': {
      const x = toNum(arg(0));
      if (argAsts.length < 2) return Math.round(x);
      const f = 10 ** toNum(arg(1));
      return Math.round(x * f) / f;
    }
    case 'abs':
      return Math.abs(toNum(arg(0)));
    case 'pow':
      return toNum(arg(0)) ** toNum(arg(1));
    case 'sqrt':
      return Math.sqrt(toNum(arg(0)));
    case 'exp':
      return Math.exp(toNum(arg(0)));
    case 'exp10':
      return 10 ** toNum(arg(0));
    case 'log':
      return Math.log(toNum(arg(0)));
    case 'log10':
      return Math.log10(toNum(arg(0)));
    case 'sin':
    case 'cos':
    case 'tan':
    case 'asin':
    case 'acos':
    case 'atan':
      return Math[name](toNum(arg(0)));
    case 'atan2':
      return Math.atan2(toNum(arg(0)), toNum(arg(1)));
    case 'pi':
      return Math.PI;
    case 'min': {
      const xs = flattenNums(A());
      return xs.length && !xs.some(Number.isNaN) ? Math.min(...xs) : NaN;
    }
    case 'max': {
      const xs = flattenNums(A());
      return xs.length && !xs.some(Number.isNaN) ? Math.max(...xs) : NaN;
    }
    case 'random':
      return Math.random();
    case 'distance': {
      const pts = parsePoints(A());
      let d = 0;
      for (let i = 1; i < pts.length; i++) d += haversine(pts[i - 1], pts[i]);
      return d;
    }
    case 'area': {
      const pts = parsePoints(A());
      if (pts.length < 3) return 0;
      // spherical polygon area approximation
      const R = 6378100;
      const toRad = (x) => (x * Math.PI) / 180;
      let total = 0;
      for (let i = 0; i < pts.length; i++) {
        const [lat1, lon1] = pts[i];
        const [lat2, lon2] = pts[(i + 1) % pts.length];
        total += toRad(lon2 - lon1) * (2 + Math.sin(toRad(lat1)) + Math.sin(toRad(lat2)));
      }
      return Math.abs((total * R * R) / 2);
    }

    // --- date ----------------------------------------------------------------
    case 'today': {
      const n = ctx.now ? ctx.now() : new Date();
      return new Date(n.getFullYear(), n.getMonth(), n.getDate());
    }
    case 'now': {
      const d = new Date((ctx.now ? ctx.now() : new Date()).getTime());
      d._dateOnly = false;
      return d;
    }
    case 'date':
    case 'date-time': {
      const d = toDate(arg(0));
      return d ?? '';
    }
    case 'decimal-date':
    case 'decimal-date-time': {
      const d = toDate(arg(0));
      return d ? dateToDays(d) : NaN;
    }
    case 'decimal-time': {
      const s = toStr(arg(0));
      const m = /^(\d{2}):(\d{2})(?::(\d{2}))?/.exec(s);
      if (!m) return NaN;
      return (+m[1] * 3600 + +m[2] * 60 + +(m[3] || 0)) / 86400;
    }
    case 'format-date':
    case 'format-date-time':
      return formatDatePattern(toDate(arg(0)), toStr(arg(1)));

    // --- form helpers --------------------------------------------------------
    case 'choice-name':
      return ctx.choiceName ? ctx.choiceName(toStr(arg(0)), toStr(arg(1)).trim()) : toStr(arg(0));
    case 'itext':
      return ctx.itext ? ctx.itext(toStr(arg(0))) : toStr(arg(0));
    case 'pulldata':
      return ctx.pulldata ? ctx.pulldata(...A().map(toStr)) : '';
    case 'version':
    case 'property':
      return '';
  }
  throw new Error(`Unsupported function: ${ast.name}()`);
}

// Convenience: parse with a cache.
const cache = new Map();
export function compile(expr) {
  let ast = cache.get(expr);
  if (!ast) {
    ast = parseXPath(expr);
    cache.set(expr, ast);
  }
  return ast;
}

export function evalExpr(expr, ctx) {
  return evaluate(compile(expr), ctx);
}

export { Element };
