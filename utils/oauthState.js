/**
 * The `state` value of koott-b's Google connect flows (story 10.1; SF-06, SB-08): signed by
 * koott-b, bound to the signed-in user who started the flow, for one purpose, expiring in
 * 10 minutes. No table: any API process can check it.
 *
 *   const oauthState = require('../utils/oauthState');
 *   const state = oauthState.sign({ userId, purpose: oauthState.PURPOSES.THERAPIST_CALENDAR });
 *   const s = oauthState.verify(state, { purpose, userId });   // { userId, purpose, account, expiresAt } or null
 *
 *   PURPOSES.THERAPIST_CALENDAR  a therapist's "Connect Google Calendar"
 *                                (routes/googleCalendar.js: auth-url → connect)
 *   PURPOSES.COMPANY_GOOGLE      an admin connecting the company Meet or calendar account
 *                                (routes/oauth.js: /oauth2/url → /oauth2/callback); `account`
 *                                is 'meet' or 'calendar'
 *
 * codeVerifier(state) and codeChallenge(state) tie Google's code to the state it was asked with
 * (PKCE, S256; parallel AWS story 8.1). The verifier is worked out from the state with a key only
 * koott-b has, so nothing is stored, and whoever sees the state cannot make it. A code that leaked
 * from another connection is refused by Google, also with a good state of the caller's own.
 * `site` in sign and verify: the address where it began, the only one where it can end (utils/sites).
 *
 * Format: base64url(JSON { u, p, a?, s?, e, n }) "." base64url(HMAC-SHA256). The key is derived
 * from JWT_SECRET (config/env.js) with a fixed label, so it is never the login tokens' key and
 * a state is not a JWT: it can never be used as a session, nor a session as a state.
 * verify() answers null for anything missing, malformed, altered, expired, for another
 * purpose or (when userId is given) another user; it never throws.
 */
const crypto = require('crypto');
const env = require('../config/env');

const TTL_MS = 10 * 60 * 1000;
const KEY_LABEL = 'koott-oauth-state:v1';
const VERIFIER_LABEL = 'koott-oauth-verifier:v1';
const PURPOSES = Object.freeze({
  THERAPIST_CALENDAR: 'therapist-calendar',
  COMPANY_GOOGLE: 'company-google',
});

const b64 = (buf) => Buffer.from(buf).toString('base64url');

function key(label = KEY_LABEL) {
  const secret = env.JWT_SECRET;
  if (!secret) throw new Error('oauthState: JWT_SECRET is not set');
  return crypto.createHmac('sha256', secret).update(label).digest();
}

const mac = (body) => b64(crypto.createHmac('sha256', key()).update(body).digest());

const codeVerifier = (state) => b64(crypto.createHmac('sha256', key(VERIFIER_LABEL)).update(String(state)).digest());
const codeChallenge = (state) => b64(crypto.createHash('sha256').update(codeVerifier(state)).digest());

/** A signed state for userId and purpose (account: the company flow's 'meet' | 'calendar'). */
function sign({ userId, purpose, account, site, now = Date.now(), ttlMs = TTL_MS }) {
  if (!userId || !Object.values(PURPOSES).includes(purpose)) throw new Error('oauthState.sign: userId and a known purpose are required');
  const payload = { u: String(userId), p: purpose, e: now + ttlMs, n: b64(crypto.randomBytes(12)) };
  if (account) payload.a = String(account);
  if (site) payload.s = site;
  const body = b64(JSON.stringify(payload));
  return `${body}.${mac(body)}`;
}

/** The state's contents when it is good for this purpose (and user), else null. */
function verify(state, { purpose, userId, site, now = Date.now() } = {}) {
  try {
    if (typeof state !== 'string' || state.length > 1024) return null;
    const [body, sig, extra] = state.split('.');
    if (!body || !sig || extra !== undefined) return null;
    const want = Buffer.from(mac(body));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!p || typeof p !== 'object' || p.p !== purpose || !p.u) return null;
    if (typeof p.e !== 'number' || p.e <= now) return null;
    if (userId !== undefined && String(userId) !== p.u) return null;
    if (site && p.s !== site) return null;
    return { userId: p.u, purpose: p.p, account: p.a || null, expiresAt: p.e };
  } catch {
    return null;
  }
}

module.exports = { sign, verify, codeVerifier, codeChallenge, PURPOSES, TTL_MS };
