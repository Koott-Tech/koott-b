/** Story 5.2: which stored reports name a part for the team without a heading koott-b knows. */
const { run, oddParts } = require('../scripts/count-odd-report-headings');

test.each([
  ['the live site\'s heading', { report: 'a\n\n--- Message to Operations ---\nb' }, []],
  ['another spelling', { report: 'a\n---message  to operations---\nb' }, []],
  ['no heading', { report: 'a\nMessage to operations: b\nClient opening statement: c' }, ['operations', 'opening']],
  ['only in session_notes', { report: null, session_notes: 'n\n\n--- Report ---\nOperation attachments: x' }, ['attachments']],
  ['only in private notes', { report: 'a', session_notes: 'message to operations\n\n--- Report ---\na' }, []],
])('%s', (_n, row, parts) => { expect(oddParts(row)).toEqual(parts); });

test('it reads only, and prints ids and counts', async () => {
  const asked = [];
  class Client { on() {} async connect() {} async end() {} async query(sql) { asked.push(sql); if (/as likely/.test(sql)) return { rows: [{ alone: 7, likely: 2 }] }; return { rows: /^select/.test(sql) ? [{ id: 'id-1', report: 'SECRET message to operations' }] : [] }; } }
  const said = [];
  expect(await run({ argv: [], env: { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x' }, Client, out: (l) => said.push(l) })).toBe(1);
  expect(asked[0]).toBe('begin transaction read only');
  expect(asked.filter((q) => !/^(begin|select|rollback)/.test(q))).toEqual([]);
  expect(said.join('\n')).toMatch(/id-1: operations/);
  expect(said.join('\n')).toMatch(/7 sessions that are not completed .*; 2 of them/);
  expect(said.join('\n')).not.toMatch(/SECRET/);
});
