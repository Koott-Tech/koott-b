/**
 * Story 5.8: only Koott's part of a package is entered (0 too). That part is for the whole package, so what
 * was paid for it, less that part, is shared evenly by its sessions, also by the later ones that carry ₹0.
 * Before, the first session got (price − Koott's part) ÷ sessions and the later ones nothing: 1,500 + 0 + 0 of
 * ₹4,500. Made-up people. On a real Postgres: scripts/finance-check/run.js, part waiting and part tooHigh.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));
const db = require('./support/pagedDatabase.cjs');
const { call, clockAt, quiet, settle, DECEMBER } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');
const finance = require('../controllers/financeController');
const { loadSessionMoney } = require('../services/financeMoney');

const { id } = seed;
const [A, B] = ['Anu', 'Bala'].map((n) => ({ id: id(`therapist ${n}`), first_name: n, last_name: 'Shares', email: `${n}@example.test`, is_active: true }));
const G = id('purchase s');
const sid = (n) => id(`session s${n}`);
const S = (n, over = {}) => seed.session(`s${n}`, { psychologist_id: A.id, client_id: id('client s'), session_type: 'Package Session', package_group_id: G, session_count: 3, package_session_number: n, price: n === 1 ? 4500 : 0, payment_id: n === 1 ? id('payment s') : null, ...seed.on(`2026-12-0${n}`), ...over });
const three = (over = {}) => [1, 2, 3].map((n) => S(n, { ...over.all, ...over[n] }));
const row = (n, over) => ({ id: id(`ledger s${n}`), session_id: sid(n), psychologist_id: A.id, payment_id: null, session_amount: 1500, commission_amount: 0, payment_status: 'pending', notes: null, created_at: '2026-12-10T09:00:00+05:30', ...over });
const BEFORE = { created_at: '2026-11-01T09:00:00+05:30', updated_at: '2026-11-01T09:00:00+05:30' };
const sheet = (over, who = A) => ({ ...seed.rate(who, { doctor_commission_first_session: null, doctor_commission_followup: null, ...over }), ...BEFORE });
const koott = (amounts) => sheet({ commission_amounts: amounts });
const load = (sessions, sheets, { rows = [], payments = [], packages = [] } = {}) => db.load({
  psychologists: [A, B], users: [], payouts: [], refund_requests: [], audit_logs: [], payments, packages, sessions, commission_history: rows,
  clients: [{ id: id('client s'), first_name: 'A', last_name: 'B', created_at: '2026-01-05T10:00:00+05:30' }], doctor_commissions: sheets,
});
/** By session number: [amount, therapist, Koott], as a payout shows and saves them. */
const lines = async () => {
  const rows = db.rows('sessions');
  const money = await loadSessionMoney(rows);
  return Object.fromEntries(rows.filter((s) => s.status !== 'cancelled' && s.status !== 'refunded').map((s) => { const l = money.line(s); return [s.package_session_number, [l.amount, l.therapist, l.koott]]; }));
};
const sum = (all) => [0, 1, 2].map((i) => Math.round(Object.values(all).reduce((t, x) => t + (x[i] || 0) * 100, 0)) / 100);
const DEC = { month: 12, year: 2026 };
const pay = (body = DEC, who = A) => call(finance.markPayoutAsPaid, { body: { psychologist_id: who.id, ...body } });
const settled = () => db.rows('commission_history').filter((h) => h.payment_status === 'paid').map((h) => [Number(h.session_amount), Number(h.commission_amount)]);

