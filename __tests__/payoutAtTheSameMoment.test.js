/**
 * Story 5.5: a payout, a move to another therapist and a typed amount, each while another of them
 * is under way. The second one is let in before every request the first one makes, one after the
 * other, so no gap between two requests is left out. scripts/finance-check/run.js (part
 * `boundaries`) does the same on a real Postgres.
 *
 * Gauri's rate is ₹600, Farah's ₹700; an amount typed for Gauri is 0, 633.33 or 900.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));
jest.mock('../utils/sessionSlots', () => ({ ...jest.requireActual('../utils/sessionSlots'), findOverlaps: jest.fn(async () => []) }));
const stub = (o) => require('./support/fakeSupabase.cjs').stubModule(o);
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/sessionTransferNotifier', () => stub());
jest.mock('../utils/availabilityCalendarService', () => stub());
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
const journey = require('./support/journeyApp.cjs');
journey.setTestEnv();
const db = require('./support/pagedDatabase.cjs');
const { call, clockAt, quiet, settle, DECEMBER } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');

let finance; let admin; let sessions;
beforeAll(() => {
  finance = require('../controllers/financeController');
  admin = require('../controllers/adminController');
  sessions = require('../controllers/sessionController');
});
beforeEach(() => { quiet(); clockAt(DECEMBER); });
afterEach(settle);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const { id } = seed;
const [GAURI, FARAH] = ['Gauri', 'Farah'].map((n) => id(`therapist ${n}`));
const HELD = id('session noshow completed 1');
const row = () => db.table('sessions').find((s) => s.id === HELD);
const ledger = () => db.rows('commission_history').filter((h) => h.session_id === HELD);
const share = (h) => Math.round((h.session_amount - h.commission_amount) * 100) / 100;
const pay = (therapist) => call(finance.markPayoutAsPaid, { body: { psychologist_id: therapist, sessionIds: [HELD] } });
const type = (body) => call(finance.updateSessionCommission, { params: { sessionId: HELD }, body });
const typeFor = (wallet) => type({ session_amount: 1000, commission_amount: Math.round((1000 - wallet) * 100) / 100 });
const MOVES = {
  transfer: () => call(sessions.transferSession, { params: { sessionId: HELD }, body: { new_psychologist_id: FARAH } }),
  edit: () => call(admin.updateSession, { params: { sessionId: HELD }, body: { psychologist_id: FARAH } }),
};
const DATABASES = [["as koott-b's own", () => db.oneRowASession()], ['as production, without the trigger and the unique key', () => db.withoutTrigger()]];

function start(prepare) {
  const rows = seed.build(['noshow']);
  const farah = { id: FARAH, first_name: 'Farah', last_name: 'Other', email: 'farah@therapist.example.test', is_active: true };
  rows.psychologists.push(farah);
  rows.doctor_commissions.push(seed.rate(farah, { ...seed.SINGLE, doctor_commission_first_session: 700, doctor_commission_followup: 700 }));
  db.load({ ...rows, payouts: [], payments: [], audit_logs: [] });
  prepare();
}
/** first() with second() let in before its request 1, 2, 3 …, until it has no more. */
async function atEveryRequest(prepare, first, second, look) {
  let on = 1;
  for (; ; on += 1) {
    await prepare();
    let inner;
    const hook = db.interrupt(on, async () => { inner = await second(); });
    const outer = await first();
    if (!hook.fired) break;
    await settle();
    await look(outer, inner, on);
  }
  expect(on).toBeGreaterThan(5);
}

