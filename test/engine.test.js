import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseXML, stripWhitespace } from '../public/js/xml.js';
import { evalExpr, toStr } from '../public/js/xpath.js';
import { XForm, FormSession } from '../public/js/form.js';
import { csvToInstance } from '../public/js/external.js';

const ext = () => ({ facilities: csvToInstance(readFileSync(new URL('../public/sample-media/facilities.csv', import.meta.url), 'utf8')) });

const sampleXml = readFileSync(new URL('../public/sample-form.xml', import.meta.url), 'utf8');
const fixedNow = () => new Date(2026, 10, 25, 10, 30, 0);

function doc(xml) {
  const root = stripWhitespace(parseXML(xml));
  const d = parseXML('<x/>');
  d.name = '#document';
  d.children = [];
  d.appendChild(root);
  return root;
}

test('xpath: arithmetic, comparison and strings', () => {
  const root = doc('<data><a>3</a><b>4</b><s>hello world</s><sel>a b c</sel></data>');
  const e = (x) => evalExpr(x, { node: root });
  assert.equal(e('/data/a + /data/b * 2'), 11);
  assert.equal(e('/data/a div 2'), 1.5);
  assert.equal(e('7 mod 3'), 1);
  assert.equal(e('/data/a < /data/b'), true);
  assert.equal(e("/data/a = '3'"), true);
  assert.equal(e("concat(/data/s, '!', 1)"), 'hello world!1');
  assert.equal(e("substring-before(/data/s, ' ')"), 'hello');
  assert.equal(e("selected(/data/sel, 'b')"), true);
  assert.equal(e("selected(/data/sel, 'z')"), false);
  assert.equal(e('count-selected(/data/sel)'), 3);
  assert.equal(e("if(/data/a > 1, 'big', 'small')"), 'big');
  assert.equal(e("regex(/data/s, '^h.*d$')"), true);
  assert.equal(e('round(2.345, 2)'), 2.35);
  assert.equal(e('int(-3.7)'), -3);
  assert.equal(e("coalesce(/data/missing, 'x')"), 'x');
  assert.equal(e("string-length('héllo')"), 5);
  assert.equal(e('-/data/a'), -3);
});

test('xpath: relative paths, predicates and current()', () => {
  const root = doc('<data><q>b</q><opts><item><n>1</n><g>a</g></item><item><n>2</n><g>b</g></item><item><n>3</n><g>b</g></item></opts></data>');
  const q = root.elements[0];
  const r = evalExpr('/data/opts/item[g = current()/../q]', { node: q });
  assert.deepEqual(r.map((n) => n.child('n').value), ['2', '3']);
  assert.equal(toStr(evalExpr('/data/opts/item[2]/n', { node: q })), '2');
  assert.equal(evalExpr('count(/data/opts/item[position() > 1])', { node: q }), 2);
  assert.equal(evalExpr('sum(/data/opts/item/n)', { node: q }), 6);
  assert.equal(evalExpr('max(/data/opts/item/n)', { node: q }), 3);
  assert.equal(toStr(evalExpr('../opts/item[last()]/g', { node: q })), 'b');
});

test('xpath: dates', () => {
  const root = doc('<data><d>2026-11-20</d><f>2027-01-01</f></data>');
  const e = (x) => evalExpr(x, { node: root, now: fixedNow });
  assert.equal(e('/data/d <= today()'), true);
  assert.equal(e('/data/f <= today()'), false);
  assert.equal(e('today() - /data/d'), 5);
  assert.equal(toStr(e('today()')), '2026-11-25');
  assert.equal(e("format-date(/data/d, '%d/%m/%Y')"), '20/11/2026');
  assert.equal(e("format-date(/data/d, '%e %b %Y')"), '20 Nov 2026');
});

test('xpath: absolute paths are contextualized inside repeats', () => {
  const root = doc('<data><rep><x>1</x><y/></rep><rep><x>2</x><y/></rep></data>');
  const secondY = root.elements[1].child('y');
  assert.equal(toStr(evalExpr('/data/rep/x', { node: secondY })), '2');
  assert.equal(toStr(evalExpr('../x', { node: secondY })), '2');
  assert.equal(evalExpr('count(/data/rep)', { node: secondY }), 2);
  assert.equal(toStr(evalExpr('indexed-repeat(/data/rep/x, /data/rep, 1)', { node: secondY })), '1');
});

test('form: parses sample form', () => {
  const form = new XForm(sampleXml);
  assert.equal(form.title, 'Sample household survey');
  assert.equal(form.id, 'sample_household');
  assert.deepEqual(form.languages, ['English (en)', 'Hausa (ha)']);
  assert.equal(form.defaultLanguage, 'English (en)');
  assert.ok(form.repeatPaths.has('/data/members'));
  assert.equal(form.bind('/data/hh/age').type, 'int');
});

