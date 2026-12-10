import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { XForm, FormSession } from '../public/js/form.js';
import { csvToInstance } from '../public/js/external.js';
import { parseXML, stripWhitespace } from '../public/js/xml.js';
import { makeRng, pendingItems, describeItem, applyAnswer, runInterview, finalFindings, formOverview, coverage, summarizeFindings, shortExpr, interviewerSystem, AGENT_SCHEMA } from '../public/js/synth.js';
import { koboCsv, exportLayout } from '../public/js/koboexport.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const sampleXml = read('../public/sample-form.xml');
const form = new XForm(sampleXml);
const ext = () => ({ facilities: csvToInstance(read('../public/sample-media/facilities.csv')), markets: csvToInstance(read('../public/sample-media/markets.csv')) });
const itemsets = csvToInstance(read('../public/sample-media/itemsets.csv'));
const newSession = (opts = {}) => new FormSession(form, { externalData: ext(), itemsets, ...opts });

test('synth: brute force fills complete, valid interviews and takes both consent branches', async () => {
  const consent = new Set();
  for (let i = 0; i < 30; i++) {
    const s = newSession();
    const r = await runInterview(s, { rng: makeRng(1000 + i) });
    s.finalize();
    assert.deepEqual(finalFindings(s), [], `interview ${i}`);
    assert.ok(pendingItems(s).every((it) => it.kind === 'repeat' || !s.isRequired(it.node)), 'only optional questions can be left');
    assert.ok(!r.findings.some((f) => f.level === 'warn'), JSON.stringify(r.findings));
    consent.add(s.nodesAt('/data/consent')[0].value);
  }
  assert.deepEqual([...consent].sort(), ['no', 'yes']);
});

test('synth: "go deeper" picks answers that open the form over screen-outs', async () => {
  const yes = async (explore) => {
    let n = 0;
    for (let i = 0; i < 40; i++) {
      const s = newSession();
      await runInterview(s, { rng: makeRng(2000 + i), explore });
      if (s.nodesAt('/data/consent')[0].value === 'yes') n++;
    }
    return n;
  };
  assert.equal(await yes(1), 40); // always looks ahead: consent = no ends the interview
  const some = await yes(0.5);
  assert.ok(some > 20 && some < 40, `explore 0.5 gave ${some}/40`); // screen-outs still happen
});

test('synth: trimming a long conversation keeps thinking blocks valid', async () => {
  // Like the Anthropic API: a thinking block is only accepted when everything before it is
  // exactly what preceded it when the model wrote it.
  const prefixes = new Map();
  let calls = 0;
  let trimmed = 0;
  const agent = async (messages) => {
    for (let j = 0; j < messages.length; j++) {
      const m = messages[j];
      if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
      for (const b of m.content) {
        if (b.type === 'thinking') assert.equal(JSON.stringify(messages.slice(0, j)), prefixes.get(b.signature), `call ${calls}: thinking block at messages.${j} is bound to a different conversation`);
      }
    }
    if (String(messages.at(-1).content).includes('EARLIER IN THIS INTERVIEW')) trimmed++;
    const sig = `sig-${++calls}`;
    prefixes.set(sig, JSON.stringify(messages));
    const items = messages.at(-1).content.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    const answers = items.map((it) => ({ id: it.id, value: it.kind === 'repeat' ? '2' : it.choices?.[0]?.value ?? (/integer|decimal/.test(it.type) ? '30' : /date/.test(it.type) ? '2026-01-02' : 'x'), expect_reject: false }));
    const json = { answers, notes: [] };
    return { json, assistant: [{ type: 'thinking', thinking: 'hmm', signature: sig }, { type: 'text', text: JSON.stringify(json) }] };
  };
  const s = newSession();
  await runInterview(s, { agent, rng: makeRng(3), batchSize: 2, maxTurns: 60, historyMax: 2500, historyKeep: 1000 });
  assert.ok(calls > 4, `only ${calls} calls`);
  assert.ok(trimmed > 0, 'the history was never trimmed');
});

