// Synthetic interviews: fill a form automatically, either with an AI agent that
// plays a respondent described by a short brief, or with random valid answers
// ("brute force"). Each interview walks the form like an enumerator would: only
// questions that are currently relevant are answered, in form order, and every
// answer goes through the form's own constraints. Anything odd that happens on
// the way (expression errors, impossible constraints, required questions with no
// choices, values the agent expected to be rejected...) is recorded as a finding.
//
// No DOM dependencies, so it runs in the browser and under Node (tests).

import { genericPath } from './form.js';
import { formatDate, formatDateTime } from './xpath.js';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// Seeded PRNG (mulberry32), so a brute-force run can be repeated exactly.
export function makeRng(seed) {
  if (typeof seed === 'string') {
    let h = 2166136261; // FNV-1a, so text seeds work too
    for (const ch of seed) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
    seed = h;
  }
  let a = seed >>> 0 || 1;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  next.pick = (arr) => arr[Math.floor(next() * arr.length)];
  next.shuffle = (arr) => {
    const a2 = [...arr];
    for (let i = a2.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [a2[i], a2[j]] = [a2[j], a2[i]];
    }
    return a2;
  };
  return next;
}

export const plain = (s) =>
  String(s ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/\*+/g, '')
    .replace(/(^|\n)\s*#+\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

// Absolute paths in expressions are long and noisy; show them as ${name}, like XLSForm.
export function shortExpr(expr) {
  if (!expr) return expr;
  return String(expr)
    .replace(/(?<![\w)\]'"])(?:\/[A-Za-z_][\w.-]*){2,}/g, (m) => '${' + m.split('/').pop() + '}')
    .replace(/\s+/g, ' ')
    .trim();
}

// First child element with this name (without building the list of children).
function childNamed(node, name) {
  for (const c of node.children) if (c.type === 'element' && c.localName === name) return c;
  return null;
}

function resolve(session, ref, contextNode) {
  const ctxPath = genericPath(contextNode);
  if (ref === ctxPath) return contextNode;
  if (ref.startsWith(ctxPath + '/')) {
    let n = contextNode;
    for (const name of ref.slice(ctxPath.length + 1).split('/')) n = n && childNamed(n, name);
    if (n) return n;
  }
  return session.nodesAt(ref)[0] || null;
}

// Readable id for a node: its path below the root, with 1-based indexes on repeat
// instances, e.g. "hh/age" or "members[2]/m_age".
export function nodeId(session, node) {
  const parts = [];
  for (let n = node; n && n !== session.root && n.parent; n = n.parent) {
    const path = genericPath(n);
    if (session.form.repeatPaths.has(path)) {
      const i = session.repeatInstances(path, n.parent).indexOf(n);
      parts.unshift(`${n.localName}[${i + 1}]`);
    } else parts.unshift(n.localName);
  }
  return parts.join('/');
}

// Question type as XLSForm names it.
export function questionType(session, ctl, node) {
  const t = session.typeOf(node);
  switch (ctl.kind) {
    case 'select1':
      return 'select_one';
    case 'select':
      return 'select_multiple';
    case 'rank':
      return 'rank';
    case 'range':
      return 'range';
    case 'trigger':
      return 'acknowledge';
    case 'upload':
      return 'file';
  }
  if (t === 'int') return 'integer';
  if (t === 'dateTime') return 'datetime';
  if (['decimal', 'date', 'time', 'geopoint', 'geotrace', 'geoshape', 'barcode'].includes(t)) return t;
  return 'text';
}

function isAttached(session, node) {
  for (let n = node; n; n = n.parent) if (n === session.root) return true;
  return false;
}

function repeatIsRelevant(session, c, parent, memo) {
  const first = session.repeatInstances(c.ref, parent)[0];
  if (first) return session.isRelevant(first, memo);
  const bind = session.form.bind(c.ref);
  return session.isRelevant(parent, memo) && (!bind?.relevant || session.relevantExpr(bind.relevant, parent));
}

// ---------------------------------------------------------------------------
// What still needs an answer
// ---------------------------------------------------------------------------

// Items still to fill, in form order:
//   { kind: 'question', id, ctl, node }   a relevant, editable, empty question
//   { kind: 'repeat', id, ctl, parent }  a repeat (without repeat_count) whose size isn't decided yet
// `state.decided` holds repeat ids already sized; `state.skip` holds ids to leave alone.
export function pendingItems(session, state = {}) {
  const decided = state.decided || new Set();
  const skip = state.skip || new Set();
  const out = [];
  const memo = session.relevanceMemo?.() || new Map(); // relevance of nodes (the session's cache)
  const walk = (controls, ctx) => {
    for (const c of controls) {
      if (c.kind === 'group') {
        const node = c.ref ? resolve(session, c.ref, ctx) : null;
        if (node && !session.isRelevant(node, memo)) continue;
        walk(c.children, ctx);
      } else if (c.kind === 'repeat') {
        const parent = session.repeatParent(c.ref, ctx);
        if (!parent || !repeatIsRelevant(session, c, parent, memo)) continue;
        const prefix = parent === session.root ? '' : nodeId(session, parent) + '/';
        const id = prefix + c.ref.slice(c.ref.lastIndexOf('/') + 1);
        if (!c.count && !c.noAddRemove && !decided.has(id)) {
          if (!skip.has(id)) out.push({ kind: 'repeat', id, ctl: c, parent });
          continue; // size it first, then fill its entries
        }
        for (const inst of session.repeatInstances(c.ref, parent)) if (session.isRelevant(inst, memo)) walk(c.children, inst);
      } else {
        const node = resolve(session, c.ref, ctx);
        if (!node || node.elements.length || node.value !== '') continue;
        if (!session.isRelevant(node, memo) || session.isReadonly(node)) continue;
        const id = nodeId(session, node);
        if (!skip.has(id)) out.push({ kind: 'question', id, ctl: c, node });
      }
    }
  };
  walk(session.form.controls, session.root);
  return out;
}

// ---------------------------------------------------------------------------
// Describing questions (for the agent)
// ---------------------------------------------------------------------------

const FORMAT_HINTS = {
  integer: 'whole number',
  decimal: 'number',
  date: 'YYYY-MM-DD',
  time: 'HH:MM (24h)',
  datetime: 'YYYY-MM-DDTHH:MM',
  geopoint: 'latitude longitude [altitude accuracy], e.g. "11.8469 13.1571 320 5"',
  geotrace: 'points "lat lon 0 0" separated by ";"',
  geoshape: 'closed list of points "lat lon 0 0" separated by ";" (first = last)',
  select_multiple: 'choice values separated by spaces',
  rank: 'every choice value, most important first, separated by spaces',
  acknowledge: '"OK"',
  file: 'a file name, e.g. photo.jpg',
};

export function describeItem(session, item, { maxChoices = 80 } = {}) {
  if (item.kind === 'repeat') {
    const label = plain(session.renderParts(item.ctl.label, item.parent)) || item.id;
    const now = session.repeatInstances(item.ctl.ref, item.parent).length;
    return { id: item.id, type: 'repeat_count', label: `How many "${label}" entries does this interview have?`, hint: `Answer with a whole number (0 or more). The form currently shows ${now}.` };
  }
  const { ctl, node } = item;
  const type = questionType(session, ctl, node);
  const b = session.bindFor(node) || {};
  const d = { id: item.id, type };
  d.label = plain(session.renderParts(ctl.label, node)) || node.localName;
  const hint = plain(session.renderParts(ctl.hint, node));
  if (hint) d.hint = hint;
  if (session.isRequired(node)) d.required = true;
  if (FORMAT_HINTS[type]) d.format = FORMAT_HINTS[type];
  if (b.constraint) d.constraint = shortExpr(b.constraint);
  if (b.constraintMsg) d.constraint_message = plain(session.renderMessage(b.constraintMsg, node));
  if (type === 'range') Object.assign(d, { start: ctl.start ?? '0', end: ctl.end ?? '10', step: ctl.step ?? '1' });
  if (['select_one', 'select_multiple', 'rank'].includes(type)) {
    const choices = session.choices(ctl, node);
    d.choices = choices.slice(0, maxChoices).map((c) => [c.value, plain(c.label)]);
    if (choices.length > maxChoices) d.choices_note = `${choices.length} choices; only the first ${maxChoices} are listed, any valid value or exact label is accepted`;
    if (!choices.length) d.choices_note = 'no choices are available';
  }
  return d;
}

// ---------------------------------------------------------------------------
// Applying answers
// ---------------------------------------------------------------------------

const pad = (n, w = 2) => String(n).padStart(w, '0');

function normalizeValue(session, item, raw, type) {
  let v = String(raw ?? '').trim();
  if (v === '') return '';
  if (type === 'select_one' || type === 'select_multiple' || type === 'rank') {
    const choices = session.choices(item.ctl, item.node);
    const byValue = new Map(choices.map((c) => [c.value, c.value]));
    const byLabel = new Map(choices.map((c) => [plain(c.label).toLowerCase(), c.value]));
    const one = (x) => byValue.get(x) ?? byLabel.get(plain(x).toLowerCase());
    if (type === 'select_one') {
      const hit = one(v);
      if (hit === undefined) throw new Error(`"${v}" is not one of the choices`);
      return hit;
    }
    const parts = byValue.has(v) || byLabel.has(v.toLowerCase()) ? [v] : v.split(/[\s,]+/).filter(Boolean);
    const vals = [];
    for (const p of parts) {
      const hit = one(p);
      if (hit === undefined) throw new Error(`"${p}" is not one of the choices`);
      if (!vals.includes(hit)) vals.push(hit);
    }
    return vals.join(' ');
  }
  if (type === 'integer') {
    if (!/^-?\d+(\.0+)?$/.test(v)) throw new Error('expected a whole number');
    return String(parseInt(v, 10));
  }
  if (type === 'decimal') {
    if (Number.isNaN(Number(v))) throw new Error('expected a number');
    return String(Number(v));
  }
  if (type === 'date') {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(v);
    if (!m) throw new Error('expected a date as YYYY-MM-DD');
    return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  }
  if (type === 'time') {
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(v);
    if (!m) throw new Error('expected a time as HH:MM');
    const d = new Date();
    d.setHours(+m[1], +m[2], +(m[3] || 0), 0);
    return formatDateTime(d).split('T')[1];
  }
  if (type === 'datetime') {
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(v);
    if (!m) throw new Error('expected a date and time as YYYY-MM-DDTHH:MM');
    return formatDateTime(new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)));
  }
  if (type === 'geopoint') {
    const n = v.split(/[\s,]+/).filter(Boolean).map(Number);
    if (n.length < 2 || n.some(Number.isNaN) || Math.abs(n[0]) > 90 || Math.abs(n[1]) > 180) throw new Error('expected "latitude longitude"');
    while (n.length < 4) n.push(0);
    return n.slice(0, 4).join(' ');
  }
  if (type === 'acknowledge') return 'OK';
  return v;
}

