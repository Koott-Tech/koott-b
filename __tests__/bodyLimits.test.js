/**
 * Story 5.9, criterion 5 and its part of 6: how large a request body may be (middleware/bodyLimits.js).
 *
 *   - Every route that takes a body without a sign-in is in the one list; a new one that is not is
 *     named here by file and line.
 *   - Without a sign-in a body over 100 KB (or the route's own limit) is refused with 413 before it is
 *     read in full, whether its length is stated or it comes in pieces.
 *   - Razorpay's notices keep 5 MB and their exact bytes, and are read as JSON only when signed.
 *   - A signed-in client is held to the same 100 KB, sent or opened: anyone can become one.
 *   - For staff and therapists everything up to 5 MB is taken as before (the voice intro: 10 MB,
 *     files on four addresses: 15 MB), and nothing larger. Large saves become objects one at a time, and a slow sender holds nobody. A large
 *     body for a signed-in route is not read before the session is checked.
 *   - Files over 1 MB wait for each other, and so do visitors' large forms, in lines of their own.
 *   - Without a sign-in, and from a client, a body holds at most 5,000 values.
 *
 * The real server.js on the in-memory database. Made-up data, no network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/securityNotifications', () => require('./support/fakeSupabase.cjs').stubModule());
jest.mock('express-rate-limit', () => Object.assign(() => (_req, _res, next) => next(), { ipKeyGenerator: jest.requireActual('express-rate-limit').ipKeyGenerator })); // the limits per hour have their own tests

const crypto = require('crypto');
const http = require('http');
const net = require('net');
const zlib = require('zlib');
const { watchRoutes, routesOf } = require('./support/routeList.cjs');
watchRoutes(require);
const fake = require('./support/fakeSupabase.cjs');
const journey = require('./support/journeyApp.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const app = loadServer(require);
const { authenticateToken } = require('../middleware/auth');
const { PUBLIC_LIMIT, PUBLIC_ROUTES, SIGNED_IN_LIMIT, SIGNED_IN_ROUTES, ruleFor } = require('../middleware/bodyLimits');
const { globalCache } = require('../utils/cache');
const emailService = require('../utils/emailService');

const KB = 1024;
const MB = 1024 * KB;
const ADMIN = '05090000-0000-4000-8000-000000000001';
const CLIENT = '05090000-0000-4000-8000-000000000002';
const THERAPIST = '05090000-0000-4000-8000-000000000003';

let srv;
let came = 0;
const sockets = new Set();
const later = global.setTimeout; // some tests watch the timers of the code
const pause = (ms) => new Promise((r) => { later(r, ms); });
/**
 * Until koott-b has done all it can with what was sent: both ends are in this process, so when no
 * byte moved in 20 rounds of its loop, what is not answered waits. However busy the machine is.
 */
const settled = async () => {
  const moved = () => [came, sockets.size, ...[...sockets].map((x) => x.bytesRead + x.bytesWritten)].join();
  let before;
  for (let quiet = 0; quiet < 20; quiet += 1) {
    const now = moved();
    if (now !== before) quiet = 0;
    before = now;
    await pause(5);
  }
};
/** Until `n` requests of this test have come in, and koott-b has done with them what it can. */
const arrived = async (n) => {
  while (came < n) await pause(5);
  await settled();
};
/** Until koott-b knows of these that they left. */
const left = async (held) => {
  const ports = new Set(held.map(({ req }) => req.socket?.localPort));
  held.forEach(({ req }) => req.destroy());
  while ([...sockets].some((x) => ports.has(x.remotePort))) await pause(5);
  await settled();
};
beforeAll(async () => {
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  srv = await listen(app);
  srv.on('request', () => { came += 1; });
  srv.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
});
afterAll(() => { jest.restoreAllMocks(); srv.closeAllConnections(); return close(srv); });
// The lines in middleware/bodyLimits.js outlive a test: a failed one gives its places back too.
afterEach(async () => {
  if (jest.isMockFunction(global.setTimeout)) global.setTimeout.mockRestore();
  sockets.forEach((socket) => socket.destroy());
  while (sockets.size) await pause(5);
  await pause(5);
});
beforeEach(() => {
  came = 0;
  globalCache.clear();
  fake.reset({
    users: [
      { id: ADMIN, email: 'admin@body.test', role: 'admin', is_active: true },
      { id: CLIENT, email: 'client@body.test', role: 'client', is_active: true },
    ],
    clients: [{ id: 'c-509', user_id: CLIENT, first_name: 'Test' }],
    psychologists: [{ id: THERAPIST, email: 't@body.test', first_name: 'Test', last_name: 'Therapist', is_active: true }],
    blogs: [],
  });
});

/**
 * One request over a plain socket. `body`: its bytes. `pieces`: sent chunked, with no length stated;
 * `open`: and never ended, so an answer proves that koott-b did not wait for the rest.
 */
function send(path, { method = 'POST', headers = {}, body = Buffer.alloc(0), pieces = false, open = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: srv.address().port, method, path, agent: false,
      headers: { 'content-type': 'application/json', ...(pieces ? {} : { 'content-length': body.length }), ...headers },
    }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString();
        let json;
        try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
        resolve({ status: res.statusCode, body: json, text });
        req.destroy();
      });
    });
    let answered = false;
    req.on('response', () => { answered = true; });
    req.on('error', (e) => { if (!answered) reject(e); });
    if (!pieces) { if (open) { req.write(body); return; } req.end(body); return; }
    for (let at = 0; at < body.length; at += 16 * KB) req.write(body.subarray(at, at + 16 * KB));
    if (!open) req.end();
  });
}
const signedInAs = (userId, role) => ({ authorization: `Bearer ${journey.tokenFor(userId, role)}` });
const admin = () => ({ ...signedInAs(ADMIN, 'admin'), origin: 'http://localhost:3000' });
/** A JSON object of exactly `size` bytes. */
const jsonOf = (size, extra = {}) => {
  const bare = Buffer.byteLength(JSON.stringify({ ...extra, filler: '' }));
  return Buffer.from(JSON.stringify({ ...extra, filler: 'x'.repeat(size - bare) }));
};
const REFUSED = (max) => ({
  success: false, error: 'Request too large', message: `Request size exceeds ${max} limit`, maxSize: max, code: 'PAYLOAD_TOO_LARGE',
});
const label = (max) => (max < MB ? `${max / KB}KB` : `${max / MB}MB`);
const pathOf = (route) => route.replace(/:\w+/g, 'x');

const writes = routesOf(app).filter((r) => !['GET', 'HEAD'].includes(r.method) && r.path !== '/api/images/.*');
// server.js counts requests to some paths ahead of their routes; those entries answer nothing.
const limitsOnly = (r) => r.chain[r.chain.length - 1].length === 3;
const signedOut = writes.filter((r) => !r.chain.includes(authenticateToken) && !limitsOnly(r));

