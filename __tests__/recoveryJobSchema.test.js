/**
 * Story 13.4b, requirement 7 (production fixes 5637cd9, d68e663): the booking recovery job
 * runs on production's schema. Production's slot_locks lacks client_id, scheduled_date,
 * scheduled_time and recovery_attempts until 13.4c adds them, so the job's query fails with
 * Postgres 42703: the job logs one warning, reports the run skipped and successful, and does
 * not warn again in that process. With the columns, it repairs the same bookings as before.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../services/sessionCreationService', () => ({ createSessionFromSlotLock: jest.fn(), sessionOfPayment: async () => null }));
const mockLate = jest.fn();
jest.mock('../services/latePayments', () => ({ askForPayments: (...a) => mockLate(...a) })); // asks Razorpay: latePayments.test.js
jest.mock('../utils/userInteractionLogger', () => ({ logInteraction: jest.fn(async () => {}) }));

const fake = require('./support/fakeSupabase.cjs');
const logger = require('../utils/logger');
const { createSessionFromSlotLock } = require('../services/sessionCreationService');
const { runRecoveryJob } = require('../jobs/recoveryJob');

const MISSING = { code: '42703', message: 'column slot_locks.client_id does not exist' };
const recent = () => new Date(Date.now() - 10 * 60 * 1000).toISOString();

let cap;
beforeEach(() => { cap = logger.capture(); createSessionFromSlotLock.mockReset(); });
afterEach(() => cap.restore());

it('a missing column: one warning, skipped and successful, and silent on the next runs', async () => {
  fake.reset({});
  fake.failNext('slot_locks', 'select', MISSING);
  expect(await runRecoveryJob()).toEqual({ success: true, processed: 0, errors: 0, skipped: true, reason: 'slot_locks schema incomplete' });
  const warnings = () => cap.lines.filter((l) => l.level === 'warn' && /Recovery job idle/.test(l.msg));
  expect(warnings()).toHaveLength(1);

  fake.failNext('slot_locks', 'select', MISSING);
  expect(await runRecoveryJob()).toMatchObject({ success: true, skipped: true });
  expect(warnings()).toHaveLength(1);
});

it('any other query error is still a failed run', async () => {
  fake.reset({});
  fake.failNext('slot_locks', 'select', { code: '57014', message: 'canceling statement due to statement timeout' });
  expect(await runRecoveryJob()).toMatchObject({ success: false, errors: 1 });
});

describe('with the columns: the same repairs as before', () => {
  const seed = () => fake.reset({
    slot_locks: [
      // paid, session row already there: marked SESSION_CREATED
      { id: 'sl-1', order_id: 'order_has_session', status: 'PAYMENT_SUCCESS', client_id: 'c-1', psychologist_id: 'p-1', scheduled_date: '2026-12-20', scheduled_time: '10:00:00', updated_at: recent(), recovery_attempts: 0 },
      // paid, no session: created
      { id: 'sl-2', order_id: 'order_no_session', status: 'PAYMENT_SUCCESS', client_id: 'c-2', psychologist_id: 'p-1', scheduled_date: '2026-12-21', scheduled_time: '11:00:00', updated_at: recent(), recovery_attempts: 0 },
      // payment row missing: RECOVERY_FAILED
      { id: 'sl-3', order_id: 'order_no_payment', status: 'PAYMENT_SUCCESS', client_id: 'c-3', psychologist_id: 'p-1', scheduled_date: '2026-12-22', scheduled_time: '12:00:00', updated_at: recent(), recovery_attempts: 0 },
      // not paid: left alone
      { id: 'sl-4', order_id: 'order_pending', status: 'LOCKED', client_id: 'c-4', psychologist_id: 'p-1', scheduled_date: '2026-12-23', scheduled_time: '13:00:00', updated_at: recent(), recovery_attempts: 0 },
    ],
    payments: [
      { id: 'pay-1', razorpay_order_id: 'order_has_session', status: 'success', session_id: 's-1' },
      { id: 'pay-2', razorpay_order_id: 'order_no_session', status: 'success', session_id: null, amount: 1500 },
    ],
    sessions: [{ id: 's-1' }],
  });

  it('finds the paid bookings and repairs each as before', async () => {
    seed();
    createSessionFromSlotLock.mockResolvedValue({ success: true, session: { id: 's-2' } });
    const res = await runRecoveryJob();
    expect(res).toMatchObject({ success: true, processed: 2, errors: 1 });
    expect(res.results.map((r) => [r.slotLockId, r.status])).toEqual([
      ['sl-1', 'session_already_exists'],
      ['sl-2', 'session_created'],
      ['sl-3', 'payment_not_found'],
    ]);
    expect(createSessionFromSlotLock).toHaveBeenCalledTimes(1);
    expect(createSessionFromSlotLock.mock.calls[0][0]).toMatchObject({ id: 'sl-2', order_id: 'order_no_session' });
    const status = Object.fromEntries(fake.rows('slot_locks').map((r) => [r.id, r.status]));
    expect(status).toEqual({ 'sl-1': 'SESSION_CREATED', 'sl-2': 'PAYMENT_SUCCESS', 'sl-3': 'RECOVERY_FAILED', 'sl-4': 'LOCKED' });
  });

  it('counts a failed creation as a retry, and gives up on a permanent one', async () => {
    seed();
    createSessionFromSlotLock.mockResolvedValue({ success: false, error: 'slot taken', code: 'DOUBLE_BOOKING' });
    await runRecoveryJob();
    const sl2 = fake.rows('slot_locks').find((r) => r.id === 'sl-2');
    expect(sl2).toMatchObject({ status: 'RECOVERY_FAILED', recovery_attempts: 1 });
  });
});
