/** Story 5.8: the list of rate sheets that lack what an earlier one had reads only, and prints ids and amounts. */
const { run } = require('../scripts/list-lost-rates');

const asked = [];
const said = [];
const sheet = (id, day, more) => ({ id, day, employee: null, email: 'SECRET', ...more });
// As the query orders them: the sheet that counts comes first
const ROWS = [
  // lost by a new day's save: the old column of the package amount, and a rate
  sheet('t1', '2026-03-02', { commission_amounts: { individual: 400 }, employee: 'E-7' }), sheet('t1', '2026-01-05', { commission_amounts: { individual: 300 }, commission_amount_package: '700.00', doctor_commission_followup: '500.00', employee: 'E-7' }),
  // nothing lost: the map has what the old column had; other amounts are no loss
  sheet('t2', '2026-03-02', { commission_amounts: { individual: 400 }, doctor_commission_followup: 600 }), sheet('t2', '2026-01-05', { commission_amount_individual: 300, doctor_commission_followup: 500 }),
  // lost two saves ago, the newest that had it is named; 0 is an amount
  sheet('t3', '2026-03-02', {}), sheet('t3', '2026-02-02', {}), sheet('t3', '2026-01-05', { doctor_commission_packages: { couple_followup: 0 } }), sheet('t3', '2025-12-01', { doctor_commission_packages: { couple_followup: 800 } }),
  // a later sheet that does not count, and one sheet only
  sheet('t4', '2026-03-02', {}), sheet('t4', '2026-04-01', { doctor_commission_individual: 900 }), sheet('t5', null, { doctor_commission_individual: 900 }),
];
const client = (rows) => class { on() {} async connect() {} async end() {} async query(sql) { asked.push(sql); if (rows === 'fails') throw new Error('no'); return { rows: /^select d\./.test(sql) ? rows : [] }; } };
const LOCAL = { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x' };
const go = (rows = ROWS, env = LOCAL, argv = []) => { asked.length = 0; said.length = 0; return run({ argv, env, Client: client(rows), out: (l) => said.push(l) }); };

test('it reads only, and names what is missing with the sheet that had it', async () => {
  expect(await go()).toBe(1);
  expect([asked[0], asked.length, asked.at(-1)]).toEqual(['begin transaction read only', 3, 'rollback']);
  expect(said.slice(1)).toEqual([
    'employee E-7, sheet of 2026-03-02 lacks:', '  rate for a follow-up session: ₹500 on the sheet of 2026-01-05', "  Koott's amount package: ₹700 on the sheet of 2026-01-05",
    'therapist t3, sheet of 2026-03-02 lacks:', '  rate couple_followup: ₹0 on the sheet of 2026-01-05',
    '5 therapists with a rate sheet were looked at, 2 lack something an earlier sheet had. Nothing was changed.',
    'Each may be lost or emptied on purpose: finance decides, and types it again where it was lost.',
  ]);
  expect(said.join()).not.toContain('SECRET');
});

test('0 nothing is missing; 2 it could not run, or production without --allow-production', async () => {
  expect(await go(ROWS.slice(2, 4))).toBe(0);
  expect(await go('fails')).toBe(2);
  expect(await go(ROWS, { ...LOCAL, KOOTT_ENV: 'production' })).toBe(2);
  expect(asked).toEqual([]);
});
