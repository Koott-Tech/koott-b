/**
 * Phone verification for the booking flow — a 6-digit code sent on WhatsApp
 * (Interakt "Authentication" template) before the client books.
 *
 * Codes are stored as a keyed hash in phone_verifications (migration 0009),
 * live 5 minutes, allow 5 tries, and can be re-sent every 30 s (5 per hour per
 * number). A verified number gets a signed 2-hour token; createPaymentOrder
 * checks it so the phone saved on the booking is one the client proved they hold.
 *
 * PHONE_OTP_DEV_ECHO=true (never in production) returns the code in the API
 * response when WhatsApp sending fails — for local testing before the
 * template is approved.
 *
 * TEST NUMBERS — TEMPORARY, REMOVE BEFORE LAUNCH. Numbers listed in
 * PHONE_OTP_TEST_NUMBERS skip WhatsApp entirely and take PHONE_OTP_TEST_CODE
 * (default 123456, six digits like a real code) as their code, so the booking flow can be walked end to end
 * while the Interakt template is still in review. Deliberately a short list of
 * reserved numbers rather than "any number with 123456": a verified number signs
 * the client straight into the account holding it, so a blanket code would let
 * anyone type someone else's number and land inside their account. Unset the
 * variable and the bypass does not exist. The beta's are made by scripts/beta/settings.js, with a code of their
 * own that no answer says; they belong to nobody, and nothing is sent to them (utils/testNumbers.js).
 *
 * TESTING PHASE — PHONE_OTP_ANY_NUMBER=true: every number skips WhatsApp and takes
 * PHONE_OTP_TEST_CODE, so testers can book with their own numbers. A number verified
 * this way is marked "dummy" and opens no existing account (story 10.3, SB-09): a number
 * with an account answers 409 PHONE_NEEDS_REAL_CODE (utils/bookingAccounts.js); a new
 * number still creates one. None of these bypass settings can start against a production
 * Supabase project (config/env.js, PRODUCTION_SUPABASE_REFS).
 *
 * TWO ADDRESSES (parallel AWS story 8.1) — `site` is where the code was asked for: it is in the
 * code's hash and in the token, so neither works on the other address. null: one address.
 *
 * CHANNELS — /send takes channel 'whatsapp' (default) or 'sms'. SMS has no provider
 * yet: test numbers and the testing phase take the test code as usual, and any
 * other number gets 503 SMS_UNAVAILABLE.
 */

const env = require('../config/env');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { supabaseAdmin } = require('../config/supabase');
const whatsapp = require('./whatsapp');
const { tiedTo } = require('./sites');
const { normalizePhone, isTestNumber } = require('./testNumbers');

const CODE_TTL_MINUTES = 5;
const MAX_ATTEMPTS = 5;
const RESEND_GAP_SECONDS = 30;
const MAX_SENDS_PER_HOUR = 5;
const TOKEN_TTL = '2h';
const TOKEN_PURPOSE = 'phone_verified';

// Derived from JWT_SECRET but distinct, so a phone token can never pass as a login token.
const secret = () => crypto.createHash('sha256').update(`${env.JWT_SECRET}:phone-verification`).digest('hex');

/** The fixed code of the test numbers. */
const testCode = () => String(env.PHONE_OTP_TEST_CODE).trim();
/** For the page to show. Never on the beta: there the testers get the code from the user alone. */
const shownCode = () => (env.KOOTT_ENV === 'staging' ? {} : { devCode: testCode() });
const anyNumber = () => env.PHONE_OTP_ANY_NUMBER;

const hashCode = (phone, code) => crypto.createHmac('sha256', secret()).update(`${phone}:${code}`).digest('hex');

const fail = (status, message, extra = {}) => ({ ok: false, status, message, ...extra });

const CHANNELS = ['whatsapp', 'sms'];

