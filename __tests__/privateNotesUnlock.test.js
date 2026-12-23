/**
 * Story 11.1, requirement 6 (SB-16; AD-12, AD-20): private notes leave koott-b only after a
 * server-side unlock.
 *
 *   POST /api/psychologists/private-notes/verify { password }
 *     right password  200 { valid: true, unlocked_until } and Set-Cookie koott_notes_unlock
 *                     (HttpOnly; SameSite=Lax; Path=/api/psychologists; Max-Age=900; Secure
 *                     when deployed; koott_session's domain); no token in the body
 *     wrong password  400 as today, no cookie
 *     5 wrong in 15 minutes for one therapist: 429 until the window passes
 *   GET /api/psychologists/sessions/:id/private-notes
 *     200 { private_notes } with a valid unlock from this login; 403 NOTES_LOCKED with none,
 *     an expired or altered one, or one from a login since logged out
 *   A therapist update or completion that sends no private notes keeps the stored ones.
 *
 * The real server.js app on the in-memory fake Supabase, the session in the koott_session
 * cookie as a browser sends it. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const crypto = require('crypto');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));

const { globalCache } = require('../utils/cache');

const id = (n) => `0e2e1300-0000-4000-8000-${String(n).padStart(12, '0')}`;
const T = id(1);
const T_LIMIT = id(2);
const T_OTHER = id(3);
const CLIENT = id(4);
const S = { notes: id(11), none: id(12), reportOnly: id(13) };
const SEP = '\n\n--- Report ---\n';
const PASSWORD = 'notes-pass-123';
const ORIGIN = 'http://localhost:3000';
let hash;
beforeAll(async () => { hash = await bcrypt.hash(PASSWORD, 4); });

function seed() {
  fake.reset({
    clients: [{ id: CLIENT, first_name: 'C', last_name: 'One' }],
    psychologists: [T, T_LIMIT, T_OTHER].map((pid, i) => ({ id: pid, first_name: `T${i}`, last_name: 'X', email: `t${i}@e2e.test`, is_active: true, password_hash: 'x', private_note_password_hash: hash })),
    sessions: [
      { id: S.notes, client_id: CLIENT, psychologist_id: T, status: 'completed', scheduled_date: '2026-11-02', scheduled_time: '10:00:00', session_notes: `PRIV kept${SEP}RPT one`, report: 'RPT one', summary: 'SUM one' },
      { id: S.none, client_id: CLIENT, psychologist_id: T, status: 'booked', scheduled_date: '2026-12-22', scheduled_time: '10:00:00', session_notes: null },
      { id: S.reportOnly, client_id: CLIENT, psychologist_id: T, status: 'completed', scheduled_date: '2026-11-01', scheduled_time: '10:00:00', session_notes: 'RPT alone', report: 'RPT alone' },
    ],
  });
}
beforeEach(() => { seed(); globalCache.clear(); });

/** A login as koott-b issues one (a fresh jti each time = a new login). */
const login = (userId = T) => jwt.sign({ userId, role: 'psychologist', iat_ms: Date.now(), jti: crypto.randomUUID() }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
let ip = 0;
const browser = (method, path, session, { unlock, body } = {}) => {
  const cookies = [`koott_session=${session}`];
  if (unlock) cookies.push(unlock);
  const r = request(srv)[method](path).set('Cookie', cookies.join('; ')).set('Origin', ORIGIN).set('X-Forwarded-For', `192.0.2.${(ip += 1) % 250}`);
  return body ? r.send(body) : r;
};
const setCookies = (res) => [].concat(res.headers['set-cookie'] || []);
const unlockLine = (res) => setCookies(res).find((c) => c.startsWith('koott_notes_unlock='));
const verify = (session, password = PASSWORD) => browser('post', '/api/psychologists/private-notes/verify', session, { body: { password } });
const NOTES = (sid) => `/api/psychologists/sessions/${sid}/private-notes`;

describe('verify sets the unlock cookie', () => {
  test('right password: 200 { valid, unlocked_until }, an httpOnly cookie for /api/psychologists, 15 minutes, no token in the body', async () => {
    const res = await verify(login());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: expect.any(String), data: { valid: true, unlocked_until: expect.any(String) } });
    const until = Date.parse(res.body.data.unlocked_until);
    expect(until - Date.now()).toBeGreaterThan(14 * 60 * 1000);
    expect(until - Date.now()).toBeLessThanOrEqual(15 * 60 * 1000);
    const line = unlockLine(res);
    expect(line).toBeDefined();
    expect(line).toMatch(/; HttpOnly/i);
    expect(line).toMatch(/; SameSite=Lax/i);
    expect(line).toMatch(/; Path=\/api\/psychologists(;|$)/);
    expect(line).toMatch(/; Max-Age=900(;|$)/);
    expect(line).not.toMatch(/; Secure/i); // not production here; Secure when NODE_ENV=production
    expect(line).not.toMatch(/; Domain=/i); // SESSION_COOKIE_DOMAIN unset: host-only, as koott_session
    const value = line.split(';')[0].slice('koott_notes_unlock='.length);
    expect(JSON.stringify(res.body)).not.toContain(value);
    expect(JSON.stringify(res.body)).not.toMatch(/eyJ/); // no JWT of any kind
  });

  test('the unlock is not a session: sent as koott_session it signs nobody in', async () => {
    const value = unlockLine(await verify(login())).split(';')[0].slice('koott_notes_unlock='.length);
    const res = await request(srv).get('/api/psychologists/profile').set('Cookie', `koott_session=${value}`);
    expect(res.status).toBe(401);
  });

  test('wrong password: 400 as today, no cookie', async () => {
    const res = await verify(login(), 'nope');
    expect(res.status).toBe(400);
    expect(unlockLine(res)).toBeUndefined();
  });

  test('5 wrong passwords in 15 minutes for one therapist: then 429, even with the right one; others unaffected', async () => {
    const session = login(T_LIMIT);
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await verify(session, `wrong-${i}`)).status).toBe(400);
    }
    const sixth = await verify(session);
    expect(sixth.status).toBe(429);
    expect(sixth.body).toMatchObject({ success: false, code: 'RATE_LIMITED' });
    expect(unlockLine(sixth)).toBeUndefined();
    // a new login of the same therapist is still limited (keyed by the therapist)
    expect((await verify(login(T_LIMIT))).status).toBe(429);
    // another therapist is not
    expect((await verify(login(T_OTHER))).status).toBe(200);
  });

  test('right passwords do not count toward the limit', async () => {
    const session = login(T_OTHER);
    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await verify(session)).status).toBe(200);
    }
  });
});