beforeAll(quiet);
beforeEach(() => clockAt(DECEMBER));
afterEach(settle);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe('what was paid is divided over all of its sessions', () => {
  test.each([
    ["Koott's part 0", 4500, { package_3: 0 }, [1500, 1500, 1500], [4500, 4500, 0]],
    ["Koott's part 900", 4500, { package_3: 900 }, [1200, 1200, 1200], [4500, 3600, 900]],
    ["Koott's part for every package", 4500, { package: 900 }, [1200, 1200, 1200], [4500, 3600, 900]],
    ['sold at another price than the plan', 4000, { package_3: 900 }, [1033.34, 1033.33, 1033.33], [4000, 3100, 900]],
    ['paise left over: the first ones by number take them', 1000.01, { package_3: 100 }, [300.01, 300, 300], [1000.01, 900.01, 100]],
    ["Koott's part above the price", 800, { package_3: 900 }, [0, 0, 0], [800, 0, 800]],
  ])('%s', async (_n, price, amounts, therapist, sums) => {
    load(three({ 1: { price }, all: { package_id: id('plan s') } }), [koott(amounts)], { packages: [{ id: id('plan s'), psychologist_id: A.id, package_type: 'package_3', session_count: 3, price: 4500 }] });
    const all = await lines();
    expect(Object.values(all).map((l) => l[1])).toEqual(therapist);
    expect(sum(all)).toEqual(sums);
    expect((await pay()).data).toMatchObject({ session_count: 3, total_doctor_wallet: sums[1] });
    expect(sum({ ...settled().map(([a, k]) => [a, a - k, k]) })).toEqual(sums);
  });

  test.each([
    ['without a plan', {}, { package_3: 900 }],
    ['a couple', { all: { session_type: 'couple' } }, { couple_package_3: 900, package_3: 5 }],
    ['the price on a later one', { 1: { price: 0 }, 3: { price: 4500 } }, { package_3: 900 }],
    ['a price on each', { all: { price: 1500 } }, { package_3: 900 }],
    ['one still to be held', { 3: { status: 'booked' } }, { package_3: 900 }],
  ])('%s: 1,200 each', async (_n, over, amounts) => {
    load(three({ ...over, all: { package_id: null, price: 0, ...over.all }, 1: { price: over.all?.price ?? 4500, ...over[1] } }), [koott(amounts)]);
    expect(Object.values(await lines())).toEqual([1, 2, 3].map(() => [1500, 1200, 300]));
  });

  test('a psychiatry package', async () => {
    load(three({ all: { package_id: id('plan p') } }), [koott({ package_3: 900 })], { packages: [{ id: id('plan p'), psychologist_id: A.id, package_type: 'psychiatry_3', session_count: 3, price: 4500 }] });
    expect(sum(await lines())).toEqual([4500, 3600, 900]);
  });

  test.each([[[3, 1, 2]], [[2, 3, 1]], [[1, 2, 3]]])('paid one by one in the order %j: the same shares, to the paisa', async (order) => {
    load(three({ 1: { price: 4000 } }), [koott({ package_3: 900 })]);
    for (const n of order) expect((await pay({ sessionIds: [sid(n)] })).status).toBe(200);
    expect(sum({ ...settled().map(([a, k]) => [a, a - k, k]) })).toEqual([4000, 3100, 900]);
  });
});

describe('a session given back', () => {
  test.each(['cancelled', 'refunded'])('%s, its price still on it: each of the others keeps its own third', async (status) => {
    load(three({ 1: { status } }), [koott({ package_3: 900 })]);
    expect(await lines()).toEqual({ 2: [1500, 1200, 300], 3: [1500, 1200, 300] });
    load(three({ 2: { status } }), [koott({ package_3: 900 })]);
    expect(await lines()).toEqual({ 1: [1500, 1200, 300], 3: [1500, 1200, 300] });
  });
  test('its place booked again: once, whichever of the two has the price', async () => {
    for (const price of [0, 4500]) {
      load([...three({ 1: { status: 'cancelled' } }), { ...S(1, { price }), id: id('session s again') }], [koott({ package_3: 900 })]);
      expect(sum(await lines())).toEqual([4500, 3600, 900]);
    }
  });
  test('staff set its price to ₹0: what was paid is on the payment, less a tax that was added', async () => {
    for (const payment of [{ amount: 4500 }, { amount: 5310, tax_mode: 'added', tax_amount: 810 }]) {
      load(three({ 1: { status: 'cancelled', price: 0 } }), [koott({ package_3: 900 })], { payments: [{ id: id('payment s'), status: 'success', ...payment }] });
      expect(await lines()).toEqual({ 2: [1500, 1200, 300], 3: [1500, 1200, 300] });
    }
  });
  test.each([['all of it went back', { status: 'refunded', amount: 4500 }], ['it cost nothing', { status: 'success', amount: 0 }]])('no price, and %s: ₹0, and nobody waits', async (_n, payment) => {
    load(three({ 1: { status: 'cancelled', price: 0 } }), [koott({ package_3: 900 })], { payments: [{ id: id('payment s'), ...payment }] });
    expect(await lines()).toEqual({ 2: [0, 0, 0], 3: [0, 0, 0] });
  });
});

