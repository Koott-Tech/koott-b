/**
 * Story 5.8: what a stored share is worth that nobody paid yet, on the payout list and in Mark as paid. A row counts as
 * it is stored. One exception, decided by the user on 26 December: koott-b's own row that gave one of the two all of the
 * price only because nothing was entered waits, and is due at the rate once one is there. In doubt the row counts.
 *
 * Each case twice: as a row of the old system, which was there before this one opened, and as koott-b's own. The same
 * table with the live site's figures: handover/koott-b/stored-shares.md. Made-up people.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));
const db = require('./support/pagedDatabase.cjs');
const { call, clockAt, quiet, settle, DECEMBER } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');
const finance = require('../controllers/financeController');
const { loadSessionMoney } = require('../services/financeMoney');

const { id } = seed;
const T = { id: id('therapist t'), first_name: 'Tara', last_name: 'Test', email: 't@example.test', is_active: true };
const [BEFORE, AFTER] = ['2026-01-05T10:00:00+05:30', '2026-12-15T10:00:00+05:30'];
const RATE = { doctor_commission_first_session: 600, doctor_commission_followup: 600 };
const COUPLE = { doctor_commission_packages: { couple_session: 800 } };
const KOOTT = { commission_amounts: { package_3: 900 } };
const PACKAGE = { doctor_commission_packages: { package_3_first_session: 2100, package_3_followup: 2100 } };
const NONE = {};
const HAND = { notes: 'MANUAL_COMMISSION_EDIT' };
const PAID = { payment_status: 'paid' };
const there = (over) => [{ over, at: BEFORE }];
const later = (over) => [{ over, at: AFTER }];
const inPlace = (over) => [{ over, at: BEFORE, changed: AFTER }];

function load(by, sessions, rows, sheets, { opened = true } = {}) {
  const [day, at] = by === 'old' ? ['2026-11-1', '2026-11-20T10:00:00+05:30'] : ['2026-12-0', '2026-12-08T10:00:00+05:30'];
  const all = sessions.map((over, i) => seed.session(`stored ${i}`, { psychologist_id: T.id, client_id: id('client t'), ...seed.on(`${day}${i + 1}`), ...over }));
  db.load({
    psychologists: [T], users: [], packages: [], payments: [], payouts: [], refund_requests: [], audit_logs: [], sessions: all,
    clients: [{ id: id('client t'), first_name: 'A', last_name: 'B', created_at: '2025-01-05T10:00:00+05:30' }],
    doctor_commissions: sheets.map(({ over, at: made, changed }, i) => ({ ...seed.rate(T, over), id: id(`sheet ${i}`), created_at: made, updated_at: changed || made })),
    commission_history: rows.map(([session_amount, commission_amount, more], i) => ({ id: id(`row ${i}`), session_id: all[i].id, psychologist_id: T.id, payment_id: null, session_amount, commission_amount, payment_status: 'pending', notes: null, created_at: at, ...more })),
    old_system_handover: opened ? [{ opened_at: '2026-12-01T00:00:00+05:30', razorpay_held: null }] : [],
  });
  return { month: by === 'old' ? 11 : 12, year: 2026 };
}
/** [Koott, therapist] of each on the payout list, null for one that is paid, 'waits'; and what Mark as paid then gives. */
async function seen(period) {
  const list = (await call(finance.getPendingPayouts, { query: { ...period, psychologistId: T.id } })).data.payouts.flatMap((p) => p.session_details);
  const shown = db.rows('sessions').map((s) => { const d = list.find((x) => x.session_id === s.id); return !d ? null : d.waits_for_rate ? 'waits' : [d.company_commission, d.doctor_wallet]; });
  const money = await loadSessionMoney(db.rows('sessions'));
  db.rows('sessions').forEach((s, i) => { if (Array.isArray(shown[i])) expect([money.line(s).koott, money.therapist(s)]).toEqual(shown[i]); });
  const answer = await call(finance.markPayoutAsPaid, { body: { psychologist_id: T.id, ...period } });
  return [shown, answer.status === 200 ? answer.data.total_doctor_wallet : answer.code];
}

