/**
 * Story 10.2, requirement 11 (koott-b side; SF-16, AD-21): middleware/auth.js logs no part
 * of a token, even with DEBUG_AUTH on in development.
 *
 *   - At run time: with NODE_ENV=development and DEBUG_AUTH=on, signed-in, refused, revoked
 *     and unknown-user requests (cookie and header) are made; no 8-character piece of any
 *     token sent appears in anything logged (logger lines and console.*).
 *   - In the source: no log call in middleware/auth.js names the token, a slice or substring
 *     of it, the Authorization header or the decoded claims; no `tokenPreview` anywhere; the
 *     login's audit details carry no `tokenPrefix`.
 *
 * Before this story the middleware logged `tokenPreview` and `Token received:` with the
 * token's first 20 characters under DEBUG_AUTH, and the decoded token.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

journey.setTestEnv();
const logger = require('../utils/logger');
const tokenRevocation = require('../utils/tokenRevocation');
const { authenticateToken } = require('../middleware/auth');

const ROOT = path.join(__dirname, '..');
const express = require('express');

const app = express();
app.get('/who', authenticateToken, (req, res) => res.json({ id: req.user.id }));

const sign = (userId, role) => jwt.sign({ userId, role, jti: require('crypto').randomUUID() }, process.env.JWT_SECRET, { expiresIn: '1h' });
const pieces = (token, n = 8) => Array.from({ length: token.length - n + 1 }, (_, i) => token.slice(i, i + n));

describe('no part of a token is logged, even with DEBUG_AUTH on', () => {
  const saved = {};
  let cap;
  let consoleText;
  beforeEach(() => {
    ['NODE_ENV', 'DEBUG_AUTH', 'LOG_LEVEL'].forEach((k) => { saved[k] = process.env[k]; });
    Object.assign(process.env, { NODE_ENV: 'development', DEBUG_AUTH: 'on', LOG_LEVEL: 'trace' });
    fake.reset(journey.seedPeople());
    cap = logger.capture();
    consoleText = [];
    ['log', 'info', 'warn', 'error', 'debug'].forEach((m) => jest.spyOn(console, m).mockImplementation((...a) => { consoleText.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); }));
  });
  afterEach(async () => {
    cap.restore();
    jest.restoreAllMocks();
    Object.entries(saved).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
    await journey.settle();
  });

  test('signed in, refused, revoked and unknown sessions: nothing logged holds a piece of a token', async () => {
    const good = sign(journey.IDS.user, 'client');
    const staff = sign(journey.IDS.ops, 'operations');
    const revoked = sign(journey.IDS.user, 'client');
    await tokenRevocation.revokeToken(revoked);
    const unknown = sign('0e2e0000-0000-4000-8000-0000000000ee', 'client');
    const altered = `${good.slice(0, -4)}AAAA`;
    const expired = jwt.sign({ userId: journey.IDS.user, role: 'client', iat: 1 }, process.env.JWT_SECRET, { expiresIn: 1 });
    const foreign = jwt.sign({ userId: journey.IDS.user }, 'some-other-secret');

    const answers = [];
    for (const t of [good, staff, revoked, unknown, altered, expired, foreign]) {
      answers.push((await request(app).get('/who').set('Cookie', `koott_session=${t}`)).status);
      answers.push((await request(app).get('/who').set('Authorization', `Bearer ${t}`)).status);
    }
    expect(answers).toEqual([200, 200, 200, 200, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401]);

    const logged = `${cap.text()}\n${consoleText.join('\n')}`;
    expect(logged).toMatch(/auth\.debug/); // DEBUG_AUTH did log the steps
    for (const t of [good, staff, revoked, unknown, altered, expired, foreign]) {
      // The JWT header ("eyJhbGciOiJIUzI1NiIs…") is the same for every token: its pieces
      // count too, so even a 20-character preview would fail here.
      for (const piece of pieces(t)) expect(logged).not.toContain(piece);
    }
  });
});

/** The argument text of each call to one of `names` in `src` (balanced parentheses). */
function calls(src, names) {
  const out = [];
  const re = new RegExp(`\\b(?:${names.join('|')})\\s*\\(`, 'g');
  let m;
  while ((m = re.exec(src))) {
    let depth = 0;
    let i = m.index + m[0].length - 1;
    const start = i;
    for (; i < src.length; i += 1) {
      if (src[i] === '(') depth += 1;
      else if (src[i] === ')') { depth -= 1; if (depth === 0) break; }
    }
    out.push(src.slice(start + 1, i));
  }
  return out;
}
const withoutStrings = (code) => code.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, "''");

describe('the source logs no token', () => {
  const auth = fs.readFileSync(path.join(ROOT, 'middleware', 'auth.js'), 'utf8');

  test('middleware/auth.js: no log call names the token, a piece of it, the header or the claims', () => {
    const logCalls = calls(auth, ['console\\.\\w+', 'logger\\.\\w+', 'debugAuth']);
    expect(logCalls.length).toBeGreaterThan(5);
    const offending = logCalls.filter((args) => {
      const code = withoutStrings(args);
      return /\btoken\b|\bauthHeader\b|\bfromCookie\b|substring\s*\(|\.slice\s*\(|\bdecoded\b(?!\.(role|userId)\b)/.test(code);
    });
    expect(offending).toEqual([]);
    expect(auth).not.toMatch(/tokenPreview/);
    expect(auth).not.toMatch(/console\.(log|info|warn|error|debug)\(/); // logs go through utils/logger
  });

  test('no tokenPreview in koott-b, and the login audit details carry no tokenPrefix', () => {
    const controller = fs.readFileSync(path.join(ROOT, 'controllers', 'authController.js'), 'utf8');
    expect(controller).not.toMatch(/tokenPrefix|tokenPreview/);
    expect(controller).not.toMatch(/token\.(substring|slice|substr)\s*\(/);
  });
});