describe('the list', () => {
  const wrong = (routes) => routes
    .filter((r) => r.method !== 'POST' || !PUBLIC_ROUTES.some((p) => p.path === r.path))
    .map((r) => `${r.at}: ${r.method} ${r.path} takes a body without a sign-in and has no limit in middleware/bodyLimits.js`);

  it('finds the routes there are', () => {
    expect(PUBLIC_LIMIT).toBe(102400);
    expect(writes.length).toBeGreaterThan(200);
    expect(signedOut.length).toBe(PUBLIC_ROUTES.length);
    expect(signedOut.find((r) => r.path === '/api/payment/webhook').at).toMatch(/^routes\/payment\.js:\d+$/);
  });

  it('holds every route that takes a body without a sign-in', () => {
    expect(wrong(signedOut)).toEqual([]);
  });

  it('names a new one by its file and line', () => {
    const express = require('express');
    const extra = express();
    extra.post('/api/new-form', (_req, res) => res.end());
    expect(wrong(routesOf(extra))).toEqual([
      expect.stringMatching(/^__tests__\/bodyLimits\.test\.js:\d+: POST \/api\/new-form takes a body without a sign-in/),
    ]);
  });

  it('names no route that is gone, or that takes a sign-in, and gives a reason for every other limit', () => {
    PUBLIC_ROUTES.forEach((p) => expect(signedOut.map((r) => r.path)).toContain(p.path));
    SIGNED_IN_ROUTES.forEach((p) => expect(writes.some((r) => r.path === p.path && r.chain.includes(authenticateToken))).toBe(true));
    [...PUBLIC_ROUTES, ...SIGNED_IN_ROUTES].filter((p) => p.max).forEach((p) => expect(p.reason.length).toBeGreaterThan(30));
  });

  it('gives every signed-in route 5 MB or more', () => {
    const small = writes.filter((r) => r.chain.includes(authenticateToken)).filter((r) => {
      const rule = ruleFor({ method: r.method, path: pathOf(r.path) });
      return !rule.signedIn || rule.max < 5 * MB;
    });
    expect(small.map((r) => `${r.at}: ${r.method} ${r.path}`)).toEqual([]);
  });
});

describe.each(PUBLIC_ROUTES.filter((r) => !r.ownParser))('signed out: POST $path', ({ path, max = PUBLIC_LIMIT }) => {
  const url = pathOf(path);

  it('refuses a stated length over its limit, before any of it is sent', async () => {
    const res = await send(url, { headers: { 'content-length': max + 1 }, open: true });
    expect(res.status).toBe(413);
    expect(res.body).toEqual(REFUSED(label(max)));
  });

  it('refuses a body in pieces as soon as it passes the limit', async () => {
    const signature = path === '/api/payment/webhook' ? { 'x-razorpay-signature': 'ab' } : {};
    const res = await send(url, { headers: signature, pieces: true, open: true, body: jsonOf(max + 200 * KB) });
    expect(res.status).toBe(413);
    expect(res.body).toEqual(REFUSED(label(max)));
  });

  it('takes a body of exactly its limit', async () => {
    expect((await send(url, { body: jsonOf(max) })).status).not.toBe(413);
    expect((await send(url, { body: jsonOf(max), pieces: true })).status).not.toBe(413);
  });
});

describe('signed out: other ways to a large body', () => {
  it.each([['/API/Auth/Login'], ['/api/auth/login/']])('%s is the same route', async (url) => {
    expect((await send(url, { body: jsonOf(PUBLIC_LIMIT + 1) })).status).toBe(413);
  });

  it('another path that begins or ends like a public one keeps its own limit', () => {
    const { ruleFor, SIGNED_IN_LIMIT } = require('../middleware/bodyLimits');
    const maxOf = (path) => ruleFor({ method: 'POST', path }).max;
    expect(maxOf('/api/careers/slug/nurse/apply')).toBe(PUBLIC_LIMIT);
    ['/api/auth/login/more', '/api/careers/slug/nurse/apply/notes', '/api/careers/slug//apply', '/x/api/auth/login', '/api/auth', '/']
      .forEach((path) => expect([path, maxOf(path)]).toEqual([path, SIGNED_IN_LIMIT]));
  });

  it('a small compressed body that opens to a large one', async () => {
    const body = zlib.gzipSync(jsonOf(4 * MB));
    expect(body.length).toBeLessThan(PUBLIC_LIMIT);
    const res = await send('/api/auth/login', { body, headers: { 'content-encoding': 'gzip' } });
    expect(res.status).toBe(413);
    expect(res.body).toEqual(REFUSED('100KB'));
  });

  it.each([['multipart/form-data; boundary=x'], ['application/octet-stream'], ['text/plain']])('a type nothing reads, in pieces: %s', async (type) => {
    const res = await send('/api/auth/login', { body: Buffer.alloc(300 * KB, 'x'), pieces: true, headers: { 'content-type': type } });
    expect(res.status).toBe(413);
  });

  it('a visit counter\'s text/plain is still read by its route', async () => {
    const res = await send('/api/analytics/events', { body: Buffer.from('{"events":[]}'), pieces: true, headers: { 'content-type': 'text/plain' } });
    expect(res.status).toBe(202);
    const over = await send('/api/analytics/events', { body: Buffer.alloc(300 * KB, ' '), pieces: true, open: true, headers: { 'content-type': 'text/plain' } });
    expect(over.status).toBe(413);
  });

  it('a GET with a body', async () => {
    expect((await send('/api/public/tax', { method: 'GET', body: jsonOf(PUBLIC_LIMIT + 1) })).status).toBe(413);
  });

  it('a signed-in session does not raise the limit of a route that takes visitors', async () => {
    expect((await send('/api/leads/inbound', { body: jsonOf(PUBLIC_LIMIT + 1), headers: admin() })).status).toBe(413);
  });
});

describe('a signed-in route, signed out', () => {
  it.each([['/api/blogs/admin'], ['/api/finance/receipts/send-email'], ['/api/messages/conversations'], ['/api/no-such-route']])(
    '%s: its 401, and the large body is not waited for',
    async (url) => {
      const res = await send(url, { body: jsonOf(300 * KB), pieces: true, open: true });
      expect(res.status).toBe(401);
      const stated = await send(url, { headers: { 'content-length': 4 * MB }, open: true });
      expect(stated.status).toBe(401);
    },
  );

  it('its 401 also for a small compressed body, which is not opened', async () => {
    // Opening it would fail: it is not gzip.
    const res = await send('/api/blogs/admin', { body: Buffer.from('not gzip'), headers: { 'content-encoding': 'gzip' } });
    expect(res.status).toBe(401);
  });

  it('an ended session is told so, not that the body is too large', async () => {
    const res = await send('/api/blogs/admin', { body: jsonOf(300 * KB), headers: { authorization: 'Bearer not-a-session' } });
    expect(res.status).toBe(401);
  });

  it('a small body still gets the route\'s own 401', async () => {
    expect((await send('/api/blogs/admin', { body: jsonOf(1 * KB) })).status).toBe(401);
  });
});