describe('GET /sessions/:id/private-notes', () => {
  test('with the unlock from this login: 200 { private_notes }', async () => {
    const session = login();
    const unlock = unlockLine(await verify(session)).split(';')[0];
    const res = await browser('get', NOTES(S.notes), session, { unlock });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ private_notes: 'PRIV kept' });
    const none = await browser('get', NOTES(S.none), session, { unlock });
    expect(none.body.data).toEqual({ private_notes: null });
    const reportOnly = await browser('get', NOTES(S.reportOnly), session, { unlock });
    expect(reportOnly.body.data).toEqual({ private_notes: null }); // the report is not a private note
  });

  test('without an unlock: 403 NOTES_LOCKED', async () => {
    const res = await browser('get', NOTES(S.notes), login());
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: 'NOTES_LOCKED' });
  });

  test('an expired unlock: 403 NOTES_LOCKED', async () => {
    const session = login();
    const key = crypto.createHmac('sha256', process.env.JWT_SECRET).update('koott-notes-unlock-v1').digest();
    const sid = crypto.createHash('sha256').update(session).digest('base64url').slice(0, 32);
    const expired = jwt.sign({ purpose: 'notes_unlock', sub: T, sid, exp: Math.floor(Date.now() / 1000) - 5 }, key, { algorithm: 'HS256' });
    const res = await browser('get', NOTES(S.notes), session, { unlock: `koott_notes_unlock=${expired}` });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NOTES_LOCKED');
  });

  test('an altered unlock, or one signed with the session key: 403 NOTES_LOCKED', async () => {
    const session = login();
    const unlock = unlockLine(await verify(session)).split(';')[0];
    const altered = `${unlock.slice(0, -2)}xx`;
    expect((await browser('get', NOTES(S.notes), session, { unlock: altered })).body.code).toBe('NOTES_LOCKED');
    const sid = crypto.createHash('sha256').update(session).digest('base64url').slice(0, 32);
    const wrongKey = jwt.sign({ purpose: 'notes_unlock', sub: T, sid }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: 600 });
    expect((await browser('get', NOTES(S.notes), session, { unlock: `koott_notes_unlock=${wrongKey}` })).body.code).toBe('NOTES_LOCKED');
  });

  test('log out and back in: the old unlock no longer opens the notes; the old session is refused', async () => {
    const first = login();
    const unlock = unlockLine(await verify(first)).split(';')[0];
    expect((await browser('get', NOTES(S.notes), first, { unlock })).status).toBe(200);

    const out = await browser('post', '/api/auth/logout', first, { unlock });
    expect(out.status).toBe(200);
    const cleared = setCookies(out).find((c) => c.startsWith('koott_notes_unlock='));
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/i);
    expect(cleared).toMatch(/Path=\/api\/psychologists/);

    expect((await browser('get', NOTES(S.notes), first, { unlock })).status).toBe(401);
    const second = login();
    const res = await browser('get', NOTES(S.notes), second, { unlock });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NOTES_LOCKED');
    // the password is asked again, and opens them for the new login
    const again = unlockLine(await verify(second)).split(';')[0];
    expect((await browser('get', NOTES(S.notes), second, { unlock: again })).status).toBe(200);
  });

  test('a session id that is not a uuid: 404', async () => {
    expect((await browser('get', NOTES('not-a-uuid'), login())).status).toBe(404);
  });
});

