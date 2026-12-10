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

test('select_one_external: itemsets.csv list, choice filter, language labels', () => {
  const form = new XForm(sampleXml);
  assert.equal(form.usesItemsets, true);
  const itemsets = csvToInstance(readFileSync(new URL('../public/sample-media/itemsets.csv', import.meta.url), 'utf8'));
  const s = new FormSession(form, { externalData: { facilities: csvToInstance(facilitiesCsv) }, itemsets });
  const at = (p) => s.nodesAt(p)[0];
  const ctl = form.controlsByPath.get('/data/hh/village');
  assert.equal(ctl.kind, 'select1');
  s.setValue(at('/data/consent'), 'yes');
  s.setValue(at('/data/hh/lga'), 'maiduguri');
  assert.deepEqual(s.choices(ctl, at('/data/hh/village')).map((c) => [c.value, c.label]), [['bolori', 'Bolori ward'], ['gwange', 'Gwange ward']]);
  s.language = 'Hausa (ha)';
  assert.deepEqual(s.choices(ctl, at('/data/hh/village')).map((c) => c.label), ['Unguwar Bolori', 'Unguwar Gwange']);
  assert.deepEqual(s.exprErrors ? [...s.exprErrors.values()] : [], []);
});

test('search(): contains over several columns, sortby, static choices, label format', () => {
  const form = new XForm(sampleXml);
  assert.deepEqual([...form.searchFiles], ['markets.csv']);
  const markets = csvToInstance(readFileSync(new URL('../public/sample-media/markets.csv', import.meta.url), 'utf8'));
  const s = new FormSession(form, { externalData: { markets, facilities: csvToInstance(facilitiesCsv) } });
  s.setValue(s.nodesAt('/data/consent')[0], 'yes'); // the hh section is only relevant after consent
  const at = (p) => s.nodesAt(p)[0];
  const ctl = form.controlsByPath.get('/data/hh/market');
  const vals = () => s.choices(ctl, at('/data/hh/market')).map((c) => c.value);
  // empty search value → all rows, ordered by sortby, then the static "Other"
  assert.deepEqual(vals(), ['custom_market', 'mon_market', 'baga_fish', 'dam_central', '99']);
  s.setValue(at('/data/hh/market_q'), 'damaturu'); // matches the town column, case-insensitive
  assert.deepEqual(vals(), ['dam_central', '99']);
  s.setValue(at('/data/hh/market_q'), 'FISH');
  const [first] = s.choices(ctl, at('/data/hh/market'));
  assert.deepEqual(first, { value: 'baga_fish', label: 'Baga Road Fish Market (town: Maiduguri)' });
  assert.deepEqual(s.exprErrors ? [...s.exprErrors.values()] : [], []);
});

test('search(): matches, 6-argument filter, ${} refs, missing file', () => {
  const xml = sampleXml.replace(
    `search('markets', 'contains', 'name,town',  /data/hh/market_q )`,
    `search('markets', 'startsWith', 'name', \${market_q}, 'town', 'Maiduguri')`
  );
  const form = new XForm(xml);
  const markets = csvToInstance(readFileSync(new URL('../public/sample-media/markets.csv', import.meta.url), 'utf8'));
  const s = new FormSession(form, { externalData: { markets } });
  s.setValue(s.nodesAt('/data/consent')[0], 'yes'); // the hh section is only relevant after consent
  const at = (p) => s.nodesAt(p)[0];
  const ctl = form.controlsByPath.get('/data/hh/market');
  s.setValue(at('/data/hh/market_q'), 'm');
  assert.deepEqual(s.choices(ctl, at('/data/hh/market')).map((c) => c.value), ['mon_market', '99']);
  const none = new FormSession(form);
  assert.deepEqual(none.choices(ctl, none.nodesAt('/data/hh/market')[0]).map((c) => c.value), []);
  assert.ok([...none.exprErrors.values()].some((m) => m.includes('markets.csv')));
});

test('choice filter with an absolute path to the main instance (pyxform ${ref} style)', () => {
  // Regression: absolute paths inside a predicate on instance('x') must resolve against
  // the primary instance, not the secondary instance being filtered.
  const xml = sampleXml.replace(
    `instance('facilities')/root/item[lga= current()/../lga ]`,
    `instance('facilities')/root/item[lga= /data/hh/lga ]`
  ).replace(
    `instance('lgas')/root/item[state= current()/../state ]`,
    `instance('lgas')/root/item[state=  /data/hh/state ]`
  );
  const form = new XForm(xml);
  const s = new FormSession(form, { externalData: { facilities: csvToInstance(facilitiesCsv) } });
  s.setValue(s.nodesAt('/data/consent')[0], 'yes'); // the hh section is only relevant after consent
  const at = (p) => s.nodesAt(p)[0];
  s.setValue(at('/data/hh/state'), 'borno');
  assert.deepEqual(s.choices(form.controlsByPath.get('/data/hh/lga'), at('/data/hh/lga')).map((c) => c.value), ['maiduguri', 'konduga']);
  s.setValue(at('/data/hh/lga'), 'maiduguri');
  assert.deepEqual(s.choices(form.controlsByPath.get('/data/hh/facility'), at('/data/hh/facility')).map((c) => c.value), ['umth', 'gwange_phc']);
});
