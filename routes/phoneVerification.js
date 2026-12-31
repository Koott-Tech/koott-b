/**
 * Public phone verification for the booking flow (utils/phoneVerification.js,
 * utils/bookingAccounts.js).
 *
 *   POST /api/phone-verification/send            { phone, channel?: 'whatsapp' | 'sms' }
 *        -> { phone, expiresAt, resendAfter, channel }
 *           sms has no provider yet: 503 SMS_UNAVAILABLE outside test mode
 *   POST /api/phone-verification/verify          { phone, code, psychologistId? }
 *        -> { phone, token } plus one of (token: the phone token for create-account)
 *           { found: true, auth, name }  number already on a client: signed in (auth: { user };
 *                                        the session is the koott_session cookie, story 10.2)
 *           409 PHONE_NEEDS_REAL_CODE    the testing-phase code (PHONE_OTP_ANY_NUMBER) on a
 *                                        number that has an account: no session, no account
 *                                        details (story 10.3)
 *           { attached: true }           signed-in client (cookie or Bearer): number saved to them
 *           { found: false }             new visitor: kept as a lead
 *   POST /api/phone-verification/create-account
 *        { phoneToken, name, email, yearOfBirth? | age?, emergency?, gender?, psychologistId? }
 *        -> { auth, created }  (auth: { user }; session in the cookie) client account from the About form (booking flow and
 *                              login sheet), signed in; a number that already has an
 *                              account just signs in. The age is optional; when sent it is 16–120.
 *
 * Per-IP limits here; per-number limits (resend gap, sends per hour, tries per
 * code) live in the service.
 */

const env = require('../config/env');
const express = require('express');
const { signedInClaims, setSessionCookie, wantsRemember } = require('../utils/sessionCookie');
const { siteAddress } = require('../utils/sites');
const rateLimit = require('express-rate-limit');
const { answeredBusy } = require('../utils/passwordHash');
const { sendCode, verifyCode, phoneFromToken, isDummyToken } = require('../utils/phoneVerification');
const { afterVerified, createAccount, resolveAge, noAgeSent, MIN_AGE, MAX_AGE } = require('../utils/bookingAccounts');
const { recordLeadAttribution } = require('../analytics/analytics.service');
const { isValidEmail } = require('../utils/emailAddress');

const router = express.Router();

const limiter = (max) => rateLimit({
  windowMs: 15 * 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => require('../utils/clientIp').clientIp(req), // IPv6 per /64 (story 13.3)
  message: { success: false, message: 'Too many requests. Please try again in a few minutes.' }
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOrNull = (v) => (typeof v === 'string' && UUID.test(v) ? v : null);

/** users.id of a signed-in client (session cookie, else Bearer; not revoked), else null. */
async function signedInClientUserId(req) {
  const claims = await signedInClaims(req);
  return claims && claims.role === 'client' ? claims.userId : null;
}

/**
 * A phone sign-in's session goes in the koott_session cookie, never the body (story 10.2):
 * `auth` keeps { user }. The session's life follows "Remember me" (body.rememberMe).
 */
function moveSessionToCookie(req, res, result) {
  if (!result || !result.auth || !result.auth.token) return result;
  const { token, ...auth } = result.auth;
  setSessionCookie(res, token, { role: 'client', remember: wantsRemember(req) });
  return { ...result, auth };
}

const reply = (res, result) => {
  if (!result.ok) {
    const { ok, status, message, ...extra } = result;
    return res.status(status).json({ success: false, message, ...extra });
  }
  const { ok, ...data } = result;
  return res.json({ success: true, data });
};

router.post('/send', limiter(10), async (req, res) => {
  try {
    reply(res, await sendCode(req.body?.phone, req.body?.channel, siteAddress(req)));
  } catch (error) {
    console.error('❌ phone-verification/send:', error.message);
    res.status(500).json({ success: false, message: 'We could not send a code just now. Please try again.' });
  }
});

router.post('/verify', limiter(20), async (req, res) => {
  try {
    const result = await verifyCode(req.body?.phone, req.body?.code, siteAddress(req));
    if (!result.ok) return reply(res, result);

    const account = await afterVerified(result.phone, {
      signedInUserId: await signedInClientUserId(req),
      psychologistId: uuidOrNull(req.body?.psychologistId),
      dummy: result.dummy === true,
      site: siteAddress(req),
    });
    if (account.ok === false) return reply(res, account);
    // A verified number is a lead: remember which visit it came from (not awaited).
    recordLeadAttribution({ phone: result.phone, rawContext: req.body?.analytics, req }).catch(() => {});
    reply(res, moveSessionToCookie(req, res, { ...result, ...account }));
  } catch (error) {
    console.error('❌ phone-verification/verify:', error.message);
    res.status(500).json({ success: false, message: 'We could not check the code just now. Please try again.' });
  }
});

router.post('/create-account', limiter(10), async (req, res) => {
  try {
    const phone = phoneFromToken(req.body?.phoneToken, siteAddress(req));
    if (!phone) {
      return res.status(400).json({
        success: false, code: 'PHONE_NOT_VERIFIED', message: 'Please verify your mobile number again.'
      });
    }
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim();
    if (name.length < 2) return res.status(400).json({ success: false, message: 'Please enter your full name.' });
    if (!isValidEmail(email)) {
      return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
    }
    const ageMessage = `Please choose your year of birth (you must be ${MIN_AGE}–${MAX_AGE}).`;
    const sent = { age: req.body?.age, yearOfBirth: req.body?.yearOfBirth };
    if (!noAgeSent(sent) && !resolveAge(sent)) {
      return res.status(400).json({ success: false, code: 'AGE_REQUIRED', message: ageMessage });
    }

    const result = await createAccount({
      phone,
      name,
      email,
      age: req.body?.age,
      emergency: req.body?.emergency,
      // The login sheet's "A little about you" (migration 0032).
      gender: req.body?.gender,
      yearOfBirth: req.body?.yearOfBirth,
      psychologistId: uuidOrNull(req.body?.psychologistId),
      dummy: isDummyToken(req.body?.phoneToken),
      site: siteAddress(req),
    });
    if (result.refused) return reply(res, result.refused);
    if (result.invalid === 'age') {
      return res.status(400).json({ success: false, code: 'AGE_REQUIRED', message: ageMessage });
    }
    if (result.conflict === 'email') {
      return res.status(409).json({
        success: false,
        code: 'EMAIL_EXISTS',
        message: 'An account with this email already exists. Log in with it, or use a different email.'
      });
    }
    res.json({ success: true, data: moveSessionToCookie(req, res, result) });
  } catch (error) {
    if (answeredBusy(error, res)) return undefined;
    console.error('❌ phone-verification/create-account:', error.message);
    res.status(500).json({ success: false, message: 'We could not save your details. Please try again.' });
  }
});

module.exports = router;