describe('rows that are there', () => {
  // What the older code wrote: with Koott's part 900 it gave 1,200, and 1,100 of the 3,300 to Koott each time.
  const OLD = [row(1, { session_amount: 2300, commission_amount: 1100 }), row(2, { session_amount: 1100, commission_amount: 1100 })];
  test('unpaid ones that say what the therapist gets count as they are stored', async () => {
    load(three(), [koott({ package_3: 900 })], { rows: OLD });
    expect(Object.values(await lines()).map((l) => l[1])).toEqual([1200, 0, 1200]);
  });
  test('as completion wrote them, with the whole price on the first', async () => {
    load(three(), [koott({ package_3: 900 })], { rows: [row(1, { session_amount: 4500, commission_amount: 3300 }), row(2, { session_amount: 0, commission_amount: -1200 })] });
    expect(Object.values(await lines())).toEqual([1, 2, 3].map(() => [1500, 1200, 300]));
  });
  test('written by a rate of the therapist, which is gone now: they keep their amount', async () => {
    load(three(), [{ ...sheet({ doctor_commission_packages: { package_3_followup: 2100 } }), is_active: false }, { ...koott({ package_3: 900 }), id: id('newer'), created_at: '2026-12-12T09:00:00+05:30', updated_at: '2026-12-12T09:00:00+05:30' }], { rows: [row(1, { commission_amount: 800 })] });
    expect((await lines())[1]).toEqual([1500, 700, 800]);
  });
  test('the whole price was settled on one: nothing is left, and that is no missing share', async () => {
    load(three(), [koott({ package_3: 900 })], { rows: [row(1, { session_amount: 4500, commission_amount: 900, payment_status: 'paid' })] });
    const [, two] = db.rows('sessions');
    const money = await loadSessionMoney(db.rows('sessions'));
    expect([money.line(two), money.noRate(two)]).toEqual([{ amount: 0, therapist: 0, koott: 0 }, false]);
  });
  test('typed by hand, on the row or on the session: as typed', async () => {
    load(three({ 2: { therapist_commission: 700 } }), [koott({ package_3: 900 })], { rows: [row(1, { session_amount: 2000, commission_amount: 500, notes: 'MANUAL_COMMISSION_EDIT' })] });
    const TYPED = { 1: [2000, 1500, 500], 2: [1250, 700, 550], 3: [1250, 1200, 50] }; // 1,400 of 3,600 is left
    expect(await lines()).toEqual(TYPED);
    // Completion wrote that typed amount down: it stays typed.
    db.table('commission_history').push(row(2, { session_amount: 0, commission_amount: -700 }));
    expect(await lines()).toEqual(TYPED);
  });
});

/**
 * By hand: 4,500 was paid, Koott's part is 900, so the therapists' money is 3,600 and each session's own part 1,200. What
 * counts of a settled one is what its therapist got, not what its row says was paid.
 */
