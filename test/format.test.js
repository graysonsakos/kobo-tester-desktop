import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatLabel, plainLabel } from '../public/js/format.js';

const f = (text, ...values) => formatLabel([{ text }, ...values.map((v) => ({ value: v }))]);

test('markdown emphasis, headings, lists, links, line breaks', () => {
  assert.equal(f('**Bold** and __also__ and *it* and _it_'), '<strong>Bold</strong> and <strong>also</strong> and <em>it</em> and <em>it</em>');
  assert.equal(f('keep snake_case_names and 2 * 3 * 4'), 'keep snake_case_names and 2 * 3 * 4');
  // Collect-compatible: spaces inside bold markers, unclosed markers stay literal, "#Title" is a heading
  assert.equal(f('Individual is ** a member **'), 'Individual is <strong> a member </strong>');
  assert.equal(f('**END THE INTERVIEW:"'), '**END THE INTERVIEW:"');
  assert.equal(f('#Title'), '<h1>Title</h1>');
  assert.equal(f('# Title\nline one\nline two'), '<h1>Title</h1>line one<br>line two');
  assert.equal(f('Options:\n* one\n* **two**\n1. first\n2. second'), 'Options:<ul><li>one</li><li><strong>two</strong></li></ul><ol><li>first</li><li>second</li></ol>');
  assert.equal(f('See [the guide](https://example.org/a_b_c?x=1&y=2)'), 'See <a href="https://example.org/a_b_c?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">the guide</a>');
  assert.equal(f('[bad](javascript:alert(1))'), '[bad](javascript:alert(1))');
  assert.equal(f('\\*not italic\\*'), '&#42;not italic&#42;');
});

test('inline HTML from real Kobo forms', () => {
  assert.equal(
    f('<span style="color:red">**THIS PERSON IS YOUNGER THAN 15**</span>'),
    '<span style="color: red"><strong>THIS PERSON IS YOUNGER THAN 15</strong></span>'
  );
  assert.equal(f('Ask about the <u>main</u> source'), 'Ask about the <u>main</u> source');
  assert.equal(f('<span style="color:#f58a1f; font-family: Arial">x</span>'), '<span style="color: #f58a1f; font-family: Arial">x</span>');
  assert.equal(f('a<br>b<br/>c'), 'a<br>b<br>c');
  assert.equal(f('<font color="blue">blue</font>'), '<font color="blue">blue</font>');
  assert.equal(f('Tom &amp; Jerry&nbsp;!'), 'Tom &amp; Jerry !');
});

test('unsafe HTML is neutralised', () => {
  assert.equal(f('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.equal(f('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  assert.equal(f('<span onclick="x()" style="background:url(http://e)">t</span>'), '<span>t</span>');
  assert.equal(f('<a href="javascript:alert(1)">t</a>'), '<a>t</a>');
});

test('output values are plain text', () => {
  assert.equal(f('Hello **', '<b>Eve</b> **x**'), 'Hello **&lt;b&gt;Eve&lt;/b&gt; **x**');
  assert.equal(formatLabel([{ text: 'Age of **' }, { value: 'Amina' }, { text: '**' }]), 'Age of <strong>Amina</strong>');
  assert.equal(plainLabel([{ text: '<span style="color:red">**Stop**</span> now' }]), 'Stop now');
});