async function sendCode(rawPhone, rawChannel = 'whatsapp', site = null) {
  const channel = rawChannel == null || rawChannel === '' ? 'whatsapp' : String(rawChannel).toLowerCase();
  if (!CHANNELS.includes(channel)) return fail(400, 'Please choose WhatsApp or SMS.');
  const phone = normalizePhone(rawPhone);
  if (!phone) return fail(400, 'Please enter a valid mobile number.');

  // A reserved test number: nothing is sent and nothing is stored, and the
  // fixed code is what verifyCode will accept.
  if (isTestNumber(phone)) {
    console.warn(`⚠️  OTP bypass used for a test number — clear PHONE_OTP_TEST_NUMBERS before launch`);
    return {
      ok: true,
      phone,
      expiresAt: new Date(Date.now() + CODE_TTL_MINUTES * 60 * 1000).toISOString(),
      resendAfter: 0,
      ...shownCode(),
      testNumber: true,
      channel,
    };
  }
  // Testing phase: any number, the fixed code, nothing sent.
  if (anyNumber()) {
    return {
      ok: true,
      phone,
      expiresAt: new Date(Date.now() + CODE_TTL_MINUTES * 60 * 1000).toISOString(),
      resendAfter: 0,
      ...shownCode(),
      testNumber: true,
      channel,
    };
  }

  // No SMS provider yet.
  if (channel === 'sms') {
    return fail(503, 'Text messages are not available yet. Please use WhatsApp.', { code: 'SMS_UNAVAILABLE' });
  }

  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { data: recent, error } = await supabaseAdmin
    .from('phone_verifications')
    .select('created_at')
    .eq('phone', phone)
    .gte('created_at', hourAgo)
    .order('created_at', { ascending: false });
  if (error) {
    console.error('❌ phone_verifications lookup failed (is migration 0009 applied?):', error.message);
    return fail(500, 'We could not send a code just now. Please try again.');
  }

  if (recent.length) {
    const since = (Date.now() - new Date(recent[0].created_at).getTime()) / 1000;
    if (since < RESEND_GAP_SECONDS) {
      const wait = Math.ceil(RESEND_GAP_SECONDS - since);
      return fail(429, `Please wait ${wait} seconds before asking for a new code.`, { retryAfter: wait });
    }
  }
  if (recent.length >= MAX_SENDS_PER_HOUR) {
    return fail(429, 'Too many codes were requested for this number. Please try again in an hour.');
  }

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const expiresAt = new Date(Date.now() + CODE_TTL_MINUTES * 60 * 1000).toISOString();
  const { data: row, error: insertError } = await supabaseAdmin
    .from('phone_verifications')
    .insert({ phone, code_hash: hashCode(phone, tiedTo(site, code)), expires_at: expiresAt })
    .select('id')
    .single();
  if (insertError) {
    console.error('❌ phone_verifications insert failed:', insertError.message);
    return fail(500, 'We could not send a code just now. Please try again.');
  }

  const sent = await whatsapp.sendOtp(phone, code, row.id);
  const devEcho = env.PHONE_OTP_DEV_ECHO && env.NODE_ENV !== 'production';
  if (!sent.success && !sent.unknown && !devEcho) { // unknown: the code may well be there, so it stays good
    // Not delivered, so it shouldn't count against the client's resend limit.
    await supabaseAdmin.from('phone_verifications').delete().eq('id', row.id);
    return fail(502, 'We could not send the code on WhatsApp. Please check the number is on WhatsApp and try again.');
  }

  return {
    ok: true,
    phone,
    expiresAt,
    resendAfter: RESEND_GAP_SECONDS,
    channel,
    ...(devEcho && !sent.success ? { devCode: code } : {})
  };
}

/**
 * Has this listed number had its wrong tries? Its code is always the same, so nothing was stored when it was
 * asked for. Each try is a row of its own, written before the code is looked at: of many at one moment none is
 * missed. No code stands in it, and with all its tries used it is never one. The right code removes them.
 */
async function triesUsed(phone) {
  const { data: mine, error } = await supabaseAdmin.from('phone_verifications')
    .insert({ phone, code_hash: 'a try', attempts: MAX_ATTEMPTS, expires_at: new Date(Date.now() + CODE_TTL_MINUTES * 60 * 1000).toISOString() })
    .select('id').single();
  if (error) throw error;
  const { data: tries, error: readError } = await supabaseAdmin.from('phone_verifications')
    .select('id').eq('phone', phone).eq('code_hash', 'a try').gt('expires_at', new Date().toISOString());
  if (readError) throw readError;
  if ((tries || []).length <= MAX_ATTEMPTS) return false;
  await supabaseAdmin.from('phone_verifications').delete().eq('id', mine.id); // waiting does not begin again
  return true;
}

