/**
 * The one place koott-b checks an outside identity (story 10.1; AD-11). Google sign-in is
 * verified here, once, at the exchange (POST /api/auth/google-login); nothing else in
 * koott-b calls supabase.auth.getUser or verifyIdToken (a test checks it). Every API call
 * after the exchange carries koott-b's own session only.
 *
 *   const { verifyGoogleIdentity, IdentityError } = require('../utils/googleIdentity');
 *   const id = await verifyGoogleIdentity(token);
 *   // { provider: 'google', subject, email, emailVerified: true, supabaseUserId, profile: { name, picture } }
 *
 * The token is one of:
 *   - a Supabase access token from a Google sign-in through Supabase's Google provider
 *     (koott-f's popup today), checked with supabase.auth.getUser; a Supabase session that
 *     was not a Google sign-in (email/password, magic link, phone, another provider, or a
 *     user with no Google identity) is refused;
 *   - a Google ID token, checked with google-auth-library against koott-f's client id
 *     (FRONTEND_GOOGLE_CLIENT_ID, else GOOGLE_CLIENT_ID).
 * Which check runs is chosen from the token's unverified issuer claim; only the check itself
 * decides whether the token is good.
 *
 * With GOOGLE_SIGN_IN=direct (parallel AWS story 4.1) neither is accepted. koott-b then trades the
 * code Google sent back for the ID token itself:
 *
 *   const id = await verifyGoogleCode({ code, codeVerifier, redirectUri, nonce });
 *   // the same, and googleRunsEmail: does Google itself run this address?
 *
 * It uses the sign-in client only (GOOGLE_SIGN_IN_CLIENT_ID), never the one for calendars and Meet.
 *
 * `subject` is the Google account id (the ID token's `sub`; through Supabase, the Google
 * identity's id). Accounts are linked by it (story 10.4).
 * `supabaseUserId` is the Supabase user id (null for a Google ID token): the only way an old
 * Supabase id stored in google_id is recognised. An identity whose email is not confirmed
 * (Google's email_verified, and through Supabase also email_confirmed_at) is refused here,
 * so `emailVerified` is always true on a returned identity (story 10.4).
 * The Supabase check goes to the sign-in address (AUTH_URL when set, else SUPABASE_URL;
 * config/supabase.js). When Supabase Auth is retired, only this module changes.
 *
 * Failures throw IdentityError: code 'invalid' (bad, expired, altered or non-Google token, or
 * an unconfirmed email: the caller answers 401; `reason` says which, for the audit) or
 * 'unavailable' (Google sign-in not configured: 503). Neither the token nor any part of it is
 * logged or put in the error.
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

/** The claims of a JWT-shaped token, unverified, or {}: for routing, or after verification. */
function claimsOf(token) {
  try {
    const claims = JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8'));
    return claims && typeof claims === 'object' ? claims : {};
  } catch {
    return {};
  }
}

/** The issuer claim of a JWT-shaped token, unverified (routing only), or null. */
const unverifiedIssuer = (token) => {
  const { iss } = claimsOf(token);
  return typeof iss === 'string' ? iss : null;
};

/** Google's account id is text. A number would be rounded, and a list compared as something else: neither counts. */
const isSubject = (sub) => typeof sub === 'string' && sub !== '';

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
  if (!payload || !isSubject(payload.sub)) throw new IdentityError('invalid', 'google-id-token');
  return {
    provider: 'google',
    subject: payload.sub,
    email: normEmail(payload.email),
    emailVerified: payload.email_verified === true || payload.email_verified === 'true',
    supabaseUserId: null,
    profile: { name: payload.name || null, picture: payload.picture || null },
  };
}

/**
 * A Supabase access token counts only when this session was a Google sign-in (story 10.4;
 * SB-02): the token's `amr` names `oauth` (a password, magic-link, OTP or sign-up session
 * does not, even for a user who also has a Google identity), the user has a Google
 * identity, and subject, email and "verified" come from that Google identity's data.
 * `user_metadata` is never read for any of them: the signed-in user can edit it. The email
 * is confirmed only if Supabase confirmed it (`email_confirmed_at`) and Google verified it.
 * None of this reads the Supabase "Confirm email" setting.
 */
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
  if (!google) throw new IdentityError('invalid', 'not-google');
  // getUser has verified the token, so its claims can be read now.
  const amr = claimsOf(token).amr;
  const viaGoogle = Array.isArray(amr) && amr.some((a) => (a && typeof a === 'object' ? a.method : a) === 'oauth');
  if (!viaGoogle) throw new IdentityError('invalid', 'not-google-sign-in');
  const data = google.identity_data || {};
  const subject = data.sub || google.provider_id || google.id;
  if (!isSubject(subject)) throw new IdentityError('invalid', 'no-subject');
  const meta = user.user_metadata || {};
  return {
    provider: 'google',
    subject,
    email: normEmail(data.email),
    emailVerified: !!user.email_confirmed_at && (data.email_verified === true || data.email_verified === 'true'),
    supabaseUserId: user.id ? String(user.id) : null,
    profile: {
      name: meta.full_name || meta.name || data.full_name || data.name || null,
      picture: meta.avatar_url || meta.picture || data.avatar_url || data.picture || null,
    },
  };
}

