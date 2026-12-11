/**
 * Story 13.6, requirement 2: one test per remaining row of AD-1's "Express 5 in this code"
 * table, written on Express 4 against the real server.js (support/serverApp.cjs), so the
 * Express, multer and express-rate-limit upgrades must answer every request as today.
 *
 *   - /api/debug/* (named wildcards in Express 5) and the catch-all 404
 *   - a write sent with no body (Express 5 leaves req.body undefined) → today's validation error
 *   - an async handler that throws → the error handler: 500, generic message, no stack.
 *     On Express 4 the request hung (nothing caught the rejected promise), so that test was
 *     `test.failing` until the Express 5 commit flipped it to a normal test.
 *   - uploads (multer 1 → 2): a valid file is accepted; an oversized or wrong-type file refused
 *   - rate limits (express-rate-limit 7 → 8): over the limit from one IP → 429, another IP
 *     is not limited, and behind one proxy hop (trust proxy 1, as server.js) the key is the
 *     visitor's IP: the address the proxy appended, not whatever the client wrote in front.
 *
 * No network: Supabase is in memory, .env is not read, server.js never listens.
 *
 * Story 13.3 (AD-10): every failure body here is now the error envelope
 * { success: false, message, code } (fields callers read, such as `error`, stay); the
 * catch-all 404 no longer echoes the method and URL; the error handler's 500 is
 * { success: false, message: 'Something went wrong', code: 'INTERNAL_ERROR' }.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));

// Each test goes through the whole server.js stack (parsers, limiters, uploads, several
// requests per test); on a busy runner (seen in Linux Docker with 9 workers) Jest's 5 s
// default is too short for that. A real hang still fails, at 30 s.
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/securityNotifications', () => stub()); // the 429 handler's alert e-mail
// /api/tags stands in for any async route handler that throws past its own try/catch
// (435 handlers, none wrapped). Only the handler is the test's; the app, the mount and
// the global error handler are server.js's own.
jest.mock('../routes/tags', () => {
  const router = require('express').Router();
  const asyncThrows = async () => { throw new Error('db password=hunter2 at /srv/internal.js:42'); };
  // The same rejected promise goes back to Express, which sends it to the error handler.
  // The extra .catch only marks it observed (as server.js's unhandledRejection logger did
  // in production on Express 4), so Jest never counts it as a crash.
  router.get('/async-throws', (req, res, next) => { const p = asyncThrows(req, res, next); p.catch(() => {}); return p; });
  router.get('/sync-throws', () => { throw new Error('db password=hunter2 at /srv/internal.js:42'); });
  router.get('/echo-query', (req, res) => res.json(req.query));
  return router;
});

const http = require('http');
const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

let app;
let srv; // the one listening server for this file (support/serverApp.cjs)
const MARKETING_ID = '0e2e0000-0000-4000-8000-0000000000b1';
const marketingToken = () => journey.tokenFor(MARKETING_ID, 'marketing');

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  app = require('./support/serverApp.cjs').loadServer(require);
});
beforeAll(async () => { srv = await require('./support/serverApp.cjs').listen(app); });
afterAll(() => require('./support/serverApp.cjs').close(srv));
afterAll(() => jest.restoreAllMocks());
beforeEach(() => {
  fake.reset({ users: [{ id: MARKETING_ID, email: 'marketing@e2e.test', role: 'marketing', is_active: true }] });
});
afterEach(() => journey.settle());

// Each test talks from its own address, so the in-memory rate limit counters of one test
// never reach another (trust proxy 1: req.ip is the last X-Forwarded-For entry).
let ipSeq = 10;
const nextIp = () => `198.51.100.${ipSeq++}`;
const from = (r, ip = nextIp()) => r.set('X-Forwarded-For', ip);

describe('debug wildcard and the catch-all 404 answer as today', () => {
  const DEBUG_404 = { success: false, error: 'Not found', message: 'Debug endpoints are not available in production', code: 'NOT_FOUND' };

  it.each([
    ['get', '/api/debug/'],
    ['get', '/api/debug/users'],
    ['get', '/api/debug/sessions/abc/2026-12-10'],
    ['post', '/api/debug/seed-availability?x=1'],
    ['delete', '/api/debug/clear-test-data'],
  ])('%s %s → 404 "debug endpoints are not available"', async (method, url) => {
    const res = await from(request(srv)[method](url));
    expect(res.status).toBe(404);
    expect(res.body).toEqual(DEBUG_404);
  });

  it.each([
    ['get', '/api/debug'],
    ['get', '/api/debugx'],
    ['get', '/api/nope?q=1'],
    ['post', '/nothing'],
    ['get', '/'],
    ['delete', '/api/x/y/z'],
  ])('%s %s → the catch-all 404 in the AD-10 envelope (no method or URL echoed)', async (method, url) => {
    const res = await from(request(srv)[method](url));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, message: 'Route not found', code: 'NOT_FOUND' });
  });
});

describe('query strings parse as on Express 4 (qs: nested keys and [] arrays)', () => {
  it('?a[b]=1&ids[]=x&ids[]=y&n=2&n=3 → nested object and arrays', async () => {
    const res = await from(request(srv).get('/api/tags/echo-query?a[b]=1&ids[]=x&ids[]=y&n=2&n=3&q=caf%C3%A9'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ a: { b: '1' }, ids: ['x', 'y'], n: ['2', '3'], q: 'café' });
  });
});

describe('a write sent with no body answers as today (validation error, not a 500)', () => {
  const emailRequired = { success: false, message: 'Email is required', error: null, statusCode: 400, code: 'BAD_REQUEST' };
  const loginInvalid = expect.objectContaining({ error: 'Validation Error', message: 'Please check your input' });
  const phoneInvalid = { success: false, message: 'Please enter a valid mobile number.', code: 'BAD_REQUEST' };

  it.each([
    ['/api/auth/forgot-password', emailRequired],
    ['/api/auth/login', loginInvalid],
    ['/api/phone-verification/send', phoneInvalid],
  ])('POST %s with no body → 400', async (url, body) => {
    const res = await from(request(srv).post(url));
    expect(res.status).toBe(400);
    expect(res.body).toEqual(body);
  });

  it.each([
    ['/api/auth/forgot-password', emailRequired],
    ['/api/phone-verification/send', phoneInvalid],
  ])('POST %s with a body the JSON parser skips (text/plain) → 400', async (url, body) => {
    const res = await from(request(srv).post(url).set('Content-Type', 'text/plain').send('hello'));
    expect(res.status).toBe(400);
    expect(res.body).toEqual(body);
  });

  it('a staff write with no body → its own 400 (POST /api/documents)', async () => {
    const res = await from(request(srv).post('/api/documents').set('Authorization', `Bearer ${marketingToken()}`));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message: 'Give the document a name.', code: 'BAD_REQUEST' });
  });
});

describe('a throwing handler reaches the error handler: 500, generic message, no stack', () => {
  const GENERIC_500 = { success: false, message: 'Something went wrong', code: 'INTERNAL_ERROR' };
  const noInternals = (res) => {
    expect(res.text).not.toMatch(/hunter2|internal\.js|\bat \//);
    expect(res.body.stack).toBeUndefined();
  };

  it('sync throw → 500 generic (Express 4 and 5)', async () => {
    const res = await from(request(srv).get('/api/tags/sync-throws'));
    expect(res.status).toBe(500);
    expect(res.body).toEqual(GENERIC_500);
    noInternals(res);
  });

  // Express 4 never answered this (the rejected promise was lost and the request hung);
  // Express 5 passes it to the error handler.
  it('async throw → 500 generic, no stack or internal text', async () => {
    const res = await from(request(srv).get('/api/tags/async-throws').timeout({ response: 1500, deadline: 2000 }));
    expect(res.status).toBe(500);
    expect(res.body).toEqual(GENERIC_500);
    noInternals(res);
  });
});

// ── uploads ──────────────────────────────────────────────────────────────────
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
const MB = 1024 * 1024;

// From the allowed origin: ALLOWED_ORIGINS is always set since story 13.4a, so the admin
// routes' CSRF check (middleware/csrf.js) applies, as in production.
const upload = (url, buf, filename, contentType, fields = {}) => {
  let r = from(request(srv).post(url).set('Authorization', `Bearer ${marketingToken()}`).set('Origin', 'http://localhost:3000'));
  Object.entries(fields).forEach(([k, v]) => { r = r.field(k, v); });
  return r.attach('file', buf, { filename, contentType });
};

/**
 * A multipart upload with no Content-Length (chunked), as a browser streaming a file can
 * send it: server.js's 5 MB Content-Length check cannot see the size, so multer's own
 * 15 MB limit is what refuses it.
 */
