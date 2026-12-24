/**
 * How a koott-b session travels (story 10.2, AD-12): one httpOnly cookie that every login
 * sets, read first; `Authorization: Bearer` still accepted after it, for tests and scripts.
 * The cookie is read here without a package (no cookie-parser).
 *
 *   cookieName()                     SESSION_COOKIE_NAME, else 'koott_session'
 *   sessionLifeMs(role)              30 days for a client, 12 hours for every other role
 *   sessionToken(req)                the cookie's token, else the Bearer token, else null
 *   wantsRemember(req)               body.rememberMe !== false ("Remember me", on when absent)
 *   issueSession(req, res, { userId, role, issuedAtMs? })
 *                                    signs a session (utils/helpers.generateToken), sets the
 *                                    cookie and returns the token (never put it in a body)
 *   setSessionCookie(res, token, { role, remember })
 *   clearSessionCookie(res)
 *   verifySession(req, token)        the claims of a session of koott-b's, made for the address of
 *                                    this request; throws on any other. The one check of a session
 *   signedInClaims(req)              { userId, role, ... } of a valid, unrevoked session, else
 *                                    null: for routes where signing in is optional
 *
 * The cookie: HttpOnly; SameSite=Lax; Path=/; Secure when NODE_ENV=production; Domain from
 * SESSION_COOKIE_DOMAIN (host-only when unset), or with SITE_ADDRESSES from the entry of the request
 * (utils/sites, parallel AWS story 8.1); the session then also names its site, and is refused on
 * the other. "Remember me" on: Max-Age = the session's life; off: no Max-Age, so it ends with the browser (the token's own life is the same).
 */
const env = require('../config/env');
const { siteOf, siteAddress } = require('./sites');

const cookieName = () => (env.SESSION_COOKIE_NAME || '').trim() || 'koott_session';
const CLIENT_SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const STAFF_SESSION_MS = 12 * 60 * 60 * 1000;

/** Every role but `client` is staff for the session's life, therapists included (SB-17). */
const sessionLifeMs = (role) => (role === 'client' ? CLIENT_SESSION_MS : STAFF_SESSION_MS);

/** Spaces and tabs only, as browsers do. trim() also drops a byte like A0, and `\xa0__Host-x` is another cookie, one that a sister site may set. */
const isBlank = (c) => c === ' ' || c === '\t';
const trimmed = (text) => { // not a pattern: /[ \t]+$/ takes 100 ms for a header full of spaces
  let from = 0;
  let to = text.length;
  while (from < to && isBlank(text[from])) from += 1;
  while (to > from && isBlank(text[to - 1])) to -= 1;
  return text.slice(from, to);
};

/** One cookie's value from the Cookie header, or null. The first one of that name wins. */
function readCookie(req, name = cookieName()) {
  const header = req && req.headers && req.headers.cookie;
  if (typeof header !== 'string' || !header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || trimmed(part.slice(0, eq)) !== name) continue;
    let value = trimmed(part.slice(eq + 1));
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try { value = decodeURIComponent(value); } catch (_) { /* not percent-encoded: keep it */ }
    return value || null;
  }
  return null;
}

/** The token of an `Authorization: Bearer <token>` header, or null. */
function bearerToken(req) {
  const header = req && req.headers && req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

/** The request's session token: the cookie first, then the header. */
const sessionToken = (req) => readCookie(req) || bearerToken(req);

const hasSessionCookie = (req) => !!readCookie(req);

/** `res`: the answer the cookie goes on; its request says which address it is for. */
function cookieOptions(res) {
  const options = { httpOnly: true, sameSite: 'lax', path: '/', secure: env.NODE_ENV === 'production' };
  const site = siteOf(res.req);
  const domain = site ? site.cookie : env.SESSION_COOKIE_DOMAIN;
  if (domain) options.domain = domain;
  return options;
}

const wantsRemember = (req) => {
  const v = req && req.body ? req.body.rememberMe : undefined;
  return !(v === false || v === 'false' || v === 0 || v === '0' || v === 'off');
};

function setSessionCookie(res, token, { role, remember = true } = {}) {
  const options = cookieOptions(res);
  if (remember) options.maxAge = sessionLifeMs(role);
  res.cookie(cookieName(), token, options);
}

function clearSessionCookie(res) {
  res.clearCookie(cookieName(), cookieOptions(res));
}

function issueSession(req, res, { userId, role, issuedAtMs } = {}) {
  const { generateToken } = require('./helpers');
  const token = generateToken(userId, role, { ...(issuedAtMs && { issuedAtMs }), site: siteAddress(req) });
  setSessionCookie(res, token, { role, remember: wantsRemember(req) });
  return token;
}

/** A token's issue time in ms (`iat_ms`, else `iat`), or null. */
function issuedAtMs(claims) {
  if (!claims) return null;
  if (Number.isFinite(claims.iat_ms)) return claims.iat_ms;
  return Number.isFinite(claims.iat) ? claims.iat * 1000 : null;
}

function verifySession(req, token) {
  // Only HS256: no algorithm confusion (e.g. 'none').
  const claims = require('jsonwebtoken').verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
  const site = siteAddress(req);
  if (site && claims.site !== site) throw new Error('A session of another address');
  return claims;
}

/** Claims of the request's session when it verifies and is not revoked; else null. */
async function signedInClaims(req) {
  const token = sessionToken(req);
  if (!token) return null;
  try {
    const claims = verifySession(req, token);
    const userId = claims && (claims.userId || claims.id);
    if (!userId) return null;
    const revocation = require('./tokenRevocation');
    if (await revocation.isTokenRevoked(token)) return null;
    if (await revocation.isUserRevoked(userId, issuedAtMs(claims))) return null;
    return { ...claims, userId };
  } catch (_) {
    return null;
  }
}

module.exports = {
  cookieName,
  CLIENT_SESSION_MS,
  STAFF_SESSION_MS,
  sessionLifeMs,
  readCookie,
  bearerToken,
  sessionToken,
  hasSessionCookie,
  cookieOptions,
  wantsRemember,
  setSessionCookie,
  clearSessionCookie,
  issueSession,
  issuedAtMs,
  verifySession,
  signedInClaims,
};
