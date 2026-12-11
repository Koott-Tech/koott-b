/**
 * Story 10.3, requirement 8 (E10; SB-24): email codes are random and stored hashed.
 *
 *   - a code comes from crypto.randomInt (6 digits); Math.random is gone from the service;
 *   - only an HMAC of it is stored, in email_verifications.otp_hash (as phone codes are):
 *     no row holds the plain code, and nothing is written to the old `otp` column;
 *   - a resend makes a new code: the old one no longer verifies (and cannot be read back);
 *     the tries left and the expiry carry over, as when the same row was re-sent;
 *   - 5 tries and the 15-minute expiry stay as they are;
 *   - migration 0045 adds otp_hash (and attempts) only where missing and keeps `otp`.
 *
 * Supabase is the in-memory fake; the email sender is mocked (the code is read from the
 * message it would send). No network, no real address.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockSendEmail = jest.fn(async () => ({ success: true }));
jest.mock('../utils/emailService', () => ({ sendEmail: (...a) => mockSendEmail(...a) }));

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const fake = require('./support/fakeSupabase.cjs');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'email-codes-test-secret';
const service = require('../utils/emailVerificationService');

const EMAIL = 'reset-me@e2e.test';
const lastCode = () => {
  const { text } = mockSendEmail.mock.calls[mockSendEmail.mock.calls.length - 1][0];
  return text.match(/verification code: (\d{6})/)[1];
};
const rows = () => fake.rows('email_verifications');

beforeEach(() => {
  fake.reset({ email_verifications: [] });
  mockSendEmail.mockClear();
  jest.restoreAllMocks();
});

describe('a code is random and only its HMAC is stored', () => {
  test('the code comes from crypto.randomInt; the service has no Math.random', async () => {
    const spy = jest.spyOn(crypto, 'randomInt').mockReturnValue(4321);
    const sent = await service.sendOTP(EMAIL, 'password_reset', 'client');
    expect(sent.success).toBe(true);
    expect(spy).toHaveBeenCalledWith(0, 1000000);
    expect(lastCode()).toBe('004321'); // six digits, leading zeros kept
    const src = fs.readFileSync(path.join(__dirname, '..', 'utils', 'emailVerificationService.js'), 'utf8');
    expect(src).not.toMatch(/Math\.random/);
  });

  test('the row holds otp_hash (an HMAC), never the code, and no `otp`', async () => {
    await service.sendOTP(EMAIL, 'password_reset', 'client');
    const code = lastCode();
    const [row] = rows();
    expect(rows()).toHaveLength(1);
    expect(row.otp_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.otp_hash).toBe(service.hashOTP(EMAIL, code));
    expect(row).not.toHaveProperty('otp');
    expect(JSON.stringify(rows())).not.toContain(code);
    expect(row.otp_hash).not.toBe(crypto.createHash('sha256').update(code).digest('hex')); // keyed, not a bare hash
  });

  test('the right code verifies once', async () => {
    await service.sendOTP(EMAIL, 'password_reset', 'client');
    const ok = await service.verifyOTP(EMAIL, lastCode(), 'password_reset');
    expect(ok).toMatchObject({ success: true });
    expect(rows()[0].is_verified).toBe(true);
    const again = await service.verifyOTP(EMAIL, lastCode(), 'password_reset');
    expect(again).toMatchObject({ success: false, error: 'INVALID_OTP' });
  });

  test('a code for another type or another address does not verify', async () => {
    await service.sendOTP(EMAIL, 'password_reset', 'client');
    expect(await service.verifyOTP(EMAIL, lastCode(), 'registration')).toMatchObject({ success: false });
    expect(await service.verifyOTP('someone-else@e2e.test', lastCode(), 'password_reset')).toMatchObject({ success: false });
  });

  test('a row from before 0045 (plain otp, no otp_hash) matches nothing', async () => {
    fake.reset({ email_verifications: [{ id: 'old', email: EMAIL, otp: '123456', verification_type: 'password_reset', is_verified: false, attempts: 0, expires_at: new Date(Date.now() + 600000).toISOString() }] });
    expect(await service.verifyOTP(EMAIL, '123456', 'password_reset')).toMatchObject({ success: false, error: 'INVALID_OTP' });
  });
});

describe('a resend makes a new code', () => {
  test('the old code no longer verifies; the new one does; tries and expiry carry over', async () => {
    const codes = [111111, 222222];
    jest.spyOn(crypto, 'randomInt').mockImplementation(() => codes.shift());
    await service.sendOTP(EMAIL, 'password_reset', 'client');
    const first = lastCode();
    expect(await service.verifyOTP(EMAIL, '999999', 'password_reset')).toMatchObject({ success: false, attemptsLeft: 4 });
    const { expires_at: firstExpiry } = rows()[0];

    await service.sendOTP(EMAIL, 'password_reset', 'client');
    const second = lastCode();
    expect(second).not.toBe(first);
    expect(rows()).toHaveLength(1); // the old row (and its hash) is gone
    expect(rows()[0]).toMatchObject({ attempts: 1, expires_at: firstExpiry });
    expect(JSON.stringify(rows())).not.toContain(first);

    expect(await service.verifyOTP(EMAIL, first, 'password_reset')).toMatchObject({ success: false, error: 'INVALID_OTP', attemptsLeft: 3 });
    expect(await service.verifyOTP(EMAIL, second, 'password_reset')).toMatchObject({ success: true });
  });
});

describe('5 tries and 15 minutes, as before', () => {
  test('the code lives 15 minutes', async () => {
    const before = Date.now();
    await service.sendOTP(EMAIL, 'password_reset', 'client');
    const ms = new Date(rows()[0].expires_at).getTime() - before;
    expect(ms).toBeGreaterThan(14.9 * 60 * 1000);
    expect(ms).toBeLessThanOrEqual(15 * 60 * 1000 + 1000);
  });

  test('an expired code is refused', async () => {
    await service.sendOTP(EMAIL, 'password_reset', 'client');
    const code = lastCode();
    fake.reset({ email_verifications: rows().map((r) => ({ ...r, expires_at: new Date(Date.now() - 1000).toISOString() })) });
    expect(await service.verifyOTP(EMAIL, code, 'password_reset')).toMatchObject({ success: false, message: 'Invalid or expired OTP' });
  });

  test('after 5 wrong tries even the right code is refused, and a resend is refused too', async () => {
    await service.sendOTP(EMAIL, 'password_reset', 'client');
    const code = lastCode();
    const wrong = code === '000000' ? '000001' : '000000';
    const left = [];
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      left.push((await service.verifyOTP(EMAIL, wrong, 'password_reset')).attemptsLeft);
    }
    expect(left).toEqual([4, 3, 2, 1, 0]);
    expect(await service.verifyOTP(EMAIL, code, 'password_reset')).toMatchObject({ success: false, error: 'MAX_ATTEMPTS_EXCEEDED' });
    expect(await service.sendOTP(EMAIL, 'password_reset', 'client')).toMatchObject({ success: false, error: 'MAX_ATTEMPTS_EXCEEDED' });
  });
});

describe('logs carry no address and no code', () => {
  test('send and verify log neither', async () => {
    const logger = require('../utils/logger');
    const seen = [];
    ['info', 'warn', 'error'].forEach((level) => jest.spyOn(logger, level).mockImplementation((...a) => { seen.push(JSON.stringify(a)); }));
    const log = jest.spyOn(console, 'log').mockImplementation((...a) => { seen.push(a.join(' ')); });
    await service.sendOTP(EMAIL, 'password_reset', 'client');
    const code = lastCode();
    await service.verifyOTP(EMAIL, code, 'password_reset');
    log.mockRestore();
    const all = seen.join('\n');
    expect(all).not.toContain(EMAIL);
    expect(all).not.toContain(code);
  });
});

describe('migration 0045', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '0045_email_verifications_otp_hash.sql'), 'utf8');
  const code = sql.replace(/--[^\n]*/g, '');

  test('adds otp_hash and attempts only where missing', () => {
    expect(code).toMatch(/alter table email_verifications add column if not exists otp_hash text;/);
    expect(code).toMatch(/add column if not exists attempts integer not null default 0;/);
  });

  test('keeps the old otp column (made nullable where it exists), drops nothing', () => {
    expect(code).not.toMatch(/drop\s+column/i);
    expect(code).not.toMatch(/drop\s+table/i);
    expect(code).toMatch(/alter column otp drop not null/);
  });
});
