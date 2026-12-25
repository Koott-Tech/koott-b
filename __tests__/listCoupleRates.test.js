/** Story 5.8: the list of therapists with two couple rates reads only, and prints ids and amounts. */
jest.mock('../config/supabase', () => ({ supabaseAdmin: {} }));
const { run, ratesOf } = require('../scripts/list-couple-rates');

const asked = [];
const said = [];
const sheet = (id, packages, more) => ({ id, packages, base: null, employee: null, email: 'SECRET', ...more });
const ROWS = [
  sheet('t1', { couple_session: 900, couple_followup: 700 }, { employee: 'E-7' }), sheet('t2', { couple_session: '900', couple_followup: '1200' }), sheet('t3', { cpl_session: 900, couple_followup: 900 }),
  sheet('t4', { couple_session: 900, couple_followup: 0 }), sheet('t5', { couple_followup: 700 }), sheet('t6', null), sheet('t7', { couple_followup: 700 }, { base: 700 }),
];
const client = (rows) => class { on() {} async connect() {} async end() {} async query(sql) { asked.push(sql); if (rows === 'fails') throw new Error('no'); return { rows: /^select distinct/.test(sql) ? rows : [] }; } };
const LOCAL = { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x' };
const go = (rows = ROWS, env = LOCAL) => { asked.length = 0; said.length = 0; return run({ argv: [], env, Client: client(rows), out: (l) => said.push(l) }); };

test('it reads only; the list, and how many have only one', async () => {
  expect(await go()).toBe(1);
  expect([asked[0], asked.length, asked.at(-1)]).toEqual(['begin transaction read only', 3, 'rollback']);
  expect(said.slice(1)).toEqual([
    'employee E-7: couple session ₹900, couple follow-up ₹700', 'therapist t2: couple session ₹900, couple follow-up ₹1200', 'therapist t4: couple session ₹900, couple follow-up ₹0',
    '7 therapists with a rate sheet were looked at, 3 have two different rates. Nothing was changed.',
    '2 have the same amount for both, 0 only the couple session rate, 1 only the follow-up rate, 1 neither.',
  ]);
  expect(said.join()).not.toContain('SECRET');
});

test('0 nobody has two; 2 it could not run, or production without --allow-production', async () => {
  expect(await go(ROWS.slice(4))).toBe(0);
  expect(await go('fails')).toBe(2);
  expect(await go(ROWS, { ...LOCAL, KOOTT_ENV: 'production' })).toBe(2);
  expect(asked).toEqual([]);
});

test('it reads a sheet as the calculation does', () => {
  const { coupleRateOf } = require('../utils/sessionCommission');
  for (const { packages, base } of ROWS) {
    const dc = { doctor_commission_packages: packages, doctor_commission_individual: base };
    const { session, followup } = ratesOf({ packages, base });
    expect(Number(coupleRateOf(dc, { isFirstSession: true }) ?? NaN)).toBe(session ?? NaN);
    expect(Number(coupleRateOf(dc, { isFirstSession: false }) ?? NaN)).toBe(followup ?? session ?? NaN);
  }
});
