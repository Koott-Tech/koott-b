const crypto = require('crypto');
const v8 = require('v8');
const env = require('../config/env');
const rateLimit = require('express-rate-limit');
const slowDown = require('express-slow-down');
const securityMonitor = require('../utils/securityMonitor');
const securityNotifications = require('../utils/securityNotifications');
// Every limiter's IP comes from one helper: IPv4 as is, IPv6 per /64 (story 13.3).
const { clientIp, limiterKey, isSiteItself, isRelayed, visitorOf } = require('../utils/clientIp');

// The email-code limits' window and body (story 10.5: today's body, unchanged).
const EMAIL_CODE_WINDOW_MS = 15 * 60 * 1000;
const EMAIL_CODE_LIMIT_BODY = {
  error: 'Email verification limit exceeded',
  message: 'Too many email verification attempts. Please try again in 15 minutes.',
  retryAfter: '15 minutes'
};

/** The counting key of an address: trimmed and lower-cased (never logged). */
const addressKey = (email) => String(email || '').trim().toLowerCase();

/**
 * 3 sends per address per 15 minutes, across IPs (story 10.5; SB-18): send-otp and
 * resend-otp share it (routes/emailVerification.js puts it after their validation, so a
 * refused request spends no address's sends; the per-IP limit counts it).
 */
const createEmailAddressLimiter = () => rateLimit({
  windowMs: EMAIL_CODE_WINDOW_MS,
  max: 3,
  message: EMAIL_CODE_LIMIT_BODY,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !addressKey(req.body?.email),
  keyGenerator: (req) => `email-verify-addr-${addressKey(req.body?.email)}`
});

// ── Story 12.2 (R12; SB-11, SB-18, SB-26, SF-11): the public forms' own limits ──────────────
// Each is one constant here. Every request counts, successes included (no
// skipSuccessfulRequests): a script that succeeds is limited too. The visitor is keyed through
// utils/clientIp limiterKey: a forged first X-Forwarded-For hop changes nothing, and koott-f's
// relay with the right CONTACT_RELAY_SECRET is counted per visitor, not per Next server.
const COUPON_VALIDATE_LIMIT = Object.freeze({ windowMs: 15 * 60 * 1000, max: 10 }); // per client
const WORKSHOP_VISITOR_LIMIT = Object.freeze({ windowMs: 60 * 60 * 1000, max: 5 }); // per visitor
const WORKSHOP_RECIPIENT_LIMIT = Object.freeze({ windowMs: 60 * 60 * 1000, max: 3 }); // per email, per phone
const ASSESSMENT_LIMIT = Object.freeze({ windowMs: 60 * 60 * 1000, max: 20 }); // per visitor, over the three assessments (story 5.1)

/** The AD-10 envelope every one of these answers with on 429. */
const RATE_LIMITED_BODY = Object.freeze({ success: false, message: 'Too many requests, please try again later.', code: 'RATE_LIMITED' });

const formLimiter = ({ windowMs, max }, keyOf, extra = {}) => rateLimit({
  windowMs,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => keyOf(req),
  handler: (req, res) => res.status(429).json(RATE_LIMITED_BODY),
  ...extra,
});

/** POST /api/coupons/validate: 10 per 15 minutes per client (requirement 1). */
const createCouponValidateLimiter = () => formLimiter(COUPON_VALIDATE_LIMIT, (req) => `coupon-validate-${limiterKey(req)}`);

/** POST /api/events/workshop-register: 5 per hour per visitor, before the form is read (requirement 4). */
const createWorkshopVisitorLimiter = () => formLimiter(WORKSHOP_VISITOR_LIMIT, (req) => `workshop-visitor-${limiterKey(req)}`);

/**
 * POST /api/events/workshop-register: 3 per hour per recipient, across visitors (requirement 4).
 * `kind` names the counter ('email' or 'phone'); `recipientOf(req)` gives the recipient's key
 * (the route reads the form first, so a bad form spends no one's sends). Never logged.
 */
const createWorkshopRecipientLimiter = (kind, recipientOf) => formLimiter(
  WORKSHOP_RECIPIENT_LIMIT,
  (req) => `workshop-${kind}-${recipientOf(req)}`,
  { skip: (req) => !recipientOf(req) }
);

/** POST /api/assessment-reports/*: 20 per hour per visitor, before the body is read (story 5.1). */
const createAssessmentLimiter = () => formLimiter(ASSESSMENT_LIMIT, (req) => `assessment-${limiterKey(req)}`);

const RESET_LINK_LIMIT = Object.freeze({ windowMs: 60 * 60 * 1000, max: 10 }); // per link
const RESET_LINK_ADDRESS_LIMIT = Object.freeze({ windowMs: 60 * 60 * 1000, max: 100 }); // per IP, over all links