// Set a repeat's number of entries (repeats without repeat_count).
function setRepeatSize(session, item, n) {
  const { ctl, parent } = item;
  const inst = session.repeatInstances(ctl.ref, parent);
  for (let i = inst.length; i < n; i++) session.addRepeat(ctl.ref, parent, false);
  for (let i = inst.length - 1; i >= n; i--) parent.removeChild(inst[i]);
  session.recalculate();
}

// Apply one answer. Returns { ok, value } or { ok: false, error }.
// A value that fails the form's checks is not kept (Collect wouldn't let it through).
export function applyAnswer(session, item, raw, state) {
  if (item.kind === 'repeat') {
    const n = Number(String(raw).trim());
    if (!Number.isInteger(n) || n < 0) return { ok: false, error: 'expected a whole number (0 or more)' };
    if (n > 50) return { ok: false, error: 'at most 50 entries' };
    setRepeatSize(session, item, n);
    state?.decided?.add(item.id);
    return { ok: true, value: String(n) };
  }
  const type = questionType(session, item.ctl, item.node);
  let v;
  try {
    v = normalizeValue(session, item, raw, type);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (v === '') {
    if (session.isRequired(item.node)) return { ok: false, error: 'this question is required' };
    state?.skip?.add(item.id); // a deliberate blank: don't ask again
    return { ok: true, value: '' };
  }
  session.setValue(item.node, v);
  const msg = session.validate(item.node);
  if (msg) {
    session.setValue(item.node, '');
    return { ok: false, error: plain(msg), value: v };
  }
  return { ok: true, value: v };
}

// ---------------------------------------------------------------------------
// Random ("brute force") answers
// ---------------------------------------------------------------------------

const WORDS = ['alpha', 'bravo', 'delta', 'echo', 'kilo', 'lima', 'oscar', 'tango', 'victor', 'zulu', 'market', 'river', 'north', 'green', 'stone'];

function numbersIn(expr) {
  return [...String(expr || '').matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
}

// Numbers held by the fields a constraint compares with, e.g. ". = /data/countplots" or
// ". <= ../hh_size": a random number would almost never hit them.
function refNumbersIn(session, expr, node) {
  const out = [];
  for (const m of String(expr || '').matchAll(/(?:\.\.\/|\/)[\w.\/-]*[\w-]/g)) {
    if (/^\/\d/.test(m[0])) continue; // a division, not a path
    let v;
    try {
      v = session.safeEval(m[0], node, '', 'constraint');
    } catch {
      continue;
    }
    const n = Number(Array.isArray(v) ? v[0]?.textContent : v);
    if (String(Array.isArray(v) ? v[0]?.textContent ?? '' : v).trim() !== '' && Number.isFinite(n)) out.push(n);
  }
  return out;
}

// Choice values the form branches on: for each question name, the literals it is compared
// with in relevant / calculate / required expressions (x = '1', x != 3, selected(x, 'a')).
// The "go deeper" lookahead in fillRandom tries these values to find the answers that open
// up the form (consent = yes, contact result = completed) rather than end it.
const branchCache = new WeakMap();
export function branchValues(form) {
  let map = branchCache.get(form);
  if (map) return map;
  map = new Map();
  const add = (name, v) => {
    if (!map.has(name)) map.set(name, new Set());
    map.get(name).add(v);
  };
  const lit = `(?:'([^']*)'|"([^"]*)"|(-?\\d+(?:\\.\\d+)?))`;
  const cmp = new RegExp(`([A-Za-z_][\\w.-]*)\\s*!?=\\s*${lit}`, 'g');
  const cmpRev = new RegExp(`${lit}\\s*!?=\\s*(?:\\.\\.\\/|\\/)[\\w./-]*?([A-Za-z_][\\w.-]*)\\b(?!\\s*\\()`, 'g');
  const sel = new RegExp(`selected\\s*\\(\\s*[^,()]*?([A-Za-z_][\\w.-]*)\\s*,\\s*${lit}\\s*\\)`, 'g');
  for (const b of form.binds.values()) {
    for (const expr of [b.relevant, b.calculate, b.required]) {
      if (!expr) continue;
      for (const m of expr.matchAll(cmp)) add(m[1], m[2] ?? m[3] ?? m[4]);
      for (const m of expr.matchAll(cmpRev)) add(m[4], m[1] ?? m[2] ?? m[3]);
      for (const m of expr.matchAll(sel)) add(m[1], m[2] ?? m[3] ?? m[4]);
    }
  }
  branchCache.set(form, map);
  return map;
}
function* candidates(session, item, rng, today, explore = 0) {
  if (item.kind === 'repeat') {
    for (let i = 0; i < 6; i++) yield String(rng() < 0.15 ? 0 : rng.int(1, 4));
    return;
  }
  const { ctl, node } = item;
  const type = questionType(session, ctl, node);
  const b = session.bindFor(node) || {};
  const nums = numbersIn(b.constraint);
  switch (type) {
    case 'select_one':
      for (const v of rng.shuffle(session.choices(ctl, node).map((c) => c.value))) yield v;
      return;
    case 'select_multiple': {
      const ch = session.choices(ctl, node).map((c) => c.value);
      if (!ch.length) return;
      const hot = branchValues(session.form).get(node.localName);
      const hotCh = hot ? ch.filter((v) => hot.has(v)) : [];
      for (let i = 0; i < 25; i++) {
        const set = rng.shuffle(ch).slice(0, rng.int(1, Math.min(3, ch.length)));
        if (hotCh.length && rng() < explore) {
          const v = rng.pick(hotCh);
          if (!set.includes(v)) set[rng.int(0, set.length - 1)] = v;
        }
        yield set.join(' ');
      }
      return;
    }
    case 'rank':
      yield rng.shuffle(session.choices(ctl, node).map((c) => c.value)).join(' ');
      return;
    case 'integer':
    case 'decimal': {
      const lo = nums.length ? Math.min(...nums) : 0;
      const hi = nums.length && Math.max(...nums) > lo ? Math.max(...nums) : lo + 100;
      const fmt = (x) => (type === 'integer' ? String(Math.round(x)) : (Math.round(x * 100) / 100).toString());
      for (let i = 0; i < 15; i++) yield fmt(lo + rng() * (hi - lo));
      for (const n of refNumbersIn(session, b.constraint, node)) for (const d of [0, 1, -1]) yield fmt(n + d);
      for (const n of nums) for (const d of [0, 1, -1]) yield fmt(n + d);
      for (let i = 0; i < 10; i++) yield fmt(rng() * 1000);
      return;
    }
    case 'range': {
      const start = Number(ctl.start ?? 0), end = Number(ctl.end ?? 10), step = Number(ctl.step ?? 1) || 1;
      const steps = Math.max(0, Math.floor((end - start) / step));
      for (let i = 0; i < 10; i++) yield String(start + rng.int(0, steps) * step);
      return;
    }
    case 'date':
      for (let i = 0; i < 20; i++) {
        const back = i < 10 ? rng.int(0, 365) : rng.int(0, 365 * 60);
        yield formatDate(new Date(today.getFullYear(), today.getMonth(), today.getDate() - back));
      }
      return;
    case 'time':
      for (let i = 0; i < 10; i++) yield `${pad(rng.int(6, 20))}:${pad(rng.int(0, 59))}`;
      return;
    case 'datetime':
      for (let i = 0; i < 10; i++) {
        const d = new Date(today.getTime() - rng.int(0, 60 * 24 * 365) * 60000);
        yield `${formatDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
      }
      return;
    case 'geopoint':
    case 'geotrace':
    case 'geoshape': {
      const lat = (rng() * 120 - 60).toFixed(6), lon = (rng() * 340 - 170).toFixed(6);
      if (type === 'geopoint') yield `${lat} ${lon} ${rng.int(0, 900)} ${rng.int(3, 20)}`;
      else {
        const p = (i) => `${(+lat + i * 0.001).toFixed(6)} ${(+lon + (i % 2) * 0.001).toFixed(6)} 0 0`;
        yield type === 'geotrace' ? [p(0), p(1), p(2)].join(';') : [p(0), p(1), p(2), p(0)].join(';');
      }
      return;
    }
    case 'acknowledge':
      yield 'OK';
      return;
    case 'file': {
      const ext = /audio/.test(ctl.mediatype || '') ? 'm4a' : /video/.test(ctl.mediatype || '') ? 'mp4' : /image/.test(ctl.mediatype || '') ? 'jpg' : 'pdf';
      yield `synthetic-${rng.int(1000, 9999)}.${ext}`;
      return;
    }
    case 'barcode':
      yield String(rng.int(10000000, 99999999)) + String(rng.int(10000, 99999));
      return;
    default: {
      for (let i = 0; i < 6; i++) yield `${rng.pick(WORDS)} ${rng.pick(WORDS)} ${rng.int(1, 999)}`;
      // Constraints on text are often regexes (phone numbers, IDs): try digit strings too.
      for (let i = 0; i < 6; i++) yield String(rng.int(1e6, 9e6)) + String(rng.int(1000, 9999));
      for (let i = 0; i < 4; i++) yield `+234 80${rng.int(1, 9)} ${rng.int(100, 999)} ${rng.int(1000, 9999)}`;
    }
  }
}

// Fill an item with a random value that the form accepts.
// Returns { ok, value } or { ok: false, reason: 'no-choices' | 'no-valid-value', error }.
//
// explore (0 to 1) is how often to look ahead instead of picking blindly: for a question the
// form branches on, each kind of answer is tried and the one that leaves the most questions
// still to answer is kept, so answers that screen the respondent out or skip a section are
// picked less often. Repeats get at least one entry.
export function fillRandom(session, item, rng, state, { today = new Date(), explore = 0 } = {}) {
  if (explore > 0 && rng() < explore) {
    const r = fillDeeper(session, item, rng, state, today, explore);
    if (r?.ok) return r;
  }
  let lastError = '';
  let tried = 0;
  for (const c of candidates(session, item, rng, today, explore)) {
    tried++;
    const r = applyAnswer(session, item, c, state);
    if (r.ok) return r;
    lastError = r.error;
  }
  if (item.kind === 'question') {
    const type = questionType(session, item.ctl, item.node);
    const noChoices = ['select_one', 'select_multiple', 'rank'].includes(type) && !session.choices(item.ctl, item.node).length;
    if (!session.isRequired(item.node)) {
      state?.skip?.add(item.id);
      return { ok: true, value: '', note: noChoices ? 'it has no choices to pick from' : tried ? `no random value passed its constraint (${lastError})` : '' };
    }
    if (noChoices) {
      state?.skip?.add(item.id);
      return { ok: false, reason: 'no-choices', error: 'no choices are available' };
    }
  }
  state?.skip?.add(item.id);
  return { ok: false, reason: 'no-valid-value', error: lastError || 'no candidate values' };
}

function fillDeeper(session, item, rng, state, today, explore) {
  if (item.kind === 'repeat') return applyAnswer(session, item, String(rng.int(1, 4)), state);
  const type = questionType(session, item.ctl, item.node);
  if (type !== 'select_one' && type !== 'select_multiple') return null;
  const hot = branchValues(session.form).get(item.node.localName);
  if (!hot) return null; // nothing depends on this answer
  const ch = rng.shuffle(session.choices(item.ctl, item.node).map((c) => c.value));
  let options;
  if (type === 'select_one') {
    // Values the form compares with each behave differently; the rest behave alike, so a
    // couple of them stand in for all.
    const hotCh = ch.filter((v) => hot.has(v));
    if (!hotCh.length) return null;
    options = [...hotCh, ...ch.filter((v) => !hot.has(v)).slice(0, 2)];
  } else {
    options = [...new Set(take(candidates(session, item, rng, today, explore), 6))];
  }
  // Lookahead costs a scan of the form per option. A question that made no difference a few
  // times (the same question for every household member, say) is not looked at again.
  const flat = (state.flat ??= new Map());
  if ((flat.get(item.ctl) || 0) >= 3) return null;
  let best = [];
  let bestScore = -1;
  let scores = 0;
  let last = null; // the answer currently in the form
  for (const v of options) {
    const r = applyAnswer(session, item, v, state);
    if (!r.ok) continue;
    last = { v, r };
    const score = pendingItems(session, state).length;
    scores++;
    if (score > bestScore) [best, bestScore] = [[v], score];
    else if (score === bestScore) best.push(v);
  }
  if (scores > 1 && best.length === scores) flat.set(item.ctl, (flat.get(item.ctl) || 0) + 1);
  if (!best.length) {
    if (last) session.setValue(item.node, '');
    return null;
  }
  const pick = rng.pick(best);
  return pick === last.v ? last.r : applyAnswer(session, item, pick, state);
}

function take(gen, n) {
  const out = [];
  for (const v of gen) {
    out.push(v);
    if (out.length >= n) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Static overview of the form (for the agent's system prompt)
// ---------------------------------------------------------------------------

function staticLabel(form, parts, lang) {
  if (!parts) return '';
  const out = [];
  for (const p of parts) {
    if (p.text != null) out.push(p.text);
    else if (p.output != null) out.push(shortExpr(p.output));
    else if (p.itext != null) {
      const t = form.itext[lang]?.[p.itext] || form.itext[form.defaultLanguage]?.[p.itext];
      const v = t?.default || t?.long || t?.short;
      if (v) out.push(staticLabel(form, v, lang));
    }
  }
  return plain(out.join(''));
}

// One line per question/group/repeat, with type, label, choices, relevance and constraints.
// A long form's full outline can run to 100k+ tokens and is sent with every request, so
// past maxChars it is rebuilt more compactly: first without notes, choice lists and long
// texts, then as names only. The agent still gets each question in full when it is asked.
export function formOverview(form, { language, maxChoices = 25, maxChars = 120000 } = {}) {
  let text = outline(form, { language, maxChoices, level: 0 });
  if (text.length <= maxChars) return text;
  text = outline(form, { language, maxChoices, level: 1 });
  const note = '(Long form: this outline is shortened. Each question comes with its full text, choices and checks when you are asked it.)\n';
  if (text.length <= maxChars) return note + text;
  return note + outline(form, { language, maxChoices, level: 2 });
}

function outline(form, { language, maxChoices, level }) {
  const lang = language || form.defaultLanguage;
  const lines = [];
  const name = (ref) => ref?.slice(ref.lastIndexOf('/') + 1) || '';
  const walk = (controls, depth) => {
    const ind = '  '.repeat(depth);
    for (const c of controls) {
      const bind = c.ref ? form.bind(c.ref) : null;
      const rel = bind?.relevant && (level < 2 || c.kind === 'group' || c.kind === 'repeat') ? ` — shown if ${cut(shortExpr(bind.relevant), level ? 90 : 1e9)}` : '';
      const label = cut(staticLabel(form, c.label, lang), level ? 70 : 1e9);
      if (c.kind === 'group') {
        if (level === 2 && !c.ref) {
          walk(c.children, depth);
          continue;
        }
        lines.push(`${ind}group ${name(c.ref) || '(unnamed)'}${label ? ` "${label}"` : ''}${/field-list/.test(c.appearance) ? ' (one screen)' : ''}${rel}`);
        walk(c.children, depth + 1);
      } else if (c.kind === 'repeat') {
        lines.push(`${ind}repeat ${name(c.ref)}${label ? ` "${label}"` : ''}${c.count ? ` (number of entries = ${shortExpr(c.count)})` : ''}${rel}`);
        walk(c.children, depth + 1);
      } else {
        const b = bind || {};
        const isNote = c.kind === 'input' && b.readonly && !b.calculate && (b.type || 'string') === 'string';
        if (b.calculate) continue;
        if (level && isNote) continue;
        if (level === 2) {
          // Names only, several to a line.
          const last = lines[lines.length - 1];
          if (last?.startsWith(`${ind}  · `) && last.length < 160) lines[lines.length - 1] += `, ${name(c.ref)}`;
          else lines.push(`${ind}  · ${name(c.ref)}`);
          continue;
        }
        let type = { select1: 'select_one', select: 'select_multiple', trigger: 'acknowledge', upload: 'file', range: 'range', rank: 'rank' }[c.kind];
        if (!type) type = isNote ? 'note' : { int: 'integer', dateTime: 'datetime', string: 'text' }[b.type || 'string'] || b.type;
        let line = `${ind}${name(c.ref)} [${type}${b.required && b.required !== 'false()' ? ', required' : ''}] "${label}"`;
        if (level) {
          if (c.items?.length || c.itemset || c.external || c.search) line += ' (choices)';
        } else if (c.items?.length && !c.search) {
          const ch = c.items.slice(0, maxChoices).map((it) => `${it.value}=${staticLabel(form, it.label, lang) || it.value}`);
          line += ` choices: ${ch.join(', ')}${c.items.length > maxChoices ? `, … (${c.items.length} in all)` : ''}`;
        } else if (c.itemset || c.external || c.search) {
          line += ' choices: from a list (filtered at run time)';
        }
        if (b.constraint) line += ` — constraint: ${cut(shortExpr(b.constraint), level ? 90 : 1e9)}`;
        lines.push(line + rel);
      }
    }
  };
  walk(form.controls, 0);
  return lines.join('\n');
}

const cut = (t, n) => (t && t.length > n ? t.slice(0, n - 1) + '…' : t);

// ---------------------------------------------------------------------------
// The interview loop
// ---------------------------------------------------------------------------

export const AGENT_SCHEMA = {
  type: 'object',
  properties: {
    answers: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          value: { type: 'string' },
          expect_reject: { type: 'boolean' },
        },
        required: ['id', 'value', 'expect_reject'],
        additionalProperties: false,
      },
    },
    notes: { type: 'array', items: { type: 'string' } },
  },
  required: ['answers', 'notes'],
  additionalProperties: false,
};

function hasNoChoices(session, item) {
  if (item.kind !== 'question') return false;
  const type = questionType(session, item.ctl, item.node);
  return ['select_one', 'select_multiple', 'rank'].includes(type) && !session.choices(item.ctl, item.node).length;
}

// Does this question's choice filter read (directly, or through calculations) an answer to
// one of these earlier questions?
const calcByName = new WeakMap();
function dependsOnBatch(session, item, earlier) {
  const c = item.ctl;
  return exprDependsOn(session, [c.itemset?.nodeset, c.external?.query, c.search].filter(Boolean).join(' '), earlier);
}

// Does a planned answer to this item need answers to these earlier questions first (its
// relevance, constraint or choice list reads them)?
function plannedNeeds(session, item, earlier) {
  if (item.kind !== 'question') return false;
  const c = item.ctl;
  const b = session.form.bind(c.ref) || {};
  return exprDependsOn(session, [c.itemset?.nodeset, c.external?.query, c.search, b.relevant, b.constraint].filter(Boolean).join(' '), earlier);
}

function exprDependsOn(session, expr, earlier) {
  if (!expr || !earlier.length) return false;
  let calcs = calcByName.get(session.form);
  if (!calcs) {
    calcs = new Map();
    for (const b of session.form.binds.values()) if (b.calculate) calcs.set(b.nodeset.slice(b.nodeset.lastIndexOf('/') + 1), b.calculate);
    calcByName.set(session.form, calcs);
  }
  const names = new Set();
  const visit = (e) => {
    for (const t of e.match(/[A-Za-z_][\w.-]*/g) || []) {
      if (names.has(t)) continue;
      names.add(t);
      if (calcs.has(t)) visit(calcs.get(t));
    }
  };
  visit(expr);
  return earlier.some((p) => p.kind === 'repeat' || names.has(p.kind === 'question' ? p.node.localName : ''));
}

function hasDynamicChoices(item) {
  const c = item.ctl;
  return item.kind === 'question' && !!((c.itemset && /\[/.test(c.itemset.nodeset)) || c.external || c.search);
}

const HISTORY_MAX = 60000;
const HISTORY_KEEP = 20000;
const historySize = (messages) => messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length), 0);

function itemsMessage(session, items, feedback, brief) {
  const parts = [];
  if (brief) parts.push(`INTERVIEW BRIEF\n${brief}\n`);
  if (feedback.length) parts.push(`RESULTS OF YOUR LAST ANSWERS\n${feedback.join('\n')}\n`);
  parts.push(
    `QUESTIONS NOW ON SCREEN (${items.length}, in form order; answers you give can hide or reveal later questions)\n` +
      items.map((it) => JSON.stringify(describeItem(session, it))).join('\n')
  );
  return parts.join('\n');
}

// Run one interview. `agent(messages)` (optional) receives the conversation so far
// and resolves to { json: { answers, notes }, assistant } where `assistant` is the
// assistant message content to keep in the conversation. Without an agent, every
// answer is random.
export async function runInterview(session, { agent, brief = '', rng = makeRng(Date.now()), maxTurns = 40, batchSize = 25, today = new Date(), explore = 0, historyMax = HISTORY_MAX, historyKeep = HISTORY_KEEP, prefill, signal, onTurn } = {}) {
  const state = { decided: new Set(), skip: new Set() };
  const findings = [];
  const log = [];
  const notes = [];
  const messages = [];
  const presented = new Map(); // id -> times shown to the agent without being filled
  const rejected = new Map(); // id -> times an answer was rejected
  let turns = 0;
  let feedback = [];
  const find = (id) => pendingItems(session, state).find((x) => x.id === id);
  const add = (type, f) => findings.push({ type, ...f });
  // Cheap check that an item from an earlier scan still needs an answer.
  const stillPending = (it) => {
    if (state.skip.has(it.id)) return false;
    if (it.kind === 'repeat') return !state.decided.has(it.id) && isAttached(session, it.parent) && repeatIsRelevant(session, it.ctl, it.parent);
    return isAttached(session, it.node) && it.node.value === '' && session.isRelevant(it.node) && !session.isReadonly(it.node);
  };

  const randomFill = (item, why) => {
    const r = fillRandom(session, item, rng, state, { today, explore });
    log.push({ id: item.id, value: r.value ?? '', by: 'random', ok: r.ok, error: r.error });
    if (why && r.ok) add('fallback', { level: 'info', id: item.id, message: `${why}; filled with a random valid value "${r.value}"` });
    if (r.note) add('no-valid-value', { level: 'info', id: item.id, message: `Optional question left blank: ${r.note}` });
    if (r.reason === 'no-choices') add('no-choices', { level: 'warn', id: item.id, message: 'Required question is shown but has no choices to pick from' });
    if (r.reason === 'no-valid-value') add('no-valid-value', { level: 'warn', id: item.id, message: `Required question: no value could be found that passes its checks (last error: ${r.error})` });
  };

  if (!agent) {
    // Brute force: fill whatever comes next until nothing is left.
    for (let guard = 0; guard < 20000; guard++) {
      if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
      // One answer at a time, rescanning in between, so answers go in form order: a
      // follow-up or a new repeat entry is answered before the questions after it.
      const items = pendingItems(session, state);
      if (!items.length) break;
      turns++;
      randomFill(items[0]);
      // Long forms take seconds: let the page redraw and other interviews take turns.
      if (turns % 25 === 0) await new Promise((r) => setTimeout(r, 0));
    }
    return { findings, log, turns, messages, notes };
  }

  while (turns < maxTurns) {
    if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
    const items = pendingItems(session, state);
    if (!items.length) break;
    // A choice question with nothing to choose can't be answered: record it and move on
    // without spending a turn on it.
    // Planned answers (e.g. the household roster) go in without asking the model; if the
    // form rejects one, the question is asked as usual.
    // A planned answer waits for earlier questions it depends on (e.g. a choice filter that
    // reads "is the respondent the head?"); until then it is kept out of the agent's turn.
    let planned = null;
    if (prefill) {
      let filled = 0;
      planned = new Set();
      const open = [];
      for (const it of items.slice(0, batchSize)) {
        if (!stillPending(it)) continue;
        const v = state.planTried?.has(it.id) ? undefined : prefill(session, it);
        if (v === undefined || v === null || v === '') {
          open.push(it);
          continue;
        }
        planned.add(it.id);
        if (plannedNeeds(session, it, open)) continue;
        (state.planTried ??= new Set()).add(it.id);
        planned.delete(it.id);
        const r = applyAnswer(session, it, v, state);
        log.push({ id: it.id, value: String(v), by: 'plan', ok: r.ok, error: r.error });
        if (r.ok) filled++;
        else add('plan-rejected', { level: 'info', id: it.id, message: `Planned answer "${v}" rejected (${r.error}); asked the agent instead` });
        if (it.kind === 'repeat') break; // new entries: rescan
      }
      if (filled) continue;
    }
    const window = items.slice(0, batchSize).filter((it) => !planned?.has(it.id));
    if (!window.length) break; // cannot happen: a waiting planned answer always has an open question before it
    // (Not when the list is filtered by an earlier question that is still unanswered.)
    const dead = window.filter((it, i) => hasNoChoices(session, it) && !(hasDynamicChoices(it) && dependsOnBatch(session, it, window.slice(0, i))));
    if (dead.length) {
      for (const it of dead) if (stillPending(it)) randomFill(it);
      continue;
    }
    let batch = window;
    // Choices filtered by earlier answers (cascading selects, search()) are only right once
    // those answers are in: end the turn before such a question if its filter reads an
    // answer asked earlier in this turn.
    const k = batch.findIndex((it, i) => i > 0 && hasDynamicChoices(it) && dependsOnBatch(session, it, batch.slice(0, i)));
    if (k > 0) batch = batch.slice(0, k);
    // Sizing a repeat adds its entries before the questions after it: end the turn there.
    const r = batch.findIndex((it) => it.kind === 'repeat');
    if (r >= 0) batch = batch.slice(0, r + 1);
    turns++;

    let content = itemsMessage(session, batch, feedback, turns === 1 ? brief : '');
    // Long interviews: drop the oldest turns once the history is large, and recap the brief
    // and the answers so far instead. Done in big steps so prompt caching keeps working.
    if (historySize(messages) > historyMax) {
      let k = 0;
      while (k < messages.length - 2 && historySize(messages.slice(k)) > historyKeep) k += 2;
      messages.splice(0, k);
      // Thinking blocks are bound to the exact conversation before them (Anthropic rejects
      // them once earlier turns are gone), so the turns we keep lose theirs. The answers stay.
      for (const m of messages) {
        if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
        const kept = m.content.filter((b) => b?.type !== 'thinking' && b?.type !== 'redacted_thinking');
        if (kept.length !== m.content.length) m.content = kept.length ? kept : [{ type: 'text', text: '{}' }];
      }
      const answers = log.filter((l) => l.ok && l.value !== '').map((l) => `${l.id} = ${JSON.stringify(cut(l.value, 60))}`);
      content = `EARLIER IN THIS INTERVIEW (older turns removed to save space)\n${brief ? `Brief: ${brief}\n` : ''}Answers so far:\n${answers.join('\n')}\n\n` + content;
    }
    messages.push({ role: 'user', content });
    let res;
    try {
      res = await agent(messages);
    } catch (e) {
      // Keep what was done so far, so a failed interview still shows how far it got.
      e.partial = { log, findings, turns, notes };
      throw e;
    }
    messages.push({ role: 'assistant', content: res.assistant });
    feedback = [];
    for (const n of res.json?.notes || []) if (String(n).trim()) notes.push(String(n).trim());

    const answered = new Set();
    for (const a of res.json?.answers || []) {
      const id = String(a.id || '');
      answered.add(id);
      const item = find(id);
      if (!item) continue; // hidden by an earlier answer, or already filled
      const before = item.kind === 'repeat' ? session.repeatInstances(item.ctl.ref, item.parent).length : null;
      const r = applyAnswer(session, item, a.value, state);
      log.push({ id, value: String(a.value ?? ''), by: 'agent', ok: r.ok, error: r.error, expectReject: !!a.expect_reject });
      if (a.expect_reject) {
        if (r.ok) {
          add('constraint-accepted', { level: 'warn', id, message: `Accepted "${a.value}", which the agent expected the form to reject` });
          // A test value must not stick (e.g. 0 household members would skip the roster):
          // undo it and ask for the real answer.
          if (item.kind === 'repeat') {
            setRepeatSize(session, item, before);
            state.decided.delete(item.id);
          } else {
            session.setValue(item.node, '');
            state.skip.delete(item.id);
          }
          feedback.push(`- ${id}: "${a.value}" was ACCEPTED (not rejected). It has been cleared; now give the real answer.`);
        } else {
          add('constraint-rejected', { level: 'info', id, message: `Rejected "${a.value}" as expected: ${r.error}` });
          const n = (rejected.get(id) || 0) + 1;
          rejected.set(id, n);
          if (n >= 4) {
            const cur = find(id);
            if (cur) randomFill(cur, `Still no valid answer after ${n} rejected answers`);
          } else feedback.push(`- ${id}: "${a.value}" was rejected as you expected (${r.error}). Now give a valid answer.`);
        }
        continue;
      }
      if (!r.ok) {
        const n = (rejected.get(id) || 0) + 1;
        rejected.set(id, n);
        add('answer-rejected', { level: 'info', id, message: `Agent answer "${a.value}" rejected: ${r.error}` });
        if (n >= 3) {
          const cur = find(id);
          if (cur) randomFill(cur, `Agent's answers were rejected ${n} times`);
        } else feedback.push(`- ${id}: "${a.value}" was rejected: ${r.error}. Give a valid answer.`);
      }
    }
    // Questions the agent skipped: ask once more, then fill randomly so the interview moves on.
    for (const it of batch) {
      if (answered.has(it.id)) continue;
      const cur = find(it.id);
      if (!cur) continue;
      const n = (presented.get(it.id) || 0) + 1;
      presented.set(it.id, n);
      if (n >= 2) randomFill(cur, 'The agent did not answer this question');
    }
    onTurn?.(turns);
  }

  // Out of turns: finish the rest randomly so the interview is complete.
  const left = pendingItems(session, state);
  if (left.length) {
    add('turn-limit', { level: 'info', message: `Turn limit (${maxTurns}) reached with ${left.length} question(s) left; those were filled randomly` });
    for (let guard = 0; guard < 2000; guard++) {
      const next = pendingItems(session, state)[0];
      if (!next) break;
      const v = prefill && !state.planTried?.has(next.id) ? prefill(session, next) : undefined;
      if (v !== undefined && v !== null && v !== '') {
        (state.planTried ??= new Set()).add(next.id);
        const r = applyAnswer(session, next, v, state);
        log.push({ id: next.id, value: String(v), by: 'plan', ok: r.ok, error: r.error });
        if (r.ok) continue;
      }
      randomFill(next);
    }
  }

  for (const n of notes) add('agent-note', { level: 'info', message: n });
  return { findings, log, turns, messages, notes };
}

