/** Story 5.8: the list of sessions at ₹0 reads only, prints ids and amounts, and checks its own number. */
const { run } = require('../scripts/count-zero-prices');

const asked = [];
const said = [];
const ROWS = [
  { id: 'id-1', status: 'booked', month: '2026-11', payment: 1000, logged: 1200, grp: 'look', name: 'SECRET' },
  { id: 'id-2', status: 'completed', month: null, payment: 900, logged: null, grp: 'look' },
  { id: 'id-3', status: 'booked', month: '2026-11', grp: 'free' },
];
const client = (again, table) => class { on() {} async connect() {} async end() {} async query(sql) {
  asked.push(sql);
  if (/to_regclass/.test(sql)) return { rows: [{ yes: table }] };
  if (/count\(\*\)::int as n from sources/.test(sql)) return { rows: [{ n: again }] };
  if (/^select count/.test(sql)) return { rows: [{ n: 3 }] };
  return { rows: /^with/.test(sql) ? ROWS : [] };
} };
const LOCAL = { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x' };
const go = (env = LOCAL, again = 2, table = true) => { asked.length = 0; said.length = 0; return run({ argv: [], env, Client: client(again, table), out: (l) => said.push(l) }); };

test('it reads only, and prints ids, months and amounts', async () => {
  expect(await go()).toBe(0);
  expect(asked[0]).toMatch(/read only$/);
  expect(asked.at(-1)).toBe('rollback');
  expect(asked.slice(1, -1).filter((q) => !/^(select|with)/.test(q) || /\b(insert|update|delete)\b/i.test(q.replace(/'[^']*'/g, '')))).toEqual([]);
  expect(said.slice(1, 3)).toEqual(['id-1: booked, 2026-11, likely ₹1200 (change log, payment of ₹1000)', 'id-2: completed, no date, likely ₹900 (payment)']);
  expect(said.at(-1)).toMatch(/^3 sessions are at ₹0 in all: 2 to look at, .* 1 free\. A plain count: 3\.$/);
  expect(said.join()).not.toContain('SECRET');
});

test('two numbers that differ: exit 1', async () => {
  expect(await go(LOCAL, 5)).toBe(1);
  expect(said.at(-1)).toMatch(/do not use/);
});

test('production\'s tables have no refund requests', async () => {
  expect(await go(LOCAL, 2, false)).toBe(0);
  expect(asked.join()).not.toMatch(/from public\.refund_requests/);
});

test('production is refused without --allow-production', async () => {
  expect(await go({ ...LOCAL, KOOTT_ENV: 'production' })).toBe(1);
  expect(asked).toEqual([]);
});