describe('signed in: every save as before', () => {
  const save = (url, value, opts = {}) => send(url, { body: Buffer.from(JSON.stringify(value)), headers: admin(), ...opts });

  it.each([[false], [true]])('a blog article of nearly 5 MB (in pieces: %s) is stored whole', async (pieces) => {
    const content = 'ക്ഷേമം '.repeat(240000); // Malayalam, 4.8 MB as UTF-8
    const res = await save('/api/blogs/admin', { title: 'A long article', content }, { pieces });
    expect(res.status).toBe(201);
    expect(fake.rows('blogs')[0].content).toBe(content);
  });

  it('a payout receipt by email reaches the mail service with its exact PDF', async () => {
    const sent = jest.spyOn(emailService, 'sendCustomEmail').mockResolvedValue({ success: true });
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3.6 * MB, 7)]);
    const res = await save('/api/finance/receipts/send-email', {
      to: 'therapist@body.test', recipientName: 'Test', template: 'payoutReceipt', receiptNo: '1', fileName: 'r.pdf',
      pdfBase64: `data:application/pdf;base64,${pdf.toString('base64')}`,
    });
    expect(res.status).toBe(200);
    expect(sent.mock.calls[0][0].attachments[0].content.equals(pdf)).toBe(true);
    sent.mockRestore();
  });

  it('a therapist profile with 4 MB of text', async () => {
    const description = 'a'.repeat(4 * MB);
    const res = await save(`/api/admin/psychologists/${THERAPIST}`, { description }, { method: 'PUT' });
    expect(res.status).toBe(200);
    expect(fake.rows('psychologists')[0].description).toBe(description);
  });

  it('5 MB is taken, one byte more is refused as before', async () => {
    expect((await send('/api/blogs/admin', { body: jsonOf(SIGNED_IN_LIMIT), headers: admin() })).status).toBe(400); // no title
    const res = await send('/api/blogs/admin', { body: jsonOf(SIGNED_IN_LIMIT + 1), headers: admin() });
    expect(res.status).toBe(413);
    expect(res.body).toEqual(REFUSED('5MB'));
  });

  it('5 MB in pieces no longer passes the limit: JSON and a file', async () => {
    const res = await send('/api/blogs/admin', { body: jsonOf(5.5 * MB), headers: admin(), pieces: true, open: true });
    expect(res.status).toBe(413);
    expect(res.body).toEqual(REFUSED('5MB'));
    const file = Buffer.concat([
      Buffer.from('--x\r\ncontent-disposition: form-data; name="image"; filename="a.png"\r\ncontent-type: image/png\r\n\r\n'),
      Buffer.alloc(5.5 * MB), Buffer.from('\r\n--x--\r\n'),
    ]);
    const upload = await send('/api/assessments/admin/upload-image', {
      body: file, pieces: true, headers: { ...admin(), 'content-type': 'multipart/form-data; boundary=x' },
    });
    expect(upload.status).toBe(413);
  });

  it('the voice intro in pieces takes 10 MB and no more than the room around it', async () => {
    const audio = (size) => Buffer.concat([
      Buffer.from('--x\r\ncontent-disposition: form-data; name="file"; filename="a.mp3"\r\ncontent-type: audio/mpeg\r\n\r\nID3'),
      Buffer.alloc(size - 3, 1), Buffer.from('\r\n--x--\r\n'),
    ]);
    const headers = { ...admin(), 'content-type': 'multipart/form-data; boundary=x' };
    expect((await send('/api/admin/upload/audio', { body: audio(10 * MB), headers, pieces: true })).status).toBe(200);
    const res = await send('/api/admin/upload/audio', { body: audio(10 * MB + 1), headers, pieces: true });
    expect([res.status, res.body.code]).toEqual([400, 'FILE_TOO_LARGE']);
  });
});

describe('a signed-in client', () => {
  const client = () => ({ ...signedInAs(CLIENT, 'client'), origin: 'http://localhost:3000' });
  const URL = '/api/coupons/validate';
  const save = (size) => jsonOf(size, { code: 'NO-SUCH-CODE', amount: 100 });

  it('100 KB is read as before', async () => {
    for (const pieces of [false, true]) {
      expect([401, 413, 500, 503]).not.toContain((await send(URL, { body: save(PUBLIC_LIMIT), headers: client(), pieces })).status);
    }
  });

  it.each([[URL], ['/api/x']])('%s: over 100 KB is refused, and not waited for', async (url) => {
    const stated = await send(url, { headers: { ...client(), 'content-length': PUBLIC_LIMIT + 1 }, open: true });
    expect([stated.status, stated.body]).toEqual([413, REFUSED('100KB')]);
    const pieces = await send(url, { body: save(300 * KB), headers: client(), pieces: true, open: true });
    expect([pieces.status, pieces.body]).toEqual([413, REFUSED('100KB')]);
  });

  it('a small compressed body that opens to a large one', async () => {
    const list = `[${'{},'.repeat(1.6 * MB)}{}]`;
    for (const pieces of [false, true]) {
      const res = await send('/api/x', { body: zlib.gzipSync(list), headers: { ...client(), 'content-encoding': 'gzip' }, pieces });
      expect([res.status, res.body]).toEqual([413, REFUSED('100KB')]);
    }
  });

  it('a role nobody knows is held to the same', async () => {
    fake.reset({ users: [{ id: CLIENT, email: 'c@body.test', role: 'guest', is_active: true }] });
    expect((await send('/api/x', { headers: { ...signedInAs(CLIENT, 'guest'), 'content-length': PUBLIC_LIMIT + 1 }, open: true })).status).toBe(413);
  });
});

