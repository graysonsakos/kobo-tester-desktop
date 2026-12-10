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
  assert.throws(() => evalExpr('../opts/item[last()]/g', { node: q }), /does not support the function last\(\)/); // not in ODK Collect
  assert.equal(toStr(evalExpr('../opts/item[3]/g', { node: q })), 'b');
});

test('xpath: dates', () => {
  const root = doc('<data><d>2026-11-20</d><f>2027-01-01</f></data>');
  const e = (x) => evalExpr(x, { node: root, now: fixedNow });
  // Text that looks like a date is not a number in Collect: compare dates with date().
  assert.equal(e('/data/d <= today()'), false);
  assert.ok(Number.isNaN(e('today() - /data/d')));
  assert.equal(e('date(/data/d) <= today()'), true);
  assert.equal(e('date(/data/f) <= today()'), false);
  assert.equal(e('today() - date(/data/d)'), 5);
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

test('xpath: sum, min and max skip blank values, as ODK Collect does', () => {
  const root = doc('<data><a><v></v></a><a><v>1</v></a><a><v>abc</v></a><a><v>4</v></a><b><v></v></b></data>');
  const q = root.elements.at(-1); // outside the a's (inside one, /data/a/v means that a's own v)
  assert.equal(evalExpr('sum(/data/a/v)', { node: q }), 5);
  assert.equal(evalExpr('min(/data/a/v)', { node: q }), 1);
  assert.equal(evalExpr('max(/data/a/v)', { node: q }), 4);
  assert.equal(evalExpr('sum(/data/b/v)', { node: q }), 0);
  assert.ok(Number.isNaN(evalExpr('max(/data/b/v)', { node: q })));
});

test('a non-relevant field reads as empty in expressions (as in ODK Collect), and its value is kept', () => {
  const xml = `<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa"><h:head><h:title>t</h:title><model>
    <instance><data id="t"><ok/><grp><roster jr:template=""><nm/></roster><size/></grp><later><e><x/></e></later><copy/></data></instance>
    <bind nodeset="/data/ok" type="string"/>
    <bind nodeset="/data/grp" relevant="/data/ok = 'yes'"/>
    <bind nodeset="/data/grp/size" type="string" calculate="count(/data/grp/roster)"/>
    <bind nodeset="/data/grp/roster/nm" type="string"/>
    <bind nodeset="/data/later/e/x" type="string"/>
    <bind nodeset="/data/copy" type="string" calculate="concat('n=', /data/grp/size)"/>
  </model></h:head><h:body>
    <input ref="/data/ok"><label>ok</label></input>
    <group ref="/data/grp"><label>g</label><repeat nodeset="/data/grp/roster"><input ref="/data/grp/roster/nm"><label>n</label></input></repeat></group>
    <group ref="/data/later/e"><label>e</label><repeat nodeset="/data/later/e" jr:count="/data/grp/size"><input ref="/data/later/e/x"><label>x</label></input></repeat></group>
  </h:body></h:html>`;
  const s = new FormSession(new XForm(xml));
  const ok = s.nodesAt('/data/ok')[0];
  s.setValue(ok, 'yes');
  s.addRepeat('/data/grp/roster', s.nodesAt('/data/grp')[0]);
  s.addRepeat('/data/grp/roster', s.nodesAt('/data/grp')[0]);
  assert.equal(s.nodesAt('/data/copy')[0].value, 'n=2');
  assert.equal(s.nodesAt('/data/later/e').length, 2);
  s.setValue(ok, 'no'); // the roster's group is hidden: size reads as empty
  assert.equal(s.nodesAt('/data/copy')[0].value, 'n=');
  assert.equal(s.nodesAt('/data/later/e').length, 0);
  assert.equal(s.nodesAt('/data/grp/size')[0].value, '2', 'the stored value is kept');
  s.setValue(ok, 'yes');
  assert.equal(s.nodesAt('/data/copy')[0].value, 'n=2');
  assert.equal(s.nodesAt('/data/later/e').length, 2);
});

test('values follow ODK Collect (JavaRosa) rules', () => {
  const xml = `<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml"><h:head><h:title>t</h:title><model>
    <instance><data id="t"><d/><t1/><t2/><n/><txt/><empty/><rep><x/></rep><rep><x/></rep></data></instance>
    <bind nodeset="/data/d" type="date"/><bind nodeset="/data/t1" type="time"/><bind nodeset="/data/t2" type="time"/>
    <bind nodeset="/data/n" type="decimal"/><bind nodeset="/data/txt" type="string"/><bind nodeset="/data/empty" type="string"/>
    <bind nodeset="/data/rep/x" type="string"/>
  </model></h:head><h:body/></h:html>`;
  const s = new FormSession(new XForm(xml), { now: () => new Date(2026, 10, 25, 10, 0, 0) });
  const set = (p, v, i = 0) => s.setValue(s.nodesAt(p)[i], v);
  set('/data/d', '2026-11-20');
  set('/data/t1', '08:30:00.000+01:00');
  set('/data/t2', '17:00:00.000+01:00');
  set('/data/n', '1.50');
  set('/data/txt', '2026-11-20');
  set('/data/rep/x', 'a', 0);
  set('/data/rep/x', 'b', 1);
  const e = (x) => s.eval(x, s.root);
  // A date question is a date; text that looks like one is not.
  assert.equal(e('/data/d <= today()'), true);
  assert.equal(e('today() - /data/d'), 5);
  assert.equal(e('/data/txt <= today()'), false);
  assert.equal(e("/data/d = '2026-11-20'"), true);
  // Times compare as times; number questions as numbers.
  assert.equal(e('/data/t2 > /data/t1'), true);
  assert.equal(e("/data/n = '1.5'"), true);
  assert.equal(e('concat(/data/n)'), '1.5');
  // Text to number: decimal comma yes, '+' no.
  assert.equal(e("number('4,6')"), 4.6);
  assert.ok(Number.isNaN(e("number('+5')")));
  // A bare path is true only when it has a value.
  assert.equal(e('boolean(/data/empty)'), false);
  assert.equal(e("if(/data/empty, 'y', 'n')"), 'n');
  // A repeated field used as one value is an error ("This field is repeated").
  assert.throws(() => e("/data/rep/x = 'a'"), /This field is repeated/);
  assert.throws(() => e("concat('x', /data/rep/x)"), /This field is repeated/);
  assert.equal(e("concat(/data/rep/x)"), 'ab');
  assert.equal(e("join(', ', /data/rep/x)"), 'a, b');
  assert.equal(e('count(/data/rep/x)'), 2);
  // What Collect doesn't support.
  assert.throws(() => e('count(/data/d | /data/n)'), /union/);
  assert.throws(() => e('count(//x)'), /"\/\/"/);
  assert.throws(() => e('floor(1.5)'), /does not support the function floor/);
  assert.throws(() => e('if(1, 2)'), /takes 3 arguments/);
  assert.throws(() => e("date('2023-09-31')"), /can't be converted to a date/);
  // Functions as in Collect.
  assert.equal(e("round('14.29123456789', 1.5)"), 14.3);
  assert.equal(e("checklist(1, 3, 'foo', 'bar')"), true);
  assert.equal(e("checklist(-1, 1, 'foo', 'bar')"), false);
  assert.equal(e("digest('some text', 'MD5', 'hex')"), '552e21cd4cd9918678e3c1a0df491bc3');
  assert.equal(e("digest('some text', 'SHA-256')"), 'uU9vElx546X/qoJvWEwQ1SraZp5nYgUbgmtVd20FrtI=');
  assert.equal(e("geofence('0.5 0.5 0 0', '0 0 0 0;0 1 0 0;1 1 0 0;1 0 0 0;0 0 0 0')"), true);
  assert.equal(e("geofence('2 0.5 0 0', '0 0 0 0;0 1 0 0;1 1 0 0;1 0 0 0;0 0 0 0')"), false);
  const order = () => toStr(e("join(' ', randomize(/data/*, 42))"));
  assert.equal(order(), order(), 'a seeded randomize() gives the same order every time');
});
