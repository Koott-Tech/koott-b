/**
 * POST /api/newsletter/subscribe { email, consent: true } — the blog's newsletter sign-up
 * (story 11.2, requirement 8; SF-10; AD-14). It moved here from koott-f's Next route, so koott-f
 * holds no master database key. Called from the browser through koott-f's publicApi, so the
 * limit below sees the visitor's own address.
 *
 *   200 { success: true, message: 'Subscribed', data: { subscribed: true } } — the same whether
 *       or not the address was already there (no address discovery)
 *   400 INVALID_EMAIL ('Invalid email') / CONSENT_REQUIRED ('Consent required')
 *   429 RATE_LIMITED — the 6th call in an hour from one address (utils/clientIp)
 *   500 'Could not save subscription'
 *
 * Upserts newsletter_subscribers on email as koott-f did: email trimmed and lower-cased,
 * consent_at and updated_at now, source 'blog_newsletter'. Single sign-up with consent; double
 * opt-in is a held question (story 11.2 Notes). The address is never logged.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { supabaseAdmin } = require('../config/supabase');
const { fail } = require('../utils/envelope');
const { limiterKey } = require('../utils/clientIp');
const { isValidEmail } = require('../utils/emailAddress');
const logger = require('../utils/logger');

const router = express.Router();

const subscribeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => limiterKey(req),
  handler: (req, res) => fail(res, 429, 'Too many requests, please try again later.', 'RATE_LIMITED'),
});

router.post('/subscribe', subscribeLimiter, async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!isValidEmail(email)) return fail(res, 400, 'Invalid email', 'INVALID_EMAIL');
  if (body.consent !== true) return fail(res, 400, 'Consent required', 'CONSENT_REQUIRED');
  try {
    const now = new Date().toISOString();
    const { error } = await supabaseAdmin
      .from('newsletter_subscribers')
      .upsert({ email, consent_at: now, source: 'blog_newsletter', updated_at: now }, { onConflict: 'email' });
    if (error) {
      logger.error({ event: 'newsletter.subscribe-failed', code: error.code || error.message }, 'Newsletter sign-up could not be saved');
      return fail(res, 500, 'Could not save subscription');
    }
    return res.json({ success: true, message: 'Subscribed', data: { subscribed: true } });
  } catch (err) {
    logger.error({ event: 'newsletter.subscribe-failed', err }, 'Newsletter sign-up could not be saved');
    return fail(res, 500, 'Could not save subscription');
  }
});

module.exports = router;
