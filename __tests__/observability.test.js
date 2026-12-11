/**
 * Story 13.3, requirement 4 (AD-21; CH-04): koott-b errors reach the tracker, CloudWatch,
 * as one redacted JSON line with "event": "exception" on stdout (utils/observability.js).
 *
 *   - ERROR_TRACKING=on: a throwing handler (through server.js and its error handler), an
 *     unhandled rejection, an uncaught exception and a direct captureException each write
 *     exactly one exception line: error name, message, stack, request id, method, route
 *     pattern (not the URL or query), status, and the user id and role from setUser.
 *   - unset or off: no exception line; the ordinary error log line is still written.
 *   - setUser keeps an id and a role only; auth calls it once it knows the caller.
 *   - controllers, routes and services report errors only through utils/observability.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/securityNotifications', () => stub());
jest.mock('../routes/tags', () => {
  const router = require('express').Router();
  const { authenticateToken } = require('../middleware/auth');
  const boom = () => new TypeError('Cannot read properties of undefined (reading "zeb.quill@example.test")');
  router.get('/throws/:id', (req, res, next) => { const p = (async () => { throw boom(); })(); p.catch(() => {}); return p; });
  router.get('/signed-in-throws', authenticateToken, () => { throw boom(); });
  return router;
});

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

const logger = () => require('../utils/logger');
const obs = () => require('../utils/observability');
const exceptionLines = (lines) => lines.filter((l) => l.event === 'exception');

function withTracking(value, fn) {
  const before = process.env.ERROR_TRACKING;
  if (value === undefined) delete process.env.ERROR_TRACKING; else process.env.ERROR_TRACKING = value;
  const cap = logger().capture();
  return Promise.resolve()
    .then(fn)
    .then((result) => ({ result, lines: cap.lines, text: cap.text() }))
    .finally(() => {
      cap.restore();
      if (before === undefined) delete process.env.ERROR_TRACKING; else process.env.ERROR_TRACKING = before;
    });
}

let srv;
let serverApp;
beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  serverApp = require('./support/serverApp.cjs');
  srv = await serverApp.listen(serverApp.loadServer(require));
});
afterAll(async () => { await serverApp.close(srv); jest.restoreAllMocks(); });
beforeEach(() => fake.reset(journey.seedPeople()));
afterEach(() => journey.settle());

describe('a handler that throws, through server.js', () => {
  const get = (url) => request(srv).get(url).set('X-Forwarded-For', '198.51.100.90');

  it('ERROR_TRACKING=on → exactly one exception line, with the route pattern and request id', async () => {
    const { result: res, lines, text } = await withTracking('on', () => get('/api/tags/throws/abc-123?email=zeb.quill@example.test'));
    expect(res.status).toBe(500);
    const ex = exceptionLines(lines);
    expect(ex).toHaveLength(1);
    expect(ex[0]).toMatchObject({
      level: 'error',
      event: 'exception',
      err: { name: 'TypeError', message: expect.stringContaining('[redacted]'), stack: expect.stringContaining('TypeError') },
      requestId: res.headers['x-request-id'],
      method: 'GET',
      route: '/api/tags/throws/:id',
      status: 500,
    });
    expect(text).not.toContain('abc-123');
    expect(text).not.toContain('zeb.quill@example.test');
    // and the ordinary error line
    expect(lines.filter((l) => l.msg === 'Request failed')).toHaveLength(1);
  });

  it.each([[undefined], ['off'], ['yes']])('ERROR_TRACKING=%s → no exception line; the ordinary error line still', async (value) => {
    const { result: res, lines } = await withTracking(value, () => get('/api/tags/throws/x'));
    expect(res.status).toBe(500);
    expect(exceptionLines(lines)).toHaveLength(0);
    expect(lines.filter((l) => l.level === 'error' && l.msg === 'Request failed')).toHaveLength(1);
  });

  it('a signed-in caller: the line has the user id and role from auth (setUser), no name, phone or email', async () => {
    const token = journey.tokenFor(journey.IDS.ops, 'operations');
    const { result: res, lines, text } = await withTracking('on', () => get('/api/tags/signed-in-throws').set('Authorization', `Bearer ${token}`));
    expect(res.status).toBe(500);
    const ex = exceptionLines(lines);
    expect(ex).toHaveLength(1);
    expect(ex[0]).toMatchObject({ userId: journey.IDS.ops, role: 'operations', route: '/api/tags/signed-in-throws' });
    ['ops@e2e.test', 'Test', 'Ops'].forEach((v) => expect(JSON.stringify(ex[0])).not.toContain(`"${v}"`));
    expect(text).not.toContain('ops@e2e.test');
  });
});

describe('captureException and setUser', () => {
  it('on: one line with name, message, stack and the given context', async () => {
    const { lines, result } = await withTracking('on', () => obs().captureException(new RangeError('out of range'), { status: 502, jobName: 'session-reminders' }));
    expect(result).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: 'exception', err: { name: 'RangeError', message: 'out of range' }, status: 502, jobName: 'session-reminders' });
    expect(lines[0].err.stack).toContain('RangeError');
  });

  it('off: nothing written', async () => {
    const { lines, result } = await withTracking('off', () => obs().captureException(new Error('x')));
    expect(result).toBe(false);
    expect(lines).toEqual([]);
  });

  it('setUser keeps only an id and a role, inside the request context', async () => {
    const { lines } = await withTracking('on', () => logger().context.run({ requestId: 'r-1' }, () => {
      obs().setUser('u-42', 'client', { email: 'zeb.quill@example.test', name: 'Zebulon' });
      obs().captureException(new Error('later'));
    }));
    expect(lines[0]).toMatchObject({ requestId: 'r-1', userId: 'u-42', role: 'client' });
    expect(JSON.stringify(lines[0])).not.toMatch(/zeb\.quill|Zebulon/);
  });

  it('personal data in the error and the context is redacted', async () => {
    const { text } = await withTracking('on', () => obs().captureException(new Error('send to +91 98765 43210 failed'), { phone: '9876543210', email: 'a@b.test' }));
    expect(text).not.toMatch(/98765|a@b\.test/);
  });

  it('an unhandled rejection and an uncaught exception are each reported once', async () => {
    const exit = jest.fn();
    const { lines } = await withTracking('on', () => {
      obs().handleUnhandledRejection(new Error('nobody awaited me'));
      obs().handleUncaughtException(new Error('broken state'), exit);
    });
    const ex = exceptionLines(lines);
    expect(ex.map((l) => [l.kind, l.err.message])).toEqual([['unhandledRejection', 'nobody awaited me'], ['uncaughtException', 'broken state']]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('server.js registers the unhandledRejection handler from utils/observability', () => {
    expect(process.listeners('unhandledRejection')).toContain(obs().handleUnhandledRejection);
  });
});

describe('controllers, routes and services report errors only through utils/observability', () => {
  const VENDOR = /require\(\s*['"](@sentry\/[^'"]+|@aws-sdk\/[^'"]+|pino[^'"]*|winston|bunyan|newrelic|dd-trace|rollbar|bugsnag|@bugsnag\/[^'"]+|@honeybadger-io\/[^'"]+|@opentelemetry\/[^'"]+|elastic-apm-node|raven)['"]\s*\)|from\s+['"](@sentry|@aws-sdk|pino|winston)/;
  const ROOT = path.join(__dirname, '..');
  const files = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory()
    ? files(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []));

  it('no vendor SDK or second logger is imported there', () => {
    const offenders = ['controllers', 'routes', 'services'].flatMap(files)
      .filter((f) => VENDOR.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('the check catches a vendor import', () => {
    expect(VENDOR.test("const Sentry = require('@sentry/node');")).toBe(true);
    expect(VENDOR.test("const { CloudWatchLogsClient } = require('@aws-sdk/client-cloudwatch-logs');")).toBe(true);
    expect(VENDOR.test("const { captureException } = require('../utils/observability');")).toBe(false);
  });
});