test('synth: the same seed gives the same interview', async () => {
  const fill = async () => {
    const s = newSession({ now: () => new Date(2026, 0, 5, 10) });
    await runInterview(s, { rng: makeRng(42), today: new Date(2026, 0, 5) });
    return JSON.stringify(s.toJSON(), (k, v) => (k === 'meta/instanceID' ? '' : v));
  };
  assert.equal(await fill(), await fill());
});

test('synth: pending items follow relevance, repeats get sized before they are filled', () => {
  const s = newSession();
  assert.deepEqual(pendingItems(s).map((i) => i.id), ['consent']);
  assert.ok(applyAnswer(s, pendingItems(s)[0], 'Yes').ok); // a choice label is accepted too
  assert.equal(s.nodesAt('/data/consent')[0].value, 'yes');
  const ids = pendingItems(s).map((i) => i.id);
  assert.ok(ids.includes('hh/name') && ids.includes('contact/phone') && ids.includes('visits'));
  assert.ok(!ids.some((id) => id.startsWith('members')), 'members has no entries until n_members is set');
  const visits = pendingItems(s).find((i) => i.id === 'visits');
  assert.equal(describeItem(s, visits).type, 'repeat_count');
  const state = { decided: new Set(), skip: new Set() };
  assert.ok(applyAnswer(s, visits, '2', state).ok);
  const after = pendingItems(s, state).map((i) => i.id);
  assert.ok(after.includes('visits[1]/place') && after.includes('visits[2]/place') && !after.includes('visits'));
});

test('synth: answers go through types and constraints', () => {
  const s = newSession();
  applyAnswer(s, pendingItems(s)[0], 'yes');
  const item = (id) => pendingItems(s).find((i) => i.id === id);
  const age = describeItem(s, item('hh/age'));
  assert.equal(age.type, 'integer');
  assert.equal(age.constraint, '. >= 18 and . < 120');
  assert.equal(age.constraint_message, 'Age must be between 18 and 119');
  let r = applyAnswer(s, item('hh/age'), '150');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Age must be between 18 and 119');
  assert.equal(s.nodesAt('/data/hh/age')[0].value, '', 'rejected values are not kept');
  assert.equal(applyAnswer(s, item('hh/age'), 'forty').ok, false);
  assert.ok(applyAnswer(s, item('hh/age'), '40').ok);
  assert.equal(applyAnswer(s, item('hh/sources'), 'well lake').error, '"lake" is not one of the choices');
  assert.ok(applyAnswer(s, item('hh/sources'), 'well, tap').ok);
  assert.equal(s.nodesAt('/data/hh/sources')[0].value, 'well tap');
  assert.equal(applyAnswer(s, item('hh/name'), '').error, 'this question is required');
  assert.deepEqual(describeItem(s, item('hh/state')).choices, [['borno', 'Borno'], ['yobe', 'Yobe']]);
  assert.ok(applyAnswer(s, item('hh/visit_date'), '2026-1-5').ok);
  assert.equal(s.nodesAt('/data/hh/visit_date')[0].value, '2026-01-05');
});

// A scripted stand-in for the model: answers from a table, tries one invalid
// age first, and skips one question so the random fallback is used.
function fakeAgent(table) {
  const calls = [];
  const agent = async (messages) => {
    const last = messages[messages.length - 1].content;
    calls.push(last);
    const items = last.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    const answers = [];
    for (const it of items) {
      if (it.id === 'hh/age' && !calls.some((c) => c.includes('rejected as you expected'))) {
        answers.push({ id: it.id, value: '150', expect_reject: true });
        continue;
      }
      if (it.id === 'hh/age' && calls.length === 1) continue;
      if (it.id === 'contact/email') continue; // never answered -> random fallback
      const v = table[it.id.replace(/\[\d+\]/g, '')] ?? (it.choices ? it.choices[0]?.[0] ?? '' : it.type === 'integer' ? '1' : 'x');
      answers.push({ id: it.id, value: v, expect_reject: false });
    }
    return { json: { answers, notes: calls.length === 1 ? ['hh/n_members: wording is unclear'] : [] }, assistant: '{}' };
  };
  agent.calls = calls;
  return agent;
}