describe.each(DATABASES)('%s', (_db, prepareDb) => {
  describe.each(Object.entries(MOVES))('%s, with an amount typed for Gauri', (_name, move) => {
    test.each([0, 633.33, 900])('₹%s: Gauri is paid in between: she gets exactly that, or nothing and the session has moved', async (wallet) => {
      const ways = new Set();
      await atEveryRequest(async () => { start(prepareDb); expect((await typeFor(wallet)).status).toBe(200); }, move, () => pay(GAURI), async (outer, inner, on) => {
        const what = [on, outer.status, inner.status];
        ways.add(outer.status);
        if (outer.status === 200) {
          expect([...what, row().psychologist_id, db.rows('payouts').length]).toEqual([on, 200, inner.status, FARAH, 0]);
          expect(inner.status).toBeGreaterThanOrEqual(400);
          expect((await pay(FARAH)).data).toMatchObject({ total_doctor_wallet: 700 });
          expect(ledger()).toMatchObject([{ psychologist_id: FARAH, payment_status: 'paid' }]);
        } else {
          expect([...what, inner.data?.total_doctor_wallet, row().psychologist_id]).toEqual([on, 409, 200, wallet, GAURI]);
          expect(['SESSION_CHANGED', 'SESSION_PAID_OUT']).toContain(outer.code);
          expect(ledger().map((h) => [h.psychologist_id, h.payment_status, share(h)])).toEqual([[GAURI, 'paid', wallet]]);
        }
      });
      expect([...ways].sort()).toEqual([200, 409]);
    });

    test.each([0, 633.33, 900])('₹%s: Farah is paid in between: ₹700, once the session is hers', async (wallet) => {
      const paid = [];
      await atEveryRequest(async () => { start(prepareDb); await typeFor(wallet); }, move, () => pay(FARAH), async (outer, inner, on) => {
        expect([on, outer.status, row().psychologist_id]).toEqual([on, 200, FARAH]);
        paid.push(inner.data?.total_doctor_wallet);
        if (inner.status !== 200) expect((await pay(FARAH)).data).toMatchObject({ total_doctor_wallet: 700 });
        expect(ledger().map((h) => [h.psychologist_id, h.payment_status, share(h)])).toEqual([[FARAH, 'paid', 700]]);
      });
      expect(paid.filter((v) => v !== undefined).every((v) => v === 700)).toBe(true);
      expect(paid).toContain(700);
    });
  });

  describe.each([['a first amount', () => {}, 600], ['another amount than before', () => typeFor(900), 900]])('typing %s', (_what, before, old) => {
    const typing = (body = {}) => type({ session_amount: 1000, commission_amount: 200, ...body });

    test.each([['', {}], [', and set to paid', { payout_status: 'paid' }]])('while she is paid%s: the row says what the payout says, once', async (_as, more) => {
      const ways = new Set();
      await atEveryRequest(async () => { start(prepareDb); await before(); }, () => typing(more), () => pay(GAURI), async (outer, inner, on) => {
        const [h, ...others] = ledger();
        expect([on, others]).toEqual([on, []]);
        ways.add(`${outer.status} ${outer.code || ''}`);
        if (inner.status === 200) expect([on, h.payment_status, share(h)]).toEqual([on, 'paid', inner.data.total_doctor_wallet]);
        if (outer.status === 200) expect([on, share(h), row().therapist_commission]).toEqual([on, 800, 800]);
        else {
          expect([on, outer.status, outer.code, share(h)]).toEqual([on, 409, 'SESSION_PAID_OUT', old]);
          expect(outer.message).toBe("This session was already paid out to Gauri Noshow, so its amounts can't be changed.");
          expect(row().therapist_commission).toBe(old === 600 ? null : 900);
        }
        if (!more.payout_status && inner.status !== 200) expect((await pay(GAURI)).data.total_doctor_wallet).toBe(800);
      });
      expect([...ways].sort()).toEqual(['200 ', '409 SESSION_PAID_OUT']);
    });

    test('while someone else types ₹500: one of the two, on the row and on the session', async () => {
      await atEveryRequest(async () => { start(prepareDb); await before(); }, typing, () => typeFor(500), async (outer, inner, on) => {
        expect([on, inner.status]).toEqual([on, 200]);
        const want = outer.status === 200 ? 800 : 500;
        if (outer.status !== 200) expect(outer).toMatchObject({ status: 409, code: 'SESSION_CHANGED' });
        expect([on, ledger().map(share), row().therapist_commission]).toEqual([on, [want], want]);
      });
    });

    test('while the session moves: it is typed for Gauri before, or not at all', async () => {
      await atEveryRequest(async () => { start(prepareDb); await before(); }, typing, MOVES.transfer, async (outer, inner, on) => {
        expect([on, row().psychologist_id === FARAH ? inner.status : outer.status]).toEqual([on, 200]);
        const now = row().psychologist_id;
        expect((await pay(now)).data.total_doctor_wallet).toBe(now === FARAH && outer.status !== 200 ? 700 : 800);
        expect([on, ledger()]).toMatchObject([on, [{ psychologist_id: now }]]);
      });
    });
  });

  test('a payout, while an amount is typed: it pays one of the two, and the row says the same', async () => {
    await atEveryRequest(() => start(prepareDb), () => pay(GAURI), () => typeFor(633.33), async (outer, inner, on) => {
      if (outer.status !== 200) {
        expect([on, outer.code, inner.status]).toEqual([on, 'PAYOUT_CHANGED', 200]);
        expect((await pay(GAURI)).data.total_doctor_wallet).toBe(633.33);
      } else expect([on, ledger().map((h) => [h.payment_status, share(h)])]).toEqual([on, [['paid', outer.data.total_doctor_wallet]]]);
    });
  });

  test('typing on a session that is already paid out: 409, and nothing changes', async () => {
    start(prepareDb);
    await pay(GAURI);
    const before = [db.rows('sessions'), db.rows('commission_history')];
    for (const body of [{ commission_amount: 200 }, { session_amount: 1200, commission_amount: 400 }, { commission_amount: 200, payout_status: 'paid' }, { commission_amount: 200, payout_status: 'pending' }, { commission_amount: 400, session_sequence: 'first' }]) {
      expect(await type(body)).toMatchObject({ status: 409, success: false, code: 'SESSION_PAID_OUT', message: "This session was already paid out to Gauri Noshow, so its amounts can't be changed." });
    }
    for (const body of [{ commission_amount: 400 }, { commission_amount: 400, payout_status: 'paid' }]) expect((await type(body)).status).toBe(200); // as shown
    expect([db.rows('sessions'), db.rows('commission_history')]).toEqual(before);
    expect((await type({ commission_amount: 400, payout_status: 'pending' })).status).toBe(200); // put back on purpose, as before
    expect((await typeFor(800)).status).toBe(200);
    expect((await pay(GAURI)).data.total_doctor_wallet).toBe(800);
  });
});

