// Renders a FormSession into the DOM and keeps it in sync as answers change.

import { genericPath } from './form.js';
import { formatDateTime } from './xpath.js';
import { formatLabel, plainLabel } from './format.js';

// Set formatted label HTML only when it changed (keeps selection/focus stable).
function setHtml(el, html) {
  if (el._html !== html) {
    el.innerHTML = html;
    el._html = html;
  }
}
const rich = (text) => formatLabel([{ text: text ?? '' }]);

export const h = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
};

let uid = 0;

export class FormRenderer {
  // mediaUrl(filename) -> URL of a downloaded media file, or null if it isn't available.
  // endScreen: element shown after the last question (the save buttons).
  // onPage(info): called when the current page changes (paged mode).
  constructor(session, container, { onChange, mediaUrl, endScreen, paged = false, onPage } = {}) {
    this.session = session;
    this.endScreen = endScreen || null;
    this.paged = paged;
    this.onPage = onPage || (() => {});
    this.currentKey = null;
    this.mediaUrl = mediaUrl || (() => null);
    this.container = container;
    this.onChange = onChange || (() => {});
    this.touched = new Set();
    this.showAllErrors = false;
    this.render();
  }

  render() {
    this.updaters = [];
    this.questionEls = new Map();
    // Remember which question had focus so typing isn't interrupted by a re-render.
    const active = document.activeElement;
    const activeNode = active && this.container.contains(active) ? this.nodeOfEl?.get(active.closest('.q')) : null;
    const caret = active && typeof active.selectionStart === 'number' ? active.selectionStart : null;
    this.nodeOfEl = new WeakMap();
    this.units = [];
    this.fieldList = 0;
    this.container.replaceChildren(...this.renderControls(this.session.form.controls, this.session.root));
    if (this.endScreen) {
      this.container.append(this.endScreen);
      this.addUnit(this.endScreen, 'end');
    }
    this.container.classList.toggle('paged', this.paged);
    this.update();
    if (this.paged) this.restorePage();
    if (activeNode && this.questionEls.has(activeNode)) {
      const input = this.questionEls.get(activeNode).querySelector('input:not(.choice-filter),select,textarea');
      if (input) {
        input.focus({ preventScroll: true });
        try {
          if (caret != null) input.setSelectionRange(caret, caret);
        } catch {
          /* not supported for this input type */
        }
      }
    }
  }

  // Re-evaluate everything that depends on answers (relevance, labels, calculations, errors).
  update() {
    for (const u of this.updaters) u();
    if (this.paged && this.units) this.ensureVisiblePage();
    this.onChange();
  }

  // ---- pages (Collect / Enketo "pages" style) -------------------------------
  // A page is one question, or one field-list group (or field-list repeat instance),
  // plus an "add another?" prompt after each repeat and the end screen.

  addUnit(el, key) {
    el.classList.add('page-unit');
    this.units.push({ el, key });
  }

  isUnitVisible(u) {
    if (u.el.hidden || u.el.closest('[hidden]')) return false;
    // A field-list page with no relevant questions is skipped.
    if (!u.el.classList.contains('q') && u.key !== 'end' && u.key?.type !== 'add') {
      return [...u.el.querySelectorAll('.q')].some((q) => !q.closest('[hidden]'));
    }
    return true;
  }

  visibleUnits() {
    return this.units.filter((u) => this.isUnitVisible(u));
  }

  sameKey(a, b) {
    if (a === b) return true;
    return !!(a && b && typeof a === 'object' && a.type === 'add' && b.type === 'add' && a.path === b.path && a.parent === b.parent);
  }

  currentUnit() {
    return this.units.find((u) => this.sameKey(u.key, this.currentKey)) || null;
  }

  setPaged(paged) {
    this.paged = paged;
    this.container.classList.toggle('paged', paged);
    if (paged) this.restorePage();
    else this.units.forEach((u) => u.el.classList.remove('current-page'));
  }

  restorePage() {
    const u = this.currentUnit();
    if (u && this.isUnitVisible(u)) this.showUnit(u, { scroll: false });
    else this.ensureVisiblePage();
  }