test('synth: agent loop applies answers, reports expected rejections, falls back to random values', async () => {
  const s = newSession();
  const agent = fakeAgent({ consent: 'yes', 'hh/name': 'Amina', 'hh/age': '41', 'hh/n_members': '2', 'members/m_name': 'Musa', 'members/m_age': '12', 'contact/phone': '+234 803 000 0000', visits: '1', 'visits/place': 'Market', 'hh/market_q': 'fish', 'hh/visit_date': '2026-11-01' });
  const r = await runInterview(s, { agent, brief: 'Amina, 41, two children', rng: makeRng(7), batchSize: 6 });
  s.finalize();
  assert.match(agent.calls[0], /INTERVIEW BRIEF\nAmina, 41/);
  assert.deepEqual(finalFindings(s), []);
  assert.equal(s.nodesAt('/data/hh/age')[0].value, '41');
  assert.equal(s.nodesAt('/data/members').length, 2);
  assert.equal(s.nodesAt('/data/visits/place')[0].value, 'Market');
  const types = r.findings.map((f) => f.type);
  assert.ok(types.includes('constraint-rejected'), types.join());
  assert.ok(r.findings.some((f) => f.type === 'fallback' && f.id === 'contact/email'));
  assert.ok(r.findings.some((f) => f.type === 'agent-note' && /wording/.test(f.message)));
  assert.ok(r.log.some((l) => l.id === 'hh/age' && l.expectReject && !l.ok));
  // The conversation alternates user / assistant turns.
  r.messages.forEach((m, i) => assert.equal(m.role, i % 2 ? 'assistant' : 'user'));
});

test('synth: an accepted "should be rejected" value is a finding', async () => {
  const s = newSession();
  const agent = async (messages) => {
    const items = messages.at(-1).content.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    return { json: { answers: items.map((it) => ({ id: it.id, value: it.id === 'consent' ? 'no' : '', expect_reject: false })).concat(items.some((i) => i.id === 'consent') ? [] : []), notes: [] }, assistant: '{}' };
  };
  // n_members accepts 20 but the agent thinks it shouldn't:
  const s2 = newSession();
  applyAnswer(s2, pendingItems(s2)[0], 'yes');
  const agent2 = async (messages) => {
    const items = messages.at(-1).content.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    return { json: { answers: items.filter((i) => i.id === 'hh/n_members').map((i) => ({ id: i.id, value: '20', expect_reject: true })), notes: [] }, assistant: '{}' };
  };
  const r2 = await runInterview(s2, { agent: agent2, rng: makeRng(3) });
  assert.ok(r2.findings.some((f) => f.type === 'constraint-accepted' && f.id === 'hh/n_members'));
  // Out of turns: the rest is filled randomly and reported.
  const s3 = newSession();
  const r3 = await runInterview(s3, { agent: async () => ({ json: { answers: [], notes: [] }, assistant: '{}' }), rng: makeRng(4), maxTurns: 1 });
  assert.ok(r3.findings.some((f) => f.type === 'turn-limit'));
  s3.finalize();
  assert.deepEqual(finalFindings(s3), []);
  // A consent "no" interview needs only one turn.
  const r = await runInterview(s, { agent, rng: makeRng(1) });
  assert.equal(r.turns, 1);
});

test('synth: required question with no choices is reported', async () => {
  const xml = sampleXml.replace('<bind nodeset="/data/hh/facility" type="string"/>', '<bind nodeset="/data/hh/facility" type="string" required="true()"/>');
  const s = new FormSession(new XForm(xml), { externalData: {}, itemsets });
  const r = await runInterview(s, { rng: makeRng(5) });
  if (s.nodesAt('/data/consent')[0].value === 'yes') assert.ok(r.findings.some((f) => f.type === 'no-choices' && f.id === 'hh/facility'));
});

