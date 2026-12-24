/**
 * Parallel AWS story 8.1, criterion 1: each address has its own sign-in. The real server.js app with
 * two made-up addresses and, as on a staging server, a cookie name of its own. Everybody is made up.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/passwordCost', () => ({ PASSWORD_COST: 4 }));
const mockStub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => mockStub());
jest.mock('../utils/emailService', () => mockStub());
const mockBatch = jest.fn(async () => ({}));
jest.mock('../analytics/analytics.service', () => require('./support/fakeSupabase.cjs').stubModule({ recordBrowserBatch: (...a) => mockBatch(...a) }));
jest.setTimeout(30000);

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { MAIN, PORTAL, ENV, ask, insideFor, setCookies, cookiesOf } = require('./support/twoSites.cjs');

const app = loadServer(require, { ...ENV, SESSION_COOKIE_NAME: 'koott_staging' });
const { globalCache } = require('../utils/cache');
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(async () => { await close(srv); delete process.env.SITE_ADDRESSES; delete process.env.SESSION_COOKIE_NAME; });

const [OWN, NEXT] = ['Made-Up-Words-42!', 'Quite-Other-Words-77?'];
const hash = bcrypt.hashSync(OWN, 4);
const id = (n) => `0e810000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PEOPLE = { staff: [id(1), 'lena@e2e.test'], client: [id(2), 'meera@e2e.test'], therapist: [id(3), 'anu@e2e.test'] };
beforeEach(() => {
  globalCache.clear();
  mockBatch.mockClear();
  fake.reset({
    users: [{ id: id(1), email: 'lena@e2e.test', role: 'operations', is_active: true, name: 'Lena', password_hash: hash }, { id: id(2), email: 'meera@e2e.test', role: 'client', is_active: true, name: 'Meera', password_hash: hash }],
    clients: [{ id: id(12), user_id: id(2), first_name: 'Meera', last_name: 'M', email: 'meera@e2e.test' }],
    psychologists: [{ id: id(3), email: 'anu@e2e.test', first_name: 'Anu', last_name: 'A', is_active: true, password_hash: hash, private_note_password_hash: hash }],
  });
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(() => jest.restoreAllMocks());

const login = (at, who, password = OWN) => ask(srv, 'post', '/api/auth/login', { at, body: { email: PEOPLE[who][1], password } });
const tokenOf = (res) => cookiesOf(res).koott_staging;
const cookie = (token) => `koott_staging=${token}`;
const profile = async (at, how) => (await ask(srv, 'get', '/api/auth/profile', { at, ...how })).status;

describe.each([['main', MAIN, PORTAL], ['portal', PORTAL, MAIN]])('a sign-in on the %s address', (_n, here, there) => {
  test('the cookie belongs to that site alone, is hidden from scripts and stays Lax', async () => {
    const res = await login(here, 'staff');
    expect(res.status).toBe(200);
    const lines = setCookies(res);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^koott_staging=[^;]+; Max-Age=43200; Domain=${here.cookie.replace('.', '\\.')}; Path=/; Expires=[^;]+; HttpOnly; SameSite=Lax$`));
    expect(jwt.decode(tokenOf(res)).site).toBe(here.site);
  });

  test.each(['staff', 'client', 'therapist'])('%s: it works here and not there, in the cookie or in a header', async (who) => {
    const token = tokenOf(await login(here, who));
    expect([await profile(here, { cookie: cookie(token) }), await profile(here, { bearer: token })]).toEqual([200, 200]);
    expect([await profile(there, { cookie: cookie(token) }), await profile(there, { bearer: token }), await profile(there, { bearer: token, origin: null })]).toEqual([401, 401, 401]);
    // The site's own server asks for a page, inside the network.
    const page = (site) => request(srv).get('/api/auth/profile').set(insideFor(site, { Cookie: cookie(token) }));
    expect([(await page(here)).status, (await page(there)).status]).toEqual([200, 401]);
  });

  test('signing out here leaves the other signed in; the other’s session is not ended from here', async () => {
    const [mine, other] = [tokenOf(await login(here, 'client')), tokenOf(await login(there, 'client'))];
    const wrong = await ask(srv, 'post', '/api/auth/logout', { at: here, cookie: cookie(other), body: { revokeAll: true } });
    expect(wrong.status).toBe(200);
    expect(await profile(there, { cookie: cookie(other) })).toBe(200);
    const out = await ask(srv, 'post', '/api/auth/logout', { at: here, cookie: cookie(mine) });
    expect(setCookies(out).map((l) => [l.split('=')[0], /Domain=([^;]+)/.exec(l)[1], /Expires=Thu, 01 Jan 1970/.test(l)])).toEqual([['koott_staging', here.cookie, true], ['koott_staging_notes', here.cookie, true]]);
    expect(await profile(here, { cookie: cookie(mine) })).toBe(401);
    expect(await profile(there, { cookie: cookie(other) })).toBe(200);
  });

  test('a password change ends both, and the new cookie is this address’s', async () => {
    const [mine, other] = [tokenOf(await login(here, 'client')), tokenOf(await login(there, 'client'))];
    const res = await ask(srv, 'put', '/api/auth/change-password', { at: here, cookie: cookie(mine), body: { currentPassword: OWN, newPassword: NEXT } });
    expect(res.status).toBe(200);
    const fresh = tokenOf(res);
    expect(await profile(here, { cookie: cookie(mine) })).toBe(401);
    expect(await profile(there, { cookie: cookie(other) })).toBe(401);
    expect([await profile(here, { cookie: cookie(fresh) }), await profile(there, { cookie: cookie(fresh) })]).toEqual([200, 401]);
  });

  test('the notes unlock: a name and a domain of its own, and no use there', async () => {
    const token = tokenOf(await login(here, 'therapist'));
    const res = await ask(srv, 'post', '/api/psychologists/private-notes/verify', { at: here, cookie: cookie(token), body: { password: OWN } });
    expect(res.status).toBe(200);
    expect(setCookies(res)).toEqual([expect.stringMatching(new RegExp(`^koott_staging_notes=[^;]+; Max-Age=900; Domain=${here.cookie}; Path=/api/psychologists;`))]);
    const unlock = `koott_staging_notes=${cookiesOf(res).koott_staging_notes}`;
    const { hasValidNotesUnlock } = require('../utils/notesUnlock');
    const thereToken = tokenOf(await login(there, 'therapist'));
    expect(hasValidNotesUnlock({ headers: { cookie: `${cookie(token)}; ${unlock}` } }, id(3))).toBe(true);
    expect(hasValidNotesUnlock({ headers: { cookie: `${cookie(thereToken)}; ${unlock}` } }, id(3))).toBe(false);
  });
});

test('a login that is switched off ends on both', async () => {
  const tokens = [[MAIN, tokenOf(await login(MAIN, 'staff'))], [PORTAL, tokenOf(await login(PORTAL, 'staff'))]];
  fake.reset({ users: fake.rows('users').map((u) => ({ ...u, is_active: false })) });
  globalCache.clear();
  for (const [at, token] of tokens) expect(await profile(at, { cookie: cookie(token) })).toBe(401);
});

describe('a session that names no address, another one, or another name', () => {
  const made = (more) => jwt.sign({ userId: id(1), role: 'operations', iat_ms: Date.now(), ...more }, process.env.JWT_SECRET, { expiresIn: '1h' });
  test.each([['none', {}], ['an unknown one', { site: 'https://evil.example' }], ['the API', { site: MAIN.api }], ['both, as a list', { site: [MAIN.site, PORTAL.site] }], ['the health check’s', { site: 'none' }]])('%s: refused in the cookie and in a header', async (_w, more) => {
    const token = made(more);
    for (const at of [MAIN, PORTAL]) expect([await profile(at, { cookie: cookie(token) }), await profile(at, { bearer: token })]).toEqual([401, 401]);
  });
  test('the usual cookie name is another environment’s, and is not read', async () => {
    const token = tokenOf(await login(MAIN, 'staff'));
    expect(await profile(MAIN, { cookie: `koott_session=${token}` })).toBe(401);
    expect(await profile(MAIN, { cookie: `koott_session=someone-elses; ${cookie(token)}` })).toBe(200);
  });
});

test('where signing in is optional, a session of the other address counts as none', async () => {
  const token = tokenOf(await login(MAIN, 'client'));
  const seenAs = async (at) => {
    await ask(srv, 'post', '/api/analytics/events', { at, cookie: cookie(token), body: { events: [] } });
    return mockBatch.mock.calls.at(-1)[0].userId;
  };
  expect([await seenAs(MAIN), await seenAs(PORTAL)]).toEqual([id(2), null]);
  const { signedInClaims } = require('../utils/sessionCookie');
  const { ownPairsOnly } = require('../utils/sites');
  const claimsAt = (at) => {
    const req = { method: 'GET', path: '/x', headers: { host: at.host, cookie: cookie(token) }, rawHeaders: [] };
    ownPairsOnly(req, {}, () => {});
    return signedInClaims(req);
  };
  expect([(await claimsAt(MAIN)).userId, await claimsAt(PORTAL)]).toEqual([id(2), null]);
});

test('every check of a session goes through verifySession', () => {
  const { runtimeFiles, read } = require('./support/envTestKit.cjs');
  const places = runtimeFiles().filter((f) => /verify\([^;]*JWT_SECRET/.test(read(f)));
  expect(places).toEqual(['utils/sessionCookie.js']);
});
