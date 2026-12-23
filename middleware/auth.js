const env = require('../config/env');
const jwt = require('jsonwebtoken');
const supabaseAdmin = require('../config/supabase').supabaseAdmin;
const tokenRevocationService = require('../utils/tokenRevocation');
const { globalCache } = require('../utils/cache');
const { noteActivity } = require('../utils/lastActive');
const { setUser } = require('../utils/observability');
const logger = require('../utils/logger');
const { saysInOrder } = require('../utils/linearText');
const { withLoginEmail } = require('../utils/helpers');
const { readCookie, bearerToken, issuedAtMs } = require('../utils/sessionCookie');

// The signed-in user behind a backend JWT, remembered briefly. Resolving it was a chain
// of sequential queries on every request (~2 s from far-off regions). revokeUserTokens
// clears the entry; other changes (e.g. is_active) are picked up within this window.
const AUTH_USER_TTL_MS = 60 * 1000;

/**
 * The columns each per-request sign-in lookup reads (story 13.4c; production fix 5637cd9,
 * egress half). They ran select('*') on every signed-in request, which read a therapist's
 * Google tokens (google_calendar_credentials) and password hashes each time.
 *
 *   psychologists  req.user is built from id, email, created_at, updated_at; is_active is
 *                  checked. Nothing else is read.
 *   users, clients req.user carries the whole row (staff: the users row; a client: users +
 *                  clients), and handlers read many fields off it, so every column is listed
 *                  but the password hash: req.user never holds it (story 10.3, requirement 5;
 *                  PUT /api/auth/change-password reads it itself). A column added to either
 *                  table is added here when a handler needs it on req.user.
 *
 * A listed column that some database lacks makes PostgREST refuse the whole query (42703),
 * which would sign everyone out. So that table falls back to select('*') for the rest of the
 * process, with one warning, as production does.
 */
const AUTH_COLUMNS = Object.freeze({
  psychologists: 'id, email, is_active, created_at, updated_at',
  users: 'id, email, name, role, phone_number, profile_picture_url, google_id, is_active, created_at, updated_at, last_active_at',
  clients: 'id, user_id, first_name, last_name, email, phone_number, child_name, child_age, client_message, google_id, terms_accepted, therapy_agreement_accepted, created_at, updated_at, time_zone, phone_verified_at, age, emergency_contact, gender, year_of_birth, preferred_language, reminder_whatsapp, reminder_email',
});
const fellBack = new Set();

/**
 * A row for req.user without its password hash: the select('*') fallback and the login's
 * cache seed (rememberSignedIn) hand over whole rows, so the hash is dropped here too.
 */
const withoutPasswordHash = (row) => {
  if (!row || typeof row !== 'object') return row;
  const { password_hash: _hash, ...rest } = row;
  return rest;
};

const isUnknownColumn = (error) =>
  !!error && (error.code === '42703' || saysInOrder(error.message, 'column ', ' does not exist'));

/** One sign-in lookup: build(columns) runs the query; retried once with '*' on a missing column. */
async function authLookup(table, build) {
  if (fellBack.has(table)) return build('*');
  const result = await build(AUTH_COLUMNS[table]);
  if (!isUnknownColumn(result && result.error)) return result;
  fellBack.add(table);
  logger.warn(
    { event: 'auth.lookup-fallback', table, code: result.error.code },
    `Sign-in lookup on ${table}: a listed column is missing here (${result.error.message}); reading select('*') for this process`,
  );
  return build('*');
}

const UNAUTHORIZED = (res, error, message) => res.status(401).json({ error, message });

/**
 * DEBUG_AUTH (development only) logs the steps of a sign-in. Never any part of a token, its
 * claims, a name or an email (story 10.2, SF-16; AD-21): only the route, whether a session
 * came, how it came, and ids.
 */
const debugAuth = (fields, msg) => {
  if (env.NODE_ENV === 'development' && env.DEBUG_AUTH) logger.info({ event: 'auth.debug', ...fields }, msg);
};