describe('beside a settled one', () => {
  const K = { package_3: 900 };
  const paidRow = (n, session_amount, commission_amount, over) => row(n, { session_amount, commission_amount, payment_status: 'paid', ...over });
  const theirs = async () => Object.fromEntries(Object.entries(await lines()).map(([n, l]) => [n, l[1]]));

  test.each([
    ['the whole price, 1,200 to the therapist', [1, 4500, 3300], { 1: [4500, 1200, 3300], 2: [0, 1200, -1200], 3: [0, 1200, -1200] }, [4500, 3600, 900]],
    ['more than its share of the price, 1,200 to the therapist', [1, 2300, 1100], { 1: [2300, 1200, 1100], 2: [1100, 1200, -100], 3: [1100, 1200, -100] }, [4500, 3600, 900]],
    ['₹0, to another therapist', [2, 0, 0, { psychologist_id: B.id }], { 1: [2250, 1200, 1050], 2: [0, 0, 0], 3: [2250, 1200, 1050] }, [4500, 2400, 2100]],
    ['3,300 of the 3,600 to the therapist: the two share the 300 once', [1, 4500, 1200], { 1: [4500, 3300, 1200], 2: [0, 150, -150], 3: [0, 150, -150] }, [4500, 3600, 900]],
    ['3,300.01: to the paisa', [1, 3600.01, 300], { 1: [3600.01, 3300.01, 300], 2: [450, 150, 300], 3: [449.99, 149.99, 300] }, [4500, 3600, 900]],
    ['more than was paid: no therapist pays for it', [1, 5000, 3800], { 1: [5000, 1200, 3800], 2: [0, 1200, -1200], 3: [0, 1200, -1200] }, [5000, 3600, 1400]],
    ['more than all of the therapists\' money', [1, 4500, 0], { 1: [4500, 4500, 0], 2: [0, 0, 0], 3: [0, 0, 0] }, [4500, 4500, 0]],
  ])('%s', async (_n, paid, want, sums) => {
    load(three(), [koott(K)], { rows: [paidRow(...paid)] });
    expect(await lines()).toEqual(want);
    // One by one, the last first: nobody gets another amount because of the one before.
    for (const n of [3, 2, 1].filter((x) => x !== paid[0])) {
      expect((await pay({ sessionIds: [sid(n)] })).status).toBe(200);
      expect(await lines()).toEqual(want);
    }
    expect(sum({ ...settled().map(([a, k]) => [a, a - k, k]) })).toEqual(sums);
    expect(db.rows('commission_history').find((h) => h.session_id === sid(paid[0]))).toMatchObject({ session_amount: paid[1], commission_amount: paid[2] });
  });

  test('one that is not booked yet keeps its half of what is left', async () => {
    const rows = [paidRow(1, 4500, 1200)];
    load(three().slice(0, 2), [koott(K)], { rows });
    expect(await theirs()).toEqual({ 1: 3300, 2: 150 });
    load(three(), [koott(K)], { rows: [...rows, paidRow(2, 0, -150)] });
    expect(await theirs()).toEqual({ 1: 3300, 2: 150, 3: 150 });
  });
  test('two therapists: each by the part that Koott keeps of theirs, or by their rate', async () => {
    const other = (over) => ({ ...sheet(over, B), id: id('sheet b') });
    const two = three({ 3: { psychologist_id: B.id } });
    load(two, [koott(K), other({ commission_amounts: { package_3: 600 } })], { rows: [paidRow(1, 4500, 3300)] });
    expect(await lines()).toEqual({ 1: [4500, 1200, 3300], 2: [0, 1200, -1200], 3: [0, 1300, -1300] });
    load(two, [koott(K), other({ doctor_commission_packages: { package_3_followup: 2100, package_3_first_session: 2100 } })], { rows: [paidRow(1, 4500, 3300)] });
    expect(await lines()).toEqual({ 1: [4500, 1200, 3300], 2: [0, 1200, -1200], 3: [0, 700, -700] });
  });
  test.each(['cancelled', 'refunded'])('and one that is %s: its part is nobody else\'s', async (status) => {
    load(three({ 2: { status } }), [koott(K)], { rows: [paidRow(1, 4500, 3300)] });
    expect(await theirs()).toEqual({ 1: 1200, 3: 1200 });
    load(three({ 2: { status } }), [koott(K)], { rows: [paidRow(1, 4500, 1200)] });
    expect(await theirs()).toEqual({ 1: 3300, 3: 150 });
  });
  test('the settled one itself was given back: its therapist keeps the money, also when its place is booked again', async () => {
    const rows = [paidRow(1, 2300, 1100)];
    load(three({ 1: { status: 'refunded' } }), [koott(K)], { rows });
    expect(await lines()).toEqual({ 2: [1100, 1200, -100], 3: [1100, 1200, -100] });
    load([...three({ 1: { status: 'refunded' } }), { ...S(1, { price: 0 }), id: id('session s again') }], [koott(K)], { rows });
    expect(await theirs()).toEqual({ 1: 800, 2: 800, 3: 800 });
  });
  test('a part of the money went back: what was paid stays what the shares are made of', async () => {
    load(three({ 1: { price: 0 }, 3: { status: 'refunded' } }), [koott(K)], { rows: [paidRow(1, 4500, 3300)], payments: [{ id: id('payment s'), status: 'success', amount: 4500 }] });
    db.table('refund_requests').push({ id: id('refund s'), session_id: sid(3), payment_id: id('payment s'), amount: 1500, status: 'processed' });
    expect(await theirs()).toEqual({ 1: 1200, 2: 1200 });
  });
  test('typed by hand, on the row or on the session: 3,500 of the 3,600, so the two others share 100', async () => {
    load(three(), [koott(K)], { rows: [row(1, { session_amount: 4000, commission_amount: 500, notes: 'MANUAL_COMMISSION_EDIT' })] });
    expect(await lines()).toEqual({ 1: [4000, 3500, 500], 2: [250, 50, 200], 3: [250, 50, 200] });
    load(three({ 1: { therapist_commission: 3500 } }), [koott(K)]);
    expect(await lines()).toEqual({ 1: [1500, 3500, -2000], 2: [1500, 50, 1450], 3: [1500, 50, 1450] });
  });
  test('the plan bought twice: only its own purchase counts', async () => {
    const plan = { package_id: id('plan s') };
    const second = three({ all: { ...plan, package_group_id: id('purchase t'), payment_id: null } }).map((s) => ({ ...s, id: id(`${s.id} t`) }));
    load([...three({ all: plan }), ...second], [koott(K)], { rows: [paidRow(1, 4500, 1200)], packages: [{ id: id('plan s'), psychologist_id: A.id, package_type: 'package_3', session_count: 3, price: 4500 }] });
    const money = await loadSessionMoney(db.rows('sessions'));
    expect(db.rows('sessions').map((s) => money.therapist(s))).toEqual([3300, 150, 150, 1200, 1200, 1200]);
  });
});

