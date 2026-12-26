/**
 * The made-up numbers for test bookings on the beta (story 10.2): their code opens a new client's account and
 * nobody else's, the API does not say it, and nothing is ever sent to them.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockStub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => mockStub());
jest.mock('../utils/emailService', () => mockStub());
jest.mock('../utils/leads', () => mockStub());
jest.mock('../analytics/analytics.service', () => mockStub());

const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const { interaktWire } = require('./support/interaktWire.cjs');
const { REQUIRED_OK, STAGING_OK } = require('./support/envTestKit.cjs');
const env = require('../config/env');

journey.setTestEnv();
const whatsapp = require('../utils/whatsapp');
const app = journey.buildApp({ '/api/phone-verification': require('../routes/phoneVerification') });

const LISTED = '+913000000001'; const NOT_LISTED = '+919800000002'; const CODE = '482913';
const STAFF = '0e2e0000-0000-4000-8000-0000000000d1';
let wire; let saved; let ip = 0;
const post = (p, body) => request(app).post(`/api/phone-verification${p}`).set('X-Forwarded-For', `198.51.100.${(ip += 1)}`).send(body);
const cookies = (res) => [].concat(res.headers['set-cookie'] || []);

beforeAll(async () => { wire = await interaktWire(); saved = { ...process.env }; });
afterAll(() => { wire.close(); process.env = saved; });
beforeEach(() => {
  fake.reset({ users: [], clients: [], phone_verifications: [], booking_leads: [], sessions: [{ id: 501, whatsapp_error: null }] });
  wire.requests.length = 0;
  wire.answer = () => ({ status: 200, body: '{"result":true,"id":"m-1"}' });
  process.env = { ...saved, KOOTT_ENV: 'staging', INTERAKT_API_KEY: 'made-up-key', PHONE_OTP_TEST_NUMBERS: `${LISTED},+913000000002`, PHONE_OTP_TEST_CODE: CODE };
  ['PHONE_OTP_ANY_NUMBER', 'PHONE_OTP_DEV_ECHO'].forEach((k) => delete process.env[k]);
  ['log', 'info', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => jest.restoreAllMocks());

it('a listed number gets in with the code as a new client; the API never says the code', async () => {
  const sent = await post('/send', { phone: '3000000001' });
  expect(sent.body).toMatchObject({ success: true, data: { phone: LISTED } });
  expect(JSON.stringify(sent.body)).not.toContain(CODE);
  expect((await post('/verify', { phone: LISTED, code: '123456' })).status).toBe(400);
  const ok = await post('/verify', { phone: LISTED, code: CODE });
  expect(ok.body.data).toMatchObject({ found: false, token: expect.any(String) });
  const made = await post('/create-account', { phoneToken: ok.body.data.token, name: 'Made Up', email: 'made-up@example.com', yearOfBirth: 1990 });
  expect(made.body.data).toMatchObject({ created: true, auth: { user: { role: 'client' } } });
  expect(wire.requests).toHaveLength(0);
  expect([console.log, console.info, console.warn, console.error].flatMap((f) => f.mock.calls).flat().join(' ')).not.toContain(CODE);
});

it('a number that is not listed gets no code while WhatsApp is off, and does not get in with it', async () => {
  process.env.WHATSAPP_SEND_OTP = 'off';
  expect((await post('/send', { phone: NOT_LISTED })).body).toMatchObject({ success: false });
  const r = await post('/verify', { phone: NOT_LISTED, code: CODE });
  expect([r.status, cookies(r), wire.requests.length]).toEqual([400, [], 0]);
});

it('five wrong codes for a listed number, from five addresses, and the right one has to wait too', async () => {
  const from = '+913000000002';
  for (let i = 0; i < 5; i += 1) expect((await post('/verify', { phone: LISTED, code: '000000' })).status).toBe(400);
  const r = await post('/verify', { phone: LISTED, code: CODE });
  expect([r.status, r.body.message, cookies(r)]).toEqual([429, 'Too many wrong attempts. Please try again in 5 minutes.', []]);
  expect((await post('/verify', { phone: from, code: CODE })).status).toBe(200); // another number is not held up
  await require('../config/supabase').supabaseAdmin.from('phone_verifications').update({ expires_at: new Date(Date.now() - 1000).toISOString() }).eq('phone', LISTED);
  expect((await post('/verify', { phone: LISTED, code: CODE })).status).toBe(200);
});
it('the right code forgets the wrong ones, and many at one moment do not pass as one', async () => {
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < 4; i += 1) await post('/verify', { phone: LISTED, code: '000000' });
    expect((await post('/verify', { phone: LISTED, code: CODE })).status).toBe(200);
  }
  expect(fake.rows('phone_verifications')).toEqual([]);
  const all = await Promise.all(Array.from({ length: 12 }, () => post('/verify', { phone: LISTED, code: '000000' })));
  expect(all.filter((r) => r.status === 400).length).toBeLessThanOrEqual(5);
  expect(JSON.stringify(fake.rows('phone_verifications'))).not.toContain(CODE);
});

it('a staff account with a listed number is not opened', async () => {
  fake.reset({
    users: [{ id: STAFF, email: 'staff@example.com', role: 'admin', is_active: true, name: 'Staff', phone_number: LISTED }],
    clients: [{ id: 'c-staff', user_id: STAFF, first_name: 'Staff', phone_number: LISTED }], phone_verifications: [], booking_leads: [],
  });
  const r = await post('/verify', { phone: LISTED, code: CODE });
  expect([r.status, r.body.data.found, r.body.data.auth, cookies(r)]).toEqual([200, false, undefined, []]);
});

it.each([['listed', LISTED], ['no longer listed', '+913099999999']])('nothing goes to a made-up number (%s), also with every type switched on', async (_, to) => {
  const day = { date: '2027-01-12', time: '16:00:00', meetLink: 'https://meet.example.com/a' };
  Object.keys(process.env).filter((k) => k.startsWith('WHATSAPP_SEND_')).forEach((k) => delete process.env[k]);
  const event = { session: 501, therapist: 't1' };
  const sent = [
    await whatsapp.sendOtp(to, '111111', 'v1'), await whatsapp.sendBookingConfirmation(to, { event, clientName: 'A', ...day }), await whatsapp.sendSessionReminder(to, { event, clientName: 'A', ...day }),
    await whatsapp.sendRescheduleNotification(to, { event, recipientRole: 'client', ...day }), await whatsapp.sendSessionFollowUp(to, { event, clientName: 'A' }),
  ];
  expect(sent).toEqual(sent.map(() => ({ success: false, skipped: true, reason: 'made_up_number' })));
  expect(wire.requests).toHaveLength(0);
  expect((await whatsapp.sendBookingConfirmation(NOT_LISTED, { event: { session: 502 }, clientName: 'A', ...day })).success).toBe(true); // the stand-in does answer
});

describe('the guards', () => {
  const STAGING = { ...REQUIRED_OK, ...STAGING_OK, NODE_ENV: 'production', KOOTT_ENV: 'staging', SUPABASE_URL: 'https://supabase.invalid', PRODUCTION_SUPABASE_REFS: 'koott-production' };
  const names = (more) => env.check({ ...STAGING, ...more }).map((p) => p.name).filter((n) => n.startsWith('PHONE_'));
  it('the beta starts with the numbers and a code of its own, and not with the one of this repository', () => {
    expect(names({ PHONE_OTP_TEST_NUMBERS: LISTED, PHONE_OTP_TEST_CODE: CODE })).toEqual([]);
    [undefined, '123456', '12345', 'abcdef'].forEach((code) => expect(names({ PHONE_OTP_TEST_NUMBERS: LISTED, ...(code && { PHONE_OTP_TEST_CODE: code }) })).toEqual(['PHONE_OTP_TEST_CODE']));
  });
  it('the beta does not start with a code for every number; the demo does', () => {
    expect(names({ PHONE_OTP_ANY_NUMBER: 'on' })).toEqual(['PHONE_OTP_ANY_NUMBER']);
    expect(names({ PHONE_OTP_ANY_NUMBER: 'off' })).toEqual([]);
    expect(names({ PHONE_OTP_ANY_NUMBER: 'on', KOOTT_ENV: 'demo' })).toEqual([]);
  });
  it.each([['PHONE_OTP_ANY_NUMBER', 'on'], ['PHONE_OTP_TEST_NUMBERS', LISTED], ['PHONE_OTP_DEV_ECHO', 'on']])('production does not start with %s', (name, value) => {
    expect(env.check({ ...REQUIRED_OK, NODE_ENV: 'production', KOOTT_ENV: 'production', SUPABASE_URL: 'https://api.example.invalid', [name]: value }).map((p) => p.name)).toContain(name);
  });
});
