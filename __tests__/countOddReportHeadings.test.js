/** Story 5.2: which stored reports name a part for the team without a heading koott-b knows. */
const { run, oddParts, isOurTitle } = require('../scripts/count-odd-report-headings');

test.each([
  ['the live site\'s heading', { report: 'a\n\n--- Message to Operations ---\nb' }, []],
  ['another spelling', { report: 'a\n---message  to operations---\nb' }, []],
  ['no heading', { report: 'a\nMessage to operations: b\nClient opening statement: c' }, ['operations', 'opening']],
  ['only in session_notes', { report: null, session_notes: 'n\n\n--- Report ---\nOperation attachments: x' }, ['attachments']],
  ['only in private notes', { report: 'a', session_notes: 'message to operations\n\n--- Report ---\na' }, []],
])('%s', (_n, row, parts) => { expect(oddParts(row)).toEqual(parts); });

const TWO = [
  { first_text: 'Koott - Meera M with Anu X', second_text: 'SECRET a' }, { first_text: 'SECRET b', second_text: 'SECRET c' }, { first_text: 'SECRET d', second_text: 'Koott Session' },
];
test.each([
  [require('../utils/sessionTitleFormatter').buildKoottSessionTitle({ clientName: 'Meera M', psychologistName: 'Dr. Anu X' }), true],
  ['Koott Session \u2014 Meera & Anu', true], [' Free Assessment Session ', true], ['Koott helped me with my sleep', false],
  ['Koott - Meera with Anu\nWe talked about sleep', false], ['We talked in a free assessment session', false],
])('%j: a title of ours? %s', (text, ours) => { expect(isOurTitle(text)).toBe(ours); });

test('it reads only, and prints ids and counts', async () => {
  const asked = [];
  class Client { on() {} async connect() {} async end() {} async query(sql) { asked.push(sql); if (/as likely/.test(sql)) return { rows: [{ alone: 7, likely: 2 }] }; if (/second_text/.test(sql)) return { rows: TWO }; if (/only_first/.test(sql)) return { rows: [{ only_first: 4 }] }; return { rows: /^select/.test(sql) ? [{ id: 'id-1', report: 'SECRET message to operations' }] : [] }; } }
  const said = [];
  expect(await run({ argv: [], env: { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x' }, Client, out: (l) => said.push(l) })).toBe(1);
  expect(asked[0]).toBe('begin transaction read only');
  expect(asked.filter((q) => !/^(begin|select|rollback)/.test(q))).toEqual([]);
  expect(said.join('\n')).toMatch(/id-1: operations/);
  expect(said.join('\n')).toMatch(/7 sessions that are not completed .*; 2 of them/);
  expect(said.join('\n')).toMatch(/^3 completed sessions .* in 2 one of them is a title of ours, in 1 both look written by a person\.$/m);
  expect(said.join('\n')).toMatch(/^4 completed sessions hold the client's summary only in summary/m);
  expect(said.join('\n')).not.toMatch(/SECRET|Meera/);
});
