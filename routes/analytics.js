/**
 * First-party analytics collection (public, rate-limited).
 *
 *   POST /api/analytics/events    batched browser events (validated against analytics/registry.js)
 *   POST /api/analytics/consent   a cookie-banner choice
 *   POST /api/analytics/identify  after login / sign-up: link the anonymous visitor to the account
 *
 * Always answers 202 quickly; nothing here can fail a page.
 */

const env = require('../config/env');
const express = require('express');
const { fewValues } = require('../middleware/bodyLimits');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const { authenticateToken } = require('../middleware/auth');
const analytics = require('../analytics/analytics.service');

const router = express.Router();

// Helmet's default Cross-Origin-Resource-Policy (same-origin) makes the browser block the
// response to a cross-origin sendBeacon (ERR_BLOCKED_BY_RESPONSE.NotSameOrigin). These
// endpoints are public and return nothing sensitive, so allow cross-origin reads here only.
router.use((req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});

const limiter = (max) => rateLimit({
  windowMs: 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => require('../utils/clientIp').clientIp(req), // IPv6 per /64 (story 13.3)
  message: { success: false, message: 'Too many analytics requests.' },
});

// The browser's JWT, if any, only to attach user_id — an invalid token just means "anonymous".
function optionalUserId(req) {
  const token = require('../utils/sessionCookie').sessionToken(req); // cookie, else Bearer (story 10.2)
  if (!token) return null;
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    return payload?.role === 'client' ? payload.userId : null;
  } catch (_) {
    return null;
  }
}

// sendBeacon posts text/plain; accept that as JSON too.
const beaconJson = express.text({ type: 'text/plain', limit: '64kb', verify: fewValues });
const parseBody = (req) => {
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch (_) { return null; }
  }
  return req.body;
};

router.post('/events', limiter(240), beaconJson, async (req, res) => {
  try {
    const result = await analytics.recordBrowserBatch({
      body: parseBody(req),
      userId: optionalUserId(req),
      userAgent: req.headers['user-agent'] || '',
    });
    res.status(202).json({ success: true, ...result });
  } catch (e) {
    analytics.logError('events route', e);
    res.status(202).json({ success: false });
  }
});

router.post('/consent', limiter(30), beaconJson, async (req, res) => {
  const ok = await analytics.recordConsent({ body: parseBody(req), userId: optionalUserId(req) }).catch(() => false);
  res.status(202).json({ success: ok });
});

router.post('/identify', limiter(30), authenticateToken, async (req, res) => {
  try {
    const result = await analytics.identify({ user: req.user, body: req.body, userAgent: req.headers['user-agent'] || '' });
    res.status(202).json({ success: !!result.ok });
  } catch (e) {
    analytics.logError('identify route', e);
    res.status(202).json({ success: false });
  }
});

module.exports = router;