describe('large saves of staff and therapists', () => {
  const therapist = (n = 0) => signedInAs(`05090000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`, 'psychologist');
  const article = (size) => jsonOf(size, { title: 'An article', content: 'x' });
  beforeEach(() => fake.reset({
    users: [{ id: ADMIN, email: 'admin@body.test', role: 'admin', is_active: true }],
    psychologists: Array.from({ length: 30 }, (_, n) => ({ id: `05090000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`, email: `t${n}@body.test`, first_name: 'T', last_name: 'T', is_active: true })),
    blogs: [],
  }));
  /** A 1 MB save that never sends its last byte. One that is refused sends less: an answer can be lost while the rest still goes out. */
  const heldBack = (n, bytes = MB - 1) => {
    const req = http.request({ host: '127.0.0.1', port: srv.address().port, method: 'POST', path: '/api/x', agent: false, headers: { 'content-type': 'application/json', 'content-length': MB, ...therapist(n) } });
    const answer = new Promise((done) => { req.on('response', (res) => { res.resume(); done([res.statusCode, res.headers['retry-after']]); }); req.on('error', () => done(['gone'])); });
    req.write(Buffer.alloc(bytes, ' '));
    return { req, answer };
  };

  it.each([
    ['wide', () => `[${'{},'.repeat(1.6 * MB)}{}]`],
    ['deep', () => '['.repeat(4 * MB)],
    ['numbers', () => `[${'1,'.repeat(2 * MB)}1]`],
    ['behind a text that ends in a backslash', () => `["\\\\",${'{},'.repeat(1 * MB)}{}]`],
  ])('%s JSON with more values than any save is refused before anything is made of it', async (_, make) => {
    const body = Buffer.from(make());
    const parse = jest.spyOn(JSON, 'parse');
    for (const [b, more] of [[body, {}], [zlib.gzipSync(body), { 'content-encoding': 'gzip' }]]) {
      const res = await send('/api/blogs/admin', { body: b, headers: { ...admin(), ...more } });
      expect(res.status).toBe(413);
      expect(res.body.message).toBe('Request holds more than 100,000 values');
    }
    expect(parse.mock.calls.some(([text]) => String(text).length > MB)).toBe(false);
    parse.mockRestore();
  });

  it('commas and brackets inside a text are not values', async () => {
    const content = 'one, two, [three], {four}, a 5" screen, a \\ and '.repeat(40000); // an odd number of quotes
    const res = await send('/api/blogs/admin', { body: Buffer.from(JSON.stringify({ title: 'Commas', content })), headers: admin() });
    expect(res.status).toBe(201);
    expect(fake.rows('blogs')[0].content).toBe(content);
  });

  it('the size counts once it is opened: 5 MB is taken, more is refused', async () => {
    const zipped = (size) => send('/api/blogs/admin', { body: zlib.gzipSync(article(size)), headers: { ...admin(), 'content-encoding': 'gzip' } });
    expect((await zipped(SIGNED_IN_LIMIT)).status).toBe(201);
    const over = await zipped(SIGNED_IN_LIMIT + 1);
    expect([over.status, over.body]).toEqual([413, REFUSED('5MB')]);
  });

  it('another alphabet\'s bytes, in which the values cannot be counted, are refused when large', async () => {
    const utf16 = Buffer.from(article(300 * KB).toString(), 'utf16le');
    const res = await send('/api/blogs/admin', { body: utf16, headers: { ...admin(), 'content-type': 'application/json; charset=utf-16le' } });
    expect(res.status).toBe(415);
    expect((await send('/api/blogs/admin', { body: article(300 * KB), headers: { ...admin(), 'content-type': 'application/json; charset=UTF-8' } })).status).toBe(201);
  });

  it('what is wrong with a large save gets the same answer as before', async () => {
    const post = (body, headers) => send('/api/blogs/admin', { body: Buffer.from(body), headers: { ...admin(), ...headers } });
    expect((await post(`{not json ${'x'.repeat(200 * KB)}`)).status).toBe(500);
    expect((await post(`"${'x'.repeat(200 * KB)}"`)).status).toBe(500);
    const form = await post(`title=A+form&content=${'x'.repeat(200 * KB)}`, { 'content-type': 'application/x-www-form-urlencoded' });
    expect(form.status).toBe(201);
    expect(fake.rows('blogs')[0]).toMatchObject({ title: 'A form', content: 'x'.repeat(200 * KB) });
  });

  it('one very slow therapist holds nobody: a payout receipt behind her is sent at once', async () => {
    const sent = jest.spyOn(emailService, 'sendCustomEmail').mockResolvedValue({ success: true });
    const slow = Array.from({ length: 6 }, () => heldBack(1)); // two are read, four wait
    await settled();
    expect((await heldBack(1, KB).answer)).toEqual([503, '10']); // her seventh is told to come again
    const from = Date.now();
    const res = await send('/api/finance/receipts/send-email', { headers: admin(), body: Buffer.from(JSON.stringify({ to: 't@body.test', template: 'payoutReceipt', receiptNo: '1', pdfBase64: Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3 * MB, 7)]).toString('base64') })) });
    expect(res.status).toBe(200);
    expect(Date.now() - from).toBeLessThan(1500);
    slow.forEach(({ req }) => req.destroy());
    sent.mockRestore();
  });

  it('a save whose handler waits for others ends its turn after 3 seconds; until then the next one waits', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    let finish;
    const sent = jest.spyOn(emailService, 'sendCustomEmail').mockImplementation(() => new Promise((r) => { finish = r; }));
    const receipt = send('/api/finance/receipts/send-email', { headers: admin(), body: Buffer.from(JSON.stringify({ to: 't@body.test', template: 'payoutReceipt', receiptNo: '1', pdfBase64: Buffer.alloc(300 * KB, 7).toString('base64') })) });
    while (!finish) await pause(20);
    let stored = false;
    const next = send('/api/blogs/admin', { body: article(300 * KB), headers: admin() }).then((r) => { stored = true; return r; });
    await settled();
    expect(stored).toBe(false);
    expect((await send('/api/blogs/admin', { body: article(50 * KB), headers: admin(), pieces: true })).status).toBe(201); // small: no turn
    expect(stored).toBe(false);
    timers.mock.calls.filter(([, ms]) => ms === 3000).forEach(([end]) => end());
    timers.mockRestore();
    expect((await next).status).toBe(201);
    finish({ success: true });
    expect((await receipt).status).toBe(200);
    sent.mockRestore();
  });

  it('ten slow therapists hold nobody either: finance and admin keep places and a waiting room of their own', async () => {
    const sent = jest.spyOn(emailService, 'sendCustomEmail').mockResolvedValue({ success: true });
    const slow = Array.from({ length: 10 }, (_, n) => [heldBack(n), heldBack(n), heldBack(n)]).flat(); // six are read, 24 wait
    await arrived(30);
    expect(await heldBack(11, KB).answer).toEqual([503, '10']);
    const from = Date.now();
    const receipt = Buffer.from(JSON.stringify({ to: 't@body.test', template: 'payoutReceipt', receiptNo: '1', pdfBase64: Buffer.alloc(3 * MB, 7).toString('base64') }));
    const all = await Promise.all([1, 2, 3].map(() => send('/api/finance/receipts/send-email', { headers: admin(), body: receipt })));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(Date.now() - from).toBeLessThan(2500);
    await left(slow);
    sent.mockRestore();
  });

  it('a small save never waits, and every place is given back', async () => {
    const slow = [1, 2, 3].flatMap((n) => [heldBack(n), heldBack(n)]); // all six places of therapists
    await settled();
    const large = send('/api/x', { body: article(300 * KB), headers: therapist(4) });
    expect((await send('/api/x', { body: article(50 * KB), headers: therapist(4) })).status).toBe(404);
    expect(await Promise.race([large, settled()])).toBeUndefined(); // it waits for a place
    slow[0].req.destroy();
    expect((await large).status).toBe(404);
    await left(slow);
    const all = await Promise.all(Array.from({ length: 24 }, (_, n) => send('/api/x', { body: article(MB), headers: therapist(n), pieces: n % 2 === 0 })));
    expect([...new Set(all.map((r) => r.status))]).toEqual([404]);
  });

  it('a sender that takes over two minutes is told so', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    const slow = heldBack(1);
    await settled();
    const [end] = timers.mock.calls.find(([, ms]) => ms === 120000);
    timers.mockRestore();
    end();
    expect((await slow.answer)[0]).toBe(408);
  });
});

