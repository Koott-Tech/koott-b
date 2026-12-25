/**
 * Story 5.8, the user's answer of 25 December: a couple's single session pays the therapist's couple
 * follow-up rate from the second session on; without that rate, one flat rate for all; and nothing
 * changes for a session that was booked in the old system. What must come out stands in each table,
 * written down first. From real orders over HTTP: deploy/local-aws/guardsCouple.js.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));
const { call, quiet } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');

const { id } = seed;
const HEMA = { id: id('therapist Hema'), first_name: 'Hema', last_name: 'Couple', email: 'hema@therapist.example.test', is_active: true };
const RATES = { couple_session: 900, couple_followup: 700, couple_package_3_first_session: 2700, couple_package_3_followup: 2400 };
const DEC = { dateFrom: '2026-12-01', dateTo: '2026-12-31' };
const COUPLE = { session_type: 'Couple Session', price: 2500, package_id: id('plan couple') };

/** koott-b as it just started. `list`: the client's sessions, one a day from 1 December. */
function server(list, { packages = RATES, opened = null, sheet = {} } = {}) {
  jest.resetModules();
  jest.useFakeTimers({ now: new Date('2026-12-20T12:00:00+05:30'), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const db = require('./support/pagedDatabase.cjs');
  const sessions = list.map((over, i) => seed.session(`couple ${i + 1}`, { psychologist_id: HEMA.id, client_id: id('client couple'), ...seed.on(`2026-12-0${i + 1}`), ...COUPLE, ...over }));
  db.load({
    psychologists: [HEMA], sessions, users: [], payouts: [], packages: [{ id: id('plan couple'), psychologist_id: HEMA.id, package_type: 'couple', session_count: 1, price: 2500 }],
    clients: [{ id: id('client couple'), first_name: 'Tara', last_name: 'Joseph', created_at: '2026-01-05T10:00:00+05:30' }], commission_history: [], payments: [], refund_requests: [],
    doctor_commissions: [seed.rate(HEMA, { doctor_commission_first_session: 600, doctor_commission_followup: 500, commission_amounts: { individual: 400 }, doctor_commission_packages: packages, ...sheet })],
    ...(opened && { old_system_handover: [{ opened_at: opened, razorpay_held: null }] }),
  });
  const finance = require('../controllers/financeController');
  const by = (rows) => sessions.map((s) => rows.find((r) => r.session_id === s.id)).filter(Boolean).map((r) => r.doctor_wallet ?? r.doctor_amount);
  return {
    db, sessions, finance,
    pending: async () => by((await call(finance.getPendingPayouts, { query: { ...DEC, psychologistId: HEMA.id } })).data.payouts.flatMap((p) => p.session_details)),
    profile: async () => by((await call(finance.getDoctorFinanceProfile, { params: { psychologistId: HEMA.id }, query: DEC })).data.sessions),
    dashboard: async () => { const { data } = await call(finance.getDashboard, { query: DEC }); return data.total_doctor_wallet ?? data.summary?.total_doctor_wallet; },
    missing: async () => (await require('../services/shareMissingTasks').missing()).length,
    paid: async () => {
      expect((await call(finance.markPayoutAsPaid, { body: { psychologist_id: HEMA.id, ...DEC } })).status).toBe(200);
      return sessions.map((s) => db.rows('commission_history').find((h) => h.session_id === s.id)).filter(Boolean).map((h) => h.session_amount - h.commission_amount);
    },
    /** What is written down when each is completed. */
    recorded: async () => {
      const { calculateAndRecordCommission } = require('../services/commissionCalculationService');
      for (const s of sessions) await calculateAndRecordCommission(s.id);
      return sessions.map((s) => db.rows('commission_history').find((h) => h.session_id === s.id)).map((h) => h && h.session_amount - h.commission_amount);
    },
  };
}
const sum = (list) => list.reduce((a, b) => a + b, 0);

beforeAll(quiet);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const THREE = [{}, {}, {}];
/** As the site orders it: only the plan says that it is a couple's. */
const SITE = { session_type: 'Individual Session' };
const one = { session_type: 'Individual Session', price: 1000, package_id: null };
const PACK = (n, purchase = 'purchase') => ({ session_type: 'Couple Package', package_id: id('plan of 3'), package_group_id: id(purchase), session_count: 3, package_session_number: n, price: n === 1 ? 6000 : 0 });
const OLDER = { doctor_commission_first_session_package: 2700 };

describe('every page, Mark as paid and what is recorded say the same', () => {
  test.each([
    ['the first, the second, the third', THREE, {}, [900, 700, 700]],
    ['ordered on the site', [SITE, SITE, SITE], {}, [900, 700, 700]],
    ['ordered on the site, one flat rate', [SITE, SITE], { packages: { couple_session: 900 } }, [900, 900]],
    ['ordered on the old site, all but the last: one person\'s rates, as there', [SITE, SITE, SITE], { opened: '2026-12-03T00:30:00+05:30' }, [600, 500, 700]],
    ['ordered on the old site after a session alone: never the follow-up rate', [one, SITE], { opened: '2026-12-10T00:30:00+05:30' }, [600, 500]],
    ['no follow-up rate: one flat rate', THREE, { packages: { couple_session: 900 } }, [900, 900, 900]],
    ['an empty one', THREE, { packages: { ...RATES, couple_followup: '' } }, [900, 900, 900]],
    ['null', THREE, { packages: { ...RATES, couple_followup: null } }, [900, 900, 900]],
    ['a typed 0: nothing', THREE, { packages: { ...RATES, couple_followup: 0 } }, [900, 0, 0]],
    ['a typed 0 and an old session', THREE, { packages: { ...RATES, couple_followup: 0 }, opened: '2026-12-03T00:30:00+05:30' }, [900, 900, 0]],
    ['higher than the couple rate', THREE, { packages: { ...RATES, couple_followup: 1200 } }, [900, 1200, 1200]],
    ['a price below the rate', [{}, { price: 600 }], {}, [900, 600]],
    ['one person alone came first', [one, {}], {}, [600, 700]],
    ['booked in the old system, all but the last', THREE, { opened: '2026-12-03T00:30:00+05:30' }, [900, 900, 700]],
    ['the switch came after all of them', THREE, { opened: '2026-12-10T00:30:00+05:30' }, [900, 900, 900]],
    ['two couple packages, then a single session', [PACK(1), PACK(2), PACK(3), PACK(1, 'again'), PACK(2, 'again'), PACK(3, 'again'), {}], {}, [1100, 800, 800, 800, 800, 800, 700]],
    // The older columns are for a whole package: a single session with a plan never pays them.
    ['only a follow-up rate, and the older package column', [{}, {}], { packages: { couple_followup: 700 }, sheet: OLDER }, [600, 700]],
    ['a couple rate of 0, and the older package column', [{}, {}], { packages: { couple_session: 0, couple_followup: 700 }, sheet: OLDER }, [600, 700]],
    ['no couple rates, and the older package columns', [{}, {}], { packages: {}, sheet: { ...OLDER, doctor_commission_followup_package: 2400 } }, [600, 500]],
    ['one person with a plan, and the older package column', [{ ...one, package_id: id('plan one') }], { sheet: OLDER }, [600]],
    ['an amount typed for the session', [{}, { therapist_commission: 850 }], {}, [900, 850]],
  ])('%s', async (_n, list, more, want) => {
    const s = server(list, more);
    expect(await s.pending()).toEqual(want);
    expect(await s.profile()).toEqual(want);
    expect(await s.dashboard()).toBe(sum(want));
    expect(await s.missing()).toBe(0);
    expect(await s.paid()).toEqual(want);
    const written = server(list, more);
    expect(await written.recorded()).toEqual(want);
    expect(await written.paid()).toEqual(want);
  });
});

test('the first was cancelled: the next one is the first, on every page and as recorded', async () => {
  const list = [{ status: 'cancelled' }, {}, {}];
  expect(await server(list).pending()).toEqual([900, 700]);
  expect(await server(list).recorded()).toEqual([undefined, 900, 700]);
});

test('a couple package keeps its own rates beside a single session, and its fallback to the couple rate', async () => {
  expect(await server([PACK(1), PACK(2), PACK(3), {}]).pending()).toEqual([1100, 800, 800, 700]);
  expect(await server([{}, PACK(1), PACK(2), PACK(3)], { packages: { couple_session: 900, couple_followup: 700 } }).pending()).toEqual([900, 900, 900, 900]);
});

test('what is recorded, typed or paid stays', async () => {
  const s = server(THREE);
  s.db.table('commission_history').push(...s.sessions.slice(1).map((x, i) => ({ id: id(`row ${i}`), session_id: x.id, psychologist_id: HEMA.id, session_amount: 2500, commission_amount: 1600, payment_status: i ? 'paid' : 'pending', notes: null })));
  expect(await s.profile()).toEqual([900, 900, 900]);
  const typed = server([{}, { therapist_commission: 850 }]);
  expect(await typed.pending()).toEqual([900, 850]);
});

test('First or Follow-up chosen by finance, also where the day of booking was not read', async () => {
  const choose = async (s, n, session_sequence) => { const r = await call(s.finance.updateSessionCommission, { params: { sessionId: s.sessions[n].id }, body: { commission_amount: 0, session_amount: s.sessions[n].price, session_sequence } }); expect(r.status).toBe(200); return r.data.doctor_wallet; };
  expect(await choose(server(THREE), 0, 'followup')).toBe(700);
  expect(await choose(server(THREE), 1, 'first')).toBe(900);
  const zero = { packages: { ...RATES, couple_followup: 0 } };
  expect(await choose(server(THREE, zero), 0, 'followup')).toBe(0);
  expect(await choose(server([SITE], zero), 0, 'followup')).toBe(0);
  expect(await choose(server([one], zero), 0, 'followup')).toBe(500); // one person's
  const noRate = { packages: { couple_followup: 0 }, sheet: { doctor_commission_first_session: null, doctor_commission_followup: null, commission_amounts: { individual: 1000 } } };
  expect(await choose(server([one], noRate), 0, 'followup')).toBe(1000); // one person's without a rate: the amount stays
  expect(await choose(server(THREE, { ...zero, opened: '2026-12-10T00:30:00+05:30' }), 0, 'followup')).toBe(900);
  expect(await choose(server(THREE, { opened: '2026-12-10T00:30:00+05:30' }), 1, 'followup')).toBe(900);
  expect(await choose(server(THREE, { opened: '2026-12-02T00:30:00+05:30' }), 1, 'followup')).toBe(700);
});

test('a missing rate: 0 is a rate, nothing is none', async () => {
  const none = { sheet: { doctor_commission_first_session: null, doctor_commission_followup: null, commission_amounts: { individual: 2500 } } };
  expect(await server([{}, {}], { ...none, packages: {} }).missing()).toBe(2);
  expect(await server([{}, {}], { ...none, packages: { couple_followup: 0 } }).missing()).toBe(1); // the first has none
  expect(await server([{}, {}], { ...none, packages: { couple_followup: 700 } }).pending()).toEqual([0, 700]);
});

test('what does not fit in a row is not written down, and is paid all the same', async () => {
  // A couple's session without a price; more typed than the price.
  const s = server([{}, { price: 0 }, { price: 600, therapist_commission: 850 }]);
  expect(await s.recorded()).toEqual([900, undefined, undefined]);
  expect(await s.paid()).toEqual([900, 700, 850]);
});

test('without a rate nothing is written down, so a rate typed later is paid', async () => {
  const s = server([one], { sheet: { doctor_commission_first_session: null, doctor_commission_followup: null, commission_amounts: { individual: 1000 } } });
  await expect(s.recorded()).rejects.toThrow(/not configured/);
  expect(s.db.rows('commission_history')).toEqual([]);
  s.db.table('doctor_commissions')[0].doctor_commission_first_session = 600;
  expect(await s.pending()).toEqual([600]);
});

test('scripts/backfill-package-commissions.js: only what nobody recorded, and as a payout pays it', async () => {
  const s = server([PACK(1), PACK(2), PACK(3), {}, {}]);
  const old = (n, payment_status, notes = null) => ({ id: id(`row ${n}`), session_id: s.sessions[n].id, psychologist_id: HEMA.id, session_amount: 2500, commission_amount: 1600, payment_status, notes });
  s.db.table('commission_history').push(old(2, 'paid'), old(3, 'pending'), old(4, 'pending', 'MANUAL_COMMISSION_EDIT'));
  const before = s.db.rows('commission_history');
  const said = jest.spyOn(console, 'log').mockImplementation(() => {});
  said.mockClear();
  require('../scripts/backfill-package-commissions');
  for (let i = 0; i < 500 && !said.mock.calls.some(([t]) => /=== Done/.test(t)); i += 1) await new Promise(setImmediate);
  expect(said.mock.calls.at(-1)[0]).toMatch(/2 recorded, 0 not recorded, 0 failed/);
  const now = s.db.rows('commission_history');
  expect(now.slice(0, 3)).toEqual(before);
  expect(now.slice(3).map((h) => [h.session_id, h.session_amount - h.commission_amount])).toEqual([[s.sessions[0].id, 1100], [s.sessions[1].id, 800]]);
});

test('the same with more than 1,000 sessions, which the database never gives at once', async () => {
  const s = server(Array.from({ length: 1102 }, () => ({})));
  const byId = [...s.db.rows('sessions')].sort((a, b) => (a.id < b.id ? -1 : 1));
  const open = byId.slice(-2).map((x) => x.id); // on the second page
  s.db.table('commission_history').push(...byId.slice(0, -2).map((x, n) => ({ id: id(`row ${n}`), session_id: x.id, psychologist_id: HEMA.id, session_amount: 2500, commission_amount: 1600, payment_status: 'pending', notes: null })));
  const said = jest.spyOn(console, 'log').mockImplementation(() => {});
  said.mockClear();
  jest.isolateModules(() => { require('../scripts/backfill-package-commissions'); });
  for (let i = 0; i < 5000 && !said.mock.calls.some(([t]) => /=== Done/.test(t)); i += 1) await new Promise(setImmediate);
  const words = said.mock.calls.flat().join('\n');
  expect(words).toMatch(/Found 1102 completed/);
  expect(words).toMatch(/skipping\): 1100/);
  expect(s.db.rows('commission_history').slice(1100).map((h) => h.session_id).sort()).toEqual(open);
});

describe('finance\'s rate page', () => {
  const therapist = async (s) => (await call(s.finance.getCommissions, { query: { listOnly: 'true' } })).data.commissions[0];
  const save = (s, doctor_commission_packages) => call(s.finance.updateCommissionRate, { params: { psychologistId: HEMA.id }, body: { commission_amounts: { individual: 400 }, doctor_commission_packages } });

  test('the follow-up rate has a field of its own, null when there is none', async () => {
    expect(await therapist(server(THREE))).toMatchObject({ doctor_commission_couple: 900, doctor_commission_couple_followup: 700 });
    expect(await therapist(server(THREE, { packages: { couple_session: 900 } }))).toMatchObject({ doctor_commission_couple: 900, doctor_commission_couple_followup: null });
  });

  test.each([[null], ['']])('emptied (%j): the rate is taken away, the others stay', async (empty) => {
    const s = server(THREE);
    const seen = jest.spyOn(require('../config/supabase').supabaseAdmin, 'rpc').mockResolvedValue({ data: {}, error: null });
    expect((await save(s, { ...RATES, couple_followup: empty })).status).toBe(200);
    const { couple_followup: _gone, ...rest } = RATES;
    expect(seen).toHaveBeenCalledWith('save_therapist_rates', expect.objectContaining({ p_rates: expect.objectContaining({ doctor_commission_packages: rest }) }));
    expect((await save(s, { ...RATES, couple_followup: 'abc' })).status).toBe(400);
    expect((await save(s, { ...RATES, couple_followup: -1 })).status).toBe(400);
  });
});