  // If the current page disappeared (relevance changed, repeat removed), move forward to a visible one.
  ensureVisiblePage() {
    const cur = this.currentUnit();
    if (cur && this.isUnitVisible(cur)) return this.reportPage();
    const idx = cur ? this.units.indexOf(cur) : -1;
    const next = this.units.slice(idx + 1).find((u) => this.isUnitVisible(u)) || [...this.units].reverse().find((u) => this.isUnitVisible(u));
    if (next) this.showUnit(next, { scroll: false });
  }

  showUnit(u, { scroll = true, focus = true } = {}) {
    for (const x of this.units) x.el.classList.toggle('current-page', x === u);
    this.currentKey = u.key;
    if (scroll) {
      const scroller = this.container.closest('.fill-main');
      if (scroller) scroller.scrollTop = 0;
    }
    if (focus) {
      const input = u.el.querySelector('input[type=text]:not(.choice-filter),input[type=number],input[type=date],input[type=time],input[type=datetime-local],textarea');
      if (input && !input.closest('[hidden]')) input.focus({ preventScroll: true });
    }
    this.reportPage();
  }

  reportPage() {
    const vis = this.visibleUnits();
    const cur = this.currentUnit();
    const i = vis.indexOf(cur);
    this.onPage({ index: i, total: vis.length, atStart: i <= 0, atEnd: cur?.key === 'end' });
  }

  // Questions on a page that currently have errors (marks them touched so errors show).
  pageErrors(u) {
    const errs = [];
    const qs = u.el.classList.contains('q') ? [u.el] : [...u.el.querySelectorAll('.q')];
    for (const q of qs) {
      if (q.hidden || q.closest('[hidden]')) continue;
      const node = this.nodeOfEl.get(q);
      if (!node) continue;
      this.touched.add(node);
      const msg = this.session.validate(node);
      if (msg) errs.push({ node, message: msg });
    }
    return errs;
  }

  next() {
    const cur = this.currentUnit();
    if (!cur) return this.ensureVisiblePage();
    const errs = this.pageErrors(cur);
    if (errs.length) {
      this.update();
      return errs; // stay, like Collect/Enketo
    }
    const vis = this.visibleUnits();
    const nxt = vis[vis.indexOf(cur) + 1];
    if (nxt) this.showUnit(nxt);
    return [];
  }

  prev() {
    const vis = this.visibleUnits();
    const prv = vis[vis.indexOf(this.currentUnit()) - 1];
    if (prv) this.showUnit(prv);
  }

  goToNode(node) {
    const qel = this.questionEls.get(node);
    const u = qel && this.units.find((x) => x.el === qel || x.el.contains(qel));
    if (u) this.showUnit(u, { focus: false });
  }