describe('files up to 15 MB', () => {
  const T = (n) => `05090000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
  const therapist = (n = 0) => signedInAs(T(n), 'psychologist');
  const URL = '/api/psychologists/upload/file';
  const MULTIPART = { 'content-type': 'multipart/form-data; boundary=x' };
  const field = (name, value) => `--x\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const form = (size, type = 'application/pdf', before = '') => Buffer.concat([
    Buffer.from(`${before}--x\r\ncontent-disposition: form-data; name="file"; filename="a.bin"\r\ncontent-type: ${type}\r\n\r\n%PDF-1.4`),
    Buffer.alloc(size - 8, 7), Buffer.from('\r\n--x--\r\n'),
  ]);
  const small = form(10 * KB);
  beforeEach(() => fake.reset({
    users: [{ id: ADMIN, email: 'admin@body.test', role: 'admin', is_active: true }, { id: CLIENT, email: 'client@body.test', role: 'client', is_active: true }],
    psychologists: Array.from({ length: 30 }, (_, n) => ({ id: T(n), email: `t${n}@body.test`, first_name: 'T', last_name: 'T', is_active: true })),
    tasks: [{ id: T(0), title: 'A task', status: 'open', created_by: ADMIN }],
  }));
  /** A large file whose last bytes never come. */
  const heldBack = (n) => {
    const req = http.request({ host: '127.0.0.1', port: srv.address().port, method: 'POST', path: URL, agent: false, headers: { ...MULTIPART, 'content-length': 15 * MB, ...therapist(n) } });
    const answer = new Promise((done) => { req.on('response', (res) => { res.resume(); done([res.statusCode, res.headers['retry-after']]); }); req.on('error', () => done(['gone'])); });
    req.write(small.subarray(0, 5 * KB));
    return { req, answer };
  };

  it.each([
    ['/api/admin/upload/image', 200, admin, 'image/png', ''],
    [URL, 200, therapist, 'application/pdf', ''],
    [`/api/tasks/${T(0)}/attachments`, 201, admin, 'application/pdf', ''],
    ['/api/documents', 201, admin, 'application/pdf', field('title', 'ID') + field('kind', 'other')],
  ])('%s takes 15 MB, whole and in pieces, and not one byte more', async (url, status, who, type, before) => {
    for (const pieces of [false, true]) {
      const res = await send(url, { body: form(15 * MB, type, before), headers: { ...who(), ...MULTIPART }, pieces });
      expect([res.status, res.text.slice(0, 200)]).toEqual([status, expect.any(String)]);
      const more = await send(url, { body: form(15 * MB + 1, type, before), headers: { ...who(), ...MULTIPART }, pieces });
      expect([more.status, more.body]).toEqual([413, REFUSED('15MB')]);
    }
    const over = await send(url, { headers: { ...who(), ...MULTIPART, 'content-length': 16 * MB }, open: true });
    expect([over.status, over.body]).toEqual([413, REFUSED('15MB')]);
  });

  it.each([['/api/admin/upload/document'], ['/api/blogs/admin/upload-image'], ['/api/blogs/admin/upload-multiple-images'], ['/api/assessments/admin/upload-image'], ['/api/counselling/admin/upload-image']])('%s keeps 5 MB', async (url) => {
    const res = await send(url, { headers: { ...admin(), ...MULTIPART, 'content-length': 5 * MB + 1 }, open: true });
    expect([res.status, res.body]).toEqual([413, REFUSED('5MB')]);
  });

  it('JSON to these addresses keeps 5 MB', async () => {
    expect((await send(URL, { body: jsonOf(5 * MB + 1), headers: therapist() })).status).toBe(413);
  });

  it('is not read for someone who is signed out, or a client', async () => {
    const large = { ...MULTIPART, 'content-length': 15 * MB };
    expect((await send(URL, { headers: large, open: true })).status).toBe(401);
    expect((await send(URL, { headers: { ...large, ...signedInAs(CLIENT, 'client') }, open: true })).status).toBe(403);
  });

  it('four at a time, one of one person and three of therapists; a small file never waits, and every place is given back', async () => {
    const held = [0, 1, 2].map(heldBack);
    await arrived(3);
    let done = 0;
    const post = (n) => send(URL, { body: form(15 * MB), headers: { ...therapist(n), ...MULTIPART } }).then((r) => { done += 1; return r.status; }, (e) => e.code);
    const next = [post(3), post(0)];
    await settled();
    expect(done).toBe(0);
    expect((await send(URL, { body: small, headers: { ...therapist(4), ...MULTIPART } })).status).toBe(200);
    expect((await send(URL, { headers: { ...signedInAs(CLIENT, 'client'), ...MULTIPART, 'content-length': 6 * MB }, open: true })).status).toBe(403); // takes no place
    expect((await send('/api/admin/upload/image', { body: form(15 * MB, 'image/png'), headers: { ...admin(), ...MULTIPART } })).status).toBe(200); // the fourth place
    held[2].req.destroy(); // one place: for the one who has none
    expect(await next[0]).toBe(200);
    held[0].req.destroy();
    expect(await next[1]).toBe(200);
    await left(held);
    for (let i = 0; i < 6; i += 1) expect((await send(URL, { body: form(15 * MB), headers: { ...therapist(5), ...MULTIPART } })).status).toBe(200);
  });

  it('two slow people hold two of the four places, however many files they send', async () => {
    const held = [0, 0, 0, 0, 1, 1, 1, 1].map(heldBack);
    await arrived(8);
    for (const n of [2, 3]) expect((await send(URL, { body: form(15 * MB), headers: { ...therapist(n), ...MULTIPART } })).status).toBe(200);
    expect((await send(URL, { body: form(MB), headers: { ...therapist(4), ...MULTIPART }, pieces: true })).status).toBe(200);
    held.forEach(({ req }) => req.destroy());
  });

  it('one person has ten waiting; the next is told to come again', async () => {
    const held = Array.from({ length: 11 }, () => heldBack(6));
    await arrived(11);
    expect(await heldBack(6).answer).toEqual([503, '10']);
    expect((await send(URL, { body: form(15 * MB), headers: { ...therapist(7), ...MULTIPART } })).status).toBe(200);
    held.forEach(({ req }) => req.destroy());
  });
});

describe('Razorpay\'s notices', () => {
  const WEBHOOK = '/api/payment/webhook';
  const signed = (raw) => ({ 'x-razorpay-signature': journey.webhookSignature(raw), 'x-razorpay-event-id': 'evt_509' });
  /** A notice of exactly `size` bytes, with spacing and escapes JSON.stringify would not give back. */
  const noticeOf = (size) => {
    const head = '{ "event" : "order.paid",\n  "payload": {"note": "caf\\u00e9 \\/ കൂട്ട് ';
    const tail = '" },  "created_at": 1.0 }';
    return head + 'x'.repeat(size - Buffer.byteLength(head) - Buffer.byteLength(tail)) + tail;
  };
  const parsed = () => jest.spyOn(JSON, 'parse');

  it.each([[2 * KB, false], [5 * MB, false], [5 * MB, true]])('%i bytes (in pieces: %s) pass the signature check over their exact bytes', async (size, pieces) => {
    const raw = noticeOf(size);
    expect(Buffer.byteLength(raw)).toBe(size);
    const res = await send(WEBHOOK, { body: Buffer.from(raw), headers: signed(raw), pieces });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('one changed byte is refused with today\'s answer, and the notice is not read as JSON', async () => {
    const raw = noticeOf(4.6 * MB);
    const parse = parsed();
    const res = await send(WEBHOOK, { body: Buffer.from(raw.replace('xx', 'xy')), headers: signed(raw) });
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ success: false, message: 'Invalid webhook signature' });
    expect(parse.mock.calls.some(([text]) => String(text).length > 1 * MB)).toBe(false);
    parse.mockRestore();
  });

  it('without a signature: today\'s answer, and a large body is not waited for', async () => {
    const res = await send(WEBHOOK, { headers: { 'content-length': 4 * MB }, open: true });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, message: 'Missing webhook signature' });
  });

  it('over 5 MB is refused, as before', async () => {
    const raw = noticeOf(5 * MB + 1);
    expect((await send(WEBHOOK, { body: Buffer.from(raw), headers: signed(raw) })).status).toBe(413);
  });
});

