/**
 * Parallel AWS story 8.1, criterion 2: the API accepts only its own pairs. The real server.js app
 * with two made-up addresses; every database call is counted, so "refused before anything is read
 * or written" is what is measured. Nobody here is real.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockStub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/securityMonitor', () => mockStub());
jest.mock('../utils/securityNotifications', () => mockStub());
jest.setTimeout(30000);

const http = require('http');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const journey = require('./support/journeyApp.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { MAIN, PORTAL, KEY, ENV, ask, insideFor } = require('./support/twoSites.cjs');

const RELAY = 'made-up-relay-secret-for-tests-0123456789';
const app = loadServer(require, { ...ENV, CONTACT_RELAY_SECRET: RELAY });
const { supabaseAdmin } = require('../config/supabase');
const { SITE_HEADER, KEY_HEADER } = require('../utils/sites');
let srv; let asked;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));
beforeEach(() => {
  fake.reset(journey.seedPeople());
  asked = [jest.spyOn(supabaseAdmin, 'from'), jest.spyOn(supabaseAdmin, 'rpc')];
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(() => jest.restoreAllMocks());

const PUBLIC = '/api/public/reviews';
function refused(res, status) {
  expect(res.status).toBe(status);
  expect(res.body.success).toBe(false);
  expect(res.headers['set-cookie']).toBeUndefined();
  expect(Object.keys(res.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
  expect(res.headers['cache-control']).toBe('no-store');
  asked.forEach((spy) => expect(spy).not.toHaveBeenCalled());
}

describe('its own pair', () => {
  test.each([['main', MAIN], ['portal', PORTAL]])('%s: a page of the site calls its API, and only it may read the answer', async (_n, at) => {
    const res = await ask(srv, 'get', PUBLIC, { at });
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({ 'access-control-allow-origin': at.site, 'access-control-allow-credentials': 'true', vary: expect.stringContaining('Origin') });
    const before = await ask(srv, 'options', '/api/auth/login', { at });
    expect([before.status, before.headers['access-control-allow-origin']]).toEqual([204, at.site]);
  });
  test('the name in capitals is the same name; no page address: as today', async () => {
    expect((await ask(srv, 'get', PUBLIC, { headers: { Host: MAIN.host.toUpperCase() } })).status).toBe(200);
    const res = await ask(srv, 'get', PUBLIC, { origin: null });
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('another page', () => {
  const WRONG = [['the other site', PORTAL.site], ['an unknown site', 'https://evil.example'], ['a look-alike', 'https://www.one.example.evil.example'], ['the site’s twin', 'https://one.example'],
    ['the API itself', MAIN.api], ['plain http', 'http://www.one.example'], ['another port', `${MAIN.site}:8443`], ['a hidden page', 'null'], ['ALLOWED_ORIGINS', ENV.ALLOWED_ORIGINS]];
  test.each(WRONG)('%s is refused on every method, with and without a cookie', async (_what, origin) => {
    for (const cookie of [undefined, `koott_session=${journey.tokenFor(journey.IDS.user, 'client')}`]) {
      for (const method of ['get', 'head', 'options', 'post', 'put', 'patch', 'delete']) {
        const res = await ask(srv, method, '/api/auth/profile', { origin, cookie });
        if (method === 'head') res.body = { success: false }; // a HEAD answer has no body
        refused(res, 403);
      }
    }
  });
  test('a body is not read: even one that is no JSON gets the refusal', async () => {
    refused(await ask(srv, 'post', '/api/auth/login', { origin: PORTAL.site, headers: { 'Content-Type': 'application/json' }, body: '{"broken' }), 403);
  });
  test('no Origin: a write with the cookie needs this site as Referer', async () => {
    const write = (referer) => ask(srv, 'post', '/api/auth/logout', { origin: null, cookie: 'koott_session=x', headers: referer ? { Referer: referer } : {} });
    expect((await write()).status).toBe(403);
    expect((await write(`${PORTAL.site}/profile`)).status).toBe(403);
    expect((await write(`${MAIN.site}/profile`)).status).toBe(200);
  });
});

describe('another name', () => {
  const NAMES = ['evil.example', '10.0.3.17:5001', `${MAIN.host}:443`, `${MAIN.host}.`, `${MAIN.host}.evil.example`, 'www.one.example', 'localhost'];
  test.each(NAMES)('%s: refused, whatever stands in X-Forwarded-Host', async (Host) => {
    refused(await ask(srv, 'get', PUBLIC, { headers: { Host } }), 421);
    refused(await ask(srv, 'get', PUBLIC, { origin: null, headers: { Host, 'X-Forwarded-Host': MAIN.host, Forwarded: `host=${MAIN.host}` } }), 421);
    refused(await ask(srv, 'options', '/api/auth/login', { headers: { Host } }), 421);
  });
  test('a forged X-Forwarded-Host does not move a request to the other address', async () => {
    refused(await ask(srv, 'get', PUBLIC, { at: MAIN, origin: PORTAL.site, headers: { 'X-Forwarded-Host': PORTAL.host } }), 403);
  });
  test('no Host at all (HTTP/1.0) is refused', async () => {
    const { port } = srv.address();
    const first = await new Promise((resolve, reject) => {
      const s = require('net').connect(port, '127.0.0.1', () => s.write(`GET ${PUBLIC} HTTP/1.0\r\n\r\n`));
      s.once('data', (d) => { resolve(String(d).split('\r\n')[0]); s.destroy(); });
      s.once('error', reject);
    });
    expect(first).toContain('421');
  });
  test('the health check gets its answer by number, and nothing else', async () => {
    const by = (method, path) => request(srv)[method](path).set('Host', '10.0.3.17:5001');
    for (const path of ['/health', '/api/health']) {
      const res = await by('get', path);
      expect([res.status, res.body.status]).toEqual([200, 'ok']);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
    for (const [method, path] of [['post', '/health'], ['options', '/health'], ['get', '/health/x'], ['get', '/health/../api/tags'], ['get', '/'], ['get', '/api/tags']]) refused(await by(method, path), 421);
  });
});

describe('the site’s own server', () => {
  const inside = (headers, path = PUBLIC) => request(srv).get(path).set(headers);
  test('with the key and a site of the list it is that address', async () => {
    expect((await inside(insideFor(PORTAL))).status).toBe(200);
    expect((await inside(insideFor(MAIN))).status).toBe(200);
  });
  test.each([
    ['no key', { 'x-koott-site-key': '' }], ['a wrong key of the same length', { 'x-koott-site-key': 'x'.repeat(KEY.length) }], ['the first half of it', { 'x-koott-site-key': KEY.slice(0, 20) }],
    ['a very long key', { 'x-koott-site-key': 'x'.repeat(8000) }], ['a site that is not in the list', { 'x-koott-site': 'https://evil.example' }], ['no site', { 'x-koott-site': '' }], ['an API as the site', { 'x-koott-site': MAIN.api }],
  ])('%s: refused', async (_what, more) => {
    refused(await inside(insideFor(MAIN, more)), 421);
  });
  test('at a public name the two headers say nothing', async () => {
    refused(await ask(srv, 'get', PUBLIC, { at: MAIN, origin: PORTAL.site, headers: { 'x-koott-site': PORTAL.site, 'x-koott-site-key': KEY } }), 403);
    expect((await ask(srv, 'get', PUBLIC, { at: MAIN, headers: { 'x-koott-site': PORTAL.site, 'x-koott-site-key': KEY } })).status).toBe(200);
  });
  test('with no key set here, an empty one opens nothing', async () => {
    process.env.SITE_CALL_SECRET = '';
    try { refused(await inside(insideFor(MAIN, { 'x-koott-site-key': '' })), 421); } finally { process.env.SITE_CALL_SECRET = KEY; }
  });
  test('the key is gone from the request before anything else sees it, and is in no log', async () => {
    const { ownPairsOnly } = require('../utils/sites');
    const logger = require('../utils/logger');
    const cap = logger.capture();
    const seen = [];
    const other = http.createServer((req, res) => {
      res.set = () => res; res.status = (s) => { res.statusCode = s; return res; }; res.json = () => res.end();
      req.path = req.url;
      ownPairsOnly(req, res, () => {});
      seen.push([JSON.stringify([req.headers, req.rawHeaders, req.headersDistinct]), Object.keys(req.headers)]);
      res.end();
    });
    await new Promise((r) => { other.listen(0, '127.0.0.1', r); });
    try {
      for (const headers of [insideFor(MAIN), insideFor(MAIN, { 'x-koott-site': 'https://evil.example' }), { ...insideFor(MAIN), Host: MAIN.host }]) await request(other).get('/x').set(headers);
      expect(seen).toHaveLength(3);
      seen.forEach(([all, names]) => { expect(all).not.toContain(KEY); expect(names).not.toContain(KEY_HEADER); expect(names).not.toContain(SITE_HEADER); });
      expect(cap.text()).toContain('site.refused');
      expect(cap.text()).not.toContain(KEY);
      expect(cap.text()).not.toContain('evil.example');
    } finally { cap.restore(); await close(other); }
  });
});

describe('those who are no page', () => {
  test('Razorpay’s notice reaches its own check, and Google’s return its own', async () => {
    const notice = JSON.stringify({ event: 'made.up' });
    const send = (signature) => ask(srv, 'post', '/api/payment/webhook', { origin: null, headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': signature }, body: notice });
    expect((await send(journey.webhookSignature(notice))).status).toBe(200);
    expect([400, 401]).toContain((await send('0'.repeat(64))).status);
    const back = await ask(srv, 'get', '/api/oauth2/callback?code=x&state=y', { at: PORTAL, origin: null });
    expect([back.status, back.body.code]).toEqual([400, 'OAUTH_STATE_INVALID']);
  });
});

// 500 is the general limit outside production (150 there, as siteCallsLimit.test.js).
test('505 made-up cookies of one visitor through the site’s server close it to that visitor alone', async () => {
  const visit = (visitor, cookie) => request(srv).get('/api/auth/profile').set(insideFor(PORTAL, {
    'x-koott-relay': RELAY, 'x-koott-relay-direct': '1', 'X-Forwarded-For': `203.0.113.9, ${visitor}`, Cookie: `koott_session=${cookie}`,
  }));
  let last;
  for (let i = 0; i < 505; i += 1) last = (await visit('198.18.0.1', `made-up-${i}`)).status;
  expect(last).toBe(429);
  expect((await visit('198.18.0.2', 'made-up')).status).toBe(401);
  expect((await request(srv).get(PUBLIC).set(insideFor(PORTAL, { 'x-koott-relay': RELAY, 'x-koott-relay-direct': '1' }))).status).toBe(200);
});
