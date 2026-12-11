// Test scenarios: saved sets of answers that can be loaded into a form again,
// including into a newer version of it (in the spirit of Survey Solutions
// Designer's tester scenarios).
//
// A scenario is instance XML holding only the answers someone actually gave:
// empty questions, calculations, preloads (start, end, deviceid…) and meta are
// left out. Loading matches questions by path, and when a question has moved
// (e.g. into another group in the new version) by its name, which XLSForm keeps
// unique. Repeats get as many instances as the scenario has. Anything that can't be
// applied cleanly is reported, so testers can see what changed in the form.

import { genericPath } from './form.js';
import { parseXML, stripWhitespace, serialize } from './xml.js';

const TOP = '__top'; // pseudo-section: questions that are not inside a group or repeat

// The form's <meta> block (instanceID, instanceName, deprecatedID…).
function isMeta(node) {
  return genericPath(node).split('/')[2] === 'meta';
}

// Leaves that hold answers (not calculations or preloads).
function isAnswerNode(session, node) {
  if (node.elements.length) return false;
  if (isMeta(node)) return false;
  const b = session.bindFor(node);
  return !(b?.calculate || b?.preload);
}

// Calculations using random() (e.g. randomly selecting a household member or a
// module): their values are saved with the scenario so a reload follows the same
// branch. They're marked with an attribute and not counted as answers.
const SEED_ATTR = 'kt-random';
function isRandomNode(session, node) {
  return !node.elements.length && /\brandom\s*\(/.test(session.bindFor(node)?.calculate || '');
}

// Paths in the form definition, and a name → path index for questions that move.
function formIndex(session) {
  const paths = new Set();
  const byName = new Map();
  const ambiguous = new Set();
  const walk = (el, base) => {
    for (const c of el.elements) {
      const p = `${base}/${c.localName}`;
      if (!paths.has(p)) {
        paths.add(p);
        if (byName.has(c.localName)) ambiguous.add(c.localName);
        else byName.set(c.localName, p);
      }
      walk(c, p);
    }
  };
  // The live instance plus repeat templates (repeats may have no instances yet).
  walk(session.root, genericPath(session.root));
  for (const [path, tmpl] of session.templates) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (!paths.has(path)) {
      paths.add(path);
      if (byName.has(name) && byName.get(name) !== path) ambiguous.add(name);
      else byName.set(name, path);
    }
    walk(tmpl, path);
  }
  for (const n of ambiguous) byName.delete(n);
  // Paths that are groups (they contain something), including groups whose only
  // content is a repeat that has no instances yet, so they look empty in the instance.
  const groups = new Set();
  for (const p of paths) groups.add(p.slice(0, p.lastIndexOf('/')));
  return { paths, byName, groups };
}

// Top-level sections of the form (groups, repeats, and "other questions").
export function formSections(session) {
  const labels = new Map();
  for (const c of session.form.controls) if (c.ref) labels.set(c.ref, c.label);
  const out = [];
  let hasTop = false;
  for (const el of session.root.elements) {
    if (out.some((s) => s.name === el.localName)) continue;
    if (isMeta(el)) continue;
    const path = genericPath(el);
    const isRepeat = session.form.repeatPaths.has(path);
    if (!isRepeat && !el.elements.length) {
      hasTop = true;
      continue;
    }
    const label = labels.has(path) ? session.renderParts(labels.get(path), el).trim() : '';
    out.push({ name: el.localName, label: label || el.localName, repeat: isRepeat });
  }
  // Top-level repeats with no entries yet.
  const rootPath = genericPath(session.root);
  for (const path of session.form.repeatPaths) {
    const name = path.slice(rootPath.length + 1);
    if (path.startsWith(rootPath + '/') && !name.includes('/') && !out.some((x) => x.name === name)) {
      const label = labels.has(path) ? session.renderParts(labels.get(path), session.root).trim() : '';
      out.push({ name, label: label || name, repeat: true });
    }
  }
  if (hasTop) out.unshift({ name: TOP, label: 'Questions outside groups', repeat: false });
  return out;
}

// Number of answers per section and repeat instances in the current session.
export function sectionStats(session) {
  const stats = {};
  const answered = (el) => (el.elements.length ? el.elements.reduce((n, c) => n + answered(c), 0) : el.value !== '' && session.isRelevant(el) && isAnswerNode(session, el) ? 1 : 0);
  for (const el of session.root.elements) {
    if (isMeta(el)) continue;
    const path = genericPath(el);
    const key = !session.form.repeatPaths.has(path) && !el.elements.length ? TOP : el.localName;
    const s = (stats[key] ||= { answers: 0, instances: 0 });
    s.answers += answered(el);
    if (session.form.repeatPaths.has(path)) s.instances++;
  }
  return stats;
}

