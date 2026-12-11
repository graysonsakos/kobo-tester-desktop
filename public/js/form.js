// XForm model + form session (no DOM dependencies, so it can be unit tested in Node).
//
//   const form = new XForm(xmlString);
//   const session = new FormSession(form);
//   session.setValue(node, 'abc'); session.recalculate();
//   session.validateAll(); session.toXML();

import { parseXML, stripWhitespace, serialize, Element } from './xml.js';
import { evalExpr, evaluate, compile, docHooks, toStr, toBool, toNum, formatDate, formatDateTime, parseDate } from './xpath.js';
import { fileNameFromSrc } from './external.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Element names and parents don't change once a node is in a document, so a node's path is
// computed once (this is hot: every bind lookup and relevance check needs it).
const pathCache = new WeakMap();
export function genericPath(node) {
  let p = pathCache.get(node);
  if (p !== undefined) return p;
  const names = [];
  let n = node;
  for (; n && n.type === 'element' && n.name !== '#document'; n = n.parent) names.unshift(n.localName);
  p = '/' + names.join('/');
  if (n && n.name === '#document') pathCache.set(node, p); // only cache attached nodes
  return p;
}

// What a calculation reads: the names it mentions (a superset: function names come along),
// and whether it can change without any of them changing (time, randomness, "..").
const calcRefCache = new Map();
function calcRefs(expr) {
  let r = calcRefCache.get(expr);
  if (!r) {
    r = {
      names: new Set(expr.match(/[A-Za-z_][\w.-]*/g) || []),
      volatile: /\b(now|today|random|uuid|once)\s*\(|\.\.(?!\/)/.test(expr),
    };
    calcRefCache.set(expr, r);
  }
  return r;
}

function normPath(p) {
  return p
    ? p
        .trim()
        .split('/')
        .map((s) => s.replace(/^[^:]+:/, ''))
        .join('/')
    : p;
}

function wrapDocument(root) {
  const doc = new Element('#document');
  doc.appendChild(root);
  return doc;
}

const ITEXT_RE = /^\s*jr:itext\(\s*['"](.*)['"]\s*\)\s*$/;

// Parse a <label>, <hint> or itext <value> element into parts:
//   { text } | { output: expr } | { itext: id } | { itextExpr: expr }
function parseLabelParts(el) {
  if (!el) return null;
  const ref = el.attr('ref');
  if (ref) {
    const m = ITEXT_RE.exec(ref);
    if (m) return [{ itext: m[1] }];
    return [{ output: ref }];
  }
  const parts = [];
  for (const c of el.children) {
    if (c.type === 'text') parts.push({ text: c.value });
    else if (c.localName === 'output') parts.push({ output: c.attr('value') || c.attr('ref') });
    else parts.push({ text: c.textContent });
  }
  return parts;
}

// ---------------------------------------------------------------------------
// XForm: the parsed definition
// ---------------------------------------------------------------------------

export class XForm {
  constructor(xmlString) {
    const html = parseXML(xmlString);
    if (html.localName !== 'html') throw new Error('Not an XForm: root element should be <h:html>');
    const head = html.child('head');
    const body = html.child('body');
    const model = head?.child('model');
    if (!model) throw new Error('Not an XForm: no <model> in <h:head>');

    this.title = head.child('title')?.textContent.trim() || 'Untitled form';
    this.bodyClass = body?.attr('class') || '';
    this.warnings = [];

    // Instances
    this.secondaryInstances = {}; // id -> element (document wrapper created per session)
    this.externalInstances = [];
    let primary = null;
    for (const inst of model.childrenNamed('instance')) {
      const id = inst.attr('id');
      if (!id && !primary) {
        primary = inst.elements[0];
      } else if (id) {
        if (inst.attr('src')) {
          // Loaded from the form's media files (see FormSession `externalData`).
          this.externalInstances.push({ id, src: inst.attr('src'), filename: fileNameFromSrc(inst.attr('src')) });
          continue;
        }
        if (inst.elements[0]) this.secondaryInstances[id] = stripWhitespace(inst.elements[0]);
      }
    }
    if (!primary) throw new Error('XForm has no primary instance');
    this.primary = stripWhitespace(primary);
    this.id = primary.attr('id') || primary.localName;
    this.version = primary.attr('version') || '';

    // Binds
    this.binds = new Map();
    for (const b of model.childrenNamed('bind')) {
      const nodeset = normPath(b.attr('nodeset') || b.attr('ref'));
      if (!nodeset) continue;
      this.binds.set(nodeset, {
        nodeset,
        type: (b.attr('type') || 'string').replace(/^xsd:/, ''),
        relevant: b.attr('relevant'),
        required: b.attr('required'),
        constraint: b.attr('constraint'),
        constraintMsg: b.attr('constraintMsg'),
        requiredMsg: b.attr('requiredMsg'),
        readonly: b.attr('readonly'),
        calculate: b.attr('calculate'),
        preload: b.attr('preload'),
        preloadParams: b.attr('preloadParams'),
      });
    }

    // Setvalue actions (in model and body)
    this.setvalues = [];
    const collectSetvalues = (el) => {
      for (const c of el.elements) {
        if (c.localName === 'setvalue') {
          this.setvalues.push({
            event: c.attr('event') || '',
            ref: normPath(c.attr('ref')),
            value: c.attr('value'),
            text: c.textContent,
          });
        } else collectSetvalues(c);
      }
    };
    collectSetvalues(model);
    if (body) collectSetvalues(body);

    // Itext
    this.itext = {}; // lang -> id -> { default, guidance, image, audio, video, ... } as parts
    this.languages = [];
    this.defaultLanguage = null;
    const itext = model.child('itext');
    if (itext) {
      for (const tr of itext.childrenNamed('translation')) {
        const lang = tr.attr('lang') || 'default';
        this.languages.push(lang);
        if (tr.attr('default') != null && this.defaultLanguage == null) this.defaultLanguage = lang;
        const table = (this.itext[lang] = {});
        for (const t of tr.childrenNamed('text')) {
          const forms = {};
          for (const v of t.childrenNamed('value')) forms[v.attr('form') || 'default'] = parseLabelParts(v);
          table[t.attr('id')] = forms;
        }
      }
    }
    if (!this.defaultLanguage) this.defaultLanguage = this.languages[0] || null;

    // Body
    this.repeatPaths = new Set();
    this.controlsByPath = new Map();
    this.searchFiles = new Set();
    this.usesItemsets = false;
    this.controls = body ? this.parseControls(body) : [];
  }

  parseControls(parent) {
    const out = [];
    for (const el of parent.elements) {
      const kind = el.localName;
      const ref = normPath(el.attr('ref') || el.attr('nodeset') || el.attr('bind'));
      const base = {
        kind,
        ref,
        appearance: (el.attr('appearance') || '').trim(),
        label: parseLabelParts(el.child('label')),
        hint: parseLabelParts(el.child('hint')),
      };
      if (kind === 'group') {
        const repeat = el.child('repeat');
        if (repeat && el.elements.filter((c) => !['label', 'hint'].includes(c.localName)).length === 1) {
          // pyxform pattern: <group ref><label/><repeat nodeset>...</repeat></group>
          out.push(this.parseRepeat(repeat, base.label));
        } else {
          out.push({ ...base, children: this.parseControls(el) });
        }
      } else if (kind === 'repeat') {
        out.push(this.parseRepeat(el, base.label));
      } else if (['input', 'select1', 'select', 'upload', 'range', 'trigger', 'rank', 'textarea', 'secret'].includes(kind)) {
        const ctl = {
          ...base,
          mediatype: el.attr('mediatype'),
          start: el.attr('start'),
          end: el.attr('end'),
          step: el.attr('step'),
          items: el.childrenNamed('item').map((it) => ({
            value: it.child('value')?.textContent.trim() ?? '',
            label: parseLabelParts(it.child('label')),
          })),
          itemset: null,
        };
        const is = el.child('itemset');
        if (is) {
          ctl.itemset = {
            nodeset: is.attr('nodeset'),
            valueRef: is.child('value')?.attr('ref') || 'name',
            labelRef: is.child('label')?.attr('ref') || 'label',
          };
        }
        // select_one_external: pyxform emits <input query="instance('list')/root/item[...]">,
        // with the choices in the form's itemsets.csv media file.
        if (kind === 'input' && el.attr('query')) {
          ctl.kind = 'select1';
          ctl.external = { query: el.attr('query'), list: /instance\(\s*['"]([^'"]+)['"]\s*\)/.exec(el.attr('query'))?.[1] || '' };
          this.usesItemsets = true;
        }
        // search('file', ...) appearance (Collect): choices come from a CSV in the form media.
        const search = /search\s*\(.*\)/.exec(ctl.appearance)?.[0];
        if (search && (kind === 'select1' || kind === 'select')) {
          ctl.search = search;
          const file = /^search\s*\(\s*['"]([^'"]+)['"]/.exec(search)?.[1];
          if (file) this.searchFiles.add(file.replace(/\.csv$/i, '') + '.csv');
        }
        if (ref) this.controlsByPath.set(ref, ctl);
        out.push(ctl);
      }
      // ignore label/hint/setvalue and unknown elements
    }
    return out;
  }

  parseRepeat(el, label) {
    const nodeset = normPath(el.attr('nodeset'));
    this.repeatPaths.add(nodeset);
    return {
      kind: 'repeat',
      ref: nodeset,
      label,
      appearance: (el.attr('appearance') || '').trim(),
      count: el.attr('count'),
      noAddRemove: el.attr('noAddRemove') === 'true()' || el.attr('noAddRemove') === 'true',
      children: this.parseControls(el),
    };
  }

  bind(path) {
    return this.binds.get(path) || null;
  }
}

// ---------------------------------------------------------------------------
// FormSession: one filling of the form
// ---------------------------------------------------------------------------

export class FormSession {
  // externalData: { instanceIdOrFileBaseName: rootElement } built from media files (external.js).
  // itemsets: root element of itemsets.csv (select_one_external), if available.
  constructor(form, { now, random, deviceId = 'kobo-tester-desktop', username = '', language, existingXml, externalData = {}, itemsets = null } = {}) {
    this.bindCache = new WeakMap();
    this.hiddenMemo = new Map();
    this.hiding = new Set();
    this.isHiddenFn = (node) => this.isHidden(node);
    this.inRepeatCache = new WeakMap();
    this.random = random; // optional seeded source for random(); Math.random otherwise
    this.form = form;
    this.now = now || (() => new Date());
    this.deviceId = deviceId;
    this.username = username;
    this.language = language || form.defaultLanguage;
    this.errors = new Map(); // node -> message (only shown after touch/submit)

    // Secondary instances get their own document wrappers (shared, read-only).
    this.instances = {};
    for (const [id, el] of Object.entries(externalData)) this.instances[id] = wrapDocument(el);
    // select_one_external lists: one instance per list_name from itemsets.csv.
    this.externalLists = {};
    if (itemsets) {
      for (const row of itemsets.elements) {
        const list = row.child('list_name')?.value;
        if (!list) continue;
        if (!this.externalLists[list]) this.externalLists[list] = wrapDocument(new Element('root'));
        this.externalLists[list].elements[0].appendChild(row.clone());
      }
    }
    for (const [id, el] of Object.entries(form.secondaryInstances)) this.instances[id] = wrapDocument(el.clone());

    // Primary instance + repeat templates
    const root = form.primary.clone();
    this.doc = wrapDocument(root);
    this.root = root;
    docHooks.set(this.doc, { isHidden: this.isHiddenFn, typeOf: (node) => this.bindFor(node)?.type });
    this.templates = new Map();
    for (const path of form.repeatPaths) {
      const nodes = this.nodesAt(path);
      const tmpl = nodes.find((n) => n.attr('template') !== undefined);
      if (tmpl) {
        const t = tmpl.clone();
        for (const k of Object.keys(t.attrs)) if (k.endsWith('template')) delete t.attrs[k];
        this.templates.set(path, t);
        tmpl.parent.removeChild(tmpl);
      } else if (nodes[0]) {
        this.templates.set(path, nodes[0].clone());
      }
    }
    // Templates of nested repeats live inside outer templates too; strip them.
    for (const t of this.templates.values()) stripTemplates(t);

    if (existingXml) {
      this.loadExisting(existingXml);
    } else {
      this.applyPreloads('start');
      this.runSetvalues('odk-instance-first-load', this.root);
    }
    this.recalculate();
  }

  // ---- lookup -------------------------------------------------------------

  nodesAt(path) {
    const names = path.split('/').filter(Boolean);
    let nodes = [this.doc];
    for (const name of names) nodes = nodes.flatMap((n) => n.elements.filter((c) => c.localName === name));
    return nodes;
  }

  bindFor(node) {
    let b = this.bindCache.get(node);
    if (b === undefined) {
      b = this.form.bind(genericPath(node));
      if (node.parent) this.bindCache.set(node, b);
    }
    return b;
  }

  ctx(node) {
    return {
      node,
      current: node,
      root: this.doc,
      instances: this.instances,
      now: this.now,
      random: this.random,
      choiceName: (value, path) => this.choiceName(value, path, node),
      itext: (id) => this.itextText(id, node),
      pulldata: (...args) => this.pulldata(...args),
    };
  }

  // Is this node of the form non-relevant (itself or a group around it)? Used so that
  // expressions read such nodes as empty, as Collect does. Cached until the data changes.
  // (A relevance condition that ends up reading its own node reads it as relevant.)
  isHidden(node) {
    if (node.type !== 'element') return false;
    const memo = this.hiddenMemo;
    if (memo.has(node)) return !memo.get(node);
    if (this.hiding.has(node)) return false;
    this.hiding.add(node);
    try {
      return !this.isRelevant(node, memo);
    } finally {
      this.hiding.delete(node);
    }
  }

  // The relevance cache, for scans of the form (valid until the data changes).
  relevanceMemo() {
    return this.hiddenMemo;
  }

  dataChanged() {
    if (this.hiddenMemo.size) this.hiddenMemo = new Map();
  }

  // pulldata('file', 'column', 'key_column', key): looks the key up in a CSV loaded from the form media.
  pulldata(instanceId, column, keyColumn, key) {
    const inst = this.instances[instanceId] || this.instances[instanceId.replace(/\.csv$/i, '')];
    if (!inst) throw new Error(`pulldata: no media file "${instanceId}.csv"`);
    // Media instances are read-only, so index each (file, key column) once; first match wins, like Collect.
    if (!this.pulldataIndex) this.pulldataIndex = new Map();
    const indexKey = `${instanceId}\u0000${keyColumn}`;
    let index = this.pulldataIndex.get(indexKey);
    if (!index) {
      index = new Map();
      for (const it of inst.elements[0]?.elements || []) {
        const k = it.child(keyColumn)?.value;
        if (k !== undefined && !index.has(k)) index.set(k, it);
      }
      this.pulldataIndex.set(indexKey, index);
    }
    return index.get(key)?.child(column)?.value ?? '';
  }

  eval(expr, node) {
    return evalExpr(expr, this.ctx(node));
  }

  safeEval(expr, node, fallback, what) {
    try {
      return this.eval(expr, node);
    } catch (e) {
      this.reportExprError(e, expr, node, what);
      return fallback;
    }
  }

  reportExprError(e, expr, node, what) {
    const key = `${genericPath(node)}|${what}|${expr}`;
    if (!this.exprErrors) this.exprErrors = new Map();
    if (!this.exprErrors.has(key)) this.exprErrors.set(key, `${genericPath(node)} (${what}): ${e.message}`);
  }

  // ---- labels -------------------------------------------------------------

  itextForms(id) {
    const tables = this.form.itext;
    return tables[this.language]?.[id] || tables[this.form.defaultLanguage]?.[id] || Object.values(tables).find((t) => t[id])?.[id] || null;
  }

  itextText(id, node, form = 'default') {
    return joinSegments(this.itextSegments(id, node, form));
  }

  itextSegments(id, node, form = 'default') {
    const forms = this.itextForms(id);
    if (!forms) return [];
    const parts = forms[form] || (form === 'default' ? forms.long || forms.short : null);
    return parts ? this.renderSegments(parts, node) : [];
  }

  // Label parts → [{ text }] (label text, may contain markdown/HTML) and [{ value }]
  // (evaluated <output>s, always shown as plain text). Outputs are evaluated against `node`.
  renderSegments(parts, node, form = 'default') {
    const out = [];
    for (const p of parts || []) {
      if (p.text != null) out.push({ text: p.text });
      else if (p.itext != null) out.push(...this.itextSegments(p.itext, node, form));
      else if (p.output != null) out.push({ value: toStr(this.safeEval(p.output, node, '', 'output')) });
    }
    return out;
  }

  // Render label parts into plain text (markup left as written).
  renderParts(parts, node, form = 'default') {
    return joinSegments(this.renderSegments(parts, node, form));
  }

  // Media for a label (image/audio/video file names), if the label uses itext.
  labelMedia(parts) {
    const out = {};
    for (const p of parts || []) {
      if (p.itext == null) continue;
      const forms = this.itextForms(p.itext) || {};
      for (const f of ['image', 'big-image', 'audio', 'video']) {
        if (!forms[f]) continue;
        const src = forms[f].map((x) => x.text || '').join('').trim();
        if (src) out[f] = fileNameFromSrc(src) || src;
      }
    }
    return out;
  }

  guidance(parts, node) {
    for (const p of parts || []) if (p.itext != null) return this.itextText(p.itext, node, 'guidance_hint') || this.itextText(p.itext, node, 'guidance');
    return '';
  }

  // ---- choices ------------------------------------------------------------

  choices(control, node) {
    if (control.external) return this.externalChoices(control, node);
    if (control.search) return this.searchChoices(control, node);
    if (!control.itemset) {
      return control.items.map((it) => ({ value: it.value, label: this.renderParts(it.label, node) || it.value, media: this.labelMedia(it.label) }));
    }
    const { nodeset, valueRef, labelRef } = control.itemset;
    const items = this.itemsetNodes(nodeset, node);
    if (!Array.isArray(items)) return [];
    const out = [];
    for (const item of items) {
      const c = { ...this.ctx(item), current: node };
      let value = '';
      let label = '';
      value = this.itemField(item, valueRef, c, node);
      label = this.itemField(item, labelRef, c, node);
      out.push({ value, label: label || value });
    }
    return out;
  }

  // The items an itemset's nodeset selects. Filters over long lists (e.g. thousands of admin
  // areas) are slow and get evaluated on every recalculation through jr:choice-name(), so the
  // result is cached for as long as the form values the filter reads stay the same. Only
  // filters that read nothing but absolute paths into the form are cached; anything with
  // current(), relative steps out of the item, variables or volatile functions is evaluated
  // every time.
  itemsetNodes(nodeset, node) {
    if (!this._itemsetPlans) {
      this._itemsetPlans = new Map();
      this._itemsetCache = new Map();
    }
    let plan = this._itemsetPlans.get(nodeset);
    if (plan === undefined) {
      plan = null;
      const root = this.root.localName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (/^\s*instance\s*\(/.test(nodeset) && !/current\s*\(|\.\.|\$|random|now\s*\(|today\s*\(|uuid|once\s*\(|pulldata|indexed-repeat/.test(nodeset)) {
        plan = [...new Set(nodeset.match(new RegExp(`/${root}(?:/[\\w.:-]+)+`, 'g')) || [])];
      }
      this._itemsetPlans.set(nodeset, plan);
    }
    if (!plan) return this.safeEval(nodeset, node, [], 'choice filter');
    const key = nodeset + '\u0000' + plan.map((ref) => {
      const v = this.safeEval(ref, node, [], 'choice filter');
      return Array.isArray(v) ? v.map((n) => n.textContent).join('\u0001') : toStr(v);
    }).join('\u0000');
    let items = this._itemsetCache.get(key);
    if (!items) {
      items = this.safeEval(nodeset, node, [], 'choice filter');
      if (this._itemsetCache.size > 2000) this._itemsetCache.clear();
      this._itemsetCache.set(key, items);
    }
    return items;
  }

  // select_one_external: evaluate the query against the list from itemsets.csv.
  externalChoices(control, node) {
    const { query, list } = control.external;
    if (!this.externalLists[list]) {
      this.reportExprError(new Error(`list "${list}" not found in itemsets.csv`), query, node, 'select_one_external');
      return [];
    }
    let items = [];
    try {
      items = evalExpr(query, { ...this.ctx(node), instances: { ...this.instances, [list]: this.externalLists[list] } });
    } catch (e) {
      this.reportExprError(e, query, node, 'select_one_external');
    }
    if (!Array.isArray(items)) return [];
    const field = (item, name) => item.elements.find((e) => e.name === name)?.value;
    return items.map((item) => {
      const value = field(item, 'name') ?? '';
      const label =
        field(item, `label::${this.language}`) ||
        field(item, 'label') ||
        item.elements.find((e) => e.name.startsWith('label::') && e.value)?.value ||
        value;
      return { value, label };
    });
  }

  // Collect's search() appearance:
  //   search('file')                                   all rows
  //   search('file', 'contains'|'matches'|'startsWith'|'endsWith', 'col1,col2', value)
  //   search('file', type, cols, value, 'filter_col', filter_value)
  // Each inline choice is a template: its value names the CSV value column, its label lists
  // the display column(s), and its image (if any) names an image column. Choices whose value
  // is an integer are kept as static choices.
  searchChoices(control, node) {
    const expr = this.expandRefs(control.search);
    let args;
    try {
      const ast = compile(expr);
      if (ast.t !== 'fn') throw new Error('not a search() call');
      args = ast.args.map((a) => toStr(evaluate(a, this.ctx(node))));
    } catch (e) {
      this.reportExprError(e, expr, node, 'search()');
      return [];
    }
    if (![1, 4, 6].includes(args.length)) {
      this.reportExprError(new Error('search() takes 1, 4 or 6 arguments'), expr, node, 'search()');
      return [];
    }
    const file = args[0].replace(/\.csv$/i, '');
    const inst = this.instances[file];
    if (!inst) {
      this.reportExprError(new Error(`no media file "${file}.csv"`), expr, node, 'search()');
      return [];
    }
    const rows = (inst.elements[0]?.elements || []).map((it) => Object.fromEntries(it.elements.map((e) => [e.name, e.value])));
    const type = (args[1] || 'contains').toLowerCase();
    const splitCols = (str) => {
      let parts = str.split(',').map((x) => x.trim()).filter(Boolean);
      if (parts.length === 1 && str.trim().includes(' ')) parts = str.trim().split(/\s+/);
      return parts;
    };
    const queried = args.length >= 4 && args[2].trim() ? splitCols(args[2]) : null;
    const needle = (args[3] ?? '').toLowerCase();
    const like = (v) => {
      v = String(v ?? '').toLowerCase(); // SQLite LIKE is case-insensitive
      if (type === 'matches') return v === needle;
      if (type === 'startswith') return v.startsWith(needle);
      if (type === 'endswith') return v.endsWith(needle);
      return v.includes(needle);
    };
    let matched = rows.filter(
      (r) => (!queried || queried.some((c) => like(r[c]))) && (args.length < 6 || (r[args[4].trim()] ?? '') === args[5])
    );
    if (rows.length && 'sortby' in rows[0]) matched = [...matched].sort((a, b) => Number(a.sortby) - Number(b.sortby));

    const out = [];
    for (const it of control.items) {
      if (/^-?\d+$/.test(it.value.trim())) {
        out.push({ value: it.value, label: this.renderParts(it.label, node) || it.value, media: this.labelMedia(it.label) });
        continue;
      }
      const valueCol = it.value.trim();
      const displayCols = splitCols(this.renderParts(it.label, node));
      const imageCol = this.labelMedia(it.label).image;
      const seen = new Set();
      for (const r of matched) {
        const value = r[valueCol] ?? '';
        if (seen.has(value)) continue;
        seen.add(value);
        let label = displayCols.length ? r[displayCols[0]] ?? '' : '';
        if (displayCols.length > 1) label += displayCols.slice(1).map((c) => ` (${c}: ${r[c] ?? ''})`).join('');
        const choice = { value, label: label.trim() ? label : value };
        if (imageCol && r[imageCol]) choice.media = { image: r[imageCol] };
        out.push(choice);
      }
    }
    return out;
  }

  // Replace ${name} references (not always expanded by pyxform inside appearances) with paths.
  expandRefs(text) {
    return text.replace(/\$\{([^}]+)\}/g, (m, name) => {
      for (const path of this.form.binds.keys()) if (path.endsWith('/' + name.trim())) return ` ${path} `;
      return m;
    });
  }

  // Evaluate an itemset value/label ref; fall back to a plain child lookup for column
  // names that aren't valid XPath (e.g. "label::English (en)" from external CSVs).
  itemField(item, ref, ctx, node) {
    try {
      compile(ref);
    } catch {
      return item.elements.find((e) => e.name === ref)?.value ?? '';
    }
    try {
      return toStr(evalExpr(ref, ctx));
    } catch (e) {
      this.reportExprError(e, ref, node, 'choice');
      return '';
    }
  }

  choiceName(value, path, contextNode) {
    if (value.trim() === '') return '';
    const control = this.form.controlsByPath.get(normPath(path));
    if (!control) return value;
    const node = this.nodesAt(control.ref)[0] || contextNode;
    const choices = this.choices(control, node);
    const label = (v) => choices.find((x) => x.value === v)?.label ?? v;
    // For select_multiple, label every selected value.
    if (control.kind === 'select') return value.split(/\s+/).filter(Boolean).map(label).join(', ');
    return label(value);
  }

  // ---- state --------------------------------------------------------------

  // memo (a Map, optional): reuse ancestors' relevance within one scan of the form, while
  // the data doesn't change.
  isRelevant(node, memo) {
    if (!memo) {
      for (let n = node; n && n !== this.doc; n = n.parent) {
        const b = this.bindFor(n);
        if (b?.relevant && !toBool(this.safeEval(b.relevant, n, true, 'relevant'))) return false;
      }
      return true;
    }
    const chain = [];
    let ok = true;
    for (let n = node; n && n !== this.doc; n = n.parent) {
      if (memo.has(n)) {
        ok = memo.get(n);
        break;
      }
      chain.push(n);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const n = chain[i];
      if (ok) {
        const b = this.bindFor(n);
        if (b?.relevant) {
          // Many sections share a condition (e.g. "consent = yes"). Outside repeats, one
          // that reads only absolute paths gives the same answer wherever it is evaluated.
          const shared = !this.inRepeat(n) && !/(^|[^\w)\]])\.|current\s*\(|position\s*\(/.test(b.relevant.replace(/'[^']*'|"[^"]*"/g, "''"));
          const key = shared ? '\u0000' + b.relevant : null;
          if (shared && memo.has(key)) ok = memo.get(key);
          else {
            ok = toBool(this.safeEval(b.relevant, n, true, 'relevant'));
            if (shared) memo.set(key, ok);
          }
        }
      }
      memo.set(n, ok);
    }
    return ok;
  }

  // Is the node inside a repeat entry? (Cached: a node never moves.)
  inRepeat(node) {
    let r = this.inRepeatCache.get(node);
    if (r === undefined) {
      r = false;
      for (let n = node; n && n.type === 'element' && n.name !== '#document'; n = n.parent) {
        if (this.form.repeatPaths.has(genericPath(n))) {
          r = true;
          break;
        }
      }
      if (node.parent) this.inRepeatCache.set(node, r);
    }
    return r;
  }

  relevantExpr(expr, node) {
    return toBool(this.safeEval(expr, node, true, 'relevant'));
  }

  isRequired(node) {
    const b = this.bindFor(node);
    return !!(b?.required && toBool(this.safeEval(b.required, node, false, 'required')));
  }

  isReadonly(node) {
    const b = this.bindFor(node);
    if (b?.calculate) return true;
    return !!(b?.readonly && toBool(this.safeEval(b.readonly, node, false, 'readonly')));
  }

  typeOf(node) {
    return this.bindFor(node)?.type || 'string';
  }

  setValue(node, value) {
    node.value = value;
    this.recalculate(node.localName);
  }

  // Names of the nodes whose visibility depends on a field with this name (they read as empty
  // while hidden, so calculations reading them must be redone when it changes).
  hiddenByName(name) {
    if (!this.form._hiddenBy) {
      const map = new Map();
      const paths = [...this.form.binds.keys()];
      for (const b of this.form.binds.values()) {
        if (!b.relevant) continue;
        const under = paths.filter((p) => p === b.nodeset || p.startsWith(b.nodeset + '/')).map((p) => p.slice(p.lastIndexOf('/') + 1));
        for (const n of calcRefs(b.relevant).names) {
          if (!map.has(n)) map.set(n, new Set());
          for (const u of under) map.get(n).add(u);
        }
      }
      this.form._hiddenBy = map;
    }
    return this.form._hiddenBy.get(name);
  }

  // Run calculations (several passes so chains settle), repeat counts, etc.
  // changedName: after one answer changed, only calculations that mention it (and then the
  // ones that mention those) are re-run. A change in repeat entries re-runs everything.
  recalculate(changedName) {
    this.dataChanged();
    let dirty = changedName && !this.fullRecalc ? new Set([changedName]) : null;
    const markDirty = (name) => {
      if (!dirty) return;
      dirty.add(name);
      const hidden = this.hiddenByName(name);
      if (hidden) for (const n of hidden) dirty.add(n);
    };
    if (dirty) markDirty(changedName);
    for (let pass = 0; pass < 6; pass++) {
      // Relevance is cached per pass: a calculation that changes it shows up in the next pass.
      if (pass) this.dataChanged();
      const changedNow = new Set();
      let changed = false;
      // Calculations run before repeat counts are synced: a count read from a calculation
      // (e.g. HHsize = count(hhroster)) must be up to date first. Otherwise repeat
      // instances that already hold answers (loaded from a scenario or a synthetic
      // interview) are removed for a stale count and then added back empty.
      for (const node of this.root.descendants()) {
        const b = this.bindFor(node);
        if (!b?.calculate || node.elements.length) continue;
        // Don't regenerate random identifiers on every keystroke.
        if (node.value !== '' && /\b(uuid|random)\s*\(/.test(b.calculate)) continue;
        if (dirty) {
          const r = calcRefs(b.calculate);
          if (!r.volatile) {
            let hit = false;
            for (const n of dirty) if (r.names.has(n)) { hit = true; break; }
            if (!hit) continue;
          }
        }
        const v = this.safeEval(b.calculate, node, '', 'calculation');
        const s = this.formatValue(v, b.type);
        if (s !== node.value) {
          node.value = s;
          changed = true;
          changedNow.add(node.localName);
          markDirty(node.localName); // later calculations in this pass that read it
        }
      }
      if (changed) this.dataChanged();
      if (this.syncRepeatCounts()) {
        // New or removed instances: recalculate everything in the next pass.
        this.dataChanged();
        dirty = null;
        changed = true;
      }
      if (!changed) break;
      // Earlier calculations that read something changed late in the pass.
      if (dirty) {
        dirty = new Set();
        for (const n of changedNow) markDirty(n);
      }
    }
  }

  formatValue(v, type) {
    if (v instanceof Date) {
      if (type === 'date') return formatDate(v);
      if (type === 'dateTime') return formatDateTime(v);
      return toStr(v);
    }
    if (Array.isArray(v)) return toStr(v);
    if (typeof v === 'number') {
      if (Number.isNaN(v) || !Number.isFinite(v)) return '';
      if (type === 'int') return String(Math.trunc(v));
      if (type === 'date') return formatDate(new Date(1970, 0, 1 + Math.floor(v)));
    }
    if (type === 'boolean' && typeof v === 'boolean') return v ? 'true' : 'false';
    return toStr(v);
  }

  syncRepeatCounts() {
    let changed = false;
    const walk = (controls, contextNodes) => {
      for (const c of controls) {
        if (c.kind === 'repeat') {
          for (const ctxNode of contextNodes) {
            const parent = this.repeatParent(c.ref, ctxNode);
            if (!parent) continue;
            if (c.count) {
              const n = Math.max(0, Math.min(200, Math.trunc(toNum(this.safeEval(c.count, parent, 0, 'repeat_count'))) || 0));
              const current = this.repeatInstances(c.ref, parent);
              if (current.length !== n) {
                for (let i = current.length; i < n; i++) this.addRepeat(c.ref, parent, false);
                for (let i = current.length - 1; i >= n; i--) parent.removeChild(current[i]);
                changed = true;
              }
            }
            walk(c.children, this.repeatInstances(c.ref, parent));
          }
        } else if (c.children) {
          walk(c.children, contextNodes);
        }
      }
    };
    walk(this.form.controls, [this.root]);
    return changed;
  }

  // The element that holds the repeat instances for `path`, within the context of ctxNode.
  repeatParent(path, ctxNode) {
    const parentPath = path.slice(0, path.lastIndexOf('/'));
    let n = ctxNode;
    while (n && genericPath(n) !== parentPath && !parentPath.startsWith(genericPath(n) + '/')) n = n.parent;
    if (!n) return null;
    if (genericPath(n) === parentPath) return n;
    const rest = parentPath.slice(genericPath(n).length).split('/').filter(Boolean);
    for (const name of rest) {
      n = n.elements.find((e) => e.localName === name);
      if (!n) return null;
    }
    return n;
  }

  repeatInstances(path, parent) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return parent.elements.filter((e) => e.localName === name);
  }

  addRepeat(path, parent, recalc = true) {
    const tmpl = this.templates.get(path);
    if (!tmpl) throw new Error(`No template for repeat ${path}`);
    const node = tmpl.clone();
    const existing = this.repeatInstances(path, parent);
    if (existing.length) parent.insertAfter(node, existing[existing.length - 1]);
    else {
      // Insert in template order relative to siblings: after the previous sibling in the template parent.
      parent.appendChild(node);
      this.reorderLike(parent, path);
    }
    this.runSetvalues('odk-new-repeat', node);
    if (recalc) this.recalculate();
    return node;
  }

  reorderLike(parent, path) {
    // Keep element order consistent with the form definition's primary instance.
    const def = this.form.primary;
    const parentPath = path.slice(0, path.lastIndexOf('/'));
    const names = parentPath.split('/').filter(Boolean).slice(1);
    let d = def;
    for (const nm of names) d = d?.elements.find((e) => e.localName === nm);
    if (!d) return;
    const order = d.elements.map((e) => e.localName);
    parent.children.sort((a, b) => order.indexOf(a.localName) - order.indexOf(b.localName));
  }

  removeRepeat(node) {
    node.parent.removeChild(node);
    this.recalculate();
  }

  // ---- preloads & setvalue ------------------------------------------------

  applyPreloads(phase) {
    for (const node of this.root.descendants()) {
      const b = this.bindFor(node);
      if (!b?.preload) continue;
      const p = b.preload.replace(/^jr:/, '');
      const params = (b.preloadParams || '').trim();
      if (p === 'timestamp') {
        if (params === phase) node.value = formatDateTime(this.now());
      } else if (phase !== 'start') {
        continue;
      } else if (p === 'date' && params === 'today') {
        node.value = formatDate(this.now());
      } else if (p === 'property') {
        const props = { deviceid: this.deviceId, username: this.username, uri_username: this.username };
        if (params in props) node.value = props[params];
      } else if (p === 'uid') {
        node.value = 'uuid:' + (globalThis.crypto?.randomUUID?.() || String(Math.random()).slice(2));
      }
    }
  }

  runSetvalues(event, scope) {
    for (const sv of this.form.setvalues) {
      if (!sv.event.split(/\s+/).includes(event)) continue;
      const targets = this.nodesAt(sv.ref).filter((n) => n === scope || isDescendant(n, scope));
      for (const t of targets) {
        const v = sv.value ? this.safeEval(sv.value, t, '', 'setvalue') : sv.text;
        t.value = this.formatValue(v, this.typeOf(t));
      }
    }
  }

  // ---- validation ---------------------------------------------------------

  validate(node) {
    if (!this.isRelevant(node)) return null;
    const b = this.bindFor(node);
    const v = node.value;
    if (v.trim() === '') {
      if (this.isRequired(node)) return b?.requiredMsg ? this.renderMessage(b.requiredMsg, node) : 'This field is required.';
      return null;
    }
    const type = b?.type || 'string';
    if (type === 'int' && !/^\s*-?\d+\s*$/.test(v)) return 'Please enter a whole number.';
    if (type === 'decimal' && !/^\s*-?(\d+\.?\d*|\.\d+)\s*$/.test(v)) return 'Please enter a number.';
    if (type === 'date' && !parseDate(v)) return 'Please enter a valid date (YYYY-MM-DD).';
    if (b?.constraint && !toBool(this.safeEval(b.constraint, node, true, 'constraint'))) {
      return b.constraintMsg ? this.renderMessage(b.constraintMsg, node) : 'Value not allowed.';
    }
    return null;
  }

  renderMessage(msg, node) {
    const m = ITEXT_RE.exec(msg);
    return m ? this.itextText(m[1], node) || msg : msg;
  }

  // Validate every question in the form. Returns [{node, path, message}].
  validateAll() {
    const errors = [];
    for (const node of this.root.descendants()) {
      if (node.elements.length) continue;
      const msg = this.validate(node);
      if (msg) errors.push({ node, path: genericPath(node), message: msg });
    }
    return errors;
  }

  // ---- output -------------------------------------------------------------

  finalize() {
    this.applyPreloads('end');
    this.recalculate();
  }

  // Instance XML with non-relevant nodes blanked out (as ODK/Kobo submit it).
  toXML() {
    const out = this.root.clone();
    const walk = (orig, copy) => {
      if (!this.isRelevant(orig)) {
        blank(copy);
        return;
      }
      orig.elements.forEach((c, i) => walk(c, copy.elements[i]));
    };
    walk(this.root, out);
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + serialize(out);
  }

  // Kobo-style JSON: { "group/question": value, "repeat": [ {...}, ... ] }
  toJSON() {
    const result = {};
    const walk = (el, target, prefix) => {
      for (const c of el.elements) {
        const path = genericPath(c);
        const key = prefix ? `${prefix}/${c.localName}` : c.localName;
        if (this.form.repeatPaths.has(path)) {
          if (!target[key]) target[key] = [];
          if (!this.isRelevant(c)) continue;
          const obj = {};
          walk(c, obj, key);
          target[key].push(obj);
        } else if (c.elements.length) {
          walk(c, target, key);
        } else {
          target[key] = this.isRelevant(c) ? c.value : '';
        }
      }
      // Repeats with zero instances still get an (empty) array.
      for (const path of this.form.repeatPaths) {
        if (path.slice(0, path.lastIndexOf('/')) !== genericPath(el)) continue;
        const key = (prefix ? prefix + '/' : '') + path.slice(path.lastIndexOf('/') + 1);
        if (!target[key]) target[key] = [];
      }
    };
    walk(this.root, result, '');
    return result;
  }

  loadExisting(xml) {
    const data = stripWhitespace(parseXML(xml));
    // Copy values onto our tree, creating repeat instances as needed.
    const copy = (src, dst) => {
      const counts = {};
      for (const s of src.elements) {
        const idx = (counts[s.localName] = (counts[s.localName] || 0) + 1) - 1;
        let d = dst.elements.filter((e) => e.localName === s.localName)[idx];
        if (!d) {
          const path = genericPath(dst) + '/' + s.localName;
          if (this.templates.has(path)) d = this.addRepeat(path, dst, false);
          else continue;
        }
        if (s.elements.length) copy(s, d);
        else d.value = s.value;
      }
      // Remove extra repeat instances not present in source
      for (const path of this.form.repeatPaths) {
        if (path.slice(0, path.lastIndexOf('/')) !== genericPath(dst)) continue;
        const name = path.slice(path.lastIndexOf('/') + 1);
        const want = src.elements.filter((e) => e.localName === name).length;
        const have = dst.elements.filter((e) => e.localName === name);
        for (let i = have.length - 1; i >= want; i--) dst.removeChild(have[i]);
      }
    };
    copy(data, this.root);
  }
}

function joinSegments(segs) {
  return segs.map((x) => x.text ?? x.value).join('');
}

function blank(el) {
  if (el.elements.length) el.elements.forEach(blank);
  else el.value = '';
}

function stripTemplates(el) {
  for (const c of [...el.elements]) {
    if (c.attr('template') !== undefined) el.removeChild(c);
    else stripTemplates(c);
  }
}

function isDescendant(node, ancestor) {
  for (let n = node.parent; n; n = n.parent) if (n === ancestor) return true;
  return false;
}