// After finalize(): validation problems and expression errors in the finished entry.
export function finalFindings(session) {
  const out = [];
  for (const e of session.validateAll()) out.push({ type: 'invalid-at-end', level: 'warn', id: nodeId(session, e.node), message: plain(e.message) });
  for (const m of session.exprErrors?.values() || []) out.push({ type: 'expression-error', level: 'warn', message: m });
  return out;
}

// ---------------------------------------------------------------------------
// Run-level report
// ---------------------------------------------------------------------------

// Coverage over all interviews: questions that never got an answer, and choices
// of fixed-list selects that were never picked. `instances` are parsed instance roots.
export function coverage(form, instances) {
  const answered = new Map(); // path -> count
  const chosen = new Map(); // path -> Set(values)
  const walk = (el) => {
    for (const c of el.elements) {
      if (c.elements.length) walk(c);
      else if (c.value !== '') {
        const p = genericPath(c);
        answered.set(p, (answered.get(p) || 0) + 1);
        if (!chosen.has(p)) chosen.set(p, new Set());
        for (const v of c.value.split(/\s+/)) chosen.get(p).add(v);
      }
    }
  };
  for (const root of instances) walk(root);
  const neverAnswered = [];
  const unusedChoices = [];
  for (const [path, ctl] of form.controlsByPath) {
    const b = form.bind(path) || {};
    if (b.calculate || (ctl.kind === 'input' && b.readonly) || ctl.kind === 'trigger') continue;
    if (path.split('/')[2] === 'meta') continue;
    const short = path.split('/').slice(2).join('/');
    if (!answered.get(path)) neverAnswered.push(short);
    if ((ctl.kind === 'select1' || ctl.kind === 'select') && ctl.items.length && !ctl.search && answered.get(path)) {
      const unused = ctl.items.map((i) => i.value).filter((v) => !chosen.get(path)?.has(v));
      if (unused.length) unusedChoices.push({ id: short, values: unused });
    }
  }
  return { neverAnswered, unusedChoices, answered: Object.fromEntries([...answered].map(([p, n]) => [p.split('/').slice(2).join('/'), n])) };
}