describe('nobody knows what was paid for the package', () => {
  const REASON = 'price of the package not known';
  const LOOSE = { all: { package_group_id: null } };
  const reasons = async () => { const money = await loadSessionMoney(db.rows('sessions')); return db.rows('sessions').map((s) => [money.waits(s), money.waitReason(s)]); };
  const [WAITS, SURE] = [[true, REASON], [false, null]];
  const TOLD = { status: 409, code: 'NO_RATE_ENTERED', message: "No rate is entered for these sessions, or it is not known what was paid for their package, so they wait. Enter the therapist's rate or type the therapist's amount. Nothing was marked." };

  test('an old one without its purchase: the one with the price is paid, the others wait', async () => {
    load(three(LOOSE), [koott({ package_3: 900 })]);
    expect([await lines(), await reasons()]).toEqual([{ 1: [1500, 1200, 300], 2: [0, null, null], 3: [0, null, null] }, [SURE, WAITS, WAITS]]);
    expect(await pay({ sessionIds: [sid(1), sid(2)] })).toMatchObject({ ...TOLD, message: '1 of these sessions waits: no rate is entered, or it is not known what was paid for the package. Nothing was marked. Reload to pay the others.' });
    expect((await pay()).data).toMatchObject({ session_count: 1, total_doctor_wallet: 1200, waiting_sessions: 2 });
    expect(await pay()).toMatchObject(TOLD);
    expect(settled()).toEqual([[1500, 300]]);
  });
  test.each([
    ['no payment', []],
    ['one that never came in', [{ status: 'pending', amount: 4500 }]],
    ['only the fee for a no-show', [{ status: 'success', amount: 500, notes: 'No-show reschedule fee' }]],
  ])('staff set its price to ₹0, and %s: all of them wait', async (_n, payments) => {
    for (const amounts of [{ package_3: 900 }, { package_3: 0 }]) {
      load(three({ 1: { price: 0 } }), [koott(amounts)], { payments: payments.map((p) => ({ id: id('payment s'), ...p })) });
      expect(await reasons()).toEqual([WAITS, WAITS, WAITS]);
      expect(await pay()).toMatchObject(TOLD);
      expect([db.rows('payouts'), settled()]).toEqual([[], []]);
    }
  });
  test('a row of ₹0 says nothing, so it waits too; one with an amount counts as it is stored', async () => {
    load(three({ 1: { price: 0 } }), [koott({ package_3: 900 })], { rows: [row(1, { session_amount: 0 }), row(2, { session_amount: 1100, commission_amount: 1100 })] });
    expect(await reasons()).toEqual([WAITS, SURE, WAITS]);
  });
  test('one that was free does not wait: its payment says ₹0', async () => {
    load(three({ all: { price: 0, payment_id: id('payment s'), package_group_id: null } }), [koott({ package_3: 900 })], { payments: [{ id: id('payment s'), status: 'success', amount: 0 }] });
    expect(await reasons()).toEqual([SURE, SURE, SURE]);
    // An amount there: whether it was for the whole package, an old one without its purchase does not say.
    Object.assign(db.table('payments')[0], { amount: 1500 });
    expect(await reasons()).toEqual([WAITS, WAITS, WAITS]);
  });
  test('it goes on with a rate of the therapist, a typed amount, or the price', async () => {
    load(three(LOOSE), [koott({ package_3: 900 })]);
    Object.assign(db.table('sessions')[1], { therapist_commission: 1000 });
    expect(await reasons()).toEqual([SURE, SURE, WAITS]);
    const typed = (body) => call(finance.updateSessionCommission, { params: { sessionId: sid(3) }, body });
    expect(await typed({ session_amount: 0, commission_amount: 0 })).toMatchObject({ status: 409, code: 'NO_RATE_ENTERED', message: "It is not known what was paid for this session's package, so its payout waits. Enter the therapist's rate, or type the therapist's amount. Nothing was saved." });
    expect((await typed({ session_amount: 1500, commission_amount: 300, doctor_wallet: 1200 })).status).toBe(200);
    expect(await reasons()).toEqual([SURE, SURE, SURE]);
    load(three({ 1: { price: 0 } }), [{ ...koott({ package_3: 900 }), doctor_commission_packages: { package_3_followup: 2100 } }]);
    expect(await theirsOf()).toEqual([700, 700, 700]);
    load(three({ 1: { price: 0 } }), [koott({ package_3: 900 })]);
    Object.assign(db.table('sessions')[0], { price: 4500 });
    expect(await theirsOf()).toEqual([1200, 1200, 1200]);
  });
  const theirsOf = async () => Object.values(await lines()).map((l) => l[1]);
});

