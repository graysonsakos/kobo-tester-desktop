import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { xlsxWorkbook, toCsv, storedZip } from '../public/js/xlsx.js';
import { reportSheets, findingsRows, FINDINGS_COLUMNS } from '../public/js/synthreport.js';

// Read the entries of a zip (stored or deflated) from its central directory.
function unzip(buf) {
  const b = Buffer.from(buf);
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = b.readUInt16LE(end + 10);
  let p = b.readUInt32LE(end + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    const method = b.readUInt16LE(p + 10);
    const size = b.readUInt32LE(p + 20);
    const nameLen = b.readUInt16LE(p + 28);
    const extra = b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    const local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nameLen);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const data = b.subarray(start, start + size);
    out[name] = (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    p += 46 + nameLen + extra;
  }
  return out;
}

const run = {
  id: 'r1',
  formTitle: 'Household survey',
  method: 'ai',
  count: 2,
  done: 2,
  failed: 1,
  seed: '42',
  status: 'complete',
  createdAt: '2026-12-01T10:00:00Z',
  ai: { model: 'm' },
  profiles: 'rural',
  files: [{ filename: 'Household survey.csv', table: 'main', rows: 1 }],
  interviews: [
    { index: 1, label: 'A & B <x>', turns: 2, log: [{ id: 'age', value: '200', by: 'agent', ok: false, error: 'too old', expectReject: true }, { id: 'age', value: '40', by: 'agent', ok: true }], findings: [{ type: 'constraint-rejected', level: 'info', id: 'age', message: 'ok' }] },
    { index: 2, label: 'C', error: 'boom', findings: [{ type: 'error', level: 'error', message: 'boom' }] },
  ],
};
const report = {
  findings: [
    { type: 'error', level: 'error', id: '', message: 'boom', interviews: [2] },
    { type: 'constraint-rejected', level: 'info', id: 'grp/age', message: 'ok, "quoted"', interviews: [1, 2] },
  ],
  coverage: { neverAnswered: ['grp/x'], unusedChoices: [{ id: 'grp/sex', values: ['f', 'o'] }] },
};

test('findings rows and CSV', () => {
  const rows = findingsRows(report.findings);
  assert.deepEqual(rows[1], ['Info', 'Invalid value rejected (as expected)', 'grp/age', 'ok, "quoted"', 2, '1, 2', 'constraint-rejected']);
  const csv = toCsv(FINDINGS_COLUMNS, rows);
  assert.ok(csv.startsWith('﻿Level,Finding,Question,Detail'));
  assert.match(csv, /"ok, ""quoted"""/);
});

test('report workbook has one sheet per section, with escaped text', () => {
  const sheets = reportSheets(run, report);
  assert.deepEqual(sheets.map((s) => s.name), ['Summary', 'Findings', 'Coverage', 'Interviews', 'Interview issues', 'Answers', 'Dataset files']);
  assert.equal(sheets[5].rows.length, 2);
  assert.equal(sheets[3].rows[1][2], 'Failed');
  const files = unzip(xlsxWorkbook(sheets));
  assert.ok(files['[Content_Types].xml'] && files['xl/workbook.xml'] && files['xl/styles.xml']);
  assert.match(files['xl/workbook.xml'], /<sheet name="Interview issues" sheetId="5" r:id="rId5"\/>/);
  assert.match(files['xl/worksheets/sheet4.xml'], /A &amp; B &lt;x&gt;/);
  assert.match(files['xl/worksheets/sheet2.xml'], /<c r="E2" s="2"><v>1<\/v><\/c>/); // numbers stay numbers
  assert.match(files['xl/worksheets/sheet2.xml'], /<autoFilter ref="A1:G3"\/>/);
});

test('sheet names are cleaned and made unique; empty sheets still valid', () => {
  const files = unzip(xlsxWorkbook([
    { name: 'a/b:c*?[d]', columns: ['x'], rows: [] },
    { name: 'A B C   D', columns: ['x'], rows: [] },
    { name: 'x'.repeat(40), columns: ['x'], rows: [['\u0001ok']] },
  ]));
  const names = [...files['xl/workbook.xml'].matchAll(/name="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(names[0], 'a b c   d');
  assert.equal(names[1], 'A B C   D 2');
  assert.equal(names[2].length, 31);
  assert.doesNotMatch(files['xl/worksheets/sheet1.xml'], /autoFilter/);
  assert.match(files['xl/worksheets/sheet3.xml'], />ok</);
});

test('stored zip round-trips UTF-8', () => {
  assert.equal(unzip(storedZip([{ name: 'é.txt', data: 'héllo' }]))['é.txt'], 'héllo');
});
