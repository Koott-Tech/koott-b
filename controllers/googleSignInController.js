/**
 * "Continue with Google" without Supabase in between (parallel AWS story 4.1; AD-11, AD-12). Only
 * with the setting GOOGLE_SIGN_IN=direct.
 *
 *   POST /api/auth/google/start  { redirectUri, mode: 'popup' | 'page', attempt, link }
 *     200 { url }  Google's address, for this browser, once, within ten minutes
 *   POST /api/auth/google-login  { code, state }
 *     200 { user } and the session cookie, as every other sign-in
 *
 *   400  something is missing or not allowed (a return address must be, letter for letter, one of
 *        GOOGLE_SIGN_IN_RETURN_URLS; with SITE_ADDRESSES one of this address's own)
 *   401  refused: one message for every reason. The reason stands in the audit entry only
 *   503  not set up, or GOOGLE_SIGN_IN is not direct
 *
 * The page a person came from is none of koott-b's business here: the state travels through Google, and
 * at Koott that page can say something about somebody's health. A returnUrl that is sent is not read.
 * The messages below are shown to the person as they are.
 *
 * link: true links Google to the account of the signed-in client who starts. The attempt belongs to
 * that very session: without it, or in another one, the exchange refuses.
 */
const { ownReturnPages } = require('../utils/sites');
const attempts = require('../utils/googleSignInAttempt');
const { verifyGoogleCode, directClient, IdentityError } = require('../utils/googleIdentity');
const { signedInClaims, sessionToken, issuedAtMs } = require('../utils/sessionCookie');
const { firstUse } = require('../utils/accountLockout');
const { fail } = require('../utils/envelope');
const { successResponse } = require('../utils/helpers');
const { refuseGoogle, googleFailed, signInGoogleIdentity } = require('./authController').forDirectGoogle;

const NOT_AVAILABLE = 'Google sign-in is not available';
const MODES = ['popup', 'page'];
const ATTEMPT = /^[A-Za-z0-9_-]{16,64}$/; // as koott-f makes them (lib/googleSignInChannel)
/** A used state or code is remembered this long: well past the ten minutes that it could work. */
const REMEMBERED_MS = 60 * 60 * 1000;

const unset = (v) => v === undefined || v === null;
const text = (v) => typeof v === 'string' && v !== '';

const start = async (req, res) => {
  try {
    const client = directClient();
    if (!client) return fail(res, 503, NOT_AVAILABLE);
    const { redirectUri, mode, attempt, link } = req.body || {};
    const allowed = text(redirectUri) && ownReturnPages(req).includes(redirectUri)
      && MODES.includes(mode)
      && (unset(attempt) ? mode === 'page' : text(attempt) && ATTEMPT.test(attempt))
      && (unset(link) || typeof link === 'boolean');
    if (!allowed) return fail(res, 400, 'Google sign-in could not be started. Please try again.');

    if (link) {
      const claims = await signedInClaims(req);
      if (!claims || claims.role !== 'client') return refuseGoogle(req, res, 'link-without-a-client-session', [], '/api/auth/google/start');
    }
    const { url } = attempts.start({
      req, res, clientId: client.id, redirectUri, mode, attempt, session: link ? sessionToken(req) : null,
    });
    return res.json(successResponse({ url }));
  } catch (error) {
    return googleFailed(req, res, error);
  }
};

const exchange = async (req, res) => {
  const refuse = (reason, accounts) => refuseGoogle(req, res, reason, accounts);
  try {
    const startedAtMs = Date.now();
    if (!directClient()) return fail(res, 503, NOT_AVAILABLE);
    const { code, state, idToken, accessToken } = req.body || {};
    // A token on its own proves nothing about this browser, whoever issued it.
    if (!unset(idToken) || !unset(accessToken)) return refuse('token-instead-of-code');
    if (!text(code) || !text(state)) return fail(res, 400, 'Google sign-in could not be completed. Please try again.');

    const attempt = attempts.check({ req, state, redirectUris: ownReturnPages(req) });
    if (attempt.refused) return refuse(attempt.refused);
    // Used up before Google is asked, for every koott-b process: whatever comes of it, it was the one time.
    if (!(await firstUse('google-attempt', attempt.id, REMEMBERED_MS))) return refuse('state-used-before');
    if (!(await firstUse('google-code', code, REMEMBERED_MS))) return refuse('code-used-before');

    const identity = await verifyGoogleCode({ code, codeVerifier: attempt.codeVerifier, redirectUri: attempt.redirectUri, nonce: attempt.nonce });

    let link = null;
    if (attempt.link) {
      const claims = await signedInClaims(req);
      if (!claims || claims.role !== 'client' || !attempts.isSession(attempt, sessionToken(req))) return refuse('link-not-this-session');
      link = { userId: claims.userId, signedInAtMs: issuedAtMs(claims) };
    }
    return await signInGoogleIdentity(req, res, identity, { refuse, startedAtMs, link });
  } catch (error) {
    if (error instanceof IdentityError) return error.code === 'unavailable' ? fail(res, 503, NOT_AVAILABLE) : refuse(error.reason);
    return googleFailed(req, res, error);
  }
};

module.exports = { start, exchange };
