// Turn form media files (CSV / XML / GeoJSON) into secondary instances, the way
// ODK Collect and Enketo do for select_one_from_file, choice filters on external
// lists, pulldata() and Kobo linked projects.

import { Element, Text, parseXML, stripWhitespace } from './xml.js';

// RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF/LF, BOM).
export function parseCSV(text) {
  text = text.replace(/^﻿/, '');
  const firstLine = text.slice(0, text.search(/\r?\n|$/));
  // ODK requires commas, but tolerate semicolon-separated files exported by Excel in some locales.
  const delim = !firstLine.includes(',') && firstLine.includes(';') ? ';' : ',';
  const rows = [];
  let row = [];
  let field = '';
  let i = 0;
  let quoted = false;
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"' && field === '') {
      quoted = true;
      i++;
    } else if (c === delim) {
      row.push(field);
      field = '';
      i++;
    } else if (c === '\r' || c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += c;
      i++;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

function leaf(name, value) {
  const el = new Element(name);
  if (value !== '' && value != null) el.appendChild(new Text(String(value)));
  return el;
}

// <root><item><col1>…</col1><col2>…</col2></item>…</root>
export function csvToInstance(text) {
  const [header = [], ...rows] = parseCSV(text);
  const cols = header.map((h) => h.trim());
  const root = new Element('root');
  for (const r of rows) {
    const item = root.appendChild(new Element('item'));
    cols.forEach((col, i) => {
      if (col) item.appendChild(leaf(col, (r[i] ?? '').trim()));
    });
  }
  return root;
}

function coordsToOdk(coords) {
  // GeoJSON is [lon, lat, alt?]; ODK geo strings are "lat lon alt accuracy".
  return `${coords[1]} ${coords[0]} ${coords[2] ?? 0} 0`;
}

// Each feature becomes an <item> with <geometry>, <id> and its properties as children.
export function geojsonToInstance(text) {
  const gj = JSON.parse(text);
  const features = gj.type === 'FeatureCollection' ? gj.features : [gj];
  const root = new Element('root');
  features.forEach((f) => {
    const item = root.appendChild(new Element('item'));
    const g = f.geometry || {};
    let geo = '';
    if (g.type === 'Point') geo = coordsToOdk(g.coordinates);
    else if (g.type === 'LineString') geo = g.coordinates.map(coordsToOdk).join('; ');
    else if (g.type === 'Polygon') geo = (g.coordinates[0] || []).map(coordsToOdk).join('; ');
    item.appendChild(leaf('geometry', geo));
    if (f.id != null) item.appendChild(leaf('id', f.id));
    for (const [k, v] of Object.entries(f.properties || {})) {
      if (k === 'geometry' || (k === 'id' && f.id != null)) continue;
      item.appendChild(leaf(k, v != null && typeof v === 'object' ? JSON.stringify(v) : (v ?? '')));
    }
  });
  return root;
}

export function xmlToInstance(text) {
  return stripWhitespace(parseXML(text));
}

export function fileNameFromSrc(src) {
  const m = /^jr:\/\/(?:file|file-csv|images|audio|video)\/(.+)$/.exec(String(src).trim());
  return m ? decodeURIComponent(m[1]) : null;
}

export function instanceFromFile(filename, text) {
  const ext = filename.toLowerCase().split('.').pop();
  if (ext === 'csv') return csvToInstance(text);
  if (ext === 'geojson' || ext === 'json') return geojsonToInstance(text);
  if (ext === 'xml') return xmlToInstance(text);
  return null;
}

export const DATA_FILE_RE = /\.(csv|xml|geojson)$/i;