describe('a deadlock with a payout (40P01)', () => {
  const deadlock = (over) => db.fail({ error: { code: '40P01', message: 'deadlock detected' }, ...over });
  const PLACES = [['the first row', () => {}, { table: 'commission_history', op: 'insert' }], ['a row that was there', () => typeFor(900), { table: 'commission_history', op: 'update' }], ['the session', () => typeFor(900), { table: 'sessions', op: 'update' }]];

  test.each(PLACES)('while saving %s: it is tried once more, and saved', async (_name, before, where) => {
    start(() => db.oneRowASession());
    await before();
    deadlock(where);
    expect((await typeFor(800)).status).toBe(200);
    expect([ledger().map(share), row().therapist_commission]).toEqual([[800], 800]);
  });

  test.each(PLACES)('%s, twice: 409, and the amounts are as they were', async (_name, before, where) => {
    start(() => db.oneRowASession());
    await before();
    const was = [ledger(), row().therapist_commission];
    deadlock(where); deadlock(where);
    expect(await typeFor(800)).toMatchObject({ status: 409, code: 'SESSION_CHANGED' });
    expect([ledger(), row().therapist_commission]).toEqual(was);
  });

  test.each(PLACES.slice(0, 2))('while saving %s, and the payout went through: 409, it was paid out', async (_name, before, where) => {
    start(() => db.oneRowASession());
    await before();
    deadlock(where);
    let paid = null;
    const hook = (at) => db.interrupt(at, async () => { paid = await pay(GAURI); });
    const from = db.requests.length; // where the amount is saved: as many requests as a whole save makes before it
    await typeFor(800);
    const nth = db.requests.slice(from).findIndex((r) => r.table === where.table && r.op === where.op) + 1;
    start(() => db.oneRowASession());
    await before();
    deadlock(where);
    hook(nth);
    expect(await typeFor(800)).toMatchObject({ status: 409, code: 'SESSION_PAID_OUT' });
    expect(ledger().map((h) => [h.payment_status, share(h)])).toEqual([['paid', paid.data.total_doctor_wallet]]);
  });
});

describe('the server stopped after the amount was saved, before the price of the session', () => {
  const halfSaved = async (body) => {
    start(() => {});
    await type(body);
    Object.assign(row(), { price: 1000, amount: 1000, therapist_commission: null });
  };
  test.each([['', {}], [', and set to paid', { payout_status: 'paid' }]])('the same amounts sent again%s: the price is saved', async (_name, more) => {
    const body = { session_amount: 900, commission_amount: 200 };
    await halfSaved(body);
    expect((await type({ ...body, ...more })).status).toBe(200);
    expect(row()).toMatchObject({ price: 900, amount: 900, therapist_commission: 700 });
    expect(ledger().map(share)).toEqual([700]);
    if (!more.payout_status) expect((await pay(GAURI)).data.total_doctor_wallet).toBe(700);
  });

  test('also of one that was paid since, and First stays chosen', async () => {
    const body = { session_amount: 900, commission_amount: 300, session_sequence: 'first' };
    await halfSaved(body);
    const { notes } = ledger()[0];
    await pay(GAURI);
    expect((await type({ session_amount: 900, commission_amount: 300 })).status).toBe(200);
    expect(row()).toMatchObject({ price: 900 });
    expect(ledger()).toMatchObject([{ payment_status: 'paid', session_amount: 900, commission_amount: 300, notes }]);
    expect(notes).toContain('SEQ:first');
  });

  test('nothing is behind: nothing is saved', async () => {
    start(() => {});
    await type({ session_amount: 900, commission_amount: 200 });
    const before = [db.rows('sessions'), db.rows('commission_history')];
    expect((await type({ session_amount: 900, commission_amount: 200 })).status).toBe(200);
    expect([db.rows('sessions'), db.rows('commission_history')]).toEqual(before);
  });
});

test('an amount that cannot be saved on the session leaves the row as it was', async () => {
  for (const before of [() => {}, () => typeFor(900)]) {
    start(() => {});
    await before();
    const was = ledger();
    db.fail({ table: 'sessions', op: 'update' });
    expect((await typeFor(800)).status).toBe(500);
    expect(ledger()).toEqual(was);
  }
});
