/**
 * Story 5.3, criterion 8: staff turn a booking into a couple package in Edit. The site sends only what
 * changed (session_type, session_count). Checked where it is read: the staff's list and drawer, and the
 * therapist's money in finance, by a made-up rate sheet:
 *
 *                      first package   later package   one of the later one
 *   package of 3            900             600                200
 *   couple package of 3    1650            1500                500
 *   couple package of 4      -             2400                600
 *   one couple session                                         700
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));
jest.mock('../utils/emailService', () => require('./support/staffApp.cjs').told('email'));
jest.mock('../utils/whatsapp', () => require('./support/staffApp.cjs').told('whatsapp'));
jest.mock('../utils/meetLinkService', () => require('./support/staffApp.cjs').told('meet'));
jest.mock('../services/sessionReminderService', () => require('./support/staffApp.cjs').told('reminder'));
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));

const staff = require('./support/staffApp.cjs');
staff.start(require);
const { fake, IDS, put, get, settle, sent, day } = staff;

const id = (n) => `0e2e0000-0000-4000-8000-0000000058${String(n).padStart(2, '0')}`;
const [S1, BEFORE, NEXT] = [id(1), id(2), id(3)];
const SHEET = {
  id: id(9), psychologist_id: IDS.therapist, is_active: true, effective_from: '2025-01-01', created_at: '2025-01-01T00:00:00Z',
  doctor_commission_first_session: 400, doctor_commission_followup: 300, doctor_commission_individual: 300, commission_amounts: {},
  doctor_commission_packages: {
    package_3_first_session: 900, package_3_followup: 600, couple_package_3_first_session: 1650, couple_package_3_followup: 1500, couple_package_4_followup: 2400, couple_session: 700,
  },
};
const session = (over = {}) => ({
  id: S1, client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'package', session_count: 3, package_session_number: 2, status: 'booked',
  scheduled_date: day(5), scheduled_time: '10:00:00', price: 0, google_calendar_event_id: 'evt_1', google_meet_link: 'https://meet.google.com/abc-old',
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', reminder_sent: false, ...over,
});
/** An earlier paid session, so this is not the client's first. */
const earlier = session({ id: BEFORE, session_type: 'individual', session_count: 1, package_session_number: null, status: 'completed', scheduled_date: day(-60), price: 1500, created_at: '2026-10-01T00:00:00Z' });
const edit = async (body, as) => { const res = await put(`/api/${as === 'finance' ? 'finance' : 'admin'}/sessions/${S1}`, body, as); await settle(); return res; };
const row = () => fake.rows('sessions').find((s) => s.id === S1);
/** As it is shown: staff list, staff drawer, and finance. */
const shown = async () => {
  const list = (await get('/api/admin/sessions/all?limit=50')).body.data.sessions.find((s) => s.id === S1);
  const one = (await get(`/api/admin/sessions/${S1}`)).body.data.session;
  const money = (await get(`/api/finance/doctors/${IDS.therapist}/profile`, undefined, 'finance')).body.data.sessions.find((s) => s.session_id === S1);
  expect([one.session_type, one.session_count]).toEqual([list.session_type, list.session_count]);
  return { type: list.session_type, count: list.session_count, couple: money.is_couple, label: money.package_label, pays: money.doctor_amount };
};
const seed = (over, more = {}) => staff.seed({ sessions: [earlier, session(over)], doctor_commissions: [SHEET], ...more });

beforeEach(() => seed());
afterEach(settle);

it('a couple package of 3: saved, shown and paid as one', async () => {
  expect(await shown()).toEqual({ type: 'package', count: 3, couple: false, label: 'Package 2/3', pays: 200 });
  const res = await edit({ session_type: 'couple', session_count: 3 });
  expect(res.status).toBe(200);
  expect([res.body.data.session_type, res.body.data.session_count]).toEqual(['couple', 3]);
  expect(await shown()).toEqual({ type: 'couple', count: 3, couple: true, label: 'Couple Package 2/3', pays: 500 });
});

it.each([
  ['another number, 4', { session_type: 'couple', session_count: 4 }, { type: 'couple', count: 4, couple: true, label: 'Couple Package 2/4', pays: 600 }],
  ['a couple package of 2, which has no rate of its own: 2 couple sessions', { session_type: 'couple', session_count: 2 }, { type: 'couple', count: 2, couple: true, label: 'Couple Package 2/2', pays: 700 }],
  ['"Couple" on its own: one session', { session_type: 'couple', session_count: 1, package_session_number: null }, { type: 'couple', count: 1, couple: true, label: 'couple', pays: 700 }],
])('%s', async (_, body, want) => {
  expect((await edit(body)).status).toBe(200);
  expect(await shown()).toEqual(want);
});

it('only the number changes: still a couple package', async () => {
  seed({ session_type: 'couple' });
  expect((await edit({ session_count: 4 })).status).toBe(200);
  expect(await shown()).toMatchObject({ type: 'couple', count: 4, pays: 600 });
});

it('a held session, not yet paid out, gets the couple rate too', async () => {
  seed({ status: 'completed', scheduled_date: day(-3) });
  expect((await edit({ session_type: 'couple', session_count: 3 })).status).toBe(200);
  expect(await shown()).toMatchObject({ couple: true, pays: 500 });
});

it('one that was paid out keeps what was paid', async () => {
  seed({ status: 'completed', scheduled_date: day(-3) }, { commission_history: [{ id: id(20), session_id: S1, psychologist_id: IDS.therapist, session_amount: 1000, commission_amount: 800, payment_status: 'paid', notes: null, created_at: '2026-12-10T00:00:00Z' }] });
  expect((await edit({ session_type: 'couple', session_count: 3 })).status).toBe(200);
  expect(await shown()).toMatchObject({ couple: true, pays: 200 });
  expect(fake.rows('commission_history')).toHaveLength(1);
});

