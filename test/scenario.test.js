import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { XForm, FormSession } from '../public/js/form.js';
import { csvToInstance } from '../public/js/external.js';
import { captureScenario, applyScenario, summarizeScenario, formSections, sectionStats, describeReport } from '../public/js/scenario.js';

const sampleXml = readFileSync(new URL('../public/sample-form.xml', import.meta.url), 'utf8');
const ext = () => ({ facilities: csvToInstance(readFileSync(new URL('../public/sample-media/facilities.csv', import.meta.url), 'utf8')) });
const session = (xml = sampleXml) => new FormSession(new XForm(xml), { externalData: ext() });
const at = (s, path, i = 0) => s.nodesAt(path)[i];
const val = (s, path, i = 0) => at(s, path, i)?.value;

// A household of 6: the respondent and their spouse (adults) and four children.
function fillHousehold(s) {
  const set = (p, v, i = 0) => s.setValue(at(s, p, i), v);
  set('/data/consent', 'yes');
  set('/data/hh/name', 'Amina');
  set('/data/hh/age', '40');
  set('/data/hh/sources', 'well tap');
  set('/data/hh/state', 'borno');
  set('/data/hh/lga', 'maiduguri');
  set('/data/hh/market_q', 'fish');
  set('/data/hh/visit_date', '2026-11-01');
  set('/data/hh/n_members', '5');
  [['Musa', '38'], ['Fatima', '12'], ['Ali', '9'], ['Hauwa', '6'], ['Umar', '2']].forEach(([n, a], i) => {
    set('/data/members/m_name', n, i);
    set('/data/members/m_age', a, i);
  });
  set('/data/contact/phone', '+234 803 000 0000');
  for (const place of ['Market', 'Clinic']) s.setValue(s.addRepeat('/data/visits', s.root).elements[0], place);
  return s;
}

// "Version 2" of the form: visit_date moved out of the hh group, market_q deleted,
// the "tap" choice removed and a new question added.
const v2Xml = sampleXml
  .replace('<visit_date/>\n            <n_members/>\n          </hh>', '<n_members/>\n            <hh_phone/>\n          </hh>\n          <visit_date/>')
  .replace('nodeset="/data/hh/visit_date"', 'nodeset="/data/visit_date"')
  .replace('<input ref="/data/hh/visit_date">', '<input ref="/data/visit_date">')
  .replace(/<market_q\/>\s*/, '')
  .replace(/<bind nodeset="\/data\/hh\/market_q"[^>]*\/>/, '')
  .replace(/<item>\s*<label ref="jr:itext\('\/data\/hh\/sources\/tap:label'\)"\/>\s*<value>tap<\/value>\s*<\/item>/, '');

test('scenario: capture keeps answers only (no calculations, preloads or meta)', () => {
  const s = fillHousehold(session());
  assert.equal(s.nodesAt('/data/members').length, 5);
  assert.equal(s.nodesAt('/data/visits/place').map((n) => n.value).join(','), 'Market,Clinic');
  const sc = captureScenario(s);
  assert.doesNotMatch(sc.xml, /<start>|<end>|<instanceID>|<total>|<oldest>|<facility_type>/);
  assert.match(sc.xml, /<m_name>Umar<\/m_name>/);
  assert.equal(sc.repeats.members, 5);
  assert.equal(sc.repeats.visits, 2);
  // consent + 7 hh answers + n_members + 10 member answers + phone + 2 places
  assert.equal(sc.answers, 1 + 7 + 1 + 10 + 1 + 2);
  assert.deepEqual(summarizeScenario(sc.xml).repeats, { members: 5, visits: 2 });
});

test('scenario: sections', () => {
  const s = fillHousehold(session());
  const names = formSections(s).map((x) => x.name);
  assert.deepEqual(names, ['__top', 'hh', 'members', 'contact', 'visits']);
  const stats = sectionStats(s);
  assert.equal(stats.members.instances, 5);
  assert.equal(stats.members.answers, 10);
  const roster = captureScenario(s, { sections: ['hh', 'members'] });
  assert.doesNotMatch(roster.xml, /<consent>|<contact>|<visits>/);
  assert.equal(roster.answers, 7 + 1 + 10);
});