function chunkedUpload(url, buf, filename, contentType, fields = {}) {
  return new Promise((resolve, reject) => {
    const boundary = '----koottUpgradeTest';
    const parts = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('');
    const head = `${parts}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`;
    const req = http.request({
      host: '127.0.0.1', port: srv.address().port, path: url, method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Transfer-Encoding': 'chunked',
        Authorization: `Bearer ${marketingToken()}`,
        Origin: 'http://localhost:3000',
        'X-Forwarded-For': nextIp(),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || 'null') }));
    });
    // The server may answer and stop reading before the whole body is sent.
    req.on('error', (e) => { if (e.code === 'EPIPE' || e.code === 'ECONNRESET') return; reject(e); });
    req.write(head);
    for (let i = 0; i < buf.length; i += MB) req.write(buf.subarray(i, i + MB));
    req.end(`\r\n--${boundary}--\r\n`);
  });
}

describe('uploads accept a valid file and refuse an oversized or wrong-type one', () => {
  describe('POST /api/admin/upload/image (errors go to the global error handler)', () => {
    it('a PNG → 200 with its proxy URL', async () => {
      const res = await upload('/api/admin/upload/image', PNG, 'photo.png', 'image/png');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, bucket: 'profile-pictures' });
      expect(res.body.url).toMatch(/^\/api\/images\/profile-pictures\/[0-9a-f-]{36}\.png$/);
    });

    it('a text file → 500 generic (fileFilter error)', async () => {
      const res = await upload('/api/admin/upload/image', Buffer.from('hello'), 'notes.txt', 'text/plain');
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ success: false, message: 'Something went wrong', code: 'INTERNAL_ERROR' });
    });

    it('over 5 MB with a Content-Length → 413 before the upload is read', async () => {
      const res = await upload('/api/admin/upload/image', Buffer.alloc(6 * MB), 'big.png', 'image/png');
      expect(res.status).toBe(413);
      expect(res.body).toEqual({ success: false, error: 'Request too large', message: 'Request size exceeds 5MB limit', maxSize: '5MB', code: 'PAYLOAD_TOO_LARGE' });
    });

    it('over 15 MB sent chunked → multer\'s limit → 500 generic', async () => {
      const res = await chunkedUpload('/api/admin/upload/image', Buffer.alloc(16 * MB), 'huge.png', 'image/png');
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ success: false, message: 'Something went wrong', code: 'INTERNAL_ERROR' });
    });
  });

  describe('POST /api/documents (the route answers multer errors itself)', () => {
    it('a PNG with a title → 201 and the document row', async () => {
      const res = await upload('/api/documents', PNG, 'id.png', 'image/png', { title: 'ID card' });
      expect(res.status).toBe(201);
      expect(res.body.data.document).toMatchObject({ title: 'ID card', file_name: 'id.png', person_id: MARKETING_ID });
      expect(fake.rows('staff_documents')).toHaveLength(1);
    });

    it('a text file → 400 naming the allowed types', async () => {
      const res = await upload('/api/documents', Buffer.from('hello'), 'notes.txt', 'text/plain', { title: 'Notes' });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, message: 'PDF, Word or image files only.', code: 'BAD_REQUEST' });
      expect(fake.rows('staff_documents')).toHaveLength(0);
    });

    it('over 5 MB with a Content-Length → 413', async () => {
      const res = await upload('/api/documents', Buffer.alloc(6 * MB), 'big.png', 'image/png', { title: 'Big' });
      expect(res.status).toBe(413);
    });

    it('over 15 MB sent chunked → 400 "Files can be up to 15 MB."', async () => {
      const res = await chunkedUpload('/api/documents', Buffer.alloc(16 * MB), 'huge.png', 'image/png', { title: 'Huge' });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, message: 'Files can be up to 15 MB.', code: 'BAD_REQUEST' });
      expect(fake.rows('staff_documents')).toHaveLength(0);
    });
  });
});

