/**
 * Story 12.2, requirement 4 (R12; SB-18, SB-26, SF-11; spine "Client IP"): public forms count
 * every request and keep the visitor's address.
 *
 *   POST /api/events/workshop-register
 *     - 5 per hour per visitor (utils/clientIp limiterKey), every request counted (successes,
 *       refusals and bad forms alike): the 6th answers 429 RATE_LIMITED;
 *     - 3 per hour per recipient, by email and by phone, across visitors (after the form is
 *       read, so a bad form spends no one's sends): the 4th answers 429;
 *     - a refused request sends no WhatsApp, no email and stores nothing;
 *     - a forged first X-Forwarded-For hop does not make a new visitor;
 *     - koott-f's relay (x-koott-relay with CONTACT_RELAY_SECRET, plus the X-Forwarded-For it
 *       received) is counted per visitor, as /api/leads/inbound is; without the secret, per
 *       caller.
 *   POST /api/leads/inbound counts successful requests (10 per 15 minutes per visitor).
 *   POST /api/auth/forgot-password and /reset-password: passwordResetLimiter (3 per hour per
 *     address and IP), every request counted: forgot-password always answers 200, so a limit
 *     that skipped successes never limited it.
 *   The upload routes: uploadLimiter (10 failed uploads per hour per IP).
 *   No sensitive public route's limiter skips successful requests.
 *
 * Written first: on the code before the fix (f1dfd5f) workshop-register had no limiter of its
 * own (the general one skips successes), passwordResetLimiter and uploadLimiter were made but
 * never mounted, and every one of those requests answered.
 * The real server.js app on the in-memory fake Supabase; messages mocked. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(60000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsappTemplateService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/leads', () => stub({ upsertSourceLead: jest.fn(async () => 'lead-1') }));
jest.mock('../utils/securityNotifications', () => stub());
jest.mock('../utils/emailVerificationService', () => stub({
  sendOTP: jest.fn(async () => ({ success: true })),
  verifyOTP: jest.fn(async () => ({ success: false, error: 'Invalid OTP' })),
}));

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const emailService = require('../utils/emailService');
const whatsapp = require('../utils/whatsappTemplateService');
const emailVerificationService = require('../utils/emailVerificationService');
const { WORKSHOP_VISITOR_LIMIT, WORKSHOP_RECIPIENT_LIMIT } = require('../middleware/security');

const SECRET = 'relay-secret-for-tests-only-122';
const KOOTT_F = '10.20.0.5'; // koott-f's own address, appended by koott-b's proxy
const EVENT = 'test-workshop-122';

let srv;
let serverApp;
beforeAll(async () => {
  process.env.CONTACT_RELAY_SECRET = SECRET;
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  serverApp = require('./support/serverApp.cjs');
  srv = await serverApp.listen(serverApp.loadServer(require));
});
afterAll(async () => { await serverApp.close(srv); delete process.env.CONTACT_RELAY_SECRET; jest.restoreAllMocks(); });
beforeEach(() => {
  fake.reset({
    event_pages: [{ slug: EVENT, content: { cms_data: { sessionJoinUrl: 'https://meet.google.com/abc-defg-hij', hero: { title: 'Test workshop' } } } }],
    event_registrations: [],
    users: [{ id: 'u-client-1', email: 'reset@client.test', role: 'client', is_active: true }],
  });
  jest.clearAllMocks();
});

const settle = () => new Promise((r) => setTimeout(r, 30));
let seq = 0;
const form = (over = {}) => {
  seq += 1;
  return { fullName: 'Test Registrant', email: `reg${seq}@e2e.test`, countryCode: '+91', phone: `98${String(10000000 + seq).slice(-8)}`, eventSlug: EVENT, ...over };
};
const register = (body, xff, relaySecret) => {
  const r = request(srv).post('/api/events/workshop-register').set('Origin', 'http://localhost:3000').set('X-Forwarded-For', xff);
  return (relaySecret ? r.set('x-koott-relay', relaySecret) : r).send(body);
};
const messagesSent = () => emailService.sendEventRegistrationConfirmation.mock.calls.length
  + whatsapp.sendBookingConfirmationTemplate.mock.calls.length;
const RATE_LIMITED = { success: false, message: 'Too many requests, please try again later.', code: 'RATE_LIMITED' };

describe('workshop registration: 5 per hour per visitor', () => {
  it('the limits are 5 per visitor and 3 per recipient, per hour', () => {
    expect(WORKSHOP_VISITOR_LIMIT).toEqual({ windowMs: 60 * 60 * 1000, max: 5 });
    expect(WORKSHOP_RECIPIENT_LIMIT).toEqual({ windowMs: 60 * 60 * 1000, max: 3 });
  });

  it('the 6th from one visitor is refused with no message sent; a forged first hop changes nothing', async () => {
    const visitor = '198.51.100.31';
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await register(form(), `66.66.${i}.1, ${visitor}`);
      expect(res.status).toBe(200);
    }
    await settle();
    const sent = messagesSent();
    expect(sent).toBe(10); // a WhatsApp and an email each
    const sixth = await register(form(), `77.77.77.77, ${visitor}`);
    expect(sixth.status).toBe(429);
    expect(sixth.body).toEqual(RATE_LIMITED);
    await settle();
    expect(messagesSent()).toBe(sent);
    expect(fake.rows('event_registrations')).toHaveLength(5);
    // Another visitor is not limited.
    expect((await register(form(), '198.51.100.32')).status).toBe(200);
  });

  it('bad forms count too: 5 refused forms, then a good one is refused', async () => {
    const visitor = '198.51.100.33';
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await register(form({ email: 'not-an-email' }), visitor)).status).toBe(400);
    }
    expect((await register(form(), visitor)).status).toBe(429);
    await settle();
    expect(messagesSent()).toBe(0);
  });
});

describe('workshop registration: 3 per hour per recipient', () => {
  it('the 4th to one email (from four visitors, any case) is refused, nothing sent for it', async () => {
    const email = 'same.person@e2e.test';
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await register(form({ email: i === 1 ? 'Same.Person@E2E.test' : email }), `198.51.101.${i}`)).status).toBe(200);
    }
    await settle();
    const sent = messagesSent();
    const fourth = await register(form({ email }), '198.51.101.9');
    expect(fourth.status).toBe(429);
    expect(fourth.body).toEqual(RATE_LIMITED);
    await settle();
    expect(messagesSent()).toBe(sent);
    expect(fake.rows('event_registrations')).toHaveLength(3);
  });

  it('the 4th to one phone (other emails, other visitors, spaces or not) is refused', async () => {
    const phone = '9876501234';
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await register(form({ phone: i === 2 ? '98765 01234' : phone }), `198.51.102.${i}`)).status).toBe(200);
    }
    const fourth = await register(form({ phone }), '198.51.102.9');
    expect(fourth.status).toBe(429);
    expect(fake.rows('event_registrations')).toHaveLength(3);
  });

  it('a bad form spends no one\'s sends', async () => {
    const email = 'careful@e2e.test';
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await register(form({ email, phone: '1' }), `198.51.103.${i}`)).status).toBe(400);
    }
    expect((await register(form({ email }), '198.51.103.9')).status).toBe(200);
  });
});

describe('workshop registration through koott-f\'s relay', () => {
  it('with the secret: counted per visitor (the entry left of koott-f), not per Next server', async () => {
    const visitor = '198.51.104.40';
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await register(form(), `66.66.66.${i}, ${visitor}, ${KOOTT_F}`, SECRET)).status).toBe(200);
    }
    expect((await register(form(), `77.77.77.77, ${visitor}, ${KOOTT_F}`, SECRET)).status).toBe(429);
    // Another visitor through the same koott-f server is not limited.
    expect((await register(form(), `198.51.104.41, ${KOOTT_F}`, SECRET)).status).toBe(200);
  });

  it('without the secret (or a wrong one): counted by the caller', async () => {
    const caller = '10.20.0.77';
    for (let i = 0; i < 5; i += 1) {
      const secret = i % 2 ? 'wrong-secret-of-the-same-length' : undefined;
      // eslint-disable-next-line no-await-in-loop
      expect((await register(form(), `198.51.105.${i}, ${caller}`, secret)).status).toBe(200);
    }
    expect((await register(form(), `198.51.105.99, ${caller}`)).status).toBe(429);
  });
});

describe('the contact relay counts successful leads', () => {
  it('POST /api/leads/inbound: 10 accepted leads from one visitor, the 11th refused', async () => {
    const inbound = (xff) => request(srv).post('/api/leads/inbound').set('X-Forwarded-For', xff).set('x-koott-relay', SECRET)
      .send({ name: 'Test Visitor', email: `lead${seq += 1}@e2e.test`, message: 'Hello' });
    const visitor = '198.51.106.50';
    for (let i = 0; i < 10; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await inbound(`66.0.0.${i}, ${visitor}, ${KOOTT_F}`)).status).toBe(201);
    }
    expect((await inbound(`77.0.0.1, ${visitor}, ${KOOTT_F}`)).status).toBe(429);
  });
});

describe('forgot and reset password: passwordResetLimiter, every request counted', () => {
  const forgot = (ip, email = 'reset@client.test') => request(srv).post('/api/auth/forgot-password').set('X-Forwarded-For', ip).send({ email });
  const reset = (ip, email = 'reset@client.test') => request(srv).post('/api/auth/reset-password').set('X-Forwarded-For', ip)
    .send({ email, otp: '000000', newPassword: 'Str0ng-Passw0rd!' });

  it('forgot-password: 3 answered for one address from one IP, the 4th refused and no code sent', async () => {
    const ip = '198.51.107.60';
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await forgot(ip, i === 1 ? ' RESET@client.test ' : 'reset@client.test')).status).toBe(200);
    }
    await settle();
    const sends = emailVerificationService.sendOTP.mock.calls.length;
    const fourth = await forgot(ip);
    expect(fourth.status).toBe(429);
    await settle();
    expect(emailVerificationService.sendOTP.mock.calls.length).toBe(sends);
  });

  it('reset-password: the 4th try for one address from one IP is refused', async () => {
    const ip = '198.51.107.61';
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await reset(ip)).status).not.toBe(429);
    }
    expect((await reset(ip)).status).toBe(429);
  });
});

describe('uploads: uploadLimiter', () => {
  it('the 11th failed upload from one IP in an hour is refused', async () => {
    const ip = '198.51.108.70';
    const upload = () => request(srv).post('/api/blogs/admin/upload-image').set('X-Forwarded-For', ip).send({});
    for (let i = 0; i < 10; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await upload()).status).toBe(401);
    }
    expect((await upload()).status).toBe(429);
  });
});

describe('no sensitive public route\'s limiter skips successful requests', () => {
  const ROOT = path.join(__dirname, '..');
  it.each([
    ['routes/events.js'], ['routes/leads.js'], ['routes/careers.js'], ['routes/newsletter.js'], ['routes/coupons.js'],
  ])('%s', (file) => {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    expect(src).not.toMatch(/skipSuccessfulRequests\s*:\s*true/);
  });

  it('the shared form limiters and passwordResetLimiter count successes', () => {
    const src = fs.readFileSync(path.join(ROOT, 'middleware/security.js'), 'utf8');
    const block = (name) => src.slice(src.indexOf(name), src.indexOf('});', src.indexOf(name)));
    ['const formLimiter', 'const createPasswordResetLimiter'].forEach((name) => {
      expect(src).toContain(name);
      expect(block(name)).not.toMatch(/skipSuccessfulRequests\s*:\s*true/);
    });
  });
});