describe('two therapists, one of them without a rate', () => {
  const two = () => three({ 3: { psychologist_id: B.id } });
  const RATE = sheet({ doctor_commission_packages: { package_3_followup: 2100, package_3_first_session: 2100 } });
  test('what waits is not in Koott\'s share of the others', async () => {
    load(two(), [RATE]);
    expect(await lines()).toEqual({ 1: [1500, 700, 800], 2: [1500, 700, 800], 3: [1500, null, null] });
  });
  test('paid before the other\'s rate is entered: all add up to the price', async () => {
    load(two(), [RATE]);
    await pay();
    db.table('doctor_commissions').push(sheet({ doctor_commission_packages: { package_3_followup: 2700, package_3_first_session: 2700 } }, B));
    const all = await lines();
    expect(all).toEqual({ 1: [1500, 700, 800], 2: [1500, 700, 800], 3: [1500, 900, 600] });
    expect(sum(all)).toEqual([4500, 2300, 2200]);
  });
  test('written at completion before it is entered, or paid at another split: they add up too', async () => {
    const BOTH = sheet({ doctor_commission_packages: { package_3_followup: 2700, package_3_first_session: 2700 } }, B);
    load(two().map((s) => ({ ...s, payment_id: null })), [RATE]);
    for (const n of [1, 2]) await require('../services/commissionCalculationService').calculateAndRecordCommission(sid(n));
    expect(db.rows('commission_history')).toHaveLength(2);
    db.table('doctor_commissions').push(BOTH);
    expect(sum(await lines())).toEqual([4500, 2300, 2200]);
    // As an older koott-b settled it: the ₹1,166.67 that nobody knew was called Koott's.
    load(two(), [RATE, BOTH], { rows: [row(1, { session_amount: 1866.67, commission_amount: 1166.67, payment_status: 'paid' })] });
    const all = await lines();
    expect([all[1], sum(all)]).toEqual([[1866.67, 700, 1166.67], [4500, 2300, 2200]]);
  });
  test("the other's comes from Koott's part", async () => {
    load(two(), [RATE, { ...koott({ package_3: 900 }), id: id('sheet b'), psychologist_id: B.id }]);
    expect(await lines()).toEqual({ 1: [1500, 700, 800], 2: [1500, 700, 800], 3: [1500, 1200, 300] });
  });
});