// Verify the request's koott-b session (a backend JWT; nothing else signs in). It comes in
// the koott_session cookie, or as `Authorization: Bearer` (tests and scripts), the cookie
// first (story 10.2, AD-12; utils/sessionCookie).
const verifyToken = async (req, res, next) => {
  try {
    const fromCookie = readCookie(req);
    const token = fromCookie || bearerToken(req);
    const via = fromCookie ? 'cookie' : (token ? 'header' : 'none');
    debugAuth({ method: req.method, path: req.path, via }, 'Auth middleware');

    if (!token) {
      return UNAUTHORIZED(res, 'Access denied', 'No token provided');
    }

    // A logged-out token is refused at once: the revoked list is checked before the
    // signed-in user cache below (utils/tokenRevocation).
    try {
      if (await tokenRevocationService.isTokenRevoked(token)) {
        return UNAUTHORIZED(res, 'Access denied', 'Token has been revoked');
      }
    } catch (revocationError) {
      // Fail closed, as the user check below does.
      logger.error({ event: 'auth.revocation-check-failed', err: revocationError }, 'Token revocation could not be checked');
      return res.status(500).json({ error: 'Internal error', message: 'Unable to verify token status' });
    }

    let decoded;
    try {
      // Only HS256: no algorithm confusion (e.g. 'none').
      decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    } catch (backendJwtError) {
      // Expired, altered or not koott-b's. Only koott-b's own session signs a request in
      // (story 10.1; AD-11): Google sign-in is exchanged at POST /api/auth/google-login.
      debugAuth({ reason: backendJwtError && backendJwtError.name }, 'Session did not verify');
      return UNAUTHORIZED(res, 'Invalid token', 'Token verification failed');
    }
    const userId = decoded.userId || decoded.id;

    if (!userId) {
      logger.warn({ event: 'auth.token-without-user' }, 'Session token has no user id');
      return UNAUTHORIZED(res, 'Invalid token structure', 'Token missing user ID');
    }

    // Sessions issued before the user's cutoff (password change or reset, logout
    // everywhere, deactivation) are revoked; a later one signs in.
    try {
      if (await tokenRevocationService.isUserRevoked(userId, issuedAtMs(decoded))) {
        return UNAUTHORIZED(res, 'Access denied', 'Account access has been revoked');
      }
    } catch (userRevocationError) {
      logger.error({ event: 'auth.user-revocation-check-failed', userId, err: userRevocationError }, 'User revocation could not be checked');
      return res.status(500).json({ error: 'Internal error', message: 'Unable to verify account status' });
    }
    debugAuth({ userId, role: decoded.role }, 'Session verified');

    const cacheKey = `auth_user:${userId}`;
    const cachedUser = globalCache.get(cacheKey);
    if (cachedUser) {
      req.user = withoutPasswordHash(cachedUser);
      return next();
    }

    // Use supabaseAdmin to bypass RLS for authentication lookups. Psychologist, user and
    // client rows are fetched together rather than one after another.
    const [psychologistLookup, userLookup, clientLookup] = await Promise.all([
      authLookup('psychologists', (cols) => supabaseAdmin.from('psychologists').select(cols).eq('id', userId).maybeSingle()),
      authLookup('users', (cols) => supabaseAdmin.from('users').select(cols).eq('id', userId).maybeSingle()),
      authLookup('clients', (cols) => supabaseAdmin.from('clients').select(cols).eq('user_id', userId).maybeSingle())
    ]);
    // Check if it's a psychologist first (since login checks psychologists table first)
    const { data: psychologist, error: psychologistError } = psychologistLookup;

    if (psychologist && !psychologistError) {
      // Offboarded therapists (HR → Offboard) lose access at once, like staff users.
      if (psychologist.is_active === false) {
        return res.status(401).json({ error: 'Access denied', message: 'Account has been deactivated' });
      }
      // Psychologist exists in psychologists table (standalone)
      req.user = {
        id: psychologist.id,
        email: psychologist.email,
        role: 'psychologist',
        created_at: psychologist.created_at,
        updated_at: psychologist.updated_at
      };
      globalCache.set(cacheKey, req.user, AUTH_USER_TTL_MS);
      return next();
    }

    // If not a psychologist, check users table for clients/admins
    const { data: user, error: userError } = userLookup;

    // Supabase unreachable / timed out is not "user not found": answering 401 would sign
    // the person out on a network blip. Tell the browser to retry instead.
    const lookupDown = [psychologistLookup, userLookup].some((r) => r.error && !/no rows|PGRST116/i.test(`${r.error.code || ''} ${r.error.message || ''}`));
    if (!psychologist && !user && lookupDown) {
      return res.status(503).json({ error: 'Service unavailable', message: 'Could not check your sign-in just now. Please try again.' });
    }

    debugAuth({ userId, found: !!user }, 'User lookup');

    // A client from before, with a client row and no login row: signs in with that row's own id
    // (controllers/authController login). A row that has a login is reached through the login.
    if (!user && decoded.role === 'client') {
      const { data: clientOnly } = await authLookup('clients', (cols) =>
        supabaseAdmin.from('clients').select(cols).eq('id', userId).is('user_id', null).maybeSingle());
      if (clientOnly) {
        req.user = withoutPasswordHash({ ...clientOnly, role: 'client', client_id: clientOnly.id });
        globalCache.set(cacheKey, req.user, AUTH_USER_TTL_MS);
        return next();
      }
    }

    if (userError || !user) {
      logger.warn({ event: 'auth.user-not-found', userId, code: userError && userError.code }, 'Session user not found');
      return res.status(401).json({ 
        error: 'Access denied', 
        message: 'Invalid token - user not found' 
      });
    }
    
    debugAuth({ userId: user.id, role: user.role }, 'User found');

    if (user.is_active === false) {
      return res.status(401).json({
        error: 'Access denied',
        message: 'Account has been deactivated'
      });
    }

    // If user is a client, fetch the client profile data
    if (user.role === 'client') {
      const { data: client, error: clientError } = clientLookup;

      if (client && !clientError) {
        // Combine user and client data
        // Preserve both user.id (for token validation) and client.id (for client operations)
        req.user = withoutPasswordHash({
          ...user,
          ...withLoginEmail(client, user.email),
          // Keep the users.id as the primary id for token validation
          id: user.id,
          // Store client.id separately so we can use it for client operations
          client_id: client.id
        });
      } else {
        // Client record not found - might be old system client, try lookup by id (backward compatibility)
        const { data: oldClient, error: oldClientError } = await authLookup('clients', (cols) =>
          supabaseAdmin.from('clients').select(cols).eq('id', userId).single());

        if (oldClient && !oldClientError) {
          // Old system client - use client data
          req.user = withoutPasswordHash({
            ...oldClient,
            id: oldClient.id,
            role: 'client'
          });
        } else {
          // Client record not found - just use user data
          req.user = withoutPasswordHash(user);
        }
      }
    } else {
      // User exists in users table (admin, superadmin, etc.)
      req.user = withoutPasswordHash(user);
    }

    globalCache.set(cacheKey, req.user, AUTH_USER_TTL_MS);
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ 
        error: 'Token expired', 
        message: 'Please login again' 
      });
    }
    
    return res.status(403).json({ 
      error: 'Invalid token', 
      message: 'Access denied' 
    });
  }
};