// koott-b writes no unpaid ledger row itself: such rows came with production's data. The conditions
// and the races are proved on Postgres (deploy/local-aws/dailyToolsProof.js), where they are decided.
const LEDGER = { id: id(20), session_id: S1, psychologist_id: IDS.therapist, session_amount: 1000, commission_amount: 800, payment_status: 'pending', notes: null, created_at: '2026-12-10T00:00:00Z' };
it.each([
  ['written down by the system at the old rate: the couple rate counts', {}, 500, 0],
  ['set by hand in Finance: it stays', { notes: 'MANUAL_COMMISSION_EDIT' }, 200, 1],
  ['First or Follow-up chosen in Finance: it stays', { notes: 'x|SEQ:first' }, 200, 1],
])('a held session, not yet paid out, with an amount %s', async (_, over, pays, rows) => {
  seed({ status: 'completed', scheduled_date: day(-3) }, { commission_history: [{ ...LEDGER, ...over }] });
  expect((await edit({ session_type: 'couple', session_count: 3 })).status).toBe(200);
  expect(await shown()).toMatchObject({ couple: true, pays });
  expect(fake.rows('commission_history')).toHaveLength(rows);
});

describe('Finance types an amount, and its session was changed in between, so nothing of it is saved', () => {
  const { supabaseAdmin: db } = require('../config/supabase');
  const type = async (patch, ledger = LEDGER) => {
    seed({ status: 'completed', scheduled_date: day(-3) }, { commission_history: [ledger] });
    const from = db.from;
    let changed = false;
    // After Finance's row is written, before its session is.
    const spy = jest.spyOn(db, 'from').mockImplementation((name) => {
      if (name === 'sessions' && !changed && fake.rows('commission_history')[0]?.session_amount === 1234) {
        changed = true;
        db.rpc('change_session', { p_id: S1, p_patch: { ...patch, updated_at: new Date().toISOString() }, p_was: {} });
      }
      return from(name);
    });
    try {
      const res = await put(`/api/finance/sessions/${S1}/commission`, { session_amount: 1234, commission_amount: 1000 }, 'finance');
      expect([changed, res.status]).toEqual([true, 409]);
    } finally { spy.mockRestore(); }
    return [(await shown()).pays, fake.rows('commission_history').map((r) => r.session_amount)];
  };
  it('it became a couple package: the old rate does not come back', async () => {
    expect(await type({ session_type: 'couple', session_count: 3 })).toEqual([500, []]);
  });
  it('an amount set by hand before does come back', async () => {
    expect(await type({ session_type: 'couple', session_count: 3 }, { ...LEDGER, notes: 'MANUAL_COMMISSION_EDIT' })).toEqual([200, [1000]]);
  });
  it('another change: the row is as it was', async () => {
    expect(await type({ session_notes: 'x' })).toEqual([200, [1000]]);
  });
});

it('the old amount cannot be forgotten: nothing is saved, and staff are told', async () => {
  seed({ status: 'completed', scheduled_date: day(-3) }, { commission_history: [LEDGER] });
  fake.failNext('rpc:claim_therapist_time', 'rpc', { code: '57014', message: 'timeout' });
  fake.failNext('rpc:change_session', 'rpc', { code: '57014', message: 'timeout' });
  const res = await edit({ session_type: 'couple', session_count: 3 });
  expect([res.status, JSON.stringify(res.body)]).toEqual([500, expect.stringContaining('could not be saved, so nothing was changed')]);
  expect([row().session_type, fake.rows('commission_history').length]).toEqual(['package', 1]);
});

it('an edit that makes no couple package leaves a written-down amount alone', async () => {
  seed({ session_type: 'couple', status: 'completed', scheduled_date: day(-3) }, { commission_history: [LEDGER] });
  expect((await edit({ session_type: 'couple', session_count: 3 })).status).toBeLessThan(300);
  expect((await edit({ session_type: 'package' })).status).toBe(200);
  expect(fake.rows('commission_history')).toHaveLength(1);
});

it.each([['nothing', {}], ['the same type and number', { session_type: 'couple', session_count: 3 }], ['them as text', { session_type: 'couple', session_count: '3' }]])('an existing couple package, saved with %s: nothing changes and nobody is told', async (_, body) => {
  seed({ session_type: 'couple' });
  const [before, seen] = [row(), await shown()];
  expect((await edit(body)).status).toBeLessThan(300);
  const { updated_at: _a, ...after } = row();
  const { updated_at: _b, ...was } = before;
  expect(after).toEqual(was);
  expect(await shown()).toEqual(seen);
  expect(sent()).toEqual([]);
});

it('price, amount set by hand, package, date and event stay as they were', async () => {
  seed({ price: 3000, package_id: null, therapist_commission: null });
  const { session_type: _t, updated_at: _u, ...before } = row();
  await edit({ session_type: 'couple', session_count: 3 });
  const { session_type, updated_at: _v, ...after } = row();
  expect(session_type).toBe('couple');
  expect(after).toEqual(before);
});

it('a couple session is longer: refused when the next booking is too close', async () => {
  const next = session({ id: NEXT, session_type: 'individual', session_count: 1, scheduled_time: '11:15:00', client_id: '0e2e0000-0000-4000-8000-00000000abcd' });
  staff.seed({ sessions: [earlier, session(), next], doctor_commissions: [SHEET] });
  const res = await edit({ session_type: 'couple', session_count: 3 });
  expect([res.status, row().session_type]).toEqual([409, 'package']);
});