/**
 * POST /api/auth/reset-password with an email's link (story 5.10): the link's hash, or null for any
 * other request. It has no email, so everybody in one office would share the 3 tries; and each
 * refused new password is one. Only a token of the right form counts as a link; whether it exists is
 * not known here, so the tries per IP over all links are limited too.
 */
const resetLinkKey = (req) => {
  const token = `${req.baseUrl}${req.path}` === '/api/auth/reset-password' && req.body ? req.body.token : null;
  return typeof token === 'string' && /^[\w-]{43}$/.test(token) ? crypto.createHash('sha256').update(token).digest('hex') : null;
};
const RESET_LIMIT_BODY = Object.freeze({
  error: 'Password reset limit exceeded',
  message: 'Too many password reset attempts. Please try again in 1 hour.',
  retryAfter: '1 hour'
});
const resetLimit = { standardHeaders: true, legacyHeaders: false, message: RESET_LIMIT_BODY, skip: (req) => !resetLinkKey(req) };
const createResetLinkLimiter = () => rateLimit({ ...RESET_LINK_LIMIT, ...resetLimit, keyGenerator: (req) => `password-reset-link-${resetLinkKey(req)}` });
const createResetLinkAddressLimiter = () => rateLimit({ ...RESET_LINK_ADDRESS_LIMIT, ...resetLimit, keyGenerator: (req) => `password-reset-links-${clientIp(req)}` });

/**
 * Google sign-in with GOOGLE_SIGN_IN=direct (parallel AWS story 4.1): its two calls carry no email, so
 * each address has counts of its own, per 15 minutes. An `email` in the body changes nothing. An office
 * of 30 people signs in at once and makes some mistakes; a stranger's junk codes, each three rows in the
 * database, stop at 60. Refusals and successes count apart. server.js mounts them on the routes. With
 * the setting off they count nothing, and authLimiter below counts as it always has.
 */
const GOOGLE_LIMIT = Object.freeze({ starts: 120, refused: 60, signedIn: 120 });
const TOO_MANY_SIGN_INS = Object.freeze({
  error: 'Too many authentication attempts',
  message: 'Too many login attempts. Please try again in 15 minutes.',
  retryAfter: '15 minutes'
});
const googleDirect = () => env.GOOGLE_SIGN_IN === 'direct';
const createGoogleLimiters = () => {
  const limiter = (kind, more) => rateLimit({
    windowMs: 15 * 60 * 1000, max: GOOGLE_LIMIT[kind], message: TOO_MANY_SIGN_INS, standardHeaders: true, legacyHeaders: false,
    skip: () => !googleDirect(), keyGenerator: (req) => `google-${kind}-${clientIp(req)}`, ...more,
  });
  return {
    start: [limiter('starts')],
    exchange: [limiter('signedIn', { skipFailedRequests: true }), limiter('refused', { skipSuccessfulRequests: true })],
  };
};
/** Counted by the limiters above, not by authLimiter. Written any other way, a path counts in both. */
const countedAsGoogle = (req) => googleDirect() && ['/api/auth/google/start', '/api/auth/google-login'].includes(`${req.baseUrl}${req.path}`);

/**
 * POST /api/auth/forgot-password and /api/auth/reset-password (story 12.2, requirement 4; SB-18):
 * 3 per hour per address and IP, every request counted. forgot-password always answers 200 (it
 * never says whether an account exists), so a limit that skipped successes never limited it.
 * One instance per route: a code request does not spend the reset's tries. A request with an email's
 * link is counted by the two limiters above instead.
 */
const createPasswordResetLimiter = () => rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 3, // 3 per hour per address and IP
  message: RESET_LIMIT_BODY,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => Boolean(resetLinkKey(req)),
  keyGenerator: (req) => `password-reset-${clientIp(req)}-${addressKey(req.body?.email) || 'unknown'}`
});