test('scenario: reload into the same form gives the same answers', () => {
  const a = fillHousehold(session());
  const b = session();
  const r = applyScenario(b, captureScenario(a).xml);
  assert.equal(r.missing.length + r.invalid.length + r.constraint.length + r.moved.length, 0, JSON.stringify(describeReport(r)));
  assert.equal(r.applied, captureScenario(a).answers);
  assert.equal(b.nodesAt('/data/members').length, 5);
  assert.equal(val(b, '/data/total'), '6'); // calculation recomputed
  assert.equal(val(b, '/data/oldest'), '40');
  assert.equal(val(b, '/data/members/m_name', 4), 'Umar');
  assert.equal(b.nodesAt('/data/visits').length, 2);
  assert.notEqual(val(b, '/data/meta/instanceID'), val(a, '/data/meta/instanceID')); // a new entry
  assert.equal(b.validateAll().length, 0);
});

test('scenario: load into a new version of the form', () => {
  const sc = captureScenario(fillHousehold(session()));
  const b = session(v2Xml);
  assert.ok(b.nodesAt('/data/visit_date')[0], 'v2 has visit_date at the top level');
  const r = applyScenario(b, sc.xml);
  assert.deepEqual(r.missing, ['hh/market_q']);
  assert.deepEqual(r.moved.map((m) => `${m.name}→${m.to}`), ['visit_date→visit_date']);
  assert.equal(val(b, '/data/visit_date'), '2026-11-01');
  assert.deepEqual(r.invalid, [{ name: 'hh/sources', value: 'tap' }]);
  assert.equal(val(b, '/data/hh/sources'), 'well'); // the removed choice is left out
  assert.equal(b.nodesAt('/data/members').length, 5);
  assert.equal(val(b, '/data/total'), '6');
  assert.equal(val(b, '/data/hh/hh_phone'), '');
  const text = describeReport(r).map((l) => l.text).join('\n');
  assert.match(text, /no longer in the form.*hh\/market_q/);
  assert.match(text, /no longer one of the choices, so it was left out: hh\/sources = "tap"/);
});

test('scenario: apply a section on top of existing answers', () => {
  const roster = captureScenario(fillHousehold(session()), { sections: ['hh', 'members'] });
  const b = session();
  b.setValue(at(b, '/data/consent'), 'yes');
  b.setValue(at(b, '/data/contact/phone'), '0803 111 2222');
  b.setValue(at(b, '/data/hh/n_members'), '2'); // replaced by the scenario
  const r = applyScenario(b, roster.xml);
  assert.equal(r.missing.length, 0);
  assert.equal(val(b, '/data/contact/phone'), '0803 111 2222'); // untouched
  assert.equal(b.nodesAt('/data/members').length, 5);
  assert.equal(val(b, '/data/hh/name'), 'Amina');
});

test('scenario: fewer repeat instances in the scenario replace extra ones', () => {
  const small = session();
  small.setValue(at(small, '/data/consent'), 'yes');
  for (const p of ['A']) small.setValue(small.addRepeat('/data/visits', small.root).elements[0], p);
  const b = fillHousehold(session());
  applyScenario(b, captureScenario(small, { sections: ['visits'] }).xml);
  assert.deepEqual(b.nodesAt('/data/visits/place').map((n) => n.value), ['A']);
});

