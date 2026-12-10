// Kobo-style CSV export (as KoboToolbox's "CSV" export with XML values and
// headers, group names included, "/" as the group separator):
//   - one column per question, in form order, named by its group path (e.g. hh/age);
//   - select_multiple: the answer column, then one 1/0 column per choice (hh/sources/well);
//   - geopoint: the answer column, then _<name>_latitude/_longitude/_altitude/_precision;
//   - notes and the meta group are left out; calculations are included;
//   - after the questions: _id, _uuid, _submission_time, _validation_status, _notes,
//     _status, _submitted_by, __version__, _tags, _index.
// Each repeat gets its own table (as the sheets of Kobo's XLS export), linked to its
// parent table with _index / _parent_table_name / _parent_index / _submission__*.
//
// No DOM dependencies (runs in the browser and under Node).

import { parseXML, stripWhitespace } from './xml.js';

const MAIN_META = ['_id', '_uuid', '_submission_time', '_validation_status', '_notes', '_status', '_submitted_by', '__version__', '_tags', '_index'];
const SUB_META = ['_index', '_parent_table_name', '_parent_index', '_submission__id', '_submission__uuid', '_submission__submission_time', '_submission__validation_status', '_submission__notes', '_submission__status', '_submission__submitted_by', '_submission___version__', '_submission__tags'];

function isNote(form, path) {
  const b = form.bind(path);
  const ctl = form.controlsByPath.get(path);
  return !!(b?.readonly && !b.calculate && (!ctl || ctl.kind === 'input') && (b.type || 'string') === 'string' && b.readonly !== 'false()');
}

// Choice values of a select, for the 1/0 columns. Only fixed lists and lists from the
// form's own (internal) secondary instances can be expanded, as in Kobo.
function selectChoices(form, ctl) {
  if (ctl.items?.length && !ctl.search) return ctl.items.map((i) => i.value);
  if (ctl.itemset) {
    const id = /instance\(\s*['"]([^'"]+)['"]\s*\)/.exec(ctl.itemset.nodeset)?.[1];
    const root = id && form.secondaryInstances[id];
    if (!root) return [];
    const ref = ctl.itemset.valueRef;
    const vals = [];
    for (const item of root.elements) {
      const v = item.elements.find((e) => e.localName === ref)?.value;
      if (v != null && !vals.includes(v)) vals.push(v);
    }
    return vals;
  }
  return [];
}

// Tables and their columns, from the form definition.
export function exportLayout(form) {
  const rootPath = '/' + form.primary.localName;
  const tables = [{ name: form.primary.localName, path: rootPath, parent: null, columns: [] }];
  const seen = new Set();
  const walk = (el, path, table) => {
    for (const c of el.elements) {
      const p = `${path}/${c.localName}`;
      if (seen.has(p)) continue;
      seen.add(p);
      if (path === rootPath && c.localName === 'meta') continue;
      if (form.repeatPaths.has(p)) {
        const t = { name: c.localName, path: p, parent: table, columns: [] };
        tables.push(t);
        walk(c, p, t);
        continue;
      }
      if (c.elements.length) {
        walk(c, p, table);
        continue;
      }
      if (isNote(form, p)) continue;
      const header = p.slice(rootPath.length + 1);
      const ctl = form.controlsByPath.get(p);
      const type = form.bind(p)?.type;
      table.columns.push({ header, path: p });
      if (ctl?.kind === 'select') for (const v of selectChoices(form, ctl)) table.columns.push({ header: `${header}/${v}`, path: p, choice: v });
      if (type === 'geopoint') ['latitude', 'longitude', 'altitude', 'precision'].forEach((k, i) => table.columns.push({ header: `_${c.localName}_${k}`, path: p, geo: i }));
    }
  };
  walk(form.primary, rootPath, tables[0]);
  return tables;
}

// Leaf value at `path` below a node at `basePath` (first match, as Kobo).
function valueAt(node, basePath, path) {
  let n = node;
  for (const name of path.slice(basePath.length + 1).split('/')) {
    n = n?.elements.find((e) => e.localName === name);
    if (!n) return '';
  }
  return n.elements.length ? '' : n.value;
}

// All instances of the repeat at `path` inside `node` (which is at `basePath`).
function repeatNodes(node, basePath, path) {
  let nodes = [node];
  const names = path.slice(basePath.length + 1).split('/');
  names.forEach((name) => (nodes = nodes.flatMap((n) => n.elements.filter((e) => e.localName === name))));
  return nodes;
}

function cell(col, raw) {
  if (col.choice !== undefined) return raw === '' ? '' : raw.split(/\s+/).includes(col.choice) ? '1' : '0';
  if (col.geo !== undefined) return raw === '' ? '' : raw.split(/\s+/)[col.geo] ?? '';
  return raw;
}

function csvLine(values, sep) {
  return values
    .map((v) => {
      const s = v == null ? '' : String(v);
      return s.includes(sep) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(sep);
}

const submissionTime = (iso) => (iso ? new Date(iso).toISOString().slice(0, 19) : '');

// submissions: [{ xml, submittedAt (ISO), submittedBy }]
// Returns [{ table, filename, csv, rows }]: the main table first, then one per repeat.
export function koboCsv(form, submissions, { sep = ';', version = '', baseName } = {}) {
  const tables = exportLayout(form);
  const rows = new Map(tables.map((t) => [t, []]));
  submissions.forEach((sub, i) => {
    const root = stripWhitespace(parseXML(sub.xml));
    const uuid = (valueAt(root, '/' + root.localName, `/${root.localName}/meta/instanceID`) || '').replace(/^uuid:/, '');
    const meta = {
      _id: String(i + 1),
      _uuid: uuid,
      _submission_time: submissionTime(sub.submittedAt),
      _validation_status: '',
      _notes: '',
      _status: 'submitted_via_web',
      _submitted_by: sub.submittedBy || '',
      __version__: version,
      _tags: '',
    };
    const emit = (table, node, parentIndex) => {
      const list = rows.get(table);
      const index = list.length + 1;
      const values = table.columns.map((c) => cell(c, valueAt(node, table.path, c.path)));
      if (!table.parent) values.push(...MAIN_META.map((k) => (k === '_index' ? String(index) : meta[k])));
      else
        values.push(
          String(index),
          table.parent.name,
          String(parentIndex),
          meta._id,
          meta._uuid,
          meta._submission_time,
          meta._validation_status,
          meta._notes,
          meta._status,
          meta._submitted_by,
          meta.__version__,
          meta._tags
        );
      list.push(values);
      for (const child of tables.filter((t) => t.parent === table)) for (const inst of repeatNodes(node, table.path, child.path)) emit(child, inst, index);
    };
    emit(tables[0], root, null);
  });
  const base = baseName || form.title;
  const safe = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim() || 'export';
  return tables.map((t) => {
    const headers = [...t.columns.map((c) => c.header), ...(t.parent ? SUB_META : MAIN_META)];
    const lines = [csvLine(headers, sep), ...rows.get(t).map((r) => csvLine(r, sep))];
    return {
      table: t.parent ? t.name : 'main',
      filename: t.parent ? `${safe(base)} - ${safe(t.name)}.csv` : `${safe(base)}.csv`,
      csv: lines.join('\r\n') + '\r\n',
      rows: rows.get(t).length,
    };
  });
}