  // Where to continue after loading a test scenario: the first open (visible, editable,
  // unanswered) question after the last loaded answer; otherwise the first open one.
  resumePoint(loaded = []) {
    const set = new Set(loaded);
    const entries = [...this.questionEls]
      .filter(([n, el]) => n.parent && el.isConnected && !el.hidden && !el.closest('[hidden]'))
      .sort((a, b) => (a[1].compareDocumentPosition(b[1]) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    let last = -1;
    entries.forEach(([n], i) => {
      if (set.has(n)) last = i;
    });
    const open = ([n]) => n.value === '' && !this.session.isReadonly(n);
    return entries.slice(last + 1).find(open)?.[0] || entries.slice(0, last + 1).find(open)?.[0] || null;
  }

  // Labels for a "jump to" menu: [{ index, label }]
  pageList() {
    return this.visibleUnits().map((u, index) => {
      if (u.key === 'end') return { index, label: '— End of form —' };
      if (u.key?.type === 'add') return { index, label: `+ Add another (${u.el.dataset.label || 'item'})` };
      const lbl = u.el.querySelector('.label-text, .group-label');
      return { index, label: (lbl?.textContent || u.el.dataset.path || '').trim().slice(0, 90) };
    });
  }

  goToIndex(i) {
    const u = this.visibleUnits()[i];
    if (u) this.showUnit(u);
  }

  changed(node, value, { structural = false } = {}) {
    this.touched.add(node);
    const before = this.repeatSignature();
    this.session.setValue(node, value);
    // jr:count may have added/removed repeat instances: rebuild the DOM in that case.
    if (structural || this.repeatSignature() !== before) this.render();
    else this.update();
  }

  repeatSignature() {
    return [...this.session.form.repeatPaths].map((p) => this.session.nodesAt(p).length).join(',');
  }

  // Resolve a control's absolute ref within the current repeat context.
  resolve(ref, contextNode) {
    const ctxPath = genericPath(contextNode);
    if (ref === ctxPath) return contextNode;
    if (ref.startsWith(ctxPath + '/')) {
      let n = contextNode;
      for (const name of ref.slice(ctxPath.length + 1).split('/')) {
        n = n?.elements.find((e) => e.localName === name);
      }
      if (n) return n;
    }
    return this.session.nodesAt(ref)[0] || null;
  }

  label(parts, node, cls = 'label') {
    const el = h('div', { class: cls });
    this.updaters.push(() => setHtml(el, formatLabel(this.session.renderSegments(parts, node))));
    return el;
  }

  media(parts, { small = false, media } = {}) {
    const m = media || this.session.labelMedia(parts);
    const out = [];
    const image = m['image'] || m['big-image'];
    for (const [kind, file] of [['image', image], ['audio', m.audio], ['video', m.video]]) {
      if (!file) continue;
      const url = this.mediaUrl(file);
      if (!url) {
        out.push(h('div', { class: 'media-note' }, `Missing ${kind} file: ${file}`));
      } else if (kind === 'image') {
        const img = h('img', { src: url, alt: file, class: small ? 'choice-img' : 'label-img', loading: 'lazy' });
        out.push(m['big-image'] && !small ? h('a', { href: this.mediaUrl(m['big-image']) || url, target: '_blank' }, img) : img);
      } else {
        out.push(h(kind, { src: url, controls: true, preload: 'none', class: 'label-' + kind }));
      }
    }
    return out.length ? h('div', { class: 'media' }, out) : null;
  }

  renderControls(controls, contextNode) {
    const out = [];
    for (const c of controls) {
      const el = c.kind === 'group' ? this.renderGroup(c, contextNode) : c.kind === 'repeat' ? this.renderRepeat(c, contextNode) : this.renderQuestion(c, contextNode);
      if (el) out.push(el);
    }
    return out;
  }

  renderGroup(c, contextNode) {
    const node = c.ref ? this.resolve(c.ref, contextNode) : null;
    const isFieldList = /\bfield-list\b/.test(c.appearance);
    const el = h('fieldset', { class: 'group' + (c.label ? '' : ' unlabeled') + (isFieldList ? ' field-list' : '') });
    if (c.label) el.append(h('legend', {}, this.label(c.label, node || contextNode, 'group-label')));
    // A field-list group is one page; everything inside it shows together.
    if (isFieldList && !this.fieldList) this.addUnit(el, node || el);
    if (isFieldList) this.fieldList++;
    // Groups don't change the repeat context; only repeat instances do.
    el.append(...this.renderControls(c.children, contextNode));
    if (isFieldList) this.fieldList--;
    if (node) this.updaters.push(() => (el.hidden = !this.session.isRelevant(node)));
    return el;
  }

  renderRepeat(c, contextNode) {
    const s = this.session;
    const parent = s.repeatParent(c.ref, contextNode);
    if (!parent) return null;
    const instances = s.repeatInstances(c.ref, parent);
    const fixed = !!c.count || c.noAddRemove;
    const wrap = h('section', { class: 'repeat' });
    const head = h('div', { class: 'repeat-head' });
    if (c.label) head.append(this.label(c.label, instances[0] || parent, 'group-label'));
    head.append(h('span', { class: 'muted' }, c.count ? `${instances.length} (set by repeat count)` : `${instances.length}`));
    wrap.append(head);

    instances.forEach((inst, i) => {
      const card = h('div', { class: 'repeat-instance' });
      card._inst = inst;
      const title = h('div', { class: 'repeat-title' }, h('span', {}, `#${i + 1}`));
      if (!fixed) {
        title.append(
          h('button', {
            class: 'link danger',
            type: 'button',
            onclick: () => {
              if (!confirm(`Remove #${i + 1}?`)) return;
              s.removeRepeat(inst);
              this.render();
            },
          }, 'Remove')
        );
      }
      const instFieldList = /\bfield-list\b/.test(c.appearance) && !this.fieldList;
      if (instFieldList) {
        this.addUnit(card, inst);
        this.fieldList++;
      }
      card.append(title, ...this.renderControls(c.children, inst));
      if (instFieldList) this.fieldList--;
      this.updaters.push(() => (card.hidden = !s.isRelevant(inst)));
      wrap.append(card);
    });

    if (!fixed) {
      const name = c.label ? plainLabel(s.renderSegments(c.label, parent)) || 'item' : 'item';
      const prompt = h('div', { class: 'add-repeat', 'data-label': name },
        h('div', { class: 'paged-only add-repeat-question' }, `Add ${instances.length ? 'another' : 'a'} “${name}”?`),
        h('button', {
          class: 'secondary',
          type: 'button',
          onclick: () => {
            const inst = s.addRepeat(c.ref, parent);
            this.render();
            // In pages mode, go to the first page of the new instance.
            if (this.paged) {
              const first = this.units.find((u) => this.isUnitVisible(u) && u.el.closest('.repeat-instance')?._inst === inst);
              if (first) this.showUnit(first);
            }
          },
        }, '+ Add ', name),
        h('div', { class: 'paged-only muted add-repeat-skip' }, 'Or press Next to continue.')
      );
      if (!this.fieldList) this.addUnit(prompt, { type: 'add', path: c.ref, parent });
      wrap.append(prompt);
    }
    // Hide the whole repeat if its own relevance is false (checked on the first instance or template).
    this.updaters.push(() => {
      const first = s.repeatInstances(c.ref, parent)[0];
      const bind = s.form.bind(c.ref);
      if (!bind?.relevant) return;
      // With no instances, evaluate the repeat's relevance against its parent.
      wrap.hidden = first ? !s.isRelevant(first) : !s.isRelevant(parent) || !s.relevantExpr(bind.relevant, parent);
    });
    return wrap;
  }

  renderQuestion(c, contextNode) {
    const s = this.session;
    const node = this.resolve(c.ref, contextNode);
    if (!node) return h('div', { class: 'q warn' }, `Missing instance node for ${c.ref}`);
    const bind = s.bindFor(node) || {};
    const type = bind.type || 'string';
    const id = `q${++uid}`;
    const isNote = c.kind === 'input' && bind.readonly && !bind.calculate && node.value === '' && type === 'string';

    const wrap = h('div', { class: `q q-${c.kind} t-${type}${isNote ? ' note' : ''}`, 'data-path': genericPath(node) });
    const labelRow = h('label', { class: 'q-label', for: id });
    const labelText = this.label(c.label, node, 'label-text');
    const req = h('span', { class: 'req', title: 'Required' }, '*');
    labelRow.append(labelText, req);
    wrap.append(labelRow);
    const media = this.media(c.label);
    if (media) wrap.append(media);
    if (c.hint) wrap.append(this.label(c.hint, node, 'hint'));
    const guidance = s.guidance(c.hint, node);
    if (guidance) {
      const g = h('div');
      setHtml(g, rich(guidance));
      wrap.append(h('details', { class: 'guidance' }, h('summary', {}, 'Guidance'), g));
    }

    if (!isNote) {
      const widget = this.widget(c, node, type, id);
      wrap.append(widget);
    }
    const err = h('div', { class: 'error', role: 'alert' });
    const meta = h('div', { class: 'q-meta' }, h('code', {}, genericPath(node).split('/').pop()), type !== 'string' ? ` · ${type}` : '', bind.calculate ? ' · calculated' : '');
    wrap.append(err, meta);

    this.questionEls.set(node, wrap);
    this.nodeOfEl.set(wrap, node);
    if (!this.fieldList) this.addUnit(wrap, node);
    this.updaters.push(() => {
      const relevant = s.isRelevant(node);
      wrap.hidden = !relevant;
      if (!relevant) return;
      req.hidden = !s.isRequired(node);
      const msg = this.touched.has(node) || this.showAllErrors ? s.validate(node) : null;
      setHtml(err, msg ? rich(msg) : '');
      wrap.classList.toggle('invalid', !!msg);
    });
    return wrap;
  }

  widget(c, node, type, id) {
    const s = this.session;
    const readonly = () => s.isReadonly(node);
    const set = (v) => this.changed(node, v);

    // Selects ---------------------------------------------------------------
    if (c.kind === 'select1' || c.kind === 'select') {
      const multi = c.kind === 'select';
      const app = c.appearance;
      const box = h('div', { class: 'choices' + (/horizontal|likert|columns/.test(app) ? ' horizontal' : '') });
      let lastKey = null;
      const draw = () => {
        const choices = s.choices(c, node);
        const key = choices.map((x) => x.value + '\u0001' + x.label).join('\u0002') + '|' + node.value + '|' + readonly();
        if (key === lastKey) return;
        lastKey = key;
        const selected = node.value.split(/\s+/).filter(Boolean);
        if (!multi && /\bminimal\b/.test(app)) {
          const sel = h('select', { id, disabled: readonly(), onchange: (e) => set(e.target.value) }, h('option', { value: '' }, '—'));
          for (const ch of choices) sel.append(h('option', { value: ch.value, selected: selected.includes(ch.value) }, plainLabel([{ text: ch.label }])));
          box.replaceChildren(sel);
          return;
        }
        const name = id + '-opts';
        const children = [
          ...choices.map((ch) => {
            const input = h('input', {
              type: multi ? 'checkbox' : 'radio',
              name,
              value: ch.value,
              checked: selected.includes(ch.value),
              disabled: readonly(),
              onchange: () => {
                if (multi) {
                  const vals = [...box.querySelectorAll('input:checked')].map((i) => i.value);
                  set(vals.join(' '));
                } else set(ch.value);
              },
            });
            const text = h('span', { class: 'choice-label' });
            setHtml(text, rich(ch.label));
            return h('label', { class: 'choice' }, input, text, ch.media && Object.keys(ch.media).length ? this.media(null, { small: true, media: ch.media }) : null);
          }),
          !multi && node.value && !readonly() ? h('button', { type: 'button', class: 'link clear', onclick: () => set('') }, 'Clear') : null,
          choices.length === 0 ? h('div', { class: 'muted' }, c.itemset ? 'No choices (check the choice filter / earlier answers)' : 'No choices') : null,
        ];
        box.replaceChildren(...children.filter(Boolean));
        // Filter box for long lists (e.g. from CSV files) and autocomplete / search appearances.
        filter.hidden = !(choices.length > 15 || /\bautocomplete\b|\bsearch\b(?!\s*\()/.test(app));
        applyFilter();
      };
      const filter = h('input', { type: 'search', class: 'choice-filter', placeholder: 'Type to filter choices…', hidden: true, oninput: () => applyFilter() });
      const applyFilter = () => {
        const q = filter.value.trim().toLowerCase();
        for (const lab of box.querySelectorAll('label.choice')) lab.hidden = !!q && !lab.textContent.toLowerCase().includes(q);
      };
      this.updaters.push(draw);
      return h('div', {}, filter, box);
    }

    if (c.kind === 'trigger') {
      const cb = h('input', { type: 'checkbox', id, onchange: (e) => set(e.target.checked ? 'OK' : '') });
      this.updaters.push(() => (cb.checked = node.value !== ''));
      return h('label', { class: 'choice' }, cb, h('span', {}, 'OK'));
    }

    if (c.kind === 'range') {
      const start = Number(c.start ?? 0);
      const end = Number(c.end ?? 10);
      const step = Number(c.step ?? 1);
      const out = h('output', {}, '');
      const r = h('input', { type: 'range', id, min: Math.min(start, end), max: Math.max(start, end), step, oninput: (e) => (out.textContent = e.target.value), onchange: (e) => set(e.target.value) });
      this.updaters.push(() => {
        if (document.activeElement !== r) r.value = node.value || start;
        out.textContent = node.value || '(not set)';
      });
      return h('div', { class: 'range' }, r, out);
    }

    if (c.kind === 'upload') {
      const f = h('input', { type: 'file', id, accept: c.mediatype || undefined, onchange: (e) => set(e.target.files[0]?.name || '') });
      const cur = h('div', { class: 'muted' });
      this.updaters.push(() => (cur.textContent = node.value ? `Selected: ${node.value} (file name only is recorded)` : ''));
      return h('div', {}, f, cur);
    }

    if (c.kind === 'rank') {
      const box = h('ol', { class: 'rank' });
      const draw = () => {
        const choices = s.choices(c, node);
        let order = node.value.split(/\s+/).filter(Boolean);
        if (!order.length) order = choices.map((x) => x.value);
        const labelOf = (v) => choices.find((x) => x.value === v)?.label ?? v;
        box.replaceChildren(
          ...order.map((v, i) =>
            h('li', {}, h('span', {}, labelOf(v)),
              h('button', { type: 'button', class: 'link', disabled: i === 0, onclick: () => { const o = [...order]; [o[i - 1], o[i]] = [o[i], o[i - 1]]; set(o.join(' ')); } }, '↑'),
              h('button', { type: 'button', class: 'link', disabled: i === order.length - 1, onclick: () => { const o = [...order]; [o[i + 1], o[i]] = [o[i], o[i + 1]]; set(o.join(' ')); } }, '↓'))
          )
        );
      };
      this.updaters.push(draw);
      return box;
    }

    // Text-like inputs ---------------------------------------------------------
    let input;
    let toModel = (v) => v;
    let fromModel = (v) => v;
    const app = c.appearance;
    if (type === 'int') input = h('input', { type: 'number', step: '1', inputmode: 'numeric' });
    else if (type === 'decimal') input = h('input', { type: 'number', step: 'any', inputmode: 'decimal' });
    else if (type === 'date') {
      input = h('input', { type: /month-year/.test(app) ? 'month' : 'date' });
      if (/month-year/.test(app)) {
        toModel = (v) => (v ? `${v}-01` : '');
        fromModel = (v) => v.slice(0, 7);
      }
    } else if (type === 'time') {
      input = h('input', { type: 'time', step: '1' });
      const tz = formatDateTime(new Date()).slice(-6);
      toModel = (v) => (v ? `${v.length === 5 ? v + ':00' : v}.000${tz}` : '');
      fromModel = (v) => v.slice(0, 8);
    } else if (type === 'dateTime') {
      input = h('input', { type: 'datetime-local', step: '1' });
      toModel = (v) => (v ? formatDateTime(new Date(v)) : '');
      fromModel = (v) => (v ? v.slice(0, 19) : '');
    } else if (/multiline/.test(app)) input = h('textarea', { rows: 3 });
    else {
      input = h('input', { type: 'text' });
      if (type === 'geopoint') input.placeholder = 'latitude longitude [altitude accuracy]';
      if (type === 'geotrace' || type === 'geoshape') input.placeholder = 'lat lon 0 0; lat lon 0 0; ...';
      if (type === 'barcode') input.placeholder = 'Type or paste the barcode value';
    }
    input.id = id;
    input.addEventListener('input', () => {
      // Keep calculations live while typing, without re-rendering the input itself.
      this.touched.delete(node);
      const before = this.repeatSignature();
      s.setValue(node, toModel(input.value));
      if (this.repeatSignature() !== before) this.render();
      else this.update();
    });
    input.addEventListener('change', () => this.changed(node, toModel(input.value)));
    this.updaters.push(() => {
      input.readOnly = readonly();
      if (document.activeElement !== input) {
        const v = fromModel(node.value);
        if (input.value !== v) input.value = v;
      }
    });

    if (type === 'geopoint' && navigator.geolocation) {
      const btn = h('button', {
        type: 'button',
        class: 'secondary small',
        onclick: () => {
          btn.disabled = true;
          btn.textContent = 'Locating…';
          navigator.geolocation.getCurrentPosition(
            (p) => {
              btn.disabled = false;
              btn.textContent = 'Use my location';
              const { latitude, longitude, altitude, accuracy } = p.coords;
              this.changed(node, `${latitude} ${longitude} ${altitude ?? 0} ${accuracy ?? 0}`);
            },
            (e) => {
              btn.disabled = false;
              btn.textContent = 'Use my location';
              alert('Could not get location: ' + e.message);
            },
            { enableHighAccuracy: true, timeout: 15000 }
          );
        },
      }, 'Use my location');
      return h('div', { class: 'row' }, input, btn);
    }
    return input;
  }

  // Show all errors and scroll to the first one.
  revealErrors(errors) {
    this.showAllErrors = true;
    this.update();
    const first = errors.find((e) => this.questionEls.get(e.node) && !this.questionEls.get(e.node).hidden);
    if (first) {
      const el = this.questionEls.get(first.node);
      if (this.paged) this.goToNode(first.node);
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.querySelector('input:not(.choice-filter),select,textarea')?.focus({ preventScroll: true });
    }
  }

  scrollTo(node) {
    if (this.paged) this.goToNode(node);
    const el = this.questionEls.get(node);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