// ── rate limits ──────────────────────────────────────────────────────────────
describe('rate limits: per client IP, and the visitor\'s IP behind one proxy hop', () => {
  // The auth limiter (middleware/security.js): 5 failed attempts per 15 minutes per IP + email.
  const AUTH_429 = { success: false, error: 'Too many authentication attempts', message: 'Too many login attempts. Please try again in 15 minutes.', retryAfter: '15 minutes', code: 'RATE_LIMITED' };
  const badLogin = (xff) => request(srv).post('/api/auth/login').set('X-Forwarded-For', xff).send({ email: 'not-an-email', password: 'x' });

  it('the 6th failed login from one IP → 429; a second IP is not limited', async () => {
    const ip = nextIp();
    for (let i = 0; i < 5; i += 1) expect((await badLogin(ip)).status).toBe(400);
    const over = await badLogin(ip);
    expect(over.status).toBe(429);
    expect(over.body).toEqual(AUTH_429);

    const other = await badLogin(nextIp());
    expect(other.status).toBe(400);
  });

  it('behind one proxy hop the key is the visitor\'s IP (the last X-Forwarded-For entry)', async () => {
    const visitor = nextIp();
    // What the client wrote in front changes every time; nginx appends the real address.
    for (let i = 0; i < 5; i += 1) expect((await badLogin(`10.0.0.${i}, ${visitor}`)).status).toBe(400);
    const over = await badLogin(`10.9.9.9, ${visitor}`);
    expect(over.status).toBe(429);

    // A different visitor behind the same proxy, even claiming the first visitor's address
    // in front, has its own count.
    const other = await badLogin(`${visitor}, ${nextIp()}`);
    expect(other.status).toBe(400);
  });

  it('the general limiter answers its own 429 body after 500 failed requests from one IP', async () => {
    const ip = nextIp();
    const miss = () => request(srv).get('/api/no-such-route').set('X-Forwarded-For', ip).set('User-Agent', 'upgrade-test');
    const results = [];
    for (let i = 0; i < 500; i += 1) results.push((await miss()).status);
    expect(new Set(results)).toEqual(new Set([404]));
    const over = await miss();
    expect(over.status).toBe(429);
    expect(over.body).toEqual({ success: false, error: 'Too many requests', message: 'Rate limit exceeded. Please try again later.', retryAfter: '15 minutes', code: 'RATE_LIMITED' });
    expect(over.headers['ratelimit-limit']).toBe('500');
    expect((await request(srv).get('/api/no-such-route').set('X-Forwarded-For', nextIp()).set('User-Agent', 'upgrade-test')).status).toBe(404);
  }, 60000);
});

