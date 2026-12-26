/**
 * Story 5.8: for each plan, finance's list of rates shows what a payout pays for all of its sessions
 * together, also where a rate is empty or 0. The payout itself is asked, for a client's first package
 * and for a later one. The amounts of the payout were worked out by hand from utils/sessionCommission.js.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
const { call, clockAt, quiet, DECEMBER } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');

const { id } = seed;
const T = { id: id('therapist Hema'), first_name: 'Hema', last_name: 'Test', email: 'hema@therapist.example.test', is_active: true };
beforeAll(quiet);
beforeEach(() => clockAt(DECEMBER));
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

async function both(type, rates, more = {}, count = 3) {
  jest.resetModules();
  const db = require('./support/pagedDatabase.cjs');
  const plan = { id: id('plan'), psychologist_id: T.id, name: 'Package of 3', package_type: type, session_count: count, price: 3900 };
  const bought = (n) => [1, 2, 3].slice(0, count).map((k) => seed.session(`p${n} ${k}`, {
    psychologist_id: T.id, client_id: id('client'), package_id: plan.id,
    // The site orders a plan of one session as an individual one, whatever the plan is.
    ...(count === 1 ? { session_type: 'Individual Session' } : { session_type: type.startsWith('couple') ? 'couple' : 'Package Session', package_group_id: id(`purchase ${n}`) }),
    package_session_number: k, session_count: count, price: k === 1 ? 3900 : 0, ...seed.on(`2026-12-0${k + (n - 1) * 4}`),
  }));
  const sessions = [bought(1), bought(2)];
  db.load({
    psychologists: [T], sessions: sessions.flat(), packages: [plan], users: [], payouts: [], payments: [], refund_requests: [], commission_history: [],
    clients: [{ id: id('client'), first_name: 'Tara', last_name: 'Joseph', created_at: '2026-01-05T10:00:00+05:30' }],
    doctor_commissions: [seed.rate(T, { doctor_commission_first_session: 900, doctor_commission_followup: 800, commission_amounts: { individual: 400, [type]: 600 }, doctor_commission_packages: rates, ...more })].filter(() => rates),
  });
  const finance = require('../controllers/financeController');
  const details = (await call(finance.getPendingPayouts, { query: { dateFrom: '2026-12-01', dateTo: '2026-12-31', psychologistId: T.id } })).data.payouts.flatMap((p) => p.session_details);
  const paid = sessions.map((list) => list.reduce((sum, s) => sum + details.find((d) => d.session_id === s.id).doctor_wallet, 0));
  const lists = [];
  for (const query of [{ listOnly: 'true' }, { dateFrom: '2026-12-01', dateTo: '2026-12-31' }]) {
    const [p] = (await call(finance.getCommissions, { query })).data.commissions[0].package_commissions;
    lists.push([p.doctor_commission_first_session, p.doctor_commission_followup]);
  }
  return { paid, lists };
}

const F = 'package_3_first_session'; const L = 'package_3_followup';
test.each([
  ['both typed', 'package_3', { [F]: 2600, [L]: 2400 }, {}, [2600, 2400]],
  ['the follow-up rate empty', 'package_3', { [F]: 2600 }, {}, [2600, 2600]],
  ['the first rate empty', 'package_3', { [L]: 2400 }, {}, [2400, 2400]],
  ['both empty: the price leaves 3,300 for the three of them', 'package_3', {}, {}, [3300, 3300]],
  ['the follow-up rate 0', 'package_3', { [F]: 2600, [L]: 0 }, {}, [2600, 3300]],
  ['the first rate 0', 'package_3', { [F]: 0, [L]: 2400 }, {}, [3300, 2400]],
  ['both 0', 'package_3', { [F]: 0, [L]: 0 }, {}, [3300, 3300]],
  ['the older columns for every package', 'package_3', {}, { doctor_commission_first_session_package: 2700 }, [2700, 2700]],
  ['no rate sheet at all: not known, so never a 0 that the form sends back', 'package_3', null, {}, [null, null]],
  ['a couple package without rates: the couple rate for each', 'couple_package_3', { couple_session: 850, couple_followup: 100 }, {}, [2550, 2550]],
])('%s', async (_n, type, rates, more, want) => {
  const { paid, lists } = await both(type, rates, more);
  lists.forEach((list) => expect(list).toEqual(want));
  paid.forEach((sum, i) => expect(Math.abs(sum - want[i])).toBeLessThanOrEqual(1)); // each session pays whole rupees
});

const C = { couple_session: 850, couple_followup: 700 };
test.each([
  ['a couple: its first and its follow-up rate', 'couple', C, {}, [850, 700]],
  ['a couple without a follow-up rate: one flat rate', 'couple', { couple_session: 850 }, {}, [850, 850]],
  ['a couple with a typed 0: nothing', 'couple', { ...C, couple_followup: 0 }, {}, [850, 0]],
  ['a couple without rates: one person\'s', 'couple', {}, {}, [900, 800]],
  ['a consultation: one person\'s rates', 'psychiatry_15', C, {}, [900, 800]],
  ['neither rate typed: what the price leaves', 'psychiatry_15', {}, { doctor_commission_first_session: null, doctor_commission_followup: null }, [3500, 3500]],
  ['no rate sheet at all', 'couple', null, {}, [0, 0], [null, null]],
])('a plan of one session, %s', async (_n, type, rates, more, want, shown = want) => {
  const { paid, lists } = await both(type, rates, more, 1);
  expect(paid).toEqual(want);
  lists.forEach((list) => expect(list).toEqual(shown));
});
