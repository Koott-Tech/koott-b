/**
 * Which payments become a Purchase for Meta (story 6.1): once for each verified payment, never when the
 * money goes back and never after the visitor withdrew advertising. It is asked when the row is prepared
 * and again when it is sent. Nothing here reaches Meta: axios is a stand-in.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('axios', () => ({ post: jest.fn() }));

const axios = require('axios');
const fake = require('./support/fakeSupabase.cjs');
const { supabaseAdmin } = require('../config/supabase');
const { processBatch } = require('../analytics/analyticsWorker');

const PAY = '0e2e0000-0000-4000-8000-0000000000a1';
const VISITOR = '0e2e0000-0000-4000-8000-0000000000b1';
const saved = {};

const seed = ({ payment = {}, refunds = [], consents = [], advertising = true } = {}) => fake.reset({
  payments: [{ id: PAY, client_id: null, psychologist_id: null, amount: 1500, status: 'success', session_type: 'individual', created_at: '2026-12-24T10:00:00Z', completed_at: '2026-12-24T10:01:00Z', ...payment }],
  booking_attribution: [{ payment_id: PAY, anonymous_id: VISITOR, consent_advertising: advertising, consent_analytics: true }],
  refund_requests: refunds.map((r, i) => ({ id: `r${i}`, payment_id: PAY, amount_paid: 1500, amount_suggested: 1500, amount_refunded: null, ...r })),
  consent_records: consents.map((c, i) => ({ id: i + 1, anonymous_id: VISITOR, analytics: true, recorded_at: `2026-12-24T1${i}:00:00Z`, ...c })),
  analytics_outbox: [], analytics_events: [],
});
const run = (row) => {
  jest.spyOn(supabaseAdmin, 'rpc').mockResolvedValueOnce({ data: [{ attempt_count: 1, payment_id: PAY, ...row }], error: null });
  return processBatch();
};
const metaRows = () => fake.rows('analytics_outbox').filter((r) => r.provider === 'meta');
const prepare = () => run({ id: 1, provider: 'internal', event_name: 'payment_completed', event_id: `purchase_${PAY}` });
/** A row that waited, prepared when all was well. */
const send = async () => {
  await supabaseAdmin.from('analytics_outbox').insert({ id: 2, provider: 'meta', event_name: 'Purchase', event_id: `purchase_${PAY}`, payment_id: PAY, payload: { data: [{}] }, status: 'processing' });
  await run({ id: 2, provider: 'meta', event_name: 'Purchase', event_id: `purchase_${PAY}`, payload: { data: [{}] } });
  return metaRows()[0];
};

beforeEach(() => {
  Object.entries({ META_CAPI_ENABLED: 'true', META_PIXEL_ID: 'made-up', META_CAPI_ACCESS_TOKEN: 'made-up' }).forEach(([k, v]) => { saved[k] = process.env[k]; process.env[k] = v; });
  axios.post.mockReset().mockResolvedValue({ status: 200, data: { events_received: 1 } });
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(() => { Object.entries(saved).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; }); jest.restoreAllMocks(); });

it('a payment that stands is prepared once and sent', async () => {
  seed();
  await prepare();
  await prepare();
  expect(metaRows()).toHaveLength(1);
  expect(metaRows()[0]).toMatchObject({ status: 'pending', event_id: `purchase_${PAY}`, payment_id: PAY });
  seed();
  expect(await send()).toMatchObject({ status: 'sent' });
  expect(axios.post).toHaveBeenCalledTimes(1);
});

const NEVER = [
  ['the automatic refund failed at Razorpay, so the payment stays "success"', { refunds: [{ status: 'failed' }] }, /money went back/],
  ['its refund waits for staff', { refunds: [{ status: 'pending' }] }, /money went back/],
  ['its refund is on the way', { refunds: [{ status: 'processing' }] }, /money went back/],
  ['the payment was refunded', { payment: { status: 'refunded' } }, /does not stand/],
  ['the visitor withdrew advertising after paying', { consents: [{ advertising: true }, { advertising: false }] }, /withdrawn/],
  ['the visitor never accepted advertising', { advertising: false }, /no consent/],
];
describe.each(NEVER)('%s', (_, world, why) => {
  it('is not prepared', async () => { seed(world); await prepare(); expect(metaRows()).toEqual([]); });
  it('is not sent when it was waiting', async () => {
    seed(world);
    expect(await send()).toMatchObject({ status: 'skipped', last_error: expect.stringMatching(why) });
    expect(axios.post).not.toHaveBeenCalled();
  });
});

it.each([
  ['staff refused the refund', { refunds: [{ status: 'rejected' }] }],
  ['one session of a package went back', { refunds: [{ status: 'refunded', amount_suggested: 500, amount_refunded: 500 }] }],
  ['the visitor accepted again', { consents: [{ advertising: false }, { advertising: true }] }],
])('still a purchase: %s', async (_, world) => {
  seed(world);
  expect(await send()).toMatchObject({ status: 'sent' });
});

it.each(['refund_requests', 'consent_records'])('when %s cannot be read, nothing goes out and it is tried again', async (table) => {
  seed();
  fake.failNext(table, 'select', { code: 'XX000', message: 'made up' });
  expect(await send()).toMatchObject({ status: 'failed' });
  expect(axios.post).not.toHaveBeenCalled();
});

it('while Meta is switched off, what stands is held and what does not is marked for good', async () => {
  process.env.META_CAPI_ENABLED = 'false';
  seed();
  expect((await send()).last_error).toMatch(/^Held:/);
  seed({ refunds: [{ status: 'failed' }] });
  expect((await send()).last_error).toMatch(/^Not sent:/);
});