async function verifyCode(rawPhone, rawCode, site = null) {
  const proven = { purpose: TOKEN_PURPOSE, ...(site && { site }) };
  const phone = normalizePhone(rawPhone);
  const code = String(rawCode || '').replace(/\D/g, '');
  if (!phone) return fail(400, 'Please enter a valid mobile number.');

  if (isTestNumber(phone)) {
    try {
      if (await triesUsed(phone)) return fail(429, `Too many wrong attempts. Please try again in ${CODE_TTL_MINUTES} minutes.`);
    } catch (error) {
      console.error('❌ phone_verifications: the tries of a test number could not be counted:', error.message);
      return fail(500, 'We could not check the code just now. Please try again.');
    }
    if (code !== testCode()) return fail(400, 'That code does not match. Retry again.');
    await supabaseAdmin.from('phone_verifications').delete().eq('phone', phone).eq('code_hash', 'a try');
    console.warn('⚠️  OTP bypass accepted for a test number');
    return { ok: true, phone, token: jwt.sign({ ...proven, phone }, secret(), { expiresIn: TOKEN_TTL }) };
  }
  if (anyNumber()) {
    if (code !== testCode()) return fail(400, 'That code does not match. Retry again.');
    // Not proof the person holds the number: marked, so it opens no existing account (10.3).
    return { ok: true, phone, dummy: true, token: jwt.sign({ ...proven, phone, dummy: true }, secret(), { expiresIn: TOKEN_TTL }) };
  }

  if (code.length !== 6) return fail(400, 'Please enter the 6-digit code.');

  const { data: row, error } = await supabaseAdmin
    .from('phone_verifications')
    .select('id, code_hash, attempts')
    .eq('phone', phone)
    .is('verified_at', null)
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error('❌ phone_verifications lookup failed:', error.message);
    return fail(500, 'We could not check the code just now. Please try again.');
  }
  if (!row) return fail(400, 'This code has expired. Please ask for a new one.');
  if (row.attempts >= MAX_ATTEMPTS) return fail(429, 'Too many wrong attempts. Please ask for a new code.');

  // The try is counted before the code is looked at, and only by the one who read this count: many
  // tries at the same moment must not pass as one (story 5.10).
  const { data: counted } = await supabaseAdmin
    .from('phone_verifications')
    .update({ attempts: row.attempts + 1 })
    .eq('id', row.id)
    .eq('attempts', row.attempts)
    .select('id');
  if (!counted || !counted.length) return fail(400, 'We could not check the code just now. Please try again.');

  const matches = crypto.timingSafeEqual(Buffer.from(row.code_hash, 'hex'), Buffer.from(hashCode(phone, tiedTo(site, code)), 'hex'));
  if (!matches) {
    const left = MAX_ATTEMPTS - row.attempts - 1;
    return fail(400, left > 0
      ? `That code does not match. ${left} ${left === 1 ? 'try' : 'tries'} left.`
      : 'Too many wrong attempts. Please ask for a new code.');
  }

  await supabaseAdmin
    .from('phone_verifications')
    .update({ verified_at: new Date().toISOString() })
    .eq('id', row.id);

  const token = jwt.sign({ ...proven, phone }, secret(), { expiresIn: TOKEN_TTL });
  return { ok: true, phone, token };
}

/** Was this token's number "verified" with the testing-phase dummy code? */
function isDummyToken(token) {
  try { return jwt.verify(token, secret())?.dummy === true; } catch (_) { return false; }
}

/** The verified E.164 number inside a token from verifyCode on this site, or null. */
function phoneFromToken(token, site = null) {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, secret());
    return payload?.purpose === TOKEN_PURPOSE && (!site || payload.site === site) ? payload.phone : null;
  } catch (_) {
    return null;
  }
}

module.exports = { normalizePhone, sendCode, verifyCode, phoneFromToken, isDummyToken };
