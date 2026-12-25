/**
 * Story 5.9, criterion 2: an attachment line of a session's report ("- [plan.pdf]: /files/plan.pdf",
 * utils/sessionReport.js) is read in time that grows with its length only, and as before.
 *
 * OLD is the pattern until then. Each text stands with the answer OLD gives, which is checked too.
 * One thing changed: a sign that ends a line (U+2028, U+2029 or a lone \r) between the colon and the
 * address. The last test is for the texts under a heading that stands many times.
 */
const { attachmentsOf, joinReports, readReport } = require('../utils/sessionReport');

const OLD = /^-\s*\[(.*?)\]:\s*(\S.*)$/;
const answer = (m) => (m ? [m[1], m[2].trim()] : null);
const before = (line) => answer(OLD.exec(line.trim()));
const now = (line) => { const [a] = attachmentsOf({ attachments: line }); return a ? [a.filename, a.url] : null; };

const TABLE = [
  ['- [plan.pdf]: /files/plan.pdf', ['plan.pdf', '/files/plan.pdf']],
  ['- [plan.pdf]: https://files.example.test/a/plan.pdf?x=1&y=2#z', ['plan.pdf', 'https://files.example.test/a/plan.pdf?x=1&y=2#z']],
  ['-[plan.pdf]:/files/plan.pdf', ['plan.pdf', '/files/plan.pdf']],
  ['-   [plan.pdf]:    /files/plan.pdf', ['plan.pdf', '/files/plan.pdf']],
  ['  - [plan.pdf]: /files/plan.pdf  ', ['plan.pdf', '/files/plan.pdf']],
  ['-\t[plan.pdf]:\t/files/plan.pdf', ['plan.pdf', '/files/plan.pdf']],
  ['-\u00a0[plan.pdf]:\u00a0/files/plan.pdf', ['plan.pdf', '/files/plan.pdf']],
  ['- [plan.pdf]: /files/plan.pdf\r', ['plan.pdf', '/files/plan.pdf']],
  ['- [my plan (2).pdf]: /files/my plan (2).pdf', ['my plan (2).pdf', '/files/my plan (2).pdf']],
  ['- [plan [final].pdf]: /files/plan.pdf', ['plan [final].pdf', '/files/plan.pdf']],
  ['- [plan]v2.pdf]: /files/plan.pdf', ['plan]v2.pdf', '/files/plan.pdf']],
  ['- [a]: b]: /files/plan.pdf', ['a', 'b]: /files/plan.pdf']],
  ['- [a]:]: /files/plan.pdf', ['a', ']: /files/plan.pdf']],
  ['- [a: b.pdf]: /files/plan.pdf', ['a: b.pdf', '/files/plan.pdf']],
  ['- [[a]]: /files/plan.pdf', ['[a]', '/files/plan.pdf']],
  ['- []: /files/plan.pdf', ['', '/files/plan.pdf']],
  ['- [ ]: /files/plan.pdf', [' ', '/files/plan.pdf']],
  ['- [plan.pdf]: x', ['plan.pdf', 'x']],
  ['- [plan.pdf]: - [other.pdf]: /files/other.pdf', ['plan.pdf', '- [other.pdf]: /files/other.pdf']],
  ['- [കുറിപ്പ്.pdf]: /files/കുറിപ്പ്.pdf', ['കുറിപ്പ്.pdf', '/files/കുറിപ്പ്.pdf']],
  ['- [😀.png]: /files/😀.png', ['😀.png', '/files/😀.png']],
  ['- [plan.pdf]:', null],
  ['- [plan.pdf]:   ', null],
  ['- [plan.pdf]:\u2028', null],
  ['- [plan.pdf]:\u2029', null],
  ['- [plan.pdf]:\r', null],
  ['- [plan.pdf] /files/plan.pdf', null],
  ['- [plan.pdf] : /files/plan.pdf', null],
  ['- [plan.pdf: /files/plan.pdf', null],
  ['- plan.pdf]: /files/plan.pdf', null],
  ['- plan.pdf: /files/plan.pdf', null],
  ['[plan.pdf]: /files/plan.pdf', null],
  ['* [plan.pdf]: /files/plan.pdf', null],
  ['\u2014 [plan.pdf]: /files/plan.pdf', null],
  ['-- [plan.pdf]: /files/plan.pdf', null],
  ['x - [plan.pdf]: /files/plan.pdf', null],
  ['/files/plan.pdf', null],
  ['-', null],
  ['', null],
  // A sign that ends a line inside: never written by the forms.
  ['- [pl\u2028an.pdf]: /files/plan.pdf', null],
  ['- [pl\u2029an.pdf]: /files/plan.pdf', null],
  ['- [pl\ran.pdf]: /files/plan.pdf', null],
  ['- [plan.pdf]: /files\u2028/plan.pdf', null],
  ['- [plan.pdf]: /files\u2029/plan.pdf', null],
  ['- [plan.pdf]: /files\r/plan.pdf', null],
  ['-\u2028[plan.pdf]: /files/plan.pdf', ['plan.pdf', '/files/plan.pdf']],
  ['-\u2029[plan.pdf]: /files/plan.pdf', ['plan.pdf', '/files/plan.pdf']],
  ['-\r[plan.pdf]: /files/plan.pdf', ['plan.pdf', '/files/plan.pdf']],
];