// Like the FDS household roster: a repeat whose count is a calculation over another
// repeat (HHsize = count(hhroster)), a group whose only content is such a repeat, and
// a random() draw that decides which questions are shown.
const rosterXml = `<?xml version="1.0"?>
<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa">
  <h:head><h:title>Roster</h:title>
    <model>
      <instance>
        <data id="roster">
          <hhrostergp>
            <hhroster jr:template=""><name/></hhroster>
            <HHsize/>
            <HHmemberInfo jr:template=""><otherinfo><sex/><age/></otherinfo></HHmemberInfo>
          </hhrostergp>
          <rosterPart><rosterPart2 jr:template=""><married/></rosterPart2></rosterPart>
          <pick/>
          <moduleA/>
          <moduleB/>
          <meta><instanceID/></meta>
        </data>
      </instance>
      <bind nodeset="/data/hhrostergp/hhroster/name" type="string" required="true()"/>
      <bind nodeset="/data/hhrostergp/HHsize" type="string" calculate="count( /data/hhrostergp/hhroster )"/>
      <bind nodeset="/data/hhrostergp/HHmemberInfo/otherinfo/sex" type="string" required="true()"/>
      <bind nodeset="/data/hhrostergp/HHmemberInfo/otherinfo/age" type="int" required="true()"/>
      <bind nodeset="/data/rosterPart/rosterPart2/married" type="string"/>
      <bind nodeset="/data/pick" type="string" calculate="once(random())"/>
      <bind nodeset="/data/moduleA" type="string" relevant=" /data/pick  &lt; 0.5"/>
      <bind nodeset="/data/moduleB" type="string" relevant=" /data/pick  &gt;= 0.5"/>
      <bind nodeset="/data/meta/instanceID" type="string" readonly="true()" jr:preload="uid"/>
    </model>
  </h:head>
  <h:body>
    <group ref="/data/hhrostergp">
      <repeat nodeset="/data/hhrostergp/hhroster"><input ref="/data/hhrostergp/hhroster/name"/></repeat>
      <group ref="/data/hhrostergp/HHmemberInfo"><repeat nodeset="/data/hhrostergp/HHmemberInfo" jr:count=" /data/hhrostergp/HHsize ">
        <group ref="/data/hhrostergp/HHmemberInfo/otherinfo">
          <input ref="/data/hhrostergp/HHmemberInfo/otherinfo/sex"/><input ref="/data/hhrostergp/HHmemberInfo/otherinfo/age"/>
        </group>
      </repeat></group>
    </group>
    <group ref="/data/rosterPart"><repeat nodeset="/data/rosterPart/rosterPart2" jr:count=" /data/hhrostergp/HHsize "><input ref="/data/rosterPart/rosterPart2/married"/></repeat></group>
    <input ref="/data/moduleA"/>
    <input ref="/data/moduleB"/>
  </h:body>
</h:html>`;

test('a full instance (e.g. a synthetic interview) loads into repeats counted by a calculation', () => {
  const form = new XForm(rosterXml);
  const filled = new FormSession(form, { random: () => 0.9 });
  for (const n of ['Ada', 'Bo', 'Cy']) s_set(filled, filled.addRepeat('/data/hhrostergp/hhroster', at(filled, '/data/hhrostergp')).elements[0], n);
  ['f', 'm', 'f'].forEach((sex, i) => {
    s_set(filled, at(filled, '/data/hhrostergp/HHmemberInfo/otherinfo/sex', i), sex);
    s_set(filled, at(filled, '/data/hhrostergp/HHmemberInfo/otherinfo/age', i), String(30 + i));
    s_set(filled, at(filled, '/data/rosterPart/rosterPart2/married', i), 'yes');
  });
  s_set(filled, at(filled, '/data/moduleB'), 'b-answer');
  assert.equal(val(filled, '/data/hhrostergp/HHsize'), '3');

  // Opened as a new entry, whose own random draw would pick the other module.
  const opened = new FormSession(form, { random: () => 0.1 });
  const r = applyScenario(opened, filled.toXML());
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.notRelevant, []);
  assert.equal(opened.nodesAt('/data/hhrostergp/HHmemberInfo').length, 3);
  assert.deepEqual([0, 1, 2].map((i) => val(opened, '/data/hhrostergp/HHmemberInfo/otherinfo/sex', i)), ['f', 'm', 'f']);
  assert.deepEqual([0, 1, 2].map((i) => val(opened, '/data/hhrostergp/HHmemberInfo/otherinfo/age', i)), ['30', '31', '32']);
  assert.deepEqual([0, 1, 2].map((i) => val(opened, '/data/rosterPart/rosterPart2/married', i)), ['yes', 'yes', 'yes']);
  assert.equal(val(opened, '/data/pick'), val(filled, '/data/pick'));
  assert.equal(val(opened, '/data/moduleB'), 'b-answer');
  assert.deepEqual(opened.validateAll().map((e) => e.path), []);
});

function s_set(s, node, v) {
  s.setValue(node, v);
}