// Advanced Rate Limiting Strategies
const createRateLimiters = () => {
  // 1. General API Rate Limiter (More lenient for legitimate devices and international users)
  const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: env.NODE_ENV === 'production' ? 150 : 500, // Increased from 100 to 150 for international users
    message: {
      error: 'Too many requests',
      message: 'Rate limit exceeded. Please try again later.',
      retryAfter: '15 minutes'
    },
    standardHeaders: true,
    legacyHeaders: false,
    // Skip successful requests
    skipSuccessfulRequests: true,
    // Skip failed requests (to avoid penalizing legitimate users)
    skipFailedRequests: false,
    // Custom key generator for better tracking
    // Use IP only for payment endpoints to avoid blocking legitimate duplicate requests
    keyGenerator: (req) => {
      const path = req.path || (req.url ? req.url.split('?')[0] : '');
      // For payment endpoints, use IP only (Razorpay may send multiple requests with same IP). A call of
      // the site's server counts for its visitor, one count for all of them.
      if (path.startsWith('/payment/') || isRelayed(req)) return limiterKey(req);
      // For other endpoints, use IP + User-Agent
      return `${clientIp(req)}-${req.headers['user-agent']?.slice(0, 50) || 'unknown'}`;
    },
    // Payment endpoints are subject to rate limiting here; signature verification happens in the webhook handler and a separate webhookLimiter is used for webhook routes.
    // Use strict path matching instead of includes() to prevent bypass
    skip: (req) => {
      if (isSiteItself(req)) return true; // for no visitor: see utils/clientIp.js
      const url = req.url || req.path || '';
      const path = req.path || url.split('?')[0];
      
      // Strict path matching for payment endpoints
      // Note: Signature verification happens in webhook handler, not here
      // These endpoints use a dedicated webhookLimiter with higher threshold (see route setup)
      // Do not bypass rate limiting based on unverified header presence
      const paymentPaths = ['/payment/success', '/payment/failure', '/payment/verify', '/payment/status'];
      if (paymentPaths.some(p => path === p || path.startsWith(p + '/'))) {
        // Apply rate limiting - webhook handler will verify signature
        return false;
      }
      
      // Allow health check and status endpoints
      if (path === '/health' || path === '/status' || path.startsWith('/health/') || path.startsWith('/status/')) {
        return true;
      }
      return false;
    },
    // Track blocked requests using the new handler approach
    handler: (req, res, next, options) => {
      // Counted each time; one row in the log and one alert when the limit is reached, not one more
      // for every request that is refused after it.
      const first = req.rateLimit.used === req.rateLimit.limit + 1;
      securityMonitor.trackBlockedRequest(req, 'RATE_LIMIT_EXCEEDED', { log: first });
      
      // Create security alert for rate limit exceeded
      if (first) securityNotifications.createAlert('rate_limit_exceeded', 'high', {
        ip: visitorOf(req),
        userAgent: req.headers['user-agent'] || '',
        url: req.url,
        method: req.method,
        limit: options.max,
        windowMs: options.windowMs,
        action: 'BLOCKED'
      });
      
      res.status(429).json({
        error: 'Too many requests',
        message: 'Rate limit exceeded. Please try again later.',
        retryAfter: '15 minutes'
      });
    }
  });

  // 2. Strict Auth Rate Limiter
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 5, // Only 5 login attempts per 15 minutes
    message: TOO_MANY_SIGN_INS,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    // Login attempts only: a GET (GET /api/auth/profile) reads a session and guesses no
    // password. koott-f's server reads the role there for every staff page, from one IP for
    // every visitor, so five expired cookies must not lock staff out (story 10.3).
    // "Forgot password" and the reset have their own, stricter counts, above: five wrong passwords
    // must not close the way back, nor five refused codes the sign-in (story 5.10).
    skip: (req) => req.method === 'GET' || ['/api/auth/forgot-password', '/api/auth/reset-password'].includes(`${req.baseUrl}${req.path}`) || countedAsGoogle(req),
    // A sign-in's passwords are counted in the database (utils/accountLockout.js), over every process,
    // and a new password ends that count. A second count here would refuse the new password for up to
    // 15 minutes. So of the sign-in only a request that never got that far (400) counts here.
    requestWasSuccessful: (req, res) => res.statusCode < 400
      || (req.originalUrl.split('?')[0] === '/api/auth/login' && res.statusCode !== 400),
    keyGenerator: (req) => {
      return `auth-${clientIp(req)}-${req.body?.email || 'unknown'}`;
    }
  });

  // 3. File Upload Rate Limiter: 10 failed uploads per hour per IP (successes do not count);
  // mounted on every upload route in server.js (story 12.2).
  const uploadLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: 10, // 10 failed uploads per hour
    message: {
      error: 'Upload limit exceeded',
      message: 'Too many file uploads. Please try again in 1 hour.',
      retryAfter: '1 hour'
    },
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => clientIp(req)
  });

  // 4. Password Reset Rate Limiter: every request counted (story 12.2); mounted on
  // /api/auth/forgot-password in server.js (reset-password gets its own instance).
  const passwordResetLimiter = createPasswordResetLimiter();

  // 5. Email Verification Rate Limiter: every /api/email-verification request from one IP
  // counts, successes included, across all addresses (story 10.5; SB-18). Before, only
  // failures counted and the key was IP + address, so changing the address each time was
  // never limited. Sends per address are limited too: emailAddressLimiter, below.
  const emailVerificationLimiter = rateLimit({
    windowMs: EMAIL_CODE_WINDOW_MS,
    max: 10, // 10 requests per IP per 15 minutes, across addresses
    message: EMAIL_CODE_LIMIT_BODY,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `email-verify-ip-${clientIp(req)}`
  });

  return {
    generalLimiter,
    authLimiter,
    uploadLimiter,
    passwordResetLimiter,
    emailVerificationLimiter
  };
};

