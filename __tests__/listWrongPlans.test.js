/** Story 5.8: the list of wrong plans reads only, and prints ids, types and amounts. The query itself on real Postgres: deploy/local-aws/guardsPlans.js. */
jest.mock('../config/supabase', () => ({ supabaseAdmin: {} }));
const { run } = require('../scripts/list-wrong-plans');

const asked = [];
const said = [];
const plan = (id, type, price, more) => ({ id, therapist: 't1', type, sessions: 1, price, named_couple: false, named_one: false, booked_couple: false, currency: 'INR', own: '1500', off: false, psychiatrist: false, name: 'SECRET', ...more });
const RIGHT = [plan('r1', 'individual', '1500.00'), plan('r2', 'couple', '2500'), plan('r3', 'package_3', '4200', { sessions: 3 }), plan('r4', 'individual', '900', { psychiatrist: true }), plan('r5', 'individual', '40', { currency: 'USD' })];
const WRONG = [
  plan('w1', 'individual', '0', { own: null }), plan('w2', 'individual', '2500', { named_couple: true, booked_couple: true }), plan('w3', 'individual', '1200', { off: true }), plan('w4', 'individual', '1500', { own: null }),
  plan('w5', 'package_3', '6900', { sessions: 3, booked_couple: true }), plan('w6', 'couple', null, { named_one: true }), plan('w7', '', '40', { currency: 'USD', named_couple: true }),
];
const client = (rows) => class { on() {} async connect() {} async end() {} async query(sql) { asked.push(sql); if (rows === 'fails') throw new Error('no'); return { rows: /^select p\.id/.test(sql) ? rows : [] }; } };
const LOCAL = { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x' };
const go = (rows, env = LOCAL) => { asked.length = 0; said.length = 0; return run({ argv: [], env, Client: client(rows), out: (l) => said.push(l) }); };

test('it reads only; each wrong plan and why, and how many of each', async () => {
  expect(await go([...RIGHT, ...WRONG])).toBe(1);
  expect([asked[0], asked.length, asked.at(-1)]).toEqual(['begin transaction read only', 3, 'rollback']);
  expect(said.slice(1)).toEqual([
    'plan w1, therapist t1: individual, 1 session, ₹0: no price or ₹0',
    "plan w2, therapist t1: individual, 1 session, ₹2500: a couple's? by its name and a session booked with it; another price than the therapist's ₹1500",
    "plan w3, therapist t1 (switched off): individual, 1 session, ₹1200: another price than the therapist's ₹1500",
    'plan w4, therapist t1: individual, 1 session, ₹1500: the therapist has no price',
    "plan w5, therapist t1: package_3, 3 sessions, ₹6900: a couple's? by a session booked with it",
    "plan w6, therapist t1: couple, 1 session, no price: no price or ₹0; one person's? by its name",
    "plan w7, therapist t1: no type, 1 session, USD 40: a couple's? by its name",
    '12 plans that can be booked were looked at, 7 to look at. Nothing was changed.',
    "₹0: 2. A couple's as one person's: 3. One person's as a couple's: 1. Another price: 2. The therapist has no price: 1.",
  ]);
  expect(said.join()).not.toContain('SECRET');
});

test('0 none is wrong; 2 it could not run, or production without --allow-production', async () => {
  expect(await go(RIGHT)).toBe(0);
  expect(await go('fails')).toBe(2);
  expect(await go(WRONG, { ...LOCAL, KOOTT_ENV: 'production' })).toBe(2);
  expect(asked).toEqual([]);
});