beforeAll(quiet);
beforeEach(() => clockAt(DECEMBER));
afterEach(settle);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const REFUSED = [['waits'], 'NO_RATE_ENTERED'];
const one = (koott, therapist) => [[[koott, therapist]], therapist];
// [what, price, the row, the sheets, as a row of the old system, as koott-b's own (left out: the same)]
const SINGLE = [
  ['more for Koott than the price, a rate', 500, [500, 900], there(RATE), one(500, 0)],
  ['the same, nothing entered', 500, [500, 900], [], one(500, 0)],
  ['the same, a rate that is entered later', 500, [500, 900], later(RATE), one(500, 0)],
  ['all of it for Koott, a rate', 500, [500, 500], there(RATE), one(500, 0)],
  ['the same, nothing entered', 500, [500, 500], [], one(500, 0), REFUSED],
  ['the same, a sheet without any amount', 500, [500, 500], there(NONE), one(500, 0), REFUSED],
  ['the same, a rate that is entered later', 1000, [1000, 1000], later(RATE), one(1000, 0), one(400, 600)],
  ['the same, a sheet that was changed in place since: nobody knows what it said', 1000, [1000, 1000], inPlace(RATE), one(1000, 0)],
  ['nothing for Koott, a rate', 1000, [1000, 0], there(RATE), one(0, 1000)],
  ["the same, 0 typed for Koott's part", 1000, [1000, 0], there({ commission_amounts: { individual: 0 } }), one(0, 1000)],
  ['the same, nothing entered', 1000, [1000, 0], [], one(0, 1000), REFUSED],
  ['the same, a rate that is entered later', 1000, [1000, 0], later(RATE), one(0, 1000), one(400, 600)],
  ['the same, a sheet that was changed in place since', 1000, [1000, 0], inPlace(RATE), one(0, 1000)],
  ['nothing entered now, but the sheet was changed since: a rate can have stood there', 1000, [1000, 1000], inPlace(NONE), one(1000, 0)],
  ['all of it for Koott; an older rate was saved again after a sheet without any, then a new one', 500, [500, 500],
    [{ over: RATE, at: BEFORE }, { over: NONE, at: '2026-06-05T10:00:00+05:30' }, ...later({ doctor_commission_first_session: 300, doctor_commission_followup: 300 })], one(500, 0)],
  ['the same, two sheets without any before it', 500, [500, 500],
    [{ over: NONE, at: BEFORE }, { over: NONE, at: '2026-06-05T10:00:00+05:30' }, ...later({ doctor_commission_first_session: 300, doctor_commission_followup: 300 })], one(500, 0), one(200, 300)],
  ['a share and no price', 0, [0, 400], there(RATE), one(0, 0)],
  ['paid, nothing entered', 1000, [1000, 0, PAID], [], [[null], 'ALREADY_PAID']],
  ['paid, all of it for Koott, a rate later', 500, [500, 500, PAID], later(RATE), [[null], 'ALREADY_PAID']],
  ['typed, nothing entered', 1000, [1000, 250, HAND], [], one(250, 750)],
  ['typed 0 for Koott, a rate later', 1000, [1000, 0, HAND], later(RATE), one(0, 1000)],
  ['typed 0 for the therapist, a rate later', 1000, [1000, 1000, HAND], later(RATE), one(1000, 0)],
  ['a couple, all of it for Koott, nothing entered', 1500, [1500, 1500], [], one(1500, 0), REFUSED, { session_type: 'couple' }],
  ['a couple, all of it for Koott, its rate later', 1500, [1500, 1500], later(COUPLE), one(1500, 0), one(700, 800), { session_type: 'couple' }],
  ['a couple, a share by its rate', 1500, [1500, 700], there(COUPLE), one(700, 800), undefined, { session_type: 'couple' }],
];
describe('a single session', () => {
  test.each(SINGLE)('%s (%i)', async (_n, price, row, sheets, old, own = old, more = {}) => {
    expect(await seen(load('old', [{ price, ...more }], [row], sheets))).toEqual(old);
    expect(await seen(load('own', [{ price, ...more }], [row], sheets))).toEqual(own);
  });
  test('a paid row stays what was paid, on every page, without a rate and with a later one', async () => {
    for (const [amount, koott] of [[1000, 0], [1000, 1000]]) for (const sheets of [[], later(RATE)]) {
      load('own', [{ price: 1000 }], [[amount, koott, PAID]], sheets);
      const [s] = db.rows('sessions');
      const money = await loadSessionMoney([s]);
      expect([money.line(s), money.waits(s)]).toEqual([{ amount, therapist: amount - koott, koott }, false]);
    }
  });
  test('no row: by the rate, the typed amount, or it waits', async () => {
    expect(await seen(load('own', [{ price: 1000 }], [], []))).toEqual(REFUSED);
    expect(await seen(load('own', [{ price: 1000 }], [], later(RATE)))).toEqual(one(400, 600));
    expect(await seen(load('own', [{ price: 1000, therapist_commission: 700 }], [], []))).toEqual(one(300, 700));
  });
  test('where nothing was copied every row is koott-b\'s own, but for a share above the price', async () => {
    expect(await seen(load('old', [{ price: 500 }], [[500, 500]], [], { opened: false }))).toEqual(REFUSED);
    expect(await seen(load('old', [{ price: 500 }], [[500, 900]], [], { opened: false }))).toEqual(one(500, 0));
  });
  test('all of it for Koott, as it is stored: it is told of as a session without a share, not lost', async () => {
    for (const row of [[500, 500], [500, 900]]) {
      load('old', [{ price: 500 }], [row], later(RATE));
      expect(await require('../services/shareMissingTasks').missing({ waiting: true })).toMatchObject([{ id: id('session stored 0') }]);
    }
  });
});

