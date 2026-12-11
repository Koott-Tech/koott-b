/**
 * Story 13.3, requirement 3 (AD-10; CH-17, SB-23): every JSON failure from koott-b answers
 * { success: false, message, code } with an X-Request-Id header, and no exception text.
 *
 * Through the real server.js (support/serverApp.cjs): the catch-all 404, a thrown 500 (sync
 * and async), a 429, a validation 400 and a controller's own fail() (leads: 404). Then the
 * envelope helper itself: the status → code table, the handler's own code winning, the
 * fields koott-f reads today kept, and publicMessage.
 *
 * Written before the envelope (each HTTP test failed on the old { error, message } shapes).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/securityNotifications', () => stub());
// /api/tags stands in for any handler that throws (as in expressUpgradeBehaviour.test.js).
jest.mock('../routes/tags', () => {
  const router = require('express').Router();
  const boom = () => new Error('relation "public.payments" column "razorpay_secret" does not exist; password=hunter2');
  router.get('/async-throws', (req, res, next) => { const p = (async () => { throw boom(); })(); p.catch(() => {}); return p; });
  router.get('/sync-throws', () => { throw boom(); });
  return router;
});

const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

let srv;
let serverApp;
let ipSeq = 10;
const from = (r) => r.set('X-Forwarded-For', `203.0.113.${ipSeq++}`);
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const envelope = (res, status, code) => {
  expect(res.status).toBe(status);
  expect(res.headers['content-type']).toMatch(/application\/json/);
  expect(res.body).toMatchObject({ success: false, message: expect.any(String), code });
  expect(res.body.message.length).toBeGreaterThan(0);
  expect(res.body.code).toMatch(/^[A-Z][A-Z0-9_]*$/);
  expect(res.headers['x-request-id']).toMatch(REQUEST_ID);
  expect(res.text).not.toMatch(/hunter2|razorpay_secret|public\.payments|\bat \/|stack/);
};

beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  serverApp = require('./support/serverApp.cjs');
  srv = await serverApp.listen(serverApp.loadServer(require));
});
afterAll(async () => { await serverApp.close(srv); jest.restoreAllMocks(); });
beforeEach(() => fake.reset(journey.seedPeople()));
afterEach(() => journey.settle());

describe('through server.js', () => {
  it.failing('the catch-all 404: { success: false, message: "Route not found", code: NOT_FOUND }', async () => {
    const res = await from(request(srv).get('/api/no-such-thing?q=secret-query'));
    envelope(res, 404, 'NOT_FOUND');
    expect(res.body).toEqual({ success: false, message: 'Route not found', code: 'NOT_FOUND' });
    expect(res.text).not.toContain('secret-query');
  });

  it.failing.each(['sync-throws', 'async-throws'])('a %s handler: 500 "Something went wrong", INTERNAL_ERROR, no exception text', async (path) => {
    const res = await from(request(srv).get(`/api/tags/${path}`));
    envelope(res, 500, 'INTERNAL_ERROR');
    expect(res.body).toEqual({ success: false, message: 'Something went wrong', code: 'INTERNAL_ERROR' });
  });

  it.failing('a validation 400 keeps its message and the list koott-f shows (details)', async () => {
    const res = await from(request(srv).post('/api/auth/login').send({ email: 'not-an-email', password: 'x' }));
    envelope(res, 400, 'BAD_REQUEST');
    expect(res.body).toMatchObject({ error: 'Validation Error', message: 'Please check your input' });
    expect(Array.isArray(res.body.details)).toBe(true);
    expect(res.body.details[0]).toMatchObject({ path: 'email' });
  });

  it.failing('a 429 keeps its text and adds success: false and RATE_LIMITED', async () => {
    const xff = '203.0.113.250';
    const bad = () => request(srv).post('/api/auth/login').set('X-Forwarded-For', xff).send({ email: 'not-an-email', password: 'x' });
    for (let i = 0; i < 5; i += 1) await bad();
    const res = await bad();
    envelope(res, 429, 'RATE_LIMITED');
    expect(res.body).toMatchObject({ message: 'Too many login attempts. Please try again in 15 minutes.', retryAfter: '15 minutes' });
  });

  it.failing("a controller's own fail() (GET /api/leads/:id, unknown lead): 404 NOT_FOUND, its message kept", async () => {
    const res = await from(request(srv).get('/api/leads/0e2e0000-0000-4000-8000-00000000dead')
      .set('Authorization', `Bearer ${journey.tokenFor(journey.IDS.ops, 'operations')}`));
    envelope(res, 404, 'NOT_FOUND');
    expect(res.body).toEqual({ success: false, message: 'Lead not found.', code: 'NOT_FOUND' });
  });

  it.failing('errorResponse bodies keep statusCode and error, and gain a code from the HTTP status', async () => {
    const res = await from(request(srv).post('/api/auth/forgot-password').send({}));
    envelope(res, 400, 'BAD_REQUEST');
    expect(res.body).toEqual({ success: false, message: 'Email is required', error: null, statusCode: 400, code: 'BAD_REQUEST' });
  });

  it('a success answer is untouched (no code, no envelope)', async () => {
    const res = await from(request(srv).get('/api/health'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', timestamp: expect.any(Number), service: 'api' });
    expect(res.headers['x-request-id']).toMatch(REQUEST_ID);
  });
});

describe('utils/envelope', () => {
  const env = () => require('../utils/envelope');

  it.failing.each([
    [400, 'BAD_REQUEST'], [401, 'UNAUTHORIZED'], [403, 'FORBIDDEN'], [404, 'NOT_FOUND'], [409, 'CONFLICT'],
    [413, 'PAYLOAD_TOO_LARGE'], [422, 'VALIDATION_FAILED'], [429, 'RATE_LIMITED'], [500, 'INTERNAL_ERROR'],
    [502, 'INTERNAL_ERROR'], [503, 'INTERNAL_ERROR'], [405, 'INTERNAL_ERROR'],
  ])('status %i with no code → %s', (status, code) => {
    expect(env().toEnvelope({ message: 'x' }, status).code).toBe(code);
  });

  it.failing("the handler's own code wins", () => {
    expect(env().toEnvelope({ message: 'Taken', code: 'SLOT_ALREADY_BOOKED' }, 409).code).toBe('SLOT_ALREADY_BOOKED');
  });

  it.failing('message falls back to the old `error` text, then to a safe default; stacks are dropped', () => {
    expect(env().toEnvelope({ error: 'Access denied' }, 403)).toEqual({ success: false, error: 'Access denied', message: 'Access denied', code: 'FORBIDDEN' });
    expect(env().toEnvelope({}, 500)).toEqual({ success: false, message: 'Something went wrong', code: 'INTERNAL_ERROR' });
    expect(env().toEnvelope({ message: 'x', stack: 'Error: x\n at /srv/a.js:1' }, 500)).not.toHaveProperty('stack');
  });

  it.failing('fail(res, status, message, code | extra)', () => {
    const res = { status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    env().fail(res, 409, 'Nothing to undo', 'nothing_to_undo');
    expect(res).toMatchObject({ statusCode: 409, body: { success: false, message: 'Nothing to undo', code: 'nothing_to_undo' } });
    env().fail(res, 400, 'Bad', { errors: { name: 'Required' } });
    expect(res.body).toEqual({ success: false, message: 'Bad', code: 'BAD_REQUEST', errors: { name: 'Required' } });
  });

  it.failing('publicMessage: only text thrown for the caller (4xx or expose) reaches a response', () => {
    const { publicMessage } = env();
    expect(publicMessage(Object.assign(new Error('Pick a date in the future.'), { status: 400 }), 'Failed')).toBe('Pick a date in the future.');
    expect(publicMessage(Object.assign(new Error('Shown'), { expose: true }), 'Failed')).toBe('Shown');
    expect(publicMessage(new Error('column "x" does not exist'), 'Failed')).toBe('Failed');
    expect(publicMessage(Object.assign(new Error('db down'), { status: 503 }))).toBe('Something went wrong');
    expect(publicMessage(Object.assign(new Error('Request failed with status code 404'), { status: 404, config: {} }), 'Failed')).toBe('Failed');
    expect(publicMessage(null, 'Failed')).toBe('Failed');
  });
});