describe('the therapist\'s saves keep notes they did not send', () => {
  const row = (sid) => fake.rows('sessions').find((s) => s.id === sid);

  /** Completed before, then undone by an admin: only so can it be completed again (story 5.2). */
  const undone = () => { fake.table('sessions').find((s) => s.id === S.notes).status = 'booked'; };

  test('completing again with an empty summary_notes (no unlock): stored notes kept, report and summary updated', async () => {
    undone();
    const res = await browser('post', `/api/psychologists/sessions/${S.notes}/complete`, login(), { body: { summary: 'SUM two', report: 'RPT two', summary_notes: '' } });
    expect(res.status).toBe(200);
    expect(row(S.notes).session_notes).toBe(`PRIV kept${SEP}RPT two`);
    expect(row(S.notes).report).toBe('RPT two');
    expect(JSON.stringify(res.body)).not.toMatch(/PRIV/);
    expect(res.body.data.has_private_notes).toBe(true);
  });

  test('completing with new notes replaces them', async () => {
    undone();
    await browser('post', `/api/psychologists/sessions/${S.notes}/complete`, login(), { body: { summary: 'S', report: 'RPT three', summary_notes: 'PRIV new' } });
    expect(row(S.notes).session_notes).toBe(`PRIV new${SEP}RPT three`);
  });

  test('a first completion with a report only stores the report as today', async () => {
    await browser('post', `/api/psychologists/sessions/${S.none}/complete`, login(), { body: { summary: 'S', report: 'RPT first', summary_notes: '' } });
    expect(row(S.none)).toMatchObject({ status: 'completed', session_notes: 'RPT first', report: 'RPT first' });
  });

  test('an update with an empty session_notes keeps the stored ones', async () => {
    const res = await browser('put', `/api/psychologists/sessions/${S.notes}`, login(), { body: { session_notes: '', session_summary: 'SUM edited' } });
    expect(res.status).toBe(200);
    expect(row(S.notes).session_notes).toBe(`PRIV kept${SEP}RPT one`);
    expect(row(S.notes).session_summary).toBe('SUM edited');
    expect(JSON.stringify(res.body)).not.toMatch(/PRIV/);
  });
});