// Verify the token, then note the staff member's activity for "last active" (throttled,
// fire-and-forget: utils/lastActive never blocks or fails the request). The error tracker
// learns who the caller is: an id and a role only (utils/observability, story 13.3).
const authenticateToken = (req, res, next) => verifyToken(req, res, (...args) => {
  if (!args.length) {
    setUser(req.user?.id, req.user?.role);
    noteActivity(req.user);
  }
  return next(...args);
});

// Check if user has specific role
const requireRole = (roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ 
        error: 'Unauthorized', 
        message: 'Authentication required' 
      });
    }

    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ 
        error: 'Forbidden', 
        message: 'Insufficient permissions' 
      });
    }

    next();
  };
};

// Specific role middlewares
const requireClient = requireRole(['client']);
const requirePsychologist = requireRole(['psychologist', 'superadmin']); // Superadmin can access psychologist routes
const requireAdmin = requireRole(['admin', 'superadmin']);
const requireSuperAdmin = requireRole(['superadmin']);
const FINANCE_ROLES = ['finance', 'admin', 'superadmin'];
const requireFinance = requireRole(FINANCE_ROLES); // Finance can access finance routes, admins can too
const requireEventOrganizer = requireRole(['marketing', 'admin', 'superadmin']); // event routes (Marketing runs events)
const requireMarketing = requireRole(['marketing', 'admin', 'superadmin']); // Marketing dashboard: aggregates only

/**
 * Called by login with a token it has just issued: fill the caches authenticateToken would
 * fill on the first request (token not revoked, account not revoked, the signed-in user), so
 * a dashboard's first requests skip ~3 database round trips each. A brand-new token cannot be
 * revoked, and login has just checked the account is active. revokeUserTokens / offboarding
 * clear these entries. Only staff and therapists: a client's req.user is assembled from
 * several tables, so it is left to the middleware.
 */
const rememberSignedIn = (token, reqUser) => {
  try {
    if (!token || !reqUser?.id || reqUser.role === 'client') return;
    const tokenHash = tokenRevocationService.hashToken(token);
    globalCache.set(`token_ok:${tokenHash}`, true, AUTH_USER_TTL_MS);
    globalCache.set(`user_ok:${reqUser.id}`, true, tokenRevocationService.CUTOFF_CHECK_TTL_MS);
    globalCache.set(`auth_user:${reqUser.id}`, withoutPasswordHash(reqUser), AUTH_USER_TTL_MS);
  } catch (_) { /* a cache miss just means the normal first-request lookup */ }
};

module.exports = {
  rememberSignedIn,
  authenticateToken,
  requireRole,
  requireClient,
  requirePsychologist,
  requireAdmin,
  requireSuperAdmin,
  requireFinance,
  FINANCE_ROLES,
  requireMarketing,
  requireEventOrganizer
};