// Slow Down Middleware (Progressive Delays)
const createSlowDown = () => {
  return slowDown({
    windowMs: 15 * 60 * 1000, // 15 minutes
    delayAfter: 25, // Allow 25 requests per 15 minutes, then start adding delays
    delayMs: (used, req) => {
      const delayAfter = req.slowDown.limit;
      return (used - delayAfter) * 500;
    },
    maxDelayMs: 20000, // Maximum delay of 20 seconds
    skipSuccessfulRequests: true,
    keyGenerator: (req) => {
      const ip = clientIp(req);
      const userAgent = req.headers['user-agent']?.slice(0, 50) || 'unknown';
      return `${ip}-${userAgent}`;
    }
  });
};

// Memory Usage Monitor: against the heap this process may really use, which Node sets from the
// machine's or the container's memory (about 250 MB in a 512 MB container, 4 GB on a laptop).
const HIGH_MEMORY = 0.75; // of the heap limit: warn
const FULL_MEMORY = 0.9; // refuse new work, before Node ends the process
const WARN_EVERY_MS = 60 * 1000; // each warning is also a row in security_logs
let warnedAt = -Infinity;
const memoryMonitor = (req, res, next) => {
  const memUsageMB = process.memoryUsage().heapUsed / 1024 / 1024;
  const limitMB = v8.getHeapStatistics().heap_size_limit / 1024 / 1024;

  if (memUsageMB > limitMB * HIGH_MEMORY && performance.now() - warnedAt > WARN_EVERY_MS) {
    warnedAt = performance.now();
    console.warn(`⚠️ High memory usage: ${memUsageMB.toFixed(2)}MB of ${limitMB.toFixed(0)}MB`);
    securityMonitor.trackMemoryAlert(memUsageMB);
    
    // Create memory alert
    securityNotifications.createAlert('high_memory_usage', 'medium', {
      memoryUsage: memUsageMB,
      threshold: Math.round(limitMB * HIGH_MEMORY),
      action: 'MONITORING'
    });
  }

  // Refuse new work if memory usage is too high. Not Razorpay's notices, which have a limit of their
  // own (middleware/bodyLimits.js): a refused one is a booking that waits for Razorpay's next try.
  // /health answers before this, so the platform does not stop a server that recovers.
  if (memUsageMB > limitMB * FULL_MEMORY && !(req.bodyRule && req.bodyRule.signedBy)) {
    return res.status(503).json({
      error: 'Service temporarily unavailable',
      message: 'Server is experiencing high load. Please try again later.',
      retryAfter: '5 minutes'
    });
  }

  next();
};

// Note: Bot detection and IP filtering are handled by Cloudflare at the edge.
// App-level bot detection and IP filtering have been removed to avoid:
// - False positives blocking legitimate users
// - Breaking privacy browsers and assistive devices
// - Duplicating Cloudflare's superior bot management
// - Causing issues for traveling admins
//
// Configure bot management and IP filtering in Cloudflare dashboard instead.

// Request Validation Middleware
const requestValidator = (req, res, next) => {
  // Validate request method
  const allowedMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];
  const asksOnly = req.method === 'HEAD' && req.path.startsWith('/api/images/'); // size and type of a public file (routes/imageProxy.js)
  if (!allowedMethods.includes(req.method) && !asksOnly) {
    return res.status(405).json({
      error: 'Method not allowed',
      message: `HTTP method ${req.method} is not allowed`
    });
  }

  next();
};

module.exports = {
  createRateLimiters,
  createEmailAddressLimiter,
  COUPON_VALIDATE_LIMIT,
  WORKSHOP_VISITOR_LIMIT,
  WORKSHOP_RECIPIENT_LIMIT,
  ASSESSMENT_LIMIT,
  RATE_LIMITED_BODY,
  createCouponValidateLimiter,
  createWorkshopVisitorLimiter,
  createWorkshopRecipientLimiter,
  createAssessmentLimiter,
  createPasswordResetLimiter,
  createResetLinkLimiter,
  GOOGLE_LIMIT,
  createGoogleLimiters,
  createResetLinkAddressLimiter,
  createSlowDown,
  memoryMonitor,
  requestValidator
};