const EXCHANGE_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_WAIT_MS = 10 * 1000;
const GOOGLE_ANSWER_MAX = 64 * 1024; // its real answers are a few KB

/** The sign-in client { id, secret }, or null unless GOOGLE_SIGN_IN is direct and both are set. */
function directClient() {
  if (env.GOOGLE_SIGN_IN !== 'direct') return null;
  const [id, secret] = [env.GOOGLE_SIGN_IN_CLIENT_ID, env.GOOGLE_SIGN_IN_CLIENT_SECRET];
  return id && secret ? { id, secret } : null;
}

/**
 * fetch for Google's two addresses: no redirect is followed, all of it within ten seconds, and reading
 * stops (and the connection ends) at 64 KB, counted as unpacked, so many large answers fill no memory.
 */
async function askGoogle(address, init) {
  const res = await fetch(address, { ...init, redirect: 'error', signal: AbortSignal.timeout(GOOGLE_WAIT_MS) });
  const parts = [];
  let size = 0;
  for await (const part of res.body || []) {
    size += part.length;
    if (size > GOOGLE_ANSWER_MAX) throw new Error('too large'); // leaving the loop cancels the answer
    parts.push(part);
  }
  return new Response(size ? Buffer.concat(parts) : null, { status: res.status, headers: res.headers });
}

/** Google's ID token for a code. No error from here carries what was sent or answered. */
async function idTokenFor({ code, codeVerifier, redirectUri }, client) {
  let answer;
  try {
    const res = await askGoogle(EXCHANGE_URL, {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri, client_id: client.id, client_secret: client.secret,
      }),
    });
    if (res.status >= 500) throw new Error('down');
    answer = res.ok ? await res.json() : null;
  } catch {
    throw new IdentityError('invalid', 'google-unreachable');
  }
  if (!answer || typeof answer.id_token !== 'string') throw new IdentityError('invalid', 'google-refused-code');
  return answer.id_token;
}

let checker = null; // one for the process: it keeps Google's public keys for as long as Google says
function idTokenChecker() {
  if (!checker) {
    const { OAuth2Client } = require('google-auth-library');
    checker = new OAuth2Client({ transporterOptions: { timeout: GOOGLE_WAIT_MS, fetchImplementation: askGoogle } });
  }
  return checker;
}

/**
 * Does Google itself run this address, so that its word proves who owns it today? A Gmail address,
 * or one in the company domain that Google names (`hd`). For any other address Google only knows
 * that somebody once confirmed it.
 */
function runByGoogle(email, hd) {
  const domain = email ? email.slice(email.lastIndexOf('@') + 1) : '';
  return domain === 'gmail.com' || (typeof hd === 'string' && hd !== '' && hd.toLowerCase() === domain);
}

/** The person behind a code that Google sent back to this sign-in attempt; see the header. */
async function verifyGoogleCode({ code, codeVerifier, redirectUri, nonce }) {
  const client = directClient();
  if (!client) throw new IdentityError('unavailable', 'no-client');
  const idToken = await idTokenFor({ code, codeVerifier, redirectUri }, client);
  let claims;
  try {
    // Signature, issuer, audience and time.
    claims = (await idTokenChecker().verifyIdToken({ idToken, audience: client.id })).getPayload();
  } catch {
    throw new IdentityError('invalid', 'google-id-token');
  }
  if (!nonce || claims.nonce !== nonce) throw new IdentityError('invalid', 'nonce');
  if (!isSubject(claims.sub)) throw new IdentityError('invalid', 'no-subject');
  const email = normEmail(claims.email);
  if (!email) throw new IdentityError('invalid', 'no-email');
  if (claims.email_verified !== true && claims.email_verified !== 'true') throw new IdentityError('invalid', 'email-unverified');
  return {
    provider: 'google',
    subject: claims.sub,
    email,
    emailVerified: true,
    googleRunsEmail: runByGoogle(email, claims.hd),
    supabaseUserId: null,
    profile: { name: claims.name || null, picture: claims.picture || null },
  };
}

/** Verify a Supabase (Google) access token or a Google ID token; see the header. */
async function verifyGoogleIdentity(token) {
  if (typeof token !== 'string' || !token.trim()) throw new IdentityError('invalid', 'missing');
  const identity = GOOGLE_ISSUERS.includes(unverifiedIssuer(token))
    ? await fromGoogleIdToken(token)
    : await fromSupabaseToken(token);
  if (!identity.email) throw new IdentityError('invalid', 'no-email');
  // Story 10.4 (SB-02): only a confirmed Google email signs in, whatever Supabase's settings.
  if (identity.emailVerified !== true) throw new IdentityError('invalid', 'email-unverified');
  return identity;
}

module.exports = { verifyGoogleIdentity, verifyGoogleCode, directClient, IdentityError };
