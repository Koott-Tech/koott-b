/**
 * Parallel AWS story 8.1, criterion 6 and the public paths: a payment returns to the site of its
 * request; a picture's address cannot climb to another route; what one address keeps for the public
 * says nothing of the other. The real server.js app, two made-up addresses.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockDownload = jest.fn(async () => ({ data: new Blob(['picture']), error: null }));
jest.mock('../utils/storage', () => ({ ...jest.requireActual('../utils/storage'), download: (...a) => mockDownload(...a) }));

const fake = require('./support/fakeSupabase.cjs');
const journey = require('./support/journeyApp.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { MAIN, PORTAL, ENV, ask, insideFor, setCookies } = require('./support/twoSites.cjs');

const app = loadServer(require, ENV);
const { getRazorpayConfig } = require('../config/razorpay');
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));
beforeEach(() => {
  fake.reset(journey.seedPeople());
  mockDownload.mockClear();
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(() => jest.restoreAllMocks());

describe('where a payment returns to', () => {
  const pages = (site) => { const c = getRazorpayConfig(site); return [c.successUrl, c.failureUrl]; };
  afterEach(() => { delete process.env.RAZORPAY_SUCCESS_URL; delete process.env.RAZORPAY_FAILURE_URL; });
  test('with a list: the site of the request, whatever the settings say', () => {
    Object.assign(process.env, { RAZORPAY_SUCCESS_URL: 'https://old.example/ok', RAZORPAY_FAILURE_URL: 'https://old.example/no' });
    for (const { site } of [MAIN, PORTAL]) expect(pages(site)).toEqual([`${site}/payment/success`, `${site}/payment/failure`]);
    expect(pages(null)).toEqual(['https://old.example/ok', 'https://old.example/no']);
  });
  test('without one: the settings, else FRONTEND_URL', () => {
    expect(pages()).toEqual([`${ENV.FRONTEND_URL}/payment/success`, `${ENV.FRONTEND_URL}/payment/failure`]);
  });
  test('an order asks for the pages of its request’s site', () => {
    const src = require('./support/envTestKit.cjs').read('controllers/paymentController.js');
    expect(src).toMatch(/getRazorpayConfig\(require\('\.\.\/utils\/sites'\)\.siteAddress\(req\)\);\s+const razorpay = getRazorpayInstance\(\)/);
  });
});

describe('a picture’s address', () => {
  const get = (path) => ask(srv, 'get', path, { cookie: `koott_session=${journey.tokenFor(journey.IDS.user, 'client')}` });
  test.each([
    '/api/images/x/%2e%2e%2f%2e%2e%2fauth/profile', '/api/images/x/%2E%2E/%2E%2E/auth/profile', '/api/images/blog-images/..%2f..%2fauth/profile', '/api/images/blog-images/a%2f..%2f..%2fb',
    '/api/images/blog-images/%252e%252e%252f%252e%252e%252fauth/profile', '/api/images/blog-images/..%5c..%5cauth%5cprofile', '/api/images/session-attachments/%2e%2e%2f%2e%2e%2fauth/profile', '/api/images/x/%2e%2e%2f%zz',
  ])('%s: 404, and nothing is fetched or sent on', async (path) => {
    // As it stands: a client library would tidy the path first.
    const res = await new Promise((resolve, reject) => {
      require('http').get({ host: '127.0.0.1', port: srv.address().port, path, headers: { Host: MAIN.host } }, (r) => { r.resume(); resolve(r); }).on('error', reject);
    });
    expect([res.statusCode, res.headers.location]).toEqual([404, undefined]);
    expect(mockDownload).not.toHaveBeenCalled();
  });
  test('others are as before', async () => {
    expect((await get('/api/images/blog-images/2026/a..b%20c.png')).status).toBe(200);
    expect(mockDownload).toHaveBeenLastCalledWith('blog-images', '2026/a..b c.png');
    expect((await get('/api/images/x/a.png')).status).toBe(403);
    expect((await get('/api/images/blog-images/%zz')).status).toBe(400);
  });
});

test('a public answer kept in memory carries no page address and no cookie of whoever asked first', async () => {
  const path = '/api/public/reviews';
  const first = await ask(srv, 'get', path, { at: MAIN, cookie: 'koott_session=made-up' });
  const second = await ask(srv, 'get', path, { at: PORTAL });
  expect([first.headers['access-control-allow-origin'], second.headers['access-control-allow-origin']]).toEqual([MAIN.site, PORTAL.site]);
  expect(second.body).toEqual(first.body);
  [first, second].forEach((r) => { expect(r.headers.vary).toContain('Origin'); expect(setCookies(r)).toEqual([]); });
  const inside = await require('supertest')(srv).get(path).set(insideFor(PORTAL));
  expect(inside.headers['access-control-allow-origin']).toBeUndefined();
});