// Group findings across interviews: one row per (type, question, message pattern).
export function summarizeFindings(interviews) {
  const groups = new Map();
  for (const iv of interviews) {
    for (const f of iv.findings || []) {
      const qid = (f.id || '').replace(/\[\d+\]/g, '[]');
      const msg = f.type === 'agent-note' || f.type === 'expression-error' ? f.message : '';
      const key = `${f.type}|${qid}|${msg}`;
      if (!groups.has(key)) groups.set(key, { type: f.type, level: f.level, id: qid, message: f.message, interviews: [] });
      const g = groups.get(key);
      if (!g.interviews.includes(iv.index)) g.interviews.push(iv.index);
    }
  }
  const rank = { error: 0, warn: 1, info: 2 };
  return [...groups.values()].sort((a, b) => rank[a.level] - rank[b.level] || b.interviews.length - a.interviews.length);
}


// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const section = (title, text) => (String(text || '').trim() ? `\n\n${title}\n${String(text).trim()}` : '');

export function interviewerSystem({ title, overview, profiles, objectives, language }) {
  return (
    `You are helping test a survey questionnaire ("${title}") built in XLSForm and filled in with KoboToolbox / ODK Collect. ` +
    `You play both the enumerator and the respondent described in the interview brief, and answer the questions the form shows, so that the form produces realistic synthetic data and its logic gets exercised.

How it works:
- Each turn you get the questions currently on screen as JSON lines, with an id, type and label, and where relevant the choices ([value, label] pairs), the expected format, the constraint and whether the question is required.
- Reply with {"answers": [{"id": ..., "value": ..., "expect_reject": false}, ...], "notes": [...]}. Use the exact ids you were given. Answer every question in the order given, unless one of your earlier answers in the same turn would hide it.
- Values: select_one: one choice value (the first element of a pair); select_multiple: choice values separated by spaces; numbers as plain digits; dates as YYYY-MM-DD; repeat_count: how many entries this respondent has (e.g. household members, plots).
- Stay consistent with the brief and with your earlier answers (names, ages, household size, dates). Make answers realistic for this respondent: plausible names and places for the setting, plausible numbers, and "don't know" or refusal options only where the form offers them and the brief fits.${language ? ` Write free-text answers in the language of the form's labels (${language}).` : ''}
- Leave an optional question blank (value "") only when this respondent really would skip it.
- Testing: when the testing objectives call for it, you may deliberately enter a value the form ought to reject (out of range, wrong format, contradicting an earlier answer) with "expect_reject": true. You will be told whether the form rejected it; then give the real answer. Otherwise "expect_reject" is false.
- If an answer is rejected you will see the form's message; give a corrected value.
- Notes: report real problems you notice with the form: wrong or confusing wording, a question shown that makes no sense for this respondent, a question hidden that should have been asked, a missing answer option, a constraint that blocks a realistic answer, a wrong number in a label. One short sentence each, starting with the question id. Leave "notes" empty when nothing is wrong.` +
    section('TESTING OBJECTIVES', objectives) +
    section('RESPONDENT PROFILES FOR THIS RUN', profiles) +
    `\n\nTHE FORM (every question in order, with its type, label, choices, constraint and when it is shown; \${name} refers to the question called name)\n${overview}`
  );
}

export const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    interviews: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          profile: { type: 'string' },
          objective: { type: 'string' },
          brief: { type: 'string' },
        },
        required: ['label', 'profile', 'objective', 'brief'],
        additionalProperties: false,
      },
    },
  },
  required: ['interviews'],
  additionalProperties: false,
};

export function plannerSystem({ title, overview }) {
  return `You plan synthetic test interviews for a survey questionnaire ("${title}", an XLSForm run in KoboToolbox / ODK Collect). Each interview will then be filled in by an AI agent that plays the respondent your brief describes.

Write briefs that:
- follow the respondent profiles: respect any proportions or quotas given, otherwise spread the interviews across the profiles;
- together cover the testing objectives and as many branches of the skip logic as possible (both sides of key filter questions, empty and large repeats, boundary values);
- are concrete: who the respondent is, the household members with ages and sexes if the form has a roster, and the facts that decide the answers (consent, eligibility, livelihoods...); plus anything the agent should deliberately try, e.g. "first enter age 150 to check the constraint";
- differ from each other.

Each brief is under 120 words. "label" is a short title (at most 8 words), "profile" names the respondent profile used, "objective" names the testing objective or branch the interview targets.

THE FORM (every question in order; \${name} refers to the question called name)
${overview}`;
}

export function planMessage({ total, from, to, profiles, objectives, previous = [] }) {
  return (
    `Write briefs for interviews ${from} to ${to} of ${total} (exactly ${to - from + 1} briefs).` +
    section('RESPONDENT PROFILES', profiles || 'Not specified: invent a realistic mix of respondents for this survey.') +
    section('TESTING OBJECTIVES', objectives || 'Not specified: exercise the skip logic, repeats and constraints broadly.') +
    (previous.length ? section('ALREADY PLANNED (do not repeat these)', previous.map((p, i) => `${i + 1}. ${p}`).join('\n')) : '')
  );
}

// ---------------------------------------------------------------------------
// Household planning: list each interview's members up front and fill the roster
// questions (name, age, sex, relationship, birth date) from that list, instead of
// asking the model for each member, turn after turn.
// ---------------------------------------------------------------------------

export const SEXES = ['male', 'female'];
export const RELATIONSHIPS = ['head', 'spouse', 'child', 'stepchild', 'grandchild', 'parent', 'sibling', 'other_relative', 'non_relative'];
export const MEMBER_ATTRIBUTES = ['name', 'age', 'sex', 'relationship', 'birth_year', 'birth_month'];

export const ROSTER_MAP_SCHEMA = {
  type: 'object',
  properties: {
    roster_repeat: { type: 'string' },
    size_question: { type: 'string' },
    respondent_not_in_roster: { type: 'boolean' },
    order_rule: { type: 'string' },
    member_repeats: { type: 'array', items: { type: 'string' } },
    fields: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          attribute: { type: 'string', enum: MEMBER_ATTRIBUTES },
          choices: {
            type: 'array',
            items: {
              type: 'object',
              properties: { meaning: { type: 'string', enum: [...SEXES, ...RELATIONSHIPS] }, value: { type: 'string' } },
              required: ['meaning', 'value'],
              additionalProperties: false,
            },
          },
        },
        required: ['question', 'attribute', 'choices'],
        additionalProperties: false,
      },
    },
  },
  required: ['roster_repeat', 'size_question', 'respondent_not_in_roster', 'order_rule', 'member_repeats', 'fields'],
  additionalProperties: false,
};

export function rosterMapSystem() {
  return `You read the structure of a survey questionnaire (XLSForm / ODK) and find its household roster: the repeat groups with one entry per household member, in the same order as the roster, and the questions in them that record each member's basic details.

Return:
- roster_repeat: the repeat where members are listed, if its number of entries is asked directly (no fixed count); "" otherwise.
- size_question: the integer question (outside the repeats) whose answer sets how many roster entries there are, e.g. "How many people live in this household?"; "" if there is none.
- order_rule: if the form requires a particular order of members (e.g. the respondent first, then the head of household if the respondent is not the head; look at the labels and the calculations using position()), state it in one sentence naming the questions it depends on; "" if there is none.
- respondent_not_in_roster: true if the roster lists only the OTHER members (the respondent's own details are asked outside it, and the size question asks e.g. "how many other members").
- member_repeats: every repeat whose entries are the household members in roster order (the roster itself, and repeats whose number of entries is the household size).
- fields: the questions (by name) inside those repeats that record a member's name, age in completed years, sex, relationship to the head of household, birth year or birth month. Leave out questions that only resemble these (e.g. age at marriage, the respondent's own age outside the roster, ages of children not in the roster) and questions you are unsure about. For select questions, map each meaning (male, female, or the relationships ${RELATIONSHIPS.join(', ')}) to the choice value that stands for it; leave out meanings with no matching choice. For other questions, choices is [].
If the form has no household roster, return empty lists.`;
}

// Every repeat with the questions directly in it (not in repeats nested inside), with
// their choices, for the roster-mapping request.
export function rosterMapMessage(session, { language, maxChars = 80000, maxChoices = 30 } = {}) {
  const form = session.form;
  const lang = language || form.defaultLanguage;
  const name = (ref) => ref?.slice(ref.lastIndexOf('/') + 1) || '';
  const out = [];
  const questions = (controls, lines) => {
    for (const c of controls) {
      if (c.kind === 'group') questions(c.children, lines);
      else if (c.kind === 'repeat') continue;
      else {
        const b = form.bind(c.ref) || {};
        if (b.calculate) continue;
        if (b.relevant) lines.push(`  (${name(c.ref)} only if ${shortExpr(b.relevant)})`);
        const type = { select1: 'select_one', select: 'select_multiple' }[c.kind] || { int: 'integer', string: 'text' }[b.type || 'string'] || b.type;
        if (!/^(select_one|select_multiple|integer|text|date|decimal)$/.test(type)) continue;
        let line = `  ${name(c.ref)} [${type}] "${cut(staticLabel(form, c.label, lang), 90)}"`;
        if (type.startsWith('select')) {
          const ch = allChoices(session, c).slice(0, maxChoices);
          if (ch.length) line += ` choices: ${ch.map((x) => `${x.value}=${cut(x.label, 30)}`).join(', ')}`;
        }
        lines.push(line);
      }
    }
  };
  const repeats = (controls) => {
    for (const c of controls) {
      if (c.kind === 'repeat') {
        const lines = [];
        questions(c.children, lines);
        for (const b of form.binds.values()) {
          if (!b.calculate || !b.nodeset.startsWith(c.ref + '/') || b.nodeset.slice(c.ref.length + 1).includes('/')) continue;
          if (/position\(|\$\{|\//.test(b.calculate)) lines.push(`  calculate ${name(b.nodeset)} = ${cut(shortExpr(b.calculate), 220)}`);
        }
        if (lines.length) out.push(`repeat ${name(c.ref)} "${cut(staticLabel(form, c.label, lang), 60)}"${c.count ? ` (number of entries = ${shortExpr(c.count)})` : ' (number of entries is asked)'}\n${lines.join('\n')}`);
        repeats(c.children);
      } else if (c.kind === 'group') repeats(c.children);
    }
  };
  repeats(form.controls);
  let text = '';
  for (const block of out) {
    if (text.length + block.length > maxChars) break;
    text += block + '\n\n';
  }
  const ints = [];
  const top = (controls) => {
    for (const c of controls) {
      if (c.kind === 'group') top(c.children);
      else if (c.kind !== 'repeat' && /^int/.test(form.bind(c.ref)?.type || '') && !form.bind(c.ref)?.calculate) ints.push(`  ${name(c.ref)} "${cut(staticLabel(form, c.label, lang), 90)}"`);
    }
  };
  top(form.controls);
  return `THE FORM'S REPEAT GROUPS AND THEIR QUESTIONS\n\n${text.trim() || '(none)'}\n\nINTEGER QUESTIONS OUTSIDE REPEATS (candidates for the household size)\n${ints.slice(0, 300).join('\n') || '(none)'}`;
}

// A select's full choice list, ignoring choice filters (which need an answer to evaluate).
function allChoices(session, c) {
  if (!c.itemset) return (c.items || []).map((it) => ({ value: it.value, label: staticLabel(session.form, it.label, session.language) || it.value }));
  const base = c.itemset.nodeset.replace(/\[[^\]]*\]\s*$/, '');
  const items = session.safeEval(base, session.root, [], 'choice filter');
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const ctx = { ...session.ctx(item), current: session.root };
    const value = session.itemField(item, c.itemset.valueRef, ctx, session.root);
    return { value, label: session.itemField(item, c.itemset.labelRef, ctx, session.root) || value };
  });
}