// Capture the session's answers (optionally only some sections).
export function captureScenario(session, { sections } = {}) {
  const keep = sections ? new Set(sections) : null;
  const data = stripWhitespace(parseXML(session.toXML())); // non-relevant answers blanked
  // Prune: drop unselected sections, meta, calculations, preloads and empty answers.
  // Repeat instances are kept even if empty, so the number of instances survives.
  // (The copy has the same structure as session.root, so children line up by index.)
  const prune = (copyEl, liveEl, top) => {
    for (let i = copyEl.elements.length - 1; i >= 0; i--) {
      const c = copyEl.elements[i];
      const live = liveEl.elements[i];
      const isRepeat = session.form.repeatPaths.has(genericPath(live));
      if (top) {
        const key = !isRepeat && !live.elements.length ? TOP : live.localName;
        if (isMeta(live) || (keep && !keep.has(key))) {
          copyEl.removeChild(c);
          continue;
        }
      }
      if (live.elements.length) {
        prune(c, live, false);
        if (!c.elements.length && !isRepeat) copyEl.removeChild(c);
      } else if (c.value !== '' && isRandomNode(session, live)) {
        c.attrs[SEED_ATTR] = '1';
      } else if (!isAnswerNode(session, live) || c.value === '') {
        copyEl.removeChild(c);
      }
    }
  };
  prune(data, session.root, true);
  for (const k of Object.keys(data.attrs)) if (k !== 'id' && k !== 'version' && !k.startsWith('xmlns')) delete data.attrs[k];
  return { xml: serialize(data), ...summarizeScenario(serialize(data)) };
}

// Counts for display: answers, and instances per repeat (by name).
export function summarizeScenario(xml) {
  const data = stripWhitespace(parseXML(xml));
  let answers = 0;
  const repeats = {};
  const walk = (el, depth) => {
    const seen = {};
    for (const c of el.elements) {
      if (depth === 0 && c.localName === 'meta') continue;
      seen[c.localName] = (seen[c.localName] || 0) + 1;
      if (c.elements.length) walk(c, depth + 1);
      else if (c.value !== '' && c.attr(SEED_ATTR) == null) answers++;
    }
    for (const [name, n] of Object.entries(seen)) if (n > 1) repeats[name] = Math.max(repeats[name] || 0, n);
  };
  walk(data, 0);
  return { answers, repeats, formId: data.attr('id') || '', formVersion: data.attr('version') || '' };
}

