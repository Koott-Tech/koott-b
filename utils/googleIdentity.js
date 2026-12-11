/**
 * The one place koott-b checks an outside identity (story 10.1; AD-11). Google sign-in is
 * verified here, once, at the exchange (POST /api/auth/google-login); nothing else in
 * koott-b calls supabase.auth.getUser or verifyIdToken (a test checks it). Every API call
 * after the exchange carries koott-b's own session only.
 *
 *   const { verifyGoogleIdentity, IdentityError } = require('../utils/googleIdentity');
 *   const id = await verifyGoogleIdentity(token);
 *   // { provider: 'google', subject, email, emailVerified, profile: { name, picture } }
 *
 * The token is one of:
 *   - a Supabase access token from a Google sign-in through Supabase's Google provider
 *     (koott-f's popup today), checked with supabase.auth.getUser; a Supabase session that
 *     did not come from Google (email, phone, another provider) is refused;
 *   - a Google ID token, checked with google-auth-library against koott-f's client id
 *     (FRONTEND_GOOGLE_CLIENT_ID, else GOOGLE_CLIENT_ID).
 * Which check runs is chosen from the token's unverified issuer claim; only the check itself
 * decides whether the token is good.
 *
 * `subject` is the Google account id (the ID token's `sub`; through Supabase, the Google
 * identity's id). 10.4 links accounts by it; 10.1 still matches by email (today's rule).
 * When Supabase Auth is retired, only this module changes.
 *
 * Failures throw IdentityError: code 'invalid' (bad, expired, altered or non-Google token:
 * the caller answers 401) or 'unavailable' (Google sign-in not configured: 503). Neither the
 * token nor any part of it is logged or put in the error.
 */
const env = require('../config/env');

class IdentityError extends Error {
  constructor(code, reason) {
    super(code === 'unavailable' ? 'Google sign-in is not available' : 'Google sign-in could not be verified');
    this.name = 'IdentityError';
    this.code = code;
    this.reason = reason; // a short fixed word for the log, never token content
  }
}

const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

/** The issuer claim of a JWT-shaped token, unverified (routing only), or null. */
function unverifiedIssuer(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return null;
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof claims.iss === 'string' ? claims.iss : null;
  } catch {
    return null;
  }
}

const normEmail = (e) => (typeof e === 'string' && e.trim() ? e.trim().toLowerCase() : null);

async function fromGoogleIdToken(token) {
  const audience = env.FRONTEND_GOOGLE_CLIENT_ID || env.GOOGLE_CLIENT_ID;
  // No built-in client id (story 13.4a): without one, Google sign-in is off.
  if (!audience) throw new IdentityError('unavailable', 'no-client-id');
  const { OAuth2Client } = require('google-auth-library');
  let payload;
  try {
    const ticket = await new OAuth2Client(audience).verifyIdToken({ idToken: token, audience });
    payload = ticket && ticket.getPayload();
  } catch {
    throw new IdentityError('invalid', 'google-id-token');
  }
  if (!payload || !payload.sub) throw new IdentityError('invalid', 'google-id-token');
  return {
    provider: 'google',
    subject: String(payload.sub),
    email: normEmail(payload.email),
    emailVerified: payload.email_verified === true || payload.email_verified === 'true',
    profile: { name: payload.name || null, picture: payload.picture || null },
  };
}

async function fromSupabaseToken(token) {
  const supabase = require('../config/supabase');
  let user;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error) throw error;
    user = data && data.user;
  } catch {
    throw new IdentityError('invalid', 'supabase-token');
  }
  if (!user) throw new IdentityError('invalid', 'supabase-token');
  const identities = Array.isArray(user.identities) ? user.identities : [];
  const google = identities.find((i) => i && i.provider === 'google');
  const viaGoogle = !!google || (user.app_metadata && user.app_metadata.provider === 'google');
  if (!viaGoogle) throw new IdentityError('invalid', 'not-google');
  const data = (google && google.identity_data) || {};
  const meta = user.user_metadata || {};
  const subject = data.sub || (google && (google.provider_id || google.id)) || meta.sub || meta.provider_id;
  if (!subject) throw new IdentityError('invalid', 'no-subject');
  return {
    provider: 'google',
    subject: String(subject),
    email: normEmail(user.email || data.email),
    emailVerified: !!user.email_confirmed_at || data.email_verified === true || meta.email_verified === true,
    profile: {
      name: meta.full_name || meta.name || data.full_name || data.name || null,
      picture: meta.avatar_url || meta.picture || data.avatar_url || data.picture || null,
    },
  };
}

/** Verify a Supabase (Google) access token or a Google ID token; see the header. */
async function verifyGoogleIdentity(token) {
  if (typeof token !== 'string' || !token.trim()) throw new IdentityError('invalid', 'missing');
  const identity = GOOGLE_ISSUERS.includes(unverifiedIssuer(token))
    ? await fromGoogleIdToken(token)
    : await fromSupabaseToken(token);
  if (!identity.email) throw new IdentityError('invalid', 'no-email');
  return identity;
}

module.exports = { verifyGoogleIdentity, IdentityError };