test('synth: overview, prompts and report helpers', () => {
  const o = formOverview(form);
  assert.match(o, /age \[integer, required\] "Age of \$\{name\}" — constraint: \. >= 18 and \. < 120/);
  assert.match(o, /repeat members "Household member" \(number of entries = \$\{n_members\}\) — shown if \$\{consent\} = 'yes'/);
  assert.match(o, /consent \[select_one, required\] .* choices: yes=Yes, no=No/);
  assert.doesNotMatch(o, /^\s*facility_type \[/m); // calculations are left out
  // Long forms get a shorter outline: first without choice lists, then names only.
  const mid = formOverview(form, { maxChars: o.length - 1 });
  assert.match(mid, /^\(Long form/);
  assert.match(mid, /consent \[select_one, required\] .*\(choices\)/);
  assert.doesNotMatch(mid, /yes=Yes/);
  const short = formOverview(form, { maxChars: 50 });
  assert.match(short, /· .*consent/);
  assert.match(short, /repeat members .* — shown if \$\{consent\} = 'yes'/);
  assert.doesNotMatch(short, /\[select_one/);
  assert.equal(shortExpr(" /data/hh/age  >= 18 and instance('x')/root/item"), "${age} >= 18 and instance('x')/root/item");
  const sys = interviewerSystem({ title: 'T', overview: o, profiles: 'rural', objectives: 'edges' });
  assert.match(sys, /TESTING OBJECTIVES\nedges/);
  assert.match(sys, /RESPONDENT PROFILES FOR THIS RUN\nrural/);
  assert.equal(AGENT_SCHEMA.additionalProperties, false);

  const ivs = [
    { index: 1, findings: [{ type: 'no-choices', level: 'warn', id: 'members[2]/x', message: 'm' }] },
    { index: 2, findings: [{ type: 'no-choices', level: 'warn', id: 'members[1]/x', message: 'm' }, { type: 'fallback', level: 'info', id: 'a', message: 'f' }] },
  ];
  const sum = summarizeFindings(ivs);
  assert.equal(sum[0].id, 'members[]/x');
  assert.deepEqual(sum[0].interviews, [1, 2]);
});

test('synth: coverage lists questions never answered and choices never picked', () => {
  const s = newSession();
  applyAnswer(s, pendingItems(s)[0], 'no');
  const cov = coverage(form, [stripWhitespace(parseXML(s.toXML()))]);
  assert.ok(cov.neverAnswered.includes('hh/age'));
  assert.ok(!cov.neverAnswered.includes('consent'));
  assert.ok(!cov.neverAnswered.includes('intro_note'), 'notes are not questions');
  assert.deepEqual(cov.unusedChoices.find((c) => c.id === 'consent').values, ['yes']);
});

test('export: Kobo-style CSV columns, select_multiple 1/0 columns, repeats as linked tables', async () => {
  const subs = [];
  for (let i = 0; i < 3; i++) {
    const s = newSession();
    await runInterview(s, { rng: makeRng(i + 50) });
    s.finalize();
    subs.push({ xml: s.toXML(), submittedAt: '2026-12-01T09:30:00.000Z', submittedBy: 'enum1' });
  }
  const tables = exportLayout(form);
  assert.deepEqual(tables.map((t) => t.name), ['data', 'members', 'visits']);
  const files = koboCsv(form, subs, { version: 'v1' });
  const [main, members] = files;
  const header = main.csv.split('\r\n')[0].split(';');
  assert.deepEqual(header.slice(0, 9), ['start', 'end', 'consent', 'hh/name', 'hh/age', 'hh/sources', 'hh/sources/well', 'hh/sources/river', 'hh/sources/tap']);
  assert.ok(!header.includes('intro_note') && !header.includes('meta/instanceID'), 'notes and meta are left out');
  assert.ok(header.includes('hh/facility_type'), 'calculations are included');
  assert.deepEqual(header.slice(-10), ['_id', '_uuid', '_submission_time', '_validation_status', '_notes', '_status', '_submitted_by', '__version__', '_tags', '_index']);
  assert.equal(main.rows, 3);
  const row = main.csv.split('\r\n')[1].split(';');
  const col = (name) => row[header.indexOf(name)];
  assert.equal(col('_submission_time'), '2026-12-01T09:30:00');
  assert.equal(col('_submitted_by'), 'enum1');
  assert.equal(col('__version__'), 'v1');
  assert.match(col('_uuid'), /^[0-9a-f-]{36}$/);
  if (col('consent') === 'yes') {
    for (const c of ['well', 'river', 'tap']) assert.equal(col(`hh/sources/${c}`), col('hh/sources').split(' ').includes(c) ? '1' : '0');
  }
  const mh = members.csv.split('\r\n')[0].split(';');
  assert.deepEqual(mh.slice(0, 5), ['members/m_name', 'members/m_age', '_index', '_parent_table_name', '_parent_index']);
  const total = subs.reduce((n, sub) => n + (sub.xml.match(/<members>/g) || []).length, 0);
  assert.equal(members.rows, total);
  assert.equal(main.filename, 'Sample household survey.csv');
  assert.equal(members.filename, 'Sample household survey - members.csv');
});

test('export: quoting and geopoint columns', () => {
  const xml = sampleXml
    .replace('<email/>', '<email/><gps/>')
    .replace('<bind nodeset="/data/contact/email" type="string"/>', '<bind nodeset="/data/contact/email" type="string"/><bind nodeset="/data/contact/gps" type="geopoint"/>');
  const f = new XForm(xml);
  const inst = `<data id="sample_household"><consent>yes</consent><hh><name>Doe; "Jo"</name></hh><contact><gps>11.5 13.1 300 5</gps></contact><meta><instanceID>uuid:abc</instanceID></meta></data>`;
  const [main] = koboCsv(f, [{ xml: inst }], { sep: ';' });
  const [h, r] = main.csv.split('\r\n');
  const header = h.split(';');
  const gi = header.indexOf('contact/gps');
  assert.deepEqual(header.slice(gi, gi + 5), ['contact/gps', '_gps_latitude', '_gps_longitude', '_gps_altitude', '_gps_precision']);
  assert.ok(r.includes('"Doe; ""Jo"""'));
  assert.ok(r.includes(';11.5 13.1 300 5;11.5;13.1;300;5;'));
  assert.ok(r.includes(';abc;'));
});

test('synth: partial recalculation gives the same data as recalculating everything', async () => {
  for (let i = 0; i < 25; i++) {
    const fill = async (full) => {
      const s = newSession({ now: () => new Date('2026-11-05T10:00:00Z'), random: makeRng(50 + i) });
      s.fullRecalc = full;
      const r = await runInterview(s, { rng: makeRng(3000 + i), explore: 0.5 });
      s.finalize();
      return s.toXML().replace(/uuid:[0-9a-f-]+/g, 'uuid') + JSON.stringify(r.log);
    };
    assert.equal(await fill(false), await fill(true), `interview ${i}`);
  }
});

test('synth: the form\'s random() follows the session seed', () => {
  const xml = sampleXml.replace('</model>', '<bind nodeset="/data/rnd" type="string" calculate="once(random())"/></model>').replace('<meta>', '<rnd/><meta>');
  const f = new XForm(xml);
  const val = (seed) => {
    const s = new FormSession(f, { externalData: ext(), itemsets, random: makeRng(seed) });
    return s.nodesAt('/data/rnd')[0].value;
  };
  assert.notEqual(val(1), '');
  assert.equal(val(1), val(1));
  assert.notEqual(val(1), val(2));
});

test('synth: a test value the form accepts is undone, so the real answer still goes in', async () => {
  const s = newSession();
  // The agent first tries 0 visits expecting a rejection; the form accepts it.
  const agent = fakeAgent({ consent: 'yes', 'hh/age': '41', 'hh/n_members': '1', visits: '2' });
  const base = agent;
  let tried = false;
  const wrapped = async (messages) => {
    const r = await base(messages);
    r.json.answers = r.json.answers.map((a) => (a.id === 'visits' && !tried ? ((tried = true), { ...a, value: '0', expect_reject: true }) : a));
    return r;
  };
  const r = await runInterview(s, { agent: wrapped, rng: makeRng(9), batchSize: 6 });
  assert.ok(tried);
  assert.ok(r.findings.some((f) => f.type === 'constraint-accepted' && f.id === 'visits'));
  assert.equal(s.nodesAt('/data/visits').length, 2, 'the real answer (2 visits) replaced the test value');
  assert.match(base.calls.join('\n'), /visits: "0" was ACCEPTED \(not rejected\)\. It has been cleared/);
});

test('synth: a required question with no choices is not put to the agent', async () => {
  const xml = sampleXml.replace('<bind nodeset="/data/hh/facility" type="string"/>', '<bind nodeset="/data/hh/facility" type="string" required="true()"/>');
  const s = new FormSession(new XForm(xml), { externalData: {}, itemsets });
  const agent = fakeAgent({ consent: 'yes', 'hh/age': '41', 'hh/n_members': '1', visits: '1' });
  const r = await runInterview(s, { agent, rng: makeRng(4), batchSize: 6 });
  assert.ok(!agent.calls.some((c) => c.includes('"id":"hh/facility"')), 'facility was presented');
  assert.ok(r.findings.some((f) => f.type === 'no-choices' && f.id === 'hh/facility'));
});

test('synth: household plan fills the roster without asking the agent', async () => {
  const { rosterMapMessage, checkRosterMap, householdPrefill, planSchema } = await import('../public/js/synth.js');
  const s = newSession();
  const msg = rosterMapMessage(s);
  assert.match(msg, /repeat members .*\n\s+m_name \[text\]/);
  assert.match(msg, /INTEGER QUESTIONS OUTSIDE REPEATS[\s\S]*n_members "How many other household members\?"/);
  // What a model would return; made-up names are dropped.
  const map = checkRosterMap(s, {
    roster_repeat: '', size_question: 'n_members', respondent_not_in_roster: true, member_repeats: ['members', 'nope'],
    fields: [
      { question: 'm_name', attribute: 'name', choices: [] },
      { question: 'm_age', attribute: 'age', choices: [] },
      { question: 'ghost', attribute: 'age', choices: [] },
    ],
  });
  assert.deepEqual(map.memberRepeats, ['members']);
  assert.deepEqual(map.fields.map((f) => f.question), ['m_name', 'm_age']);
  assert.ok(planSchema({ household: true }).properties.interviews.items.required.includes('household'));

  const household = [
    { name: 'Amina', age: 41, sex: 'female', relationship: 'head' },
    { name: 'Musa', age: 12, sex: 'male', relationship: 'child' },
    { name: 'Hauwa', age: 9, sex: 'female', relationship: 'child' },
  ];
  const agent = fakeAgent({ consent: 'yes', 'hh/name': 'Amina', 'hh/age': '41', visits: '1' });
  const r = await runInterview(s, { agent, rng: makeRng(2), batchSize: 6, prefill: householdPrefill(s.form, map, household) });
  s.finalize();
  assert.equal(s.nodesAt('/data/hh/n_members')[0].value, '2', 'other members only');
  assert.deepEqual(s.nodesAt('/data/members/m_name').map((n) => n.value), ['Musa', 'Hauwa']);
  assert.deepEqual(s.nodesAt('/data/members/m_age').map((n) => n.value), ['12', '9']);
  assert.ok(!agent.calls.some((c) => /"id":"(hh\/n_members|members\[\d\]\/m_(name|age))"/.test(c)), 'roster questions were put to the agent');
  assert.equal(r.log.filter((l) => l.by === 'plan' && l.ok).length, 5);
});
