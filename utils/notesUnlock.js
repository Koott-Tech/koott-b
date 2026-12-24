/**
 * The private-notes unlock (story 11.1, requirement 6; SB-16; AD-12, AD-20): after the
 * therapist's notes password is checked on the server (POST /api/psychologists/private-notes/
 * verify), koott-b sets one httpOnly cookie that opens GET /api/psychologists/sessions/:id/
 * private-notes for 15 minutes. Nothing goes in the body and koott-f keeps nothing (10.2's
 * rule: no token in the browser).
 *
 *   cookieName()     'koott_notes_unlock'; with SESSION_COOKIE_NAME set, that name and _notes
 *   UNLOCK_MS        15 minutes (a constant, no setting)
 *   issueNotesUnlock(req, res, therapistId)   sets the cookie; returns its expiry (ms)
 *   hasValidNotesUnlock(req, therapistId)     true only for this therapist and this login
 *   clearNotesUnlock(res)                     logout clears it
 *
 * The cookie: HttpOnly; SameSite=Lax; Path=/api/psychologists; Max-Age 900; Secure when
 * NODE_ENV=production; Domain as koott_session's (utils/sessionCookie). Its value is a JWT signed with a key derived from JWT_SECRET for
 * this purpose only (so it can never pass as a session), holding the therapist id, a hash of
 * the login's session token, and the expiry. A new login (after a logout, or as someone
 * else) has another token, so an old unlock no longer matches: the password is asked again.
 * No table and no migration.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { readCookie, sessionToken, cookieOptions } = require('./sessionCookie');

const cookieName = () => { const own = (env.SESSION_COOKIE_NAME || '').trim(); return own ? `${own}_notes` : 'koott_notes_unlock'; };
const UNLOCK_MS = 15 * 60 * 1000;
const COOKIE_PATH = '/api/psychologists';
const PURPOSE = 'notes_unlock';

const signingKey = () => crypto.createHmac('sha256', String(env.JWT_SECRET)).update('koott-notes-unlock-v1').digest();

/** A login's id: a hash of its session token (the token itself never goes in the cookie). */
const loginIdOf = (token) => (token ? crypto.createHash('sha256').update(String(token)).digest('base64url').slice(0, 32) : null);

const unlockCookieOptions = (res) => ({ ...cookieOptions(res), path: COOKIE_PATH });

function issueNotesUnlock(req, res, therapistId) {
  const sid = loginIdOf(sessionToken(req));
  const value = jwt.sign({ purpose: PURPOSE, sub: String(therapistId), sid }, signingKey(), {
    algorithm: 'HS256',
    expiresIn: Math.floor(UNLOCK_MS / 1000),
  });
  res.cookie(cookieName(), value, { ...unlockCookieOptions(res), maxAge: UNLOCK_MS });
  return Date.now() + UNLOCK_MS;
}

function hasValidNotesUnlock(req, therapistId) {
  const value = readCookie(req, cookieName());
  if (!value || !therapistId) return false;
  try {
    const claims = jwt.verify(value, signingKey(), { algorithms: ['HS256'] });
    const sid = loginIdOf(sessionToken(req));
    return claims.purpose === PURPOSE && claims.sub === String(therapistId) && !!sid && claims.sid === sid;
  } catch (_) {
    return false; // expired, altered, or not ours
  }
}

function clearNotesUnlock(res) {
  res.clearCookie(cookieName(), unlockCookieOptions(res));
}

module.exports = { cookieName, UNLOCK_MS, COOKIE_PATH, issueNotesUnlock, hasValidNotesUnlock, clearNotesUnlock };