// ── response headers (helmet 7 → 9, express-rate-limit 7 → 8, CORS) ─────────────
describe('security and rate-limit headers are as today', () => {
  // The CSP directives server.js sets plus helmet's defaults; compared as a set, since
  // helmet 8+ writes the same directives in another order.
  const CSP = ["default-src 'self'", "style-src 'self'", "script-src 'self'", "img-src 'self' data: https:", "connect-src 'self'",
    "font-src 'self'", "object-src 'none'", "media-src 'self'", "frame-src 'none'", "base-uri 'self'", "form-action 'self'",
    "frame-ancestors 'self'", "script-src-attr 'none'", 'upgrade-insecure-requests'];
  const cspOf = (res) => (res.headers['content-security-policy'] || '').split(';').sort();
  const HELMET = {
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'origin-agent-cluster': '?1',
    'referrer-policy': 'no-referrer',
    // helmet 8 raised its default from 180 days (15552000) to 365 days.
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'x-content-type-options': 'nosniff',
    'x-dns-prefetch-control': 'off',
    'x-download-options': 'noopen',
    'x-frame-options': 'SAMEORIGIN',
    'x-permitted-cross-domain-policies': 'none',
    'x-xss-protection': '0',
  };

  it('GET /api/health carries today\'s helmet headers, and no X-Powered-By', async () => {
    const res = await from(request(srv).get('/api/health'));
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject(HELMET);
    expect(cspOf(res)).toEqual([...CSP].sort());
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['cross-origin-embedder-policy']).toBeUndefined();
  });

  it('an allowed origin gets its CORS headers; the general limiter sends draft-6 RateLimit headers', async () => {
    const res = await from(request(srv).get('/api/no-such-route').set('Origin', 'http://localhost:3000'));
    expect(res.status).toBe(404);
    expect(res.headers).toMatchObject({
      ...HELMET,
      'access-control-allow-origin': 'http://localhost:3000',
      'access-control-allow-credentials': 'true',
      'ratelimit-policy': '500;w=900',
      'ratelimit-limit': '500',
      'ratelimit-remaining': '499',
      'ratelimit-reset': '900',
    });
    expect(cspOf(res)).toEqual([...CSP].sort());
    expect(res.headers['x-ratelimit-limit']).toBeUndefined();
  });
});
