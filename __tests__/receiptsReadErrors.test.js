/**
 * H96: GET /api/clients/receipts answers an error, not "no receipts", when its own reads fail.
 *
 * Before, a failed sessions, receipts or payments read (or a thrown error) answered
 * 200 successResponse([], 'No receipts found'), so koott-f's Receipts page showed an empty list
 * instead of its error state. Now a failed read answers 500 with the usual error shape
 * ({ success: false, message, error: null, statusCode }) and is logged; a client with no rows
 * still gets 200 with [].
 *
 * No network: Supabase is in memory.
 */
const path = require('path');

jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../services/receiptService', () => stub());
jest.mock('../analytics/analytics.service', () => stub());
jest.mock('../utils/leads', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
quiet.mockRestore();

const SESSION = '0e2e0000-0000-4000-8000-0000000096a1';
const PAYMENT = '0e2e0000-0000-4000-8000-0000000096a2';
const RECEIPT = '0e2e0000-0000-4000-8000-0000000096a3';

const asClient = (r) => r.set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`);
const getReceipts = () => asClient(request(app).get('/api/clients/receipts'));

const seed = ({ sessions = true, receipts = true } = {}) => fake.reset({
  ...journey.seedPeople(),
  sessions: sessions ? [{ id: SESSION, client_id: IDS.client, psychologist_id: IDS.therapist, status: 'completed', scheduled_date: '2026-12-01', scheduled_time: '10:00:00', price: 1500 }] : [],
  payments: [{ id: PAYMENT, client_id: IDS.client, session_id: SESSION, amount: 1500, status: 'success', transaction_id: 'pay_TEST96', completed_at: '2026-11-30T05:00:00Z', created_at: '2026-11-30T05:00:00Z' }],
  receipts: receipts ? [{ id: RECEIPT, receipt_number: 'R-96', short_receipt_number: 'R96', receipt_details: {}, file_url: null, created_at: '2026-11-30T05:01:00Z', session_id: SESSION, payment_id: PAYMENT }] : [],
});

let errorLog;
beforeEach(() => {
  seed();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

const expectReadError = (res) => {
  expect(res.status).toBe(500);
  expect(res.body).toMatchObject({ success: false, message: 'Internal server error while fetching receipts' });
  expect(res.body).not.toHaveProperty('data');
  expect(errorLog).toHaveBeenCalled();
};

describe('H96: a failed read is an error, not an empty list', () => {
  it.each(['sessions', 'receipts', 'payments'])('the %s read fails → 500', async (table) => {
    fake.failNext(table, 'select', { message: 'boom' });
    expectReadError(await getReceipts());
  });
});

describe('H96: no rows is still an empty list', () => {
  it('no sessions → 200 []', async () => {
    seed({ sessions: false });
    const res = await getReceipts();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: [] });
  });

  it('sessions but no receipts → 200 []', async () => {
    seed({ receipts: false });
    const res = await getReceipts();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: [] });
  });

  it('a paid receipt is listed as before', async () => {
    const res = await getReceipts();
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ id: RECEIPT, receipt_id: RECEIPT, session_id: SESSION });
  });
});