it.each(TABLE)('%j', (line, old) => {
  expect(before(line)).toEqual(old);
  expect(now(line)).toEqual(old);
});

it('thousands of texts made of the signs of such a line: the same answers', () => {
  const pieces = ['- ', '-', '[', ']', ']:', ':', ' ', 'a', '/x.pdf', '\t', '\u00a0', '- [', ']: '];
  let seed = 59;
  const next = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const lines = Array.from({ length: 20000 }, (_, i) => (i % 2 ? '- [' : '') + Array.from({ length: next(10) }, () => pieces[next(pieces.length)]).join(''));
  expect(lines.filter((l) => JSON.stringify(before(l)) !== JSON.stringify(now(l)))).toEqual([]);
  expect(lines.filter((l) => before(l)).length).toBeGreaterThan(1000);
});

it.each(['\u2028', '\u2029', '\r', ' \r '])('the one difference: %j between the colon and the address is no attachment, and the line is kept', (sign) => {
  const line = `- [plan.pdf]:${sign}/files/plan.pdf`;
  expect(before(line)).toEqual(['plan.pdf', '/files/plan.pdf']);
  expect(now(line)).toBe(null);
  expect(joinReports({ attachments: line }, { attachments: '- [b.pdf]: /b.pdf' }).attachments).toBe(`${line}\n- [b.pdf]: /b.pdf`);
});

it.each(['\u2028', '\u2029', '\r'])('40,000 characters with %j near the end take under 10 ms', (separator) => {
  const line = `-[${']:x'.repeat(13332)}${separator}a`;
  const ms = Math.min(...[1, 2, 3].map(() => { const from = performance.now(); attachmentsOf({ attachments: line }); return performance.now() - from; }));
  expect(ms).toBeLessThan(10);
});

describe('a heading that stands many times', () => {
  const HEADS = { operations: '--- Message to Operations ---', opening: '--- Client Opening Statement ---', attachments: '--- Operation Attachments ---' };

  it('keeps each text, in order; attachments a line apart, the rest a blank line, empty ones left out', () => {
    const text = ['first', HEADS.operations, 'a', HEADS.attachments, '- [x]: /x', HEADS.operations, '  ', HEADS.operations, 'b', HEADS.attachments, '- [y]: /y'].join('\n');
    expect(readReport(text)).toEqual({ message: 'first', operations: 'a\n\nb', opening: '', attachments: '- [x]: /x\n- [y]: /y' });
  });

  it.each(Object.entries(HEADS))('%s: a report of 5 MB is read in under a second', (part, heading) => {
    const text = `${heading}\nx\n`.repeat(Math.ceil(4900000 / (heading.length + 3)));
    const from = performance.now();
    const parts = readReport(text);
    expect(performance.now() - from).toBeLessThan(1000); // joined one by one: about 5 s
    expect(parts[part].startsWith('x\n')).toBe(true);
  });
});
