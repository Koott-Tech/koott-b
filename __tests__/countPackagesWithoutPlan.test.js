/** Story 5.3: the count of packages without a plan reads only, and prints ids and numbers. */
const { run } = require('../scripts/count-packages-without-plan');

const asked = [];
const said = [];
const client = (table) => class { on() {} async connect() {} async end() {} async query(sql) {
  asked.push(sql);
  if (/to_regclass/.test(sql)) return { rows: [{ yes: table }] };
  return { rows: /^with own/.test(sql) ? [{ id: 'id-1', total: 7, used: 1, pieces: false, whose: 'SECRET' }, { id: 'id-2', total: 3, used: 1, pieces: true }] : [] };
} };
const go = (env, argv = [], table = true) => { asked.length = 0; said.length = 0; return run({ argv, env, Client: client(table), out: (l) => said.push(l) }); };
const LOCAL = { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x' };

test('it reads only, and prints ids and counts', async () => {
  expect(await go(LOCAL)).toBe(0);
  expect(asked[0]).toBe('begin transaction read only');
  expect(asked.at(-1)).toBe('rollback');
  expect(asked.slice(1, -1).filter((q) => !/^(select|with own)/.test(q) || /\b(insert|update|delete)\b/i.test(q))).toEqual([]);
  expect(said.slice(1)).toEqual(['id-1: 1 of 7 used', 'id-2: 1 of 3 used, stands alone beside another one',
    '2 packages without a plan have sessions left, 8 sessions in all.', expect.stringMatching(/^1 of them stand in no group/)]);
});

test('a database without refund requests is counted too', async () => {
  expect(await go(LOCAL, [], false)).toBe(0);
  expect(asked.join()).not.toMatch(/from public\.refund_requests/);
});

test('production is refused without --allow-production', async () => {
  expect(await go({ KOOTT_ENV: 'production', DATABASE_URL: LOCAL.DATABASE_URL })).toBe(1);
  expect(asked).toEqual([]);
});
