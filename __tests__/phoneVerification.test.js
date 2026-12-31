/**
 * Phone verification for login and booking (utils/phoneVerification.js,
 * utils/bookingAccounts.js):
 *   - /send takes a channel: 'whatsapp' or 'sms'. SMS works with the test code in
 *     test mode and is 503 SMS_UNAVAILABLE otherwise.
 *   - a verified number that already has an account signs straight in with a real code;
 *     the testing-phase code opens no existing account (story 10.3: 409
 *     PHONE_NEEDS_REAL_CODE, no session; phoneBypassClosed.test.js has the HTTP cases).
 *   - the age (year of birth) is optional; when sent it is 16–120.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

// Answers lookups from per-table fixtures; records inserts.
let tables = {};
let inserts = [];
const chain = (table) => {
  let pending = null;
  const result = () => ({ data: pending ?? tables[table] ?? null, error: null });
  const q = {
    select: () => q, eq: () => q, in: () => q, is: () => q, gt: () => q, gte: () => q,
    order: () => q, limit: () => q, delete: () => q, update: () => q,
    insert: (row) => { inserts.push({ table, row }); pending = { id: `${table}-new`, ...row }; return q; },
    single: async () => result(),
    maybeSingle: async () => result(),
    then: (resolve) => resolve(result()),
  };
  return q;
};
// make_login (migration 0065) stores the row, as an insert does.
const makeLogin = async (_, { p_table: table, p_row: row }) => {
  inserts.push({ table, row });
  return { data: { ok: true, row: { id: `${table}-new`, ...row } }, error: null };
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t), rpc: (...a) => makeLogin(...a) }, supabase: {} }));
jest.mock('../utils/whatsapp', () => ({ sendOtp: jest.fn(async () => ({ success: true })) }));
jest.mock('../utils/leads', () => ({ upsertSourceLead: jest.fn(), markClientConverted: jest.fn() }));
jest.mock('../utils/emailService', () => ({ sendNewUserRegistrationNotification: jest.fn(async () => ({})) }));
jest.mock('../analytics/analytics.service', () => ({ recordLeadAttribution: jest.fn(async () => {}) }));

const express = require('express');
const http = require('http');
const { sendCode, verifyCode } = require('../utils/phoneVerification');
const { afterVerified, createAccount, resolveAge } = require('../utils/bookingAccounts');

const existingClient = {
  id: 'C1', first_name: 'Asha', last_name: '', phone_number: '+919876543210',
  user: { id: 'U1', email: 'asha@example.com', role: 'client', is_active: true, password_hash: 'x' },
};

const env = { ...process.env };
beforeEach(() => {
  tables = {};
  inserts = [];
  process.env = { ...env };
  delete process.env.PHONE_OTP_ANY_NUMBER;
  delete process.env.PHONE_OTP_TEST_NUMBERS;
  process.env.PHONE_OTP_TEST_CODE = '123456';
});
afterAll(() => { process.env = env; });

describe('send channel', () => {
  it('defaults to whatsapp and rejects unknown channels', async () => {
    process.env.PHONE_OTP_ANY_NUMBER = 'true';
    expect((await sendCode('9876543210')).channel).toBe('whatsapp');
    const bad = await sendCode('9876543210', 'pigeon');
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe(400);
  });

  it('sms works with the test code in test mode', async () => {
    process.env.PHONE_OTP_ANY_NUMBER = 'true';
    const sent = await sendCode('9876543210', 'sms');
    expect(sent).toMatchObject({ ok: true, channel: 'sms', devCode: '123456' });
    expect((await verifyCode('9876543210', '123456')).ok).toBe(true);
  });

  it('sms works for a reserved test number', async () => {
    process.env.PHONE_OTP_TEST_NUMBERS = '9000000001';
    expect(await sendCode('9000000001', 'sms')).toMatchObject({ ok: true, channel: 'sms' });
  });

  it('sms is unavailable in real mode', async () => {
    const sent = await sendCode('9876543210', 'sms');
    expect(sent).toMatchObject({ ok: false, status: 503, code: 'SMS_UNAVAILABLE' });
  });

  it('whatsapp in real mode still sends', async () => {
    tables.phone_verifications = [];
    const sent = await sendCode('9876543210', 'whatsapp');
    expect(sent).toMatchObject({ ok: true, channel: 'whatsapp', resendAfter: 30 });
  });
});

describe('auto-login for existing numbers', () => {
  it('a dummy-verified existing number opens no account (story 10.3)', async () => {
    process.env.PHONE_OTP_ANY_NUMBER = 'true';
    const verified = await verifyCode('9876543210', '123456');
    expect(verified.dummy).toBe(true);
    tables.clients = [existingClient];
    const result = await afterVerified(verified.phone, { dummy: true });
    expect(result).toEqual({ ok: false, status: 409, code: 'PHONE_NEEDS_REAL_CODE', message: expect.stringMatching(/already has a Koott account/) });
  });

  it('a really verified existing number signs in from verify', async () => {
    tables.clients = [existingClient];
    const result = await afterVerified('+919876543210', {});
    expect(result.found).toBe(true);
    expect(result.auth.token).toBeTruthy();
    expect(result.auth.user).toMatchObject({ id: 'U1', role: 'client' });
    expect(result.auth.user.profile.password_hash).toBeUndefined();
    expect(result.name).toBe('Asha');
  });

  it('create-account on an existing number signs in instead of 409', async () => {
    tables.clients = [existingClient];
    const result = await createAccount({
      phone: '+919876543210', name: 'Asha', email: 'asha@example.com', yearOfBirth: new Date().getFullYear() - 30,
    });
    expect(result.created).toBe(false);
    expect(result.auth.token).toBeTruthy();
    expect(result.signInRequired).toBeUndefined();
  });

  it('a new number is kept as a lead', async () => {
    tables.clients = [];
    expect(await afterVerified('+919876543211', {})).toEqual({ found: false });
  });
});

describe('the age', () => {
  const year = new Date().getFullYear();
  it('derives age from year of birth, 16–120', () => {
    expect(resolveAge({ yearOfBirth: year - 30 })).toEqual({ age: 30, birthYear: year - 30 });
    expect(resolveAge({ yearOfBirth: year - 16 })).toEqual({ age: 16, birthYear: year - 16 });
    expect(resolveAge({ yearOfBirth: year - 15 })).toBeNull();
    expect(resolveAge({ yearOfBirth: year - 121 })).toBeNull();
    expect(resolveAge({ age: 40 })).toEqual({ age: 40, birthYear: null });
    expect(resolveAge({})).toBeNull();
    expect(resolveAge({ yearOfBirth: '' })).toBeNull();
  });

  it('createAccount refuses an age that was sent and is not one', async () => {
    tables.clients = [];
    for (const sent of [{ yearOfBirth: year - 10 }, { yearOfBirth: '' }, { age: 130 }, { age: 'x' }]) {
      expect(await createAccount({ phone: '+919876543211', name: 'Ravi', email: 'ravi@example.com', ...sent })).toEqual({ invalid: 'age' });
    }
    expect(inserts).toHaveLength(0);
  });

  it('createAccount without an age: the account is made, age and year of birth stay empty', async () => {
    tables.clients = [];
    tables.users = null;
    const result = await createAccount({ phone: '+919876543211', name: 'Ravi', email: 'ravi@example.com' });
    expect(result.created).toBe(true);
    expect(inserts.find((i) => i.table === 'clients').row).toMatchObject({ first_name: 'Ravi', age: null, year_of_birth: null });
    const lead = inserts.find((i) => i.table === 'booking_leads');
    if (lead) expect(lead.row).not.toHaveProperty('age'); // what the lead has stays
  }, 30_000);

  // CreateAccount stores a password through utils/helpers.hashPassword at the production
  // cost 12 (bcryptjs, pure JS): fine idle, but it can pass Jest's 5 s default under a loaded coverage
  // run (npm run test:money). 30 s, as the suite's other slow tests; nothing checked is weakened.
  it('createAccount stores age and year of birth for a new number', async () => {
    tables.clients = [];
    tables.users = null;
    const result = await createAccount({
      phone: '+919876543211', name: 'Ravi', email: 'ravi@example.com', yearOfBirth: year - 25, gender: 'Man',
    });
    expect(result.created).toBe(true);
    const client = inserts.find((i) => i.table === 'clients').row;
    expect(client).toMatchObject({ age: 25, year_of_birth: year - 25, gender: 'Man' });
  }, 30_000);
});

describe('routes', () => {
  let server;
  let base;
  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use('/api/phone-verification', require('../routes/phoneVerification'));
    server = http.createServer(app).listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
  });
  afterAll((done) => { server.close(done); });

  const post = async (path, body) => {
    const r = await fetch(`${base}/api/phone-verification${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json(), headers: { 'set-cookie': r.headers.getSetCookie() } };
  };

  it('send passes the sms channel and answers 503 in real mode', async () => {
    const r = await post('/send', { phone: '9876543210', channel: 'sms' });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('SMS_UNAVAILABLE');
  });

  it('verify with the test code on an existing number is 409, no session (story 10.3)', async () => {
    process.env.PHONE_OTP_ANY_NUMBER = 'true';
    tables.clients = [existingClient];
    const v = await post('/verify', { phone: '9876543210', code: '123456' });
    expect(v.status).toBe(409);
    expect(v.body).toEqual({ success: false, code: 'PHONE_NEEDS_REAL_CODE', message: expect.any(String) });
    expect(v.headers['set-cookie'].join(';')).not.toMatch(/koott_session=/);
  });

  it('create-account needs no age; one that is sent is still checked', async () => {
    process.env.PHONE_OTP_ANY_NUMBER = 'true';
    tables.clients = [];
    const v = await post('/verify', { phone: '9876543212', code: '123456' });
    const c = await post('/create-account', { phoneToken: v.body.data.token, name: 'Ravi', email: 'ravi@example.com', psychologistId: '0e2e0000-0000-4000-8000-000000000003' });
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ success: true, data: { created: true, auth: { user: { role: 'client' } } } });
    expect(c.body.data.auth.token).toBeUndefined();
    const young = await post('/create-account', {
      phoneToken: v.body.data.token, name: 'Ravi', email: 'ravi@example.com', yearOfBirth: new Date().getFullYear() - 10,
    });
    expect(young.status).toBe(400);
    expect(young.body.code).toBe('AGE_REQUIRED');
  }, 30_000);
});
