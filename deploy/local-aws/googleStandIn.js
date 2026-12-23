/**
 * A stand-in for Google's sign-in, with signing keys made for the run (parallel AWS story 4.1). For
 * the Jest tests and for googleFlow.js; koott-b itself has no setting that leads here.
 *
 *   const google = standIn({ clientId, clientSecret, returnUrls });
 *   const back = google.signIn(url, person, wrong);   // what the browser brings back: { code, state }
 *   google.fetch(address, init)                       // answers Google's two addresses, else undefined
 *
 * It keeps Google's rules: a registered return address, one use of a code, and the client secret,
 * return address and code verifier that belong to it. person: { sub, email, hd, verified, name }.
 * wrong makes one thing wrong in the answer: { key: 'other' | 'unknown', claims: {...}, anyVerifier,
 * codeAgain } (the last two leave out a rule of Google's, so that koott-b's own is what refuses).
 */
const crypto = require('crypto');

const TOKEN = 'https://oauth2.googleapis.com/token';
const KEYS = 'https://www.googleapis.com/oauth2/v1/certs';
const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';

const pair = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

function standIn({ clientId, clientSecret, returnUrls }) {
  const own = pair();
  const stranger = pair();
  const codes = new Map();
  const asked = []; // every address koott-b called
  const tokens = []; // every ID token given out

  function idToken(person, claims = {}, key) {
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: 'RS256', typ: 'JWT', kid: key === 'unknown' ? 'key-9' : 'key-1' });
    const body = b64({
      iss: 'https://accounts.google.com', aud: clientId, azp: clientId, sub: person.sub, email: person.email, email_verified: person.verified !== false,
      ...(person.hd && { hd: person.hd }), name: person.name || 'Made Up', iat: now, exp: now + 3600, ...claims,
    });
    const token = `${head}.${body}.${crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), (key ? stranger : own).privateKey).toString('base64url')}`;
    tokens.push(token);
    return token;
  }

  function signIn(address, person, wrong = {}) {
    const url = new URL(address);
    const q = Object.fromEntries(url.searchParams);
    if (`${url.origin}${url.pathname}` !== AUTH || q.client_id !== clientId || !returnUrls.includes(q.redirect_uri) || q.response_type !== 'code' || q.code_challenge_method !== 'S256') throw new Error('Google would not show its page for this address');
    const code = `4/0A${crypto.randomBytes(24).toString('base64url')}`;
    codes.set(code, { q, person, wrong });
    return { code, state: q.state };
  }

  function trade(form) {
    const held = codes.get(form.code);
    if (!held) return [400, { error: 'invalid_grant' }];
    const { q, person, wrong } = held;
    if (!wrong.codeAgain) codes.delete(form.code);
    const challenge = crypto.createHash('sha256').update(form.code_verifier || '').digest('base64url');
    if (form.client_id !== clientId || form.client_secret !== clientSecret) return [401, { error: 'invalid_client' }];
    if (form.grant_type !== 'authorization_code' || form.redirect_uri !== q.redirect_uri || (challenge !== q.code_challenge && !wrong.anyVerifier)) return [400, { error: 'invalid_grant' }];
    return [200, { access_token: 'stand-in-access', token_type: 'Bearer', expires_in: 3599, scope: q.scope, id_token: idToken(person, { nonce: q.nonce, ...wrong.claims }, wrong.key) }];
  }

  /** [status, body] for a call to one of Google's addresses, or null. */
  function answer(address, body) {
    if (address !== TOKEN && address !== KEYS) return null;
    asked.push(address);
    return address === KEYS ? [200, { 'key-1': own.publicKey }] : trade(Object.fromEntries(new URLSearchParams(String(body))));
  }

  return {
    signIn, idToken, answer, asked, tokens,
    async fetch(input, init = {}) {
      const got = answer(String(input), init.body);
      return got ? new Response(JSON.stringify(got[1]), { status: got[0], headers: { 'content-type': 'application/json' } }) : undefined;
    },
  };
}

module.exports = { standIn, TOKEN, KEYS };