// Keep only what exists in the form: repeats by name, questions inside member repeats,
// choice values from the question's list.
export function checkRosterMap(session, map) {
  const form = session.form;
  const repeatNames = new Map(); // name -> repeat path
  for (const p of form.repeatPaths) repeatNames.set(p.slice(p.lastIndexOf('/') + 1), p);
  const memberRepeats = [...new Set((map?.member_repeats || []).filter((n) => repeatNames.has(n)))];
  const rosterRepeat = repeatNames.has(map?.roster_repeat) && memberRepeats.includes(map.roster_repeat) ? map.roster_repeat : '';
  const fields = [];
  const controls = new Map();
  const walk = (cs, rep) => {
    for (const c of cs) {
      if (c.kind === 'repeat') walk(c.children, c.ref.slice(c.ref.lastIndexOf('/') + 1));
      else if (c.kind === 'group') walk(c.children, rep);
      else if (rep && memberRepeats.includes(rep)) controls.set(c.ref.slice(c.ref.lastIndexOf('/') + 1), c);
    }
  };
  walk(form.controls, '');
  for (const f of map?.fields || []) {
    const c = controls.get(f.question);
    if (!c || !MEMBER_ATTRIBUTES.includes(f.attribute) || fields.some((x) => x.question === f.question)) continue;
    let choices = {};
    if (c.kind === 'select1' || c.kind === 'select') {
      const valid = new Set(allChoices(session, c).map((x) => x.value));
      for (const ch of f.choices || []) if (valid.has(ch.value) && !(ch.meaning in choices)) choices[ch.meaning] = ch.value;
      if (!Object.keys(choices).length) continue;
    }
    fields.push({ question: f.question, attribute: f.attribute, choices });
  }
  let sizeQuestion = '';
  if (map?.size_question) {
    const find = (cs) => {
      for (const c of cs) {
        if (c.kind === 'group') find(c.children);
        else if (c.kind !== 'repeat' && c.ref.slice(c.ref.lastIndexOf('/') + 1) === map.size_question && /^int/.test(form.bind(c.ref)?.type || '')) sizeQuestion = map.size_question;
      }
    };
    find(form.controls);
  }
  return memberRepeats.length && fields.length ? { rosterRepeat, sizeQuestion, othersOnly: !!map.respondent_not_in_roster, orderRule: String(map.order_rule || '').trim(), memberRepeats, fields } : null;
}