describe('large notices from strangers', () => {
  const WEBHOOK = '/api/payment/webhook';
  const FALSE = { 'x-razorpay-signature': 'ab'.repeat(32) };
  const real = (size) => {
    const raw = `{"event":"order.paid","n":"${'x'.repeat(size)}"}`;
    return send(WEBHOOK, { body: Buffer.from(raw), headers: { 'x-razorpay-signature': journey.webhookSignature(raw), 'x-razorpay-event-id': 'evt_509' } });
  };
  /** One that never sends its last byte. */
  const heldBack = () => {
    const req = http.request({ host: '127.0.0.1', port: srv.address().port, method: 'POST', path: WEBHOOK, agent: false, headers: { 'content-type': 'application/json', 'content-length': MB, ...FALSE } });
    const answer = new Promise((done) => { req.on('response', (res) => { res.resume(); done(res.statusCode); }); req.on('error', () => done('gone')); });
    req.write(Buffer.alloc(MB - 1));
    return { req, answer };
  };
  const soon = (promise) => Promise.race([promise, settled().then(() => 'waits')]);

  it('are read four at a time; a small notice never waits, and a large real one is taken once a turn is free', async () => {
    const held = Array.from({ length: 4 }, heldBack);
    await settled();
    const large = real(200 * KB);
    const next = send(WEBHOOK, { headers: { ...FALSE }, body: Buffer.alloc(MB) });
    expect(await soon(large)).toBe('waits');
    expect((await real(2 * KB)).status).toBe(200);
    held[0].req.destroy();
    expect((await large).status).toBe(200);
    expect((await next).status).toBe(401);
    held.forEach(({ req }) => req.destroy());
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? real(300 * KB) : send(WEBHOOK, { headers: FALSE, body: Buffer.alloc(MB), pieces: i % 4 === 0 }))));
    expect(all.map((r) => r.status)).toEqual(Array.from({ length: 12 }, (_, i) => (i % 2 ? 200 : 401))); // every turn was given back
  });

  it('behind twenty waiting ones a large one is told to come again; a small one is still taken', async () => {
    const held = Array.from({ length: 24 }, heldBack);
    await settled();
    expect((await real(200 * KB)).status).toBe(503);
    expect((await real(2 * KB)).status).toBe(200);
    await left(held);
    expect((await real(200 * KB)).status).toBe(200);
  });

  it('one that holds back its last byte loses its turn after 10 seconds', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    const held = Array.from({ length: 4 }, heldBack);
    await settled();
    const large = real(200 * KB);
    const turns = timers.mock.calls.filter(([, ms]) => ms === 10000);
    timers.mockRestore();
    expect(turns).toHaveLength(4);
    turns.forEach(([end]) => end());
    expect(await Promise.all(held.map((h) => h.answer))).toEqual([408, 408, 408, 408]);
    expect((await large).status).toBe(200);
  });

  it('a notice that is not the exact one gets the same status as before, whatever is wrong with it', async () => {
    const signed = (raw, more) => ({ headers: { 'x-razorpay-signature': journey.webhookSignature(raw), ...more }, body: Buffer.from(raw) });
    const good = '{"event":"order.paid"}';
    const status = async (options) => (await send(WEBHOOK, options)).status;
    expect(await status({ body: Buffer.from(good) })).toBe(400);
    expect(await status({ body: Buffer.from(good), headers: FALSE })).toBe(401);
    expect(await status(signed('{not json'))).toBe(500);
    expect(await status(signed('"a text"'))).toBe(500);
    expect(await status(signed(''))).toBe(401);
    expect(await status(signed(good, { 'content-type': 'text/plain' }))).toBe(401);
  });
});

describe('a body that stops, and the connection after a refusal', () => {
  /** Raw bytes over one connection; the statuses that came back. */
  const connection = (parts) => new Promise((done) => {
    const socket = net.connect(srv.address().port, '127.0.0.1');
    let text = '';
    socket.on('data', (d) => { text += d; });
    socket.on('error', () => {});
    socket.on('close', () => done((text.match(/HTTP\/1\.1 \d+/g) || []).map((x) => Number(x.slice(9)))));
    (async () => {
      for (const part of parts) { socket.write(part); await pause(20); }
      await settled();
      socket.destroy();
    })();
  });
  const head = (more, path = '/api/auth/login') => `POST ${path} HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n${more}\r\n\r\n`;
  const piece = (size) => `${size.toString(16)}\r\n${' '.repeat(size)}\r\n`;
  const HEALTH = 'GET /health HTTP/1.1\r\nhost: x\r\n\r\n';

  it('a second request on the same connection is answered after a 413', async () => {
    expect(await connection([head('transfer-encoding: chunked'), piece(90 * KB), piece(90 * KB), piece(90 * KB), '0\r\n\r\n', HEALTH])).toEqual([413, 200]);
    expect(await connection([head(`content-length: ${200 * KB}`), ' '.repeat(200 * KB), HEALTH])).toEqual([413, 200]);
  });

  it('a sender that leaves half-way leaves nothing open', async () => {
    await connection([head('transfer-encoding: chunked'), piece(50 * KB)]);
    await connection([head('transfer-encoding: chunked'), piece(90 * KB), piece(90 * KB)]);
    await connection([head('content-length: 90000'), 'x'.repeat(100)]);
    await connection([head('x-razorpay-signature: ab\r\ncontent-length: 4000000', '/api/payment/webhook'), 'x'.repeat(100 * KB)]);
    expect(await connection([HEALTH])).toEqual([200]);
    srv.closeIdleConnections();
    await settled();
    expect(await new Promise((r) => { srv.getConnections((_, n) => r(n)); })).toBe(0);
  });

  it('a compressed body in pieces: small is read, over 100 KB as sent or opened is refused', async () => {
    const zipped = (o) => ({ headers: { 'content-encoding': 'gzip' }, body: zlib.gzipSync(Buffer.from(JSON.stringify(o))), pieces: true });
    expect((await send('/api/auth/login', zipped({ email: 'x' }))).status).toBe(400);
    expect((await send('/api/auth/login', zipped({ a: 'x'.repeat(4 * MB) }))).status).toBe(413);
    expect((await send('/api/auth/login', zipped({ a: crypto.randomBytes(200 * KB).toString('hex') }))).status).toBe(413);
  });
});

