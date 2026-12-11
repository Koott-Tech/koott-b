/**
 * Story 11.2, requirement 8 (SF-10; AD-14): the newsletter sign-up goes through koott-b, so
 * koott-f holds no master database key.
 *
 *   POST /api/newsletter/subscribe { email, consent: true }
 *     200 { success: true, message, data: { subscribed: true } } — the same whether or not the
 *         email was already there; upserts newsletter_subscribers (email lower-cased, consent_at,
 *         source 'blog_newsletter', updated_at) on email, as koott-f's route did
 *     400 INVALID_EMAIL / CONSENT_REQUIRED; 429 on the 6th call in an hour from one address
 *     the address is never logged
 *
 * The real server.js app on the in-memory fake Supabase. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const logger = require('../utils/logger');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));
beforeEach(() => { fake.reset({ newsletter_subscribers: [] }); });

let ipSeq = 10;
const nextIp = () => `203.0.113.${ipSeq++}`;
const subscribe = (body, ip = nextIp()) => request(srv).post('/api/newsletter/subscribe')
  .set('Origin', 'http://localhost:3000').set('X-Forwarded-For', ip).send(body);

test('a new address: 200, one row as koott-f wrote it', async () => {
  const cap = logger.capture();
  try {
    const res = await subscribe({ email: '  Reader@Example.COM ', consent: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Subscribed', data: { subscribed: true } });
    const rows = fake.rows('newsletter_subscribers');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: 'reader@example.com', source: 'blog_newsletter' });
    expect(Date.parse(rows[0].consent_at)).not.toBeNaN();
    expect(Date.parse(rows[0].updated_at)).not.toBeNaN();
    expect(cap.text()).not.toMatch(/reader@example\.com/i);
  } finally {
    cap.restore();
  }
});

test('an address already there: the same 200, still one row', async () => {
  fake.reset({ newsletter_subscribers: [{ id: 'n1', email: 'reader@example.com', source: 'blog_newsletter', consent_at: '2026-01-01T00:00:00Z' }] });
  const res = await subscribe({ email: 'reader@example.com', consent: true });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ success: true, message: 'Subscribed', data: { subscribed: true } });
  expect(fake.rows('newsletter_subscribers')).toHaveLength(1);
});

test.each([
  [{ email: 'not-an-email', consent: true }, 'INVALID_EMAIL'],
  [{ email: '', consent: true }, 'INVALID_EMAIL'],
  [{ consent: true }, 'INVALID_EMAIL'],
  [{ email: 'a@b.co' }, 'CONSENT_REQUIRED'],
  [{ email: 'a@b.co', consent: 'yes' }, 'CONSENT_REQUIRED'],
])('%j → 400 %s, nothing written', async (body, code) => {
  const res = await subscribe(body);
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({ success: false, code });
  expect(fake.rows('newsletter_subscribers')).toHaveLength(0);
});

test('the 6th call in an hour from one address → 429', async () => {
  const ip = '203.0.113.250';
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    expect((await subscribe({ email: `r${i}@example.com`, consent: true }, ip)).status).toBe(200);
  }
  const sixth = await subscribe({ email: 'r6@example.com', consent: true }, ip);
  expect(sixth.status).toBe(429);
  expect(sixth.body).toMatchObject({ success: false, code: 'RATE_LIMITED' });
  expect(fake.rows('newsletter_subscribers').map((r) => r.email)).not.toContain('r6@example.com');
  // another address is not held back
  expect((await subscribe({ email: 'r7@example.com', consent: true })).status).toBe(200);
});

test('a database failure: 500 without its text', async () => {
  fake.failNext('newsletter_subscribers', 'upsert', { message: 'relation secret_table does not exist' });
  const res = await subscribe({ email: 'reader@example.com', consent: true });
  expect(res.status).toBe(500);
  expect(res.body).toMatchObject({ success: false, message: 'Could not save subscription' });
  expect(JSON.stringify(res.body)).not.toMatch(/secret_table/);
});