test('form session: relevance, labels, choice filters, repeats, validation', () => {
  const form = new XForm(sampleXml);
  const s = new FormSession(form, { now: fixedNow, externalData: ext() });
  const at = (p) => s.nodesAt(p)[0];

  // template removed; jr:count empty → no repeat instances
  assert.equal(s.nodesAt('/data/members').length, 0);
  assert.equal(at('/data/start').value.slice(0, 16), '2026-11-25T10:30');
  assert.match(at('/data/meta/instanceID').value, /^uuid:/);

  assert.equal(s.isRelevant(at('/data/hh/name')), false);
  s.setValue(at('/data/consent'), 'yes');
  assert.equal(s.isRelevant(at('/data/hh/name')), true);
  assert.equal(s.isRelevant(at('/data/stop')), false);

  s.setValue(at('/data/hh/name'), 'Amina');
  const ageCtl = form.controlsByPath.get('/data/hh/age');
  assert.equal(s.renderParts(ageCtl.label, at('/data/hh/age')), 'Age of Amina');
  s.language = 'Hausa (ha)';
  assert.equal(s.renderParts(ageCtl.label, at('/data/hh/age')), 'Shekarun Amina');
  s.language = 'English (en)';

  s.setValue(at('/data/hh/age'), '15');
  assert.equal(s.validate(at('/data/hh/age')), 'Age must be between 18 and 119');
  s.setValue(at('/data/hh/age'), '40');
  assert.equal(s.validate(at('/data/hh/age')), null);
  s.setValue(at('/data/hh/age'), '4x');
  assert.equal(s.validate(at('/data/hh/age')), 'Please enter a whole number.');
  s.setValue(at('/data/hh/age'), '40');

  // choice filter
  const lgaCtl = form.controlsByPath.get('/data/hh/lga');
  assert.deepEqual(s.choices(lgaCtl, at('/data/hh/lga')).map((c) => c.value), []);
  s.setValue(at('/data/hh/state'), 'borno');
  assert.deepEqual(
    s.choices(lgaCtl, at('/data/hh/lga')).map((c) => [c.value, c.label]),
    [
      ['maiduguri', 'Maiduguri'],
      ['konduga', 'Konduga'],
    ]
  );

  // repeat count + calculations
  s.setValue(at('/data/hh/n_members'), '2');
  const members = s.nodesAt('/data/members');
  assert.equal(members.length, 2);
  s.setValue(members[0].child('m_age'), '70');
  s.setValue(members[1].child('m_name'), 'Bello');
  s.setValue(members[1].child('m_age'), '5');
  assert.equal(at('/data/total').value, '3');
  assert.equal(at('/data/oldest').value, '70');
  const mAgeCtl = form.controlsByPath.get('/data/members/m_age');
  assert.equal(s.renderParts(mAgeCtl.label, members[1].child('m_age')), 'Age of Bello');

  s.setValue(at('/data/hh/sources'), 'well tap');
  const summaryCtl = form.controlsByPath.get('/data/summary');
  assert.equal(
    s.renderParts(summaryCtl.label, at('/data/summary')),
    'Thanks Amina. Total people: 3, oldest member age: 70. Water: Well, Tap'
  );

  // future date constraint
  s.setValue(at('/data/hh/visit_date'), '2027-01-01');
  assert.equal(s.validate(at('/data/hh/visit_date')), 'Date cannot be in the future');
  s.setValue(at('/data/hh/visit_date'), '2026-11-01');

  const errors = s.validateAll().map((e) => e.path);
  assert.deepEqual(errors, ['/data/hh/lga', '/data/members/m_name', '/data/contact/phone']);
  s.setValue(at('/data/contact/phone'), '12');
  assert.equal(s.validate(at('/data/contact/phone')), 'Enter a phone number, e.g. **+234 803 000 0000**');
  s.setValue(at('/data/contact/phone'), '+234 803 000 0000');

  s.setValue(at('/data/hh/lga'), 'konduga');
  s.setValue(members[0].child('m_name'), 'Musa');
  assert.deepEqual(s.validateAll(), []);
  assert.deepEqual(s.exprErrors ? [...s.exprErrors.values()] : [], []);

  // shrinking the count removes instances
  s.setValue(at('/data/hh/n_members'), '1');
  assert.equal(s.nodesAt('/data/members').length, 1);
});

test('form session: output blanks non-relevant values', () => {
  const form = new XForm(sampleXml);
  const s = new FormSession(form, { now: fixedNow, externalData: ext() });
  const at = (p) => s.nodesAt(p)[0];
  s.setValue(at('/data/consent'), 'yes');
  s.setValue(at('/data/hh/name'), 'Amina');
  s.setValue(at('/data/consent'), 'no');
  const xml = s.toXML();
  assert.match(xml, /<name\/>/);
  assert.match(xml, /<consent>no<\/consent>/);
  const json = s.toJSON();
  assert.equal(json['hh/name'], '');
  assert.equal(json.consent, 'no');
  assert.deepEqual(json.members, []);

  // reload a saved submission
  s.setValue(at('/data/consent'), 'yes');
  s.setValue(at('/data/hh/n_members'), '2');
  s.nodesAt('/data/members')[1].child('m_name').value = 'Zara';
  const again = new FormSession(form, { now: fixedNow, externalData: ext(), existingXml: s.toXML() });
  assert.equal(again.nodesAt('/data/members').length, 2);
  assert.equal(again.nodesAt('/data/members')[1].child('m_name').value, 'Zara');
  assert.equal(again.nodesAt('/data/hh/name')[0].value, 'Amina');
});