describe('the session is checked before a large body is read, and again by the route', () => {
  it('counts once: one activity time; ended in between: the route\'s 401, and nothing is saved', async () => {
    const { _reset } = require('../utils/lastActive');
    _reset();
    const body = Buffer.from(JSON.stringify({ title: 'Long', content: 'x'.repeat(2 * MB) }));
    expect((await send('/api/blogs/admin', { headers: admin(), body })).status).toBe(201);
    await settled();
    expect(fake.log.filter((w) => w.table === 'users' && w.op === 'update')).toHaveLength(1);

    // of its own: another test's token of the same second is the same token
    const token = require('jsonwebtoken').sign({ userId: ADMIN, role: 'admin', jti: 'ended' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const before = fake.rows('blogs').length;
    const answer = new Promise((done) => {
      const req = http.request({ host: '127.0.0.1', port: srv.address().port, method: 'POST', path: '/api/blogs/admin', agent: false, headers: { 'content-type': 'application/json', 'content-length': body.length, authorization: `Bearer ${token}`, origin: 'http://localhost:3000' } }, (res) => { res.resume(); done(res.statusCode); });
      req.write(body.subarray(0, MB));
      setTimeout(async () => { await require('../utils/tokenRevocation').revokeToken(token); req.end(body.subarray(MB)); }, 100);
    });
    expect(await answer).toBe(401);
    expect(fake.rows('blogs')).toHaveLength(before);
  });
});

describe('the assessments keep their own limits and message', () => {
  const TOO_LONG = { success: false, message: 'Your responses are too long to send. Please shorten the longest answers.', code: 'PAYLOAD_TOO_LARGE' };

  it.each([['big-five', 16], ['dass-21', 16], ['kalyana-raman', 512]])('%s: over %i KB is refused before it is read in full', async (slug, kb) => {
    const url = `/api/assessment-reports/${slug}`;
    const stated = await send(url, { headers: { 'content-length': kb * KB + 1 }, open: true });
    expect([stated.status, stated.body]).toEqual([413, TOO_LONG]);
    const pieces = await send(url, { body: jsonOf(kb * KB + 100 * KB), pieces: true, open: true });
    expect([pieces.status, pieces.body]).toEqual([413, TOO_LONG]);
    expect((await send(url, { body: jsonOf(kb * KB) })).status).toBe(400); // read, and not a submission
  });

  it('the longest Kalyana Raman answers in Malayalam fit its limit, and not in 100 KB', () => {
    const { KR_DOMAINS } = require('../utils/assessments/instruments');
    const { MAX_ANSWER } = require('../utils/assessments/submission');
    const questions = KR_DOMAINS.reduce((n, d) => n + d.questions.length, 0);
    const size = questions * Buffer.byteLength('ക'.repeat(MAX_ANSWER));
    expect(size).toBeGreaterThan(PUBLIC_LIMIT);
    expect(size + 4 * KB).toBeLessThan(PUBLIC_ROUTES.find((r) => r.path.endsWith('kalyana-raman')).max);
  });

  it('the largest real forms hold far fewer values than the 5,000', async () => {
    const { KR_DOMAINS } = require('../utils/assessments/instruments');
    const person = { request_key: 'k', name: 'n', email: 'e', phone: 'p', dob: 'd', sex: 's', partner: 'A', consent: { agreed: true, agreedAt: 'a' } };
    const counted = (o) => (JSON.stringify(o).match(/[,[{]/g) || []).length;
    expect(counted({ ...person, answers: KR_DOMAINS.map((d) => d.questions.map(() => 'x')) })).toBeLessThan(100);
    expect(counted({ ...person, answers: Object.fromEntries(Array.from({ length: 44 }, (_, i) => [i + 1, 5])) })).toBeLessThan(100);
  });

  const KR = '/api/assessment-reports/kalyana-raman';
  const from = (n) => ({ 'x-forwarded-for': `192.0.2.${n}` });
  const NOT_NOW = { success: false, message: expect.stringMatching(/^We could not save your responses just now/), code: 'NOT_SAVED' };

  it('more values than any form has are refused before anything is made of them, and in another alphabet too', async () => {
    const wide = Buffer.from(`[${'{},'.repeat(160 * KB)}{}]`);
    const parse = jest.spyOn(JSON, 'parse');
    for (const [body, more] of [[wide, {}], [zlib.gzipSync(wide), { 'content-encoding': 'gzip' }]]) {
      const res = await send(KR, { body, headers: more });
      expect([res.status, res.body]).toEqual([413, TOO_LONG]);
    }
    const utf16 = Buffer.from(`["∢",${'{},'.repeat(70 * KB)}{}]`, 'utf16le');
    expect((await send(KR, { body: utf16, headers: { 'content-type': 'application/json; charset=utf-16le' } })).status).toBe(400);
    expect(parse.mock.calls.some(([text]) => String(text).length > 100 * KB)).toBe(false);
    parse.mockRestore();
  });

  /** A large form that never sends its last byte. */
  const heldBack = (n, bytes = 300 * KB - 1) => {
    const req = http.request({ host: '127.0.0.1', port: srv.address().port, method: 'POST', path: KR, agent: false, headers: { 'content-type': 'application/json', 'content-length': 300 * KB, ...from(n) } });
    const answer = new Promise((done) => { req.on('response', (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => done([res.statusCode, res.headers['retry-after'], t])); }); req.on('error', () => done(['gone'])); });
    req.write(Buffer.alloc(bytes, ' '));
    return { req, answer };
  };

  it('large forms wait in a line of their own: three of one address and forty in all; behind sixty more, 503', async () => {
    const one = Array.from({ length: 6 }, () => heldBack(1)); // three are read, three wait
    await arrived(6);
    const [status, retry, text] = await heldBack(1, KB).answer;
    expect([status, retry, JSON.parse(text)]).toEqual([503, '10', NOT_NOW]);
    expect((await send(KR, { body: jsonOf(300 * KB), headers: from(2) })).status).toBe(400); // another visitor is read at once
    const many = Array.from({ length: 94 }, (_, n) => heldBack(10 + Math.floor(n / 3))); // all forty places, sixty wait
    await arrived(102);
    expect((await heldBack(99, KB).answer).slice(0, 2)).toEqual([503, '10']);
    expect((await send(KR, { body: jsonOf(50 * KB), headers: from(98) })).status).toBe(400); // a small one never waits
    expect((await send('/api/blogs/admin', { body: jsonOf(300 * KB, { title: 'An article', content: 'x' }), headers: admin() })).status).toBe(201); // nor does staff
    const raw = `{"event":"order.paid","n":"${'x'.repeat(200 * KB)}"}`;
    expect((await send('/api/payment/webhook', { body: Buffer.from(raw), headers: { 'x-razorpay-signature': journey.webhookSignature(raw), 'x-razorpay-event-id': 'evt_509' } })).status).toBe(200); // nor Razorpay
    await left([...one, ...many]);
    const all = await Promise.all(Array.from({ length: 60 }, (_, n) => send(KR, { body: jsonOf(300 * KB), headers: from(100 + n), pieces: n % 2 === 0 })));
    expect([...new Set(all.map((r) => r.status))]).toEqual([400]); // every place was given back
  });

  it('a large form that takes over 30 seconds to arrive is told that it was not saved', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    const slow = heldBack(1);
    await settled();
    const [end] = timers.mock.calls.find(([, ms]) => ms === 30000);
    timers.mockRestore();
    end();
    const [status, retry, text] = await slow.answer;
    expect([status, retry, JSON.parse(text)]).toEqual([408, '10', NOT_NOW]);
  });
});

describe('a visitor\'s or client\'s body holds at most 5,000 values', () => {
  const wide = (n) => Buffer.from(`{"a":[${'{},'.repeat(n)}{}]}`);
  it.each([
    ['a visitor', '/api/auth/login', () => ({})],
    ['a client', '/api/x', () => ({ ...signedInAs(CLIENT, 'client'), 'transfer-encoding': 'chunked' })],
    ['the statistics\' plain text', '/api/analytics/events', () => ({ 'content-type': 'text/plain' })],
  ])('%s: more is refused, fewer are read', async (who, path, headers) => {
    const over = await send(path, { body: wide(5000), headers: headers(), pieces: who === 'a client' });
    expect([over.status, over.body.message]).toEqual([413, 'Request holds more than 5,000 values']);
    expect((await send(path, { body: wide(2000), headers: headers(), pieces: who === 'a client' })).status).not.toBe(413);
  });

  it('in another alphabet it is not read', async () => {
    const res = await send('/api/auth/login', { body: Buffer.from('{"email":"x"}', 'utf16le'), headers: { 'content-type': 'application/json; charset=utf-16le' } });
    expect([res.status, res.body.message]).toEqual([415, 'Please send this as UTF-8']);
  });
});

describe('files over 1 MB wait for each other', () => {
  const FILES = '/api/psychologists/upload/file';
  const idOf = (n) => `05090000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;
  const therapist = (n) => signedInAs(idOf(n), 'psychologist');
  beforeEach(() => fake.reset({
    users: [{ id: ADMIN, email: 'admin@body.test', role: 'admin', is_active: true }, { id: CLIENT, email: 'client@body.test', role: 'client', is_active: true }],
    psychologists: Array.from({ length: 40 }, (_, n) => ({ id: idOf(n), email: `t${n}@body.test`, first_name: 'T', last_name: 'T', is_active: true })),
  }));
  /** A file that never sends its last byte; `pieces`: without a stated length. `taken()`: some of it was read. */
  const heldBack = (who, { path = FILES, size = 5000 * KB, pieces = false, type = 'multipart/form-data; boundary=x' } = {}) => {
    const req = http.request({ host: '127.0.0.1', port: srv.address().port, method: 'POST', path, agent: false, headers: { 'content-type': type, ...(pieces ? { 'transfer-encoding': 'chunked' } : { 'content-length': size }), ...who } });
    const x = { req, status: undefined, retry: undefined };
    req.on('response', (res) => { res.resume(); x.status = res.statusCode; x.retry = res.headers['retry-after']; });
    req.on('error', () => {});
    req.write('--x\r\ncontent-disposition: form-data; name="file"; filename="a.pdf"\r\ncontent-type: application/pdf\r\n\r\n%PDF-1.4');
    return x;
  };
  const told = (list) => list.filter((x) => x.status === 503 && x.retry === '10').length;
  const whole = (who, size, path = FILES) => {
    const field = `--x\r\ncontent-disposition: form-data; name="other"\r\n\r\n${'x'.repeat(500 * KB)}\r\n`;
    const body = Buffer.from(`${field.repeat(Math.ceil(size / (500 * KB)))}--x--\r\n`);
    return send(path, { body, headers: { 'content-type': 'multipart/form-data; boundary=x', ...who } });
  };

  // In pieces nobody knows the size, so each counts as the 15 MB it may become.
  it.each([['whole: three', false, 7], ['in pieces: one', true, 9]])('one therapist, twenty files %s are read, ten wait, the rest are told to come again', async (_, pieces, rest) => {
    const held = Array.from({ length: 20 }, () => heldBack(therapist(1), { pieces }));
    await arrived(20);
    expect(told(held)).toBe(rest);
    const from = Date.now();
    expect((await whole(therapist(2), 2 * MB)).status).toBe(400); // another one's is read at once (it holds no file)
    expect((await whole(therapist(1), 0.5 * MB)).status).toBe(400); // and a small one of her own
    expect(Date.now() - from).toBeLessThan(1500);
    await left(held);
    const all = await Promise.all(Array.from({ length: 12 }, () => whole(therapist(1), 2 * MB)));
    expect([...new Set(all.map((r) => r.status))]).toEqual([400]); // every place was given back
  });

  it('therapists leave room for the others, on every address that takes files', async () => {
    const held = Array.from({ length: 12 }, (_, n) => heldBack(therapist(n)));
    await arrived(12);
    const waits = whole(therapist(20), 3 * MB);
    expect(await Promise.race([waits, settled()])).toBeUndefined();
    const uploads = writes.filter((r) => r.method === 'POST' && /\/upload/.test(r.path)).map((r) => pathOf(r.path));
    const paths = [...new Set([...uploads, '/api/documents', '/api/tasks/x/attachments'])];
    expect(paths).toHaveLength(10);
    for (const path of paths) expect([path, (await Promise.race([whole(signedInAs(ADMIN, 'admin'), 2 * MB, path), pause(10000)]))?.status]).toEqual([path, expect.any(Number)]);
    held.forEach(({ req }) => req.destroy());
    expect((await waits).status).toBe(400);
  });

  it.each([[FILES, () => therapist(1)], ['/api/tasks/x/attachments', admin], ['/api/documents', admin], ['/api/admin/upload/audio', admin], ['/api/blogs/admin/upload-image', admin]])('%s: a file that has not arrived after two and a half minutes loses its place, and nothing breaks', async (path, who) => {
    const broke = jest.fn();
    process.on('uncaughtExceptionMonitor', broke);
    const timers = jest.spyOn(global, 'setTimeout');
    const slow = heldBack(who(), { path });
    await arrived(1);
    const [end] = timers.mock.calls.find(([, ms]) => ms === 150000);
    timers.mockRestore();
    end();
    await settled();
    process.off('uncaughtExceptionMonitor', broke);
    expect([slow.status, broke.mock.calls.map(([e]) => e.message)]).toEqual([408, []]);
    expect((await whole(who(), 2 * MB, path)).status).not.toBe(503);
  });

  it('a file or a save that waited its time is told to come again', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    const held = Array.from({ length: 4 }, () => heldBack(therapist(1))); // three are read, one waits
    const save = (n) => heldBack(therapist(n), { path: '/api/x', type: 'application/json' });
    const saves = [save(2), save(2), save(2)]; // two are read, one waits
    await arrived(7);
    const waits = (ms) => timers.mock.calls.filter(([, x]) => x === ms).map(([f]) => f);
    const [endFile] = waits(60000);
    const [endSave] = waits(30000);
    timers.mockRestore();
    expect(told([...held, ...saves])).toBe(0);
    endFile();
    endSave();
    await settled();
    expect([told(held), told(saves)]).toEqual([1, 1]);
    [...held, ...saves].forEach(({ req }) => req.destroy());
  });

  it('a client is refused at once, without a turn, also when every place is taken', async () => {
    const held = Array.from({ length: 12 }, (_, n) => (n < 9 ? heldBack(therapist(n)) : heldBack(signedInAs(ADMIN, 'admin'), { path: '/api/tasks/x/attachments' }))); // 59 of 62 MB
    await arrived(12);
    const res = await send(FILES, { headers: { ...signedInAs(CLIENT, 'client'), 'content-type': 'multipart/form-data; boundary=x', 'content-length': 4 * MB }, open: true });
    expect(res.status).toBe(403);
    held.forEach(({ req }) => req.destroy());
  });
});