export const HOUSEHOLD_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      age: { type: 'integer' },
      sex: { type: 'string', enum: SEXES },
      relationship: { type: 'string', enum: RELATIONSHIPS },
    },
    required: ['name', 'age', 'sex', 'relationship'],
    additionalProperties: false,
  },
};

export function planSchema({ household = false } = {}) {
  if (!household) return PLAN_SCHEMA;
  const item = PLAN_SCHEMA.properties.interviews.items;
  return {
    ...PLAN_SCHEMA,
    properties: {
      interviews: {
        ...PLAN_SCHEMA.properties.interviews,
        items: { ...item, properties: { ...item.properties, household: HOUSEHOLD_SCHEMA }, required: [...item.required, 'household'] },
      },
    },
  };
}

export function householdPlanNote(rosterMap) {
  return HOUSEHOLD_PLAN_NOTE + (rosterMap?.orderRule ? `\nThe form's roster order: ${rosterMap.orderRule} List the members in exactly that order, and make the brief's answers to the questions it depends on agree with it.` : '');
}

export const HOUSEHOLD_PLAN_NOTE = `\n\nHOUSEHOLD: for each interview also list "household": every member of the household, in the order the form's roster asks for them (if the form says who is listed first, e.g. the head of household, follow it; otherwise the respondent first), with name, age in completed years, sex and relationship to the head (${RELATIONSHIPS.join(', ')}). These are entered into the roster as planned, so they must match the brief and the profile (realistic ages for each relationship, household sizes as the profile describes).`;