const W = 'waits';
const PACKAGES = [
  ["no rows, only Koott's part", [], there(KOOTT), [[[300, 1200], [300, 1200], [300, 1200]], 3600]],
  ["no rows, the therapist's rate", [], there(PACKAGE), [[[800, 700], [800, 700], [800, 700]], 2100]],
  ['no rows, nothing entered', [], [], [[W, W, W], 'NO_RATE_ENTERED']],
  ["rows by the therapist's rate", [[1500, 800], [1500, 800], [1500, 800]], there(PACKAGE), [[[800, 700], [800, 700], [800, 700]], 2100]],
  ["the first row by Koott's part", [[4500, 3300]], there(KOOTT), [[[300, 1200], [300, 1200], [300, 1200]], 3600]],
  ["the first row gives the therapist all their money, only Koott's part", [[4500, 900]], there(KOOTT), [[[-2100, 3600], [1500, 0], [1500, 0]], 3600]],
  ["the first row gives them the whole price, only Koott's part", [[4500, 0]], there(KOOTT), [[[-3000, 4500], [1500, 0], [1500, 0]], 4500]],
  ["the first row gives them more than its even part, only Koott's part", [[4500, 3000]], there(KOOTT), [[[0, 1500], [450, 1050], [450, 1050]], 3600]],
  ["the first row more than its even part, the second ₹0: the third gets its own part, not half of the rest", [[4500, 3000], [1100, 1100]], there(KOOTT), [[[0, 1500], [1500, 0], [300, 1200]], 2700]],
  ["the first row gives them nothing, Koott's part later", [[4500, 5000]], later(KOOTT), [[[1500, 0], [300, 1200], [300, 1200]], 2400]],
  ['the first row without a rate, nothing entered', [[4500, 3000]], [], [[[0, 1500], W, W], 1500], [[W, W, W], 'NO_RATE_ENTERED']],
  ['the same, a rate later', [[4500, 3000]], later(PACKAGE), [[[533.34, 1500], [533.33, 700], [533.33, 700]], 2900], [[[800, 700], [800, 700], [800, 700]], 2100]],
  ['nothing for Koott on any row, nothing entered', [[1500, 0], [1500, 0], [1500, 0]], [], [[[0, 1500], [0, 1500], [0, 1500]], 4500], [[W, W, W], 'NO_RATE_ENTERED']],
  ['more for Koott than the price, a rate later', [[4500, 5000]], later(PACKAGE), [[[1033.34, 0], [1033.33, 700], [1033.33, 700]], 1400]],
  ['all of it for Koott, a rate later', [[4500, 4500]], later(PACKAGE), [[[1033.34, 0], [1033.33, 700], [1033.33, 700]], 1400], [[[800, 700], [800, 700], [800, 700]], 2100]],
];
describe('a package of three at ₹4,500', () => {
  test.each(PACKAGES)('%s', async (_n, rows, sheets, old, own = old) => {
    const three = [1, 2, 3].map((n) => ({ price: n === 1 ? 4500 : 0, session_type: 'Package Session', session_count: 3, package_group_id: id('purchase t'), package_session_number: n }));
    expect(await seen(load('old', three, rows, sheets))).toEqual(old);
    expect(await seen(load('own', three, rows, sheets))).toEqual(own);
  });
});
