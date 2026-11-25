import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCSV, csvToInstance, geojsonToInstance, xmlToInstance, fileNameFromSrc } from '../public/js/external.js';
import { XForm, FormSession } from '../public/js/form.js';

const sampleXml = readFileSync(new URL('../public/sample-form.xml', import.meta.url), 'utf8');
const facilitiesCsv = readFileSync(new URL('../public/sample-media/facilities.csv', import.meta.url), 'utf8');

test('csv: quotes, escaped quotes, CRLF, BOM, blank lines', () => {
  const rows = parseCSV('﻿a,b,c\r\n1,"x, y","say ""hi"""\r\n\r\n2,,"multi\nline"\n');
  assert.deepEqual(rows, [
    ['a', 'b', 'c'],
    ['1', 'x, y', 'say "hi"'],
    ['2', '', 'multi\nline'],
  ]);
  assert.deepEqual(parseCSV('a;b\n1;2'), [['a', 'b'], ['1', '2']]);
});

test('csv → instance', () => {
  const root = csvToInstance(facilitiesCsv);
  assert.equal(root.elements.length, 4);
  assert.equal(root.elements[2].child('label').value, 'Konduga General Hospital, Konduga');
  assert.equal(root.elements[0].child('beds').value, '500');
});

test('geojson and xml → instance', () => {
  const gj = geojsonToInstance(JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', id: 'p1', geometry: { type: 'Point', coordinates: [13.1, 11.8] }, properties: { name: 'Well A' } }] }));
  assert.equal(gj.elements[0].child('geometry').value, '11.8 13.1 0 0');
  assert.equal(gj.elements[0].child('name').value, 'Well A');
  const x = xmlToInstance('<root>\n  <item><name>a</name></item>\n</root>');
  assert.equal(x.elements[0].child('name').value, 'a');
  assert.equal(fileNameFromSrc('jr://file-csv/facilities.csv'), 'facilities.csv');
  assert.equal(fileNameFromSrc('jr://images/My%20pic.png'), 'My pic.png');
});

test('form session: select_one_from_file with choice filter, pulldata, label media', () => {
  const form = new XForm(sampleXml);
  assert.deepEqual(form.externalInstances, [{ id: 'facilities', src: 'jr://file-csv/facilities.csv', filename: 'facilities.csv' }]);
  const s = new FormSession(form, { externalData: { facilities: csvToInstance(facilitiesCsv) } });
  const at = (p) => s.nodesAt(p)[0];
  s.setValue(at('/data/consent'), 'yes');
  s.setValue(at('/data/hh/lga'), 'maiduguri');
  const ctl = form.controlsByPath.get('/data/hh/facility');
  assert.deepEqual(s.choices(ctl, at('/data/hh/facility')).map((c) => c.value), ['umth', 'gwange_phc']);
  s.setValue(at('/data/hh/lga'), 'konduga');
  assert.deepEqual(s.choices(ctl, at('/data/hh/facility')).map((c) => c.label), ['Konduga General Hospital, Konduga']);
  s.setValue(at('/data/hh/facility'), 'konduga_gh');
  assert.equal(at('/data/hh/facility_type').value, 'Hospital');
  assert.equal(at('/data/hh/facility_beds').value, '80');
  const note = form.controlsByPath.get('/data/hh/facility_note');
  assert.equal(s.renderParts(note.label, at('/data/hh/facility_note')), 'Facility type: Hospital (80 beds)');
  assert.equal(s.labelMedia(form.controlsByPath.get('/data/hh/sources').label).image, 'water.svg');
  assert.deepEqual(s.exprErrors ? [...s.exprErrors.values()] : [], []);
});

test('form session: missing external file reports a clear error, form still works', () => {
  const form = new XForm(sampleXml);
  const s = new FormSession(form);
  const at = (p) => s.nodesAt(p)[0];
  s.setValue(at('/data/consent'), 'yes');
  s.setValue(at('/data/hh/facility'), 'umth');
  assert.equal(at('/data/hh/facility_type').value, '');
  assert.ok([...s.exprErrors.values()].some((m) => m.includes('facilities')));
});
