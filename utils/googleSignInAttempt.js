/**
 * One "Continue with Google", from the press to Google's answer (parallel AWS story 4.1): what
 * ties the answer to the browser that asked. Used with GOOGLE_SIGN_IN=direct only.
 *
 *   const { url } = attempts.start({ req, res, clientId, redirectUri, mode, attempt, session });
 *   const it = attempts.check({ req, state, redirectUris });
 *   // { id, redirectUri, nonce, codeVerifier, link } or { refused: reason }
 *   attempts.isSession(it, sessionToken)   for a link attempt: was it started by this session?
 *
 * The state is `<readable part>.<signature>`. The readable part is base64url of a JSON object in
 * plain ASCII. The site's return page reads mode and attempt from it, also when Google sends back an
 * error; the rest is koott-b's own. returnUrl is always null: the state passes through Google, and no
 * page of Koott's that somebody was on may.
 *
 * Nothing is stored. The browser holds one random secret in a cookie no page can read. The state's
 * tie to the browser, the nonce and the code verifier are each made from that secret and the
 * state's own id with a key only koott-b has: the cookie alone gives none of them, and an answer
 * that comes back in another browser fits none. A second press uses the same secret, so two
 * attempts side by side both work. That an attempt works once is counted by the caller
 * (utils/accountLockout firstUse, with `id`).
 *
 * The key comes from JWT_SECRET with a label of its own: these states are not those of the calendar
 * and Meet connections (utils/oauthState), nor sessions, and neither of those passes here.
 */
const crypto = require('crypto');
const env = require('../config/env');
const { readCookie } = require('./sessionCookie');

const TTL_MS = 10 * 60 * 1000;
const GOOGLE = 'https://accounts.google.com/o/oauth2/v2/auth';
const SECRET = /^[\w-]{43}$/; // 32 random bytes

const random = (bytes) => crypto.randomBytes(bytes).toString('base64url');
const sign = (kind, ...parts) => {
  const key = crypto.createHmac('sha256', env.JWT_SECRET).update('koott-google-sign-in:v1').digest();
  return crypto.createHmac('sha256', key).update(JSON.stringify([kind, ...parts])).digest('base64url');
};
const same = (a, b) => {
  const [x, y] = [Buffer.from(String(a)), Buffer.from(String(b))];
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** `__Host-`: a browser takes it only from this very host over https, never from a sister address. */
const cookieName = () => (env.NODE_ENV === 'production' ? '__Host-koott_google' : 'koott_google');

/** The browser's secret, for the next ten minutes. */
function browserSecret(req, res) {
  const held = readCookie(req, cookieName());
  const secret = held && SECRET.test(held) ? held : random(32);
  res.cookie(cookieName(), secret, { httpOnly: true, sameSite: 'lax', path: '/', secure: env.NODE_ENV === 'production', maxAge: TTL_MS });
  return secret;
}

/** session: the session token a link attempt belongs to; none for a sign-in. */
function start({ req, res, clientId, redirectUri, mode, attempt = null, session = null }) {
  const id = random(16);
  const secret = browserSecret(req, res);
  const readable = Buffer.from(JSON.stringify({
    mode, attempt, returnUrl: null, redirectUri, id, exp: Date.now() + TTL_MS, browser: sign('browser', secret, id), ...(session && { link: sign('session', session, id) }),
  })).toString('base64url');
  const url = new URL(GOOGLE);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state: `${readable}.${sign('state', readable)}`,
    nonce: sign('nonce', secret, id),
    code_challenge: crypto.createHash('sha256').update(sign('verifier', secret, id)).digest('base64url'),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  return { url: url.href };
}

function check({ req, state, redirectUris }) {
  const [readable, signature, more] = String(state).split('.');
  if (!readable || !signature || more !== undefined || !same(signature, sign('state', readable))) return { refused: 'state-not-ours' };
  const it = JSON.parse(Buffer.from(readable, 'base64url').toString('utf8')); // signed: what start() wrote
  if (it.exp <= Date.now()) return { refused: 'state-too-old' };
  const secret = readCookie(req, cookieName());
  if (!secret || !same(it.browser, sign('browser', secret, it.id))) return { refused: 'state-of-another-browser' };
  if (!redirectUris.includes(it.redirectUri)) return { refused: 'return-address' };
  return { id: it.id, redirectUri: it.redirectUri, nonce: sign('nonce', secret, it.id), codeVerifier: sign('verifier', secret, it.id), link: it.link || null };
}

const isSession = (it, session) => Boolean(it.link && session && same(it.link, sign('session', session, it.id)));

module.exports = { start, check, isSession, cookieName, TTL_MS };