describe('the pages', () => {
  const list = async (sheets, plan = { type: 'package_3' }) => {
    load([], sheets, { packages: [{ id: id('plan s'), psychologist_id: A.id, name: 'Three', package_type: plan.type, session_count: 3, price: 4500, is_active: true }] });
    db.table('psychologists')[0].individual_session_price = 1500;
    return (await call(finance.getCommissions, { query: { listOnly: 'true' } })).data.commissions.find((c) => c.psychologist_id === A.id);
  };
  test('nothing entered is null, never 0: the form sends a 0 back only when it was typed', async () => {
    const NOTHING = { commission_amount: null, doctor_commission_first_session: null, doctor_commission_followup: null };
    for (const sheets of [[], [koott({})], [koott({ package_3: '' })]]) {
      const c = await list(sheets);
      expect(c).toMatchObject({ commission_amount_individual: null, commission_amount_package: null, doctor_commission_first_session: null, doctor_commission_followup: null });
      expect(c.package_commissions[0]).toMatchObject(NOTHING);
    }
  });
  test('that null never becomes a ₹0 that is due or paid, also when the page sends its answer back as it is', async () => {
    const held = [...three(), S(4, { session_type: 'Individual Session', package_group_id: null, session_count: 1, package_session_number: null, price: 1000 })];
    load(held, [koott({})], { packages: [{ id: id('plan s'), psychologist_id: A.id, name: 'Three', package_type: 'package_3', session_count: 3, price: 4500, is_active: true }] });
    db.table('psychologists')[0].individual_session_price = 1500;
    const all = async (query) => (await call(finance.getCommissions, { query })).data.commissions.find((c) => c.psychologist_id === A.id);
    const waits = async () => {
      const shown = await all({ dateFrom: '2026-12-01', dateTo: '2026-12-31' });
      expect(shown).toMatchObject({ doctor_commission_first_session: null, doctor_commission_followup: null, waiting_sessions: 4, not_split_amount: 5500, pending_payout: 0, total_to_doctor_wallet: 0, company_earnings: 0 });
      expect(await pay()).toMatchObject({ status: 409, code: 'NO_RATE_ENTERED' });
      expect([db.rows('payouts'), db.rows('commission_history')]).toEqual([[], []]);
    };
    await waits();
    const c = await all({ listOnly: 'true' });
    const [plan] = c.package_commissions;
    // This stand-in has no save_therapist_rates: what koott-b hands it is written to the sheet, as 0084 does.
    const { supabaseAdmin } = require('../config/supabase');
    let handed = null;
    const spy = jest.spyOn(supabaseAdmin, 'rpc').mockImplementation(async (_fn, { p_rates }) => { handed = p_rates; return { data: Object.assign(db.table('doctor_commissions')[0], p_rates), error: null }; });
    const res = await call(finance.updateCommissionRate, { params: { psychologistId: A.id }, body: {
      commission_amounts: c.commission_amounts, doctor_commission_first_session: c.doctor_commission_first_session, doctor_commission_followup: c.doctor_commission_followup,
      doctor_commission_packages: { package_3_first_session: plan.doctor_commission_first_session, package_3_followup: plan.doctor_commission_followup },
    } });
    spy.mockRestore();
    expect([res.status, handed]).toEqual([200, { commission_amounts: {}, doctor_commission_first_session: null, doctor_commission_followup: null, doctor_commission_packages: {} }]);
    await waits();
  });
  test('a typed 0 is 0, also beside an amount for every package', async () => {
    const c = await list([koott({ individual: 0, package_3: 0, package: 500 })]);
    expect(c).toMatchObject({ commission_amount_individual: 0, commission_amount_package: 500, doctor_commission_first_session: 1500 });
    expect(c.package_commissions[0]).toMatchObject({ commission_amount: 0, doctor_commission_first_session: 4500, doctor_commission_followup: 4500 });
    expect((await list([koott({ package: 500 })])).package_commissions[0]).toMatchObject({ commission_amount: 500, doctor_commission_first_session: 4000 });
  });
  test('the bookings download leaves the share empty while no rate is entered', () => {
    const { bookingsCsv } = require('../utils/adminCsvLists');
    const cell = bookingsCsv.columns.find((c) => c.header === 'Therapist commission').value;
    expect([{ therapist_commission: 0 }, { commission_amount: null, therapist_commission: 0 }, { commission_amount: null, therapist_commission: 700 }, { commission_amount: 0 }, { commission_amount: 400 }].map(cell)).toEqual([null, null, 700, 0, 400]);
  });
});
