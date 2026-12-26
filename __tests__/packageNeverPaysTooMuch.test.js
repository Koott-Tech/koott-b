/**
 * Story 5.8: only Koott's part of a package is entered. Whatever is on the rows of its sessions, the therapist's total is
 * never more than the price less Koott's part, or than what is stored, typed or paid already where that is more. Also
 * after each single Mark as paid, in every order. Made-up people.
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
const [BEFORE, WRITTEN, AFTER] = ['2026-01-05T10:00:00+05:30', '2026-12-08T10:00:00+05:30', '2026-12-15T10:00:00+05:30'];
const HAND = { notes: 'MANUAL_COMMISSION_EDIT' };
const PAID = { payment_status: 'paid' };
const PRICE = 4500;
// What can stand on one session: its row [amount, Koott, more], what goes on the session, and what the therapist has by it.
const STATES = {
  none: {},
  'stored, the whole price': { row: [PRICE, 0], has: PRICE },
  'stored, all but 900': { row: [PRICE, 900], has: 3600 },
  'stored, a third': { row: [PRICE, 3000], has: 1500 },
  'stored, nothing left': { row: [1100, 1100], has: 0 },
  'stored, more for Koott': { row: [500, 900], has: 0 },
  paid: { row: [2300, 1100, PAID], has: 1200 },
  'paid, then given back': { row: [2300, 1100, PAID], on: { status: 'refunded' }, has: 1200 },
  typed: { row: [2000, 499.99, HAND], has: 1500.01 },
  'typed on the session': { on: { therapist_commission: 777 }, has: 777 },
};
// koott-b's own row from before anything was entered: it is nobody's decision, so it has nothing yet.
const WAITING = { row: [PRICE, 0] };

function load(states, { koott, opened = '2026-12-01T00:00:00+05:30', entered = BEFORE }) {
  const n = states.length;
  const all = states.map((x, i) => seed.session(`many ${i}`, { psychologist_id: T.id, client_id: id('client t'), ...seed.on(`2026-12-0${i + 1}`), session_type: 'Package Session', session_count: n,
    package_group_id: id('purchase t'), package_session_number: i + 1, price: i ? 0 : PRICE, ...x.on }));
  const sheet = { ...seed.rate(T, { commission_amounts: { [`package_${n}`]: koott } }), id: id('sheet'), created_at: entered, updated_at: entered };
  db.load({
    psychologists: [T], users: [], packages: [], payments: [], payouts: [], refund_requests: [], audit_logs: [], sessions: all, doctor_commissions: [sheet],
    clients: [{ id: id('client t'), first_name: 'A', last_name: 'B', created_at: '2025-01-05T10:00:00+05:30' }],
    commission_history: states.flatMap(({ row }, i) => (row ? [{ id: id(`row ${i}`), session_id: all[i].id, psychologist_id: T.id, payment_id: null, session_amount: row[0], commission_amount: row[1], payment_status: 'pending', notes: null, created_at: WRITTEN, ...row[2] }] : [])),
    old_system_handover: [{ opened_at: opened, razorpay_held: null }],
  });
}
const paise = (v) => Math.round(v * 100);
const most = (states, koott) => Math.max(paise(PRICE - koott), states.reduce((sum, x) => sum + paise(x.has || 0), 0));
/** What the therapist has of the package now, paid and still due, in paise. */
async function total() {
  const money = await loadSessionMoney(db.rows('sessions'));
  return db.rows('sessions').filter((s) => s.status !== 'refunded' || db.rows('commission_history').some((h) => h.session_id === s.id && h.payment_status === 'paid'))
    .reduce((sum, s) => sum + paise(money.therapist(s)), 0);
}
const mixes = (names, n) => (n ? names.flatMap((x) => mixes(names, n - 1).map((rest) => [x, ...rest])) : [[]]);
const orders = (list) => (list.length < 2 ? [list] : list.flatMap((x, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));
const names = Object.keys(STATES);
const all = { ...STATES, waiting: WAITING };
const states = (mix) => mix.map((x) => all[x]);
// koott-b's own rows with Koott's part there before them, and the old system's.
const WORLDS = [{}, { opened: AFTER }];
// koott-b's own rows, and Koott's part entered after them. Those that give one of the two everything are nobody's
// decision then, and an even third of the price of the session that carries it: they have nothing yet.
const LATER = { entered: AFTER };
const without = (mix) => states(mix).map((x, i) => (['stored, nothing left', 'stored, the whole price'].includes(mix[i]) || (mix[i] === 'stored, a third' && !i) ? { ...x, has: 0 } : x));

beforeAll(quiet);
beforeEach(() => clockAt(DECEMBER));
afterEach(settle);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe.each([0, 900, 4500, 5000])("Koott's part ₹%i", (koott) => {
  test.each([2, 3])('every mix in a package of %i', async (n) => {
    const wrong = [];
    for (const mix of mixes(names, n)) for (const world of WORLDS) {
      load(states(mix), { koott, ...world });
      const got = await total();
      if (got > most(states(mix), koott)) wrong.push([mix, got / 100, most(states(mix), koott) / 100]);
    }
    expect(wrong).toEqual([]);
  });
  test("rows from before Koott's part was entered: nobody's own ones take nothing, all others count", async () => {
    const wrong = [];
    for (const mix of mixes(['none', 'waiting', 'stored, all but 900', 'stored, a third', 'stored, more for Koott', 'paid', 'typed'], 3)) {
      load(states(mix), { koott, ...LATER });
      const got = await total();
      if (got > most(without(mix), koott)) wrong.push([mix, got / 100, most(without(mix), koott) / 100]);
    }
    expect(wrong).toEqual([]);
  });
});

test.each([
  ['two', mixes(['none', 'stored, all but 900', 'stored, a third', 'stored, nothing left', 'paid', 'typed', 'waiting'], 2)],
  ['three', mixes(['none', 'stored, all but 900', 'stored, a third', 'typed', 'waiting'], 3).filter((_, i) => i % 4 === 0)],
  ['four', [['stored, a third', 'none', 'none', 'none'], ['none', 'stored, a third', 'none', 'typed on the session'], ['paid', 'stored, nothing left', 'none', 'stored, a third']]],
])('after each single Mark as paid, in every order: a package of %s', async (_n, list) => {
  const wrong = [];
  for (const mix of list) for (const order of orders(mix.map((_, i) => i))) {
    const later = mix.includes('waiting');
    load(states(mix), { koott: 900, ...(later ? LATER : {}) });
    const limit = most(later ? without(mix) : states(mix), 900);
    for (const i of [null, ...order]) {
      if (i !== null && mix[i] !== 'paid') {
        const answer = await call(finance.markPayoutAsPaid, { body: { psychologist_id: T.id, sessionIds: [db.rows('sessions')[i].id] } });
        if (answer.status !== 200) wrong.push([mix, order, i, answer.code || answer.message]);
      }
      const got = await total();
      if (got > limit) wrong.push([mix, order, i, got / 100, limit / 100]);
    }
    const paid = db.rows('commission_history').filter((h) => h.payment_status === 'paid').reduce((sum, h) => sum + paise(h.session_amount) - paise(h.commission_amount), 0);
    if (paid > limit) wrong.push([mix, order, 'paid', paid / 100, limit / 100]);
  }
  expect(wrong).toEqual([]);
});
