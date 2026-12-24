const env = require('../config/env');
const sites = require('../utils/sites');
/**
 * CSRF Protection Middleware
 * 
 * Validates Origin/Referer headers for state-changing operations
 * Only applies to POST/PUT/DELETE/PATCH methods
 */

const validateCSRF = (req, res, next) => {
  // Only validate state-changing methods
  if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
    return next();
  }

  // Safe boundary-aware public path check (avoids partial matches like /auth/login-admin)
  const isPublicPath = (path) => {
    const p = req.path || '';
    return p === path || p.startsWith(path + '/');
  };
  const publicPaths = ['/payment/webhook'];
  if (publicPaths.some(path => isPublicPath(path))) {
    return next();
  }

  // Get allowed origins from environment
  const allowedOrigins = sites.allowedOrigins(req);

  if (allowedOrigins.length === 0) {
    if (env.NODE_ENV === 'production') {
      console.warn('⚠️ CSRF: ALLOWED_ORIGINS not configured - failing closed');
      return res.status(403).json({
        error: 'Forbidden',
        message: 'CSRF protection requires ALLOWED_ORIGINS in production'
      });
    }
    return next();
  }

  const origin = req.headers.origin;
  const referer = req.headers.referer;

  // Check Origin header first (more reliable)
  if (origin) {
    try {
      const originHost = new URL(origin).origin;
      if (allowedOrigins.some(allowed => {
        try {
          return new URL(allowed).origin === originHost;
        } catch {
          return allowed === originHost;
        }
      })) {
        return next();
      }
    } catch (e) {
      // Invalid origin URL format - reject
      console.warn('🚨 CSRF: Invalid origin URL format:', origin);
    }
  }

  // Fallback to Referer header
  if (referer) {
    try {
      const refererHost = new URL(referer).origin;
      if (allowedOrigins.some(allowed => {
        try {
          return new URL(allowed).origin === refererHost;
        } catch {
          return allowed === refererHost;
        }
      })) {
        return next();
      }
    } catch (e) {
      // Invalid referer URL
    }
  }

  // CSRF check failed
  console.warn('🚨 CSRF validation failed:', {
    method: req.method,
    path: req.path,
    origin,
    referer,
    ip: req.ip
  });

  return res.status(403).json({
    error: 'Forbidden',
    message: 'CSRF validation failed'
  });
};

/** Is this Origin / Referer value one of ALLOWED_ORIGINS (compared as URL origins)? */
const isListedOrigin = (value, allowedOrigins) => {
  if (!value) return false;
  let host;
  try {
    host = new URL(value).origin;
  } catch (_) {
    return false;
  }
  if (host === 'null') return false;
  return allowedOrigins.some((allowed) => {
    try {
      return new URL(allowed).origin === host;
    } catch (_) {
      return allowed === host;
    }
  });
};

/**
 * Every write that carries the session cookie must come from a listed origin (story 10.2,
 * requirement 5; AD-12). A POST, PUT, PATCH or DELETE with the koott_session cookie and an
 * Origin not in ALLOWED_ORIGINS gets 403; with no Origin, its Referer must be listed; with
 * neither, 403. With SITE_ADDRESSES the one listed origin is the request's own site (utils/sites). Without the cookie nothing changes here: a Bearer caller (tests, scripts)
 * carries its own credential, which a browser never attaches for another site. Mounted
 * app-wide in server.js, before the routes.
 */
const requireListedOriginForSessionCookie = (req, res, next) => {
  if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) return next();
  if (!require('../utils/sessionCookie').hasSessionCookie(req)) return next();
  const p = req.path || '';
  if (p === '/api/payment/webhook' || p.startsWith('/api/payment/webhook/')) return next();

  const allowedOrigins = sites.allowedOrigins(req);
  const origin = req.headers.origin;
  const listed = origin ? isListedOrigin(origin, allowedOrigins) : isListedOrigin(req.headers.referer, allowedOrigins);
  if (listed) return next();

  require('../utils/logger').warn(
    { event: 'csrf.session-cookie-refused', method: req.method, path: p, hasOrigin: !!origin },
    'A write carrying the session cookie came from an origin that is not listed',
  );
  return res.status(403).json({ error: 'Forbidden', message: 'CSRF validation failed' });
};

module.exports = validateCSRF;
module.exports.validateCSRF = validateCSRF;
module.exports.requireListedOriginForSessionCookie = requireListedOriginForSessionCookie;
module.exports.isListedOrigin = isListedOrigin;