export function householdText(members) {
  return members.map((m, i) => `${i + 1}. ${m.name}, ${m.age}, ${m.sex}, ${m.relationship.replace('_', ' ')}`).join('\n');
}

// Returns prefill(session, item) -> the planned answer, or undefined when the plan has
// nothing for this item. today: the interview date (for birth year and month).
export function householdPrefill(form, rosterMap, members, { today = new Date(), rng = makeRng(1) } = {}) {
  if (!rosterMap || !members?.length) return null;
  const byQuestion = new Map(rosterMap.fields.map((f) => [f.question, f]));
  const births = members.map((m) => {
    const month = rng.int(1, 12);
    const year = today.getFullYear() - m.age - (month > today.getMonth() + 1 ? 1 : 0);
    return { year, month };
  });
  // When the roster lists only the other members, member 1 (the respondent) is not in it.
  const offset = rosterMap.othersOnly ? 1 : 0;
  const size = Math.max(0, members.length - offset);
  return (session, item) => {
    if (item.kind === 'repeat') {
      const name = item.ctl.ref.slice(item.ctl.ref.lastIndexOf('/') + 1);
      return name === rosterMap.rosterRepeat ? String(size) : undefined;
    }
    if (rosterMap.sizeQuestion && item.node.localName === rosterMap.sizeQuestion && !inRepeatEntry(form, item.node)) return String(size);
    const f = byQuestion.get(item.node.localName);
    if (!f) return undefined;
    // The member is the entry of the innermost repeat the question is in.
    let entry = null;
    for (let n = item.node.parent; n && n.type === 'element'; n = n.parent) {
      if (form.repeatPaths.has(genericPath(n))) {
        entry = n;
        break;
      }
    }
    if (!entry || !rosterMap.memberRepeats.includes(entry.localName)) return undefined;
    const idx = entry.parent.children.filter((c) => c.type === 'element' && c.localName === entry.localName).indexOf(entry) + offset;
    const m = members[idx];
    if (!m) return undefined;
    switch (f.attribute) {
      case 'name':
        return m.name;
      case 'age':
        return String(m.age);
      case 'sex':
        return f.choices[m.sex];
      case 'relationship':
        return f.choices[m.relationship];
      case 'birth_year':
        return String(births[idx].year);
      case 'birth_month':
        return String(births[idx].month);
    }
    return undefined;
  };
}

function inRepeatEntry(form, node) {
  for (let n = node.parent; n && n.type === 'element'; n = n.parent) if (form.repeatPaths.has(genericPath(n))) return true;
  return false;
}