// Apply a scenario to a session (on top of whatever is already answered).
// Repeats that appear in the scenario get exactly the scenario's instances.
export function applyScenario(session, xml) {
  const src = stripWhitespace(parseXML(xml));
  const index = formIndex(session);
  const repeatPaths = session.form.repeatPaths;
  const report = { applied: 0, skippedCalculated: 0, missing: [], moved: [], movedIntoRepeat: [], invalid: [], constraint: [], notRelevant: [], repeats: {}, loaded: [] };
  const srcPath = (el) => {
    const parts = [];
    for (let n = el; n && n.parent; n = n.parent) parts.unshift(n.localName);
    return parts.join('/');
  };

  // Find (or reach) the container for `parentPath`, starting near `from`.
  const containerFor = (parentPath, from) => {
    let n = from;
    while (n && !(parentPath === genericPath(n) || parentPath.startsWith(genericPath(n) + '/'))) n = n.parent;
    if (!n) return null;
    const rest = parentPath.slice(genericPath(n).length).split('/').filter(Boolean);
    for (const name of rest) {
      const p = genericPath(n) + '/' + name;
      if (repeatPaths.has(p)) return { intoRepeat: true }; // which instance? ambiguous
      n = n.elements.find((e) => e.localName === name);
      if (!n) return null;
    }
    return n;
  };

  const apply = (srcEl, dst) => {
    const idx = {};
    const repeatsHere = new Map(); // path -> { container, count }
    for (const s of srcEl.elements) {
      if (srcEl === src && s.localName === 'meta') continue;
      let path = genericPath(dst) + '/' + s.localName;
      let container = dst;
      if (!index.paths.has(path)) {
        const alt = index.byName.get(s.localName);
        if (!alt) {
          if (s.elements.length || s.value !== '') report.missing.push(srcPath(s));
          continue;
        }
        const c = containerFor(alt.slice(0, alt.lastIndexOf('/')), dst);
        if (!c || c.intoRepeat) {
          (c?.intoRepeat ? report.movedIntoRepeat : report.missing).push(srcPath(s));
          continue;
        }
        container = c;
        path = alt;
        report.moved.push({ name: s.localName, from: srcPath(s), to: alt.split('/').slice(2).join('/') });
      }
      let d;
      if (repeatPaths.has(path)) {
        const key = path + '@' + (container === dst ? '' : genericPath(container));
        const i = (idx[key] = (idx[key] ?? -1) + 1);
        d = session.repeatInstances(path, container)[i] || session.addRepeat(path, container, false);
        const r = repeatsHere.get(path) || { container, count: 0 };
        r.count = i + 1;
        repeatsHere.set(path, r);
      } else {
        d = container.elements.find((e) => e.localName === s.localName);
      }
      if (!d) {
        report.missing.push(srcPath(s));
        continue;
      }
      if (repeatPaths.has(path)) {
        apply(s, d); // a repeat instance (possibly with nothing filled in yet)
      } else if (s.elements.length) {
        if (!d.elements.length && !index.groups.has(path)) report.missing.push(srcPath(s)); // was a group, now a question
        else apply(s, d);
      } else if (d.elements.length || index.groups.has(path)) {
        if (s.value !== '') report.missing.push(srcPath(s)); // was a question, now a group
      } else if (s.attr(SEED_ATTR) != null || (s.value !== '' && isRandomNode(session, d))) {
        // Random draws (marked in saved scenarios; any saved value in full instance XML,
        // e.g. a synthetic interview) are kept so the entry follows the same branch.
        // recalculate() keeps an existing random value.
        if (isRandomNode(session, d)) d.value = s.value;
      } else if (!isAnswerNode(session, d)) {
        report.skippedCalculated++;
      } else {
        d.value = s.value;
        if (s.value !== '') {
          report.applied++;
          report.loaded.push(d);
        }
      }
    }
    // Repeats in the scenario replace the existing instances.
    for (const [path, { container, count }] of repeatsHere) {
      const inst = session.repeatInstances(path, container);
      for (let i = inst.length - 1; i >= count; i--) container.removeChild(inst[i]);
      const name = path.slice(path.lastIndexOf('/') + 1);
      report.repeats[name] = Math.max(report.repeats[name] || 0, count);
    }
  };
  apply(src, session.root);
  session.recalculate();

  // Check what was loaded against the (possibly new) form.
  for (const node of report.loaded) {
    if (!node.parent || !isDescendantOf(node, session.root)) continue; // removed by a repeat count
    const name = genericPath(node).split('/').slice(2).join('/');
    if (!session.isRelevant(node)) {
      report.notRelevant.push(name);
      continue;
    }
    const ctl = session.form.controlsByPath.get(genericPath(node));
    if (ctl && (ctl.kind === 'select1' || ctl.kind === 'select') && !ctl.search) {
      const values = ctl.kind === 'select' ? node.value.split(/\s+/).filter(Boolean) : [node.value];
      let options = new Set(session.choices(ctl, node).map((c) => c.value));
      let bad = values.filter((v) => !options.has(v));
      if (bad.length) {
        // Choice filters can depend on the answer itself (e.g. "hide 'spouse' once a
        // spouse is listed"), so check again as it was when it was answered: without it.
        const saved = node.value;
        node.value = '';
        session.recalculate();
        options = new Set(session.choices(ctl, node).map((c) => c.value));
        node.value = saved;
        session.recalculate();
        bad = values.filter((v) => !options.has(v));
      }
      if (bad.length) {
        // Leave out choices that no longer exist (keep the others of a select_multiple).
        report.invalid.push({ name, value: bad.join(' ') });
        session.setValue(node, values.filter((v) => options.has(v)).join(' '));
        if (!node.value) continue;
      }
    }
    const msg = session.validate(node);
    if (msg) report.constraint.push({ name, message: msg.replace(/<[^>]+>/g, '') });
  }
  return report;
}

function isDescendantOf(node, ancestor) {
  for (let n = node.parent; n; n = n.parent) if (n === ancestor) return true;
  return false;
}

// Plain-language summary lines for the load report.
export function describeReport(r) {
  const lines = [];
  const list = (a, n = 6) => a.slice(0, n).join(', ') + (a.length > n ? ` and ${a.length - n} more` : '');
  if (r.missing.length) lines.push({ level: 'warn', text: `${r.missing.length} answer${r.missing.length > 1 ? 's' : ''} not loaded because the question is no longer in the form (or changed type): ${list(r.missing)}.` });
  if (r.movedIntoRepeat.length) lines.push({ level: 'warn', text: `${r.movedIntoRepeat.length} answer${r.movedIntoRepeat.length > 1 ? 's' : ''} not loaded because the question moved into a repeat: ${list(r.movedIntoRepeat)}.` });
  if (r.invalid.length) lines.push({ level: 'warn', text: `${r.invalid.length} answer${r.invalid.length > 1 ? 's are' : ' is'} no longer one of the choices, so ${r.invalid.length > 1 ? 'they were' : 'it was'} left out: ${list(r.invalid.map((x) => `${x.name} = "${x.value}"`))}.` });
  if (r.constraint.length) lines.push({ level: 'warn', text: `${r.constraint.length} answer${r.constraint.length > 1 ? 's fail' : ' fails'} a constraint: ${list(r.constraint.map((x) => `${x.name} (${x.message})`), 4)}.` });
  if (r.notRelevant.length) lines.push({ level: 'info', text: `${r.notRelevant.length} answer${r.notRelevant.length > 1 ? 's are' : ' is'} hidden by skip logic now: ${list(r.notRelevant)}.` });
  if (r.moved.length) lines.push({ level: 'info', text: `${r.moved.length} question${r.moved.length > 1 ? 's were' : ' was'} found by name in a new place: ${list(r.moved.map((m) => `${m.from} → ${m.to}`))}.` });
  return lines;
}
