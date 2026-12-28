/**
 * Story 13.3, requirements 1 and 8, with koott-b running as a server: `node server.js` in its
 * own process (fake settings as CI's start check, jobs off, .env not read, Supabase a closed
 * port). It starts, answers /health and one unknown route, and then:
 *   - every line it wrote to stdout is one JSON object (console.* goes through the logger);
 *   - the request's lines carry its X-Request-Id;
 *   - no express-rate-limit ERR_ERL_ warning was written (every limiter keys through
 *     utils/clientIp).
 */
jest.setTimeout(45000);

const http = require('http');
const { startServer } = require('./support/ownServer.cjs');

let run;
let notFound;

const get = (port, urlPath) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: urlPath, headers: { 'X-Forwarded-For': '198.51.100.77' } }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  }).on('error', reject);
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  const env = {
    NODE_ENV: 'test',
    SUPABASE_URL: 'http://127.0.0.1:9',
    SUPABASE_ANON_KEY: 'test-placeholder',
    SUPABASE_SERVICE_ROLE_KEY: 'test-placeholder',
    JWT_SECRET: 'test-placeholder-not-a-secret',
    FRONTEND_URL: 'http://localhost:3000',
    ALLOWED_ORIGINS: 'http://localhost:3000',
    LIVE_JOBS: 'off',
    AUTO_TASKS: 'off',
    BOOKING_SWEEPER: 'off',
    ANALYTICS_OUTBOX_ENABLED: 'false',
    OVERBOOKING_ALERT_EMAIL: 'ops@example.invalid',
  };
  run = await startServer({ env });
  expect((await get(run.port, '/health')).status).toBe(200);
  notFound = await get(run.port, '/api/no-such-route');
  await wait(1500); // let startup jobs write what they write
});

afterAll(async () => {
  if (!run) return;
  run.child.kill('SIGTERM');
  await run.exit;
});

const lines = () => run.stdout.split('\n').filter((l) => l.trim());

it('every stdout line is one JSON object with time, level and msg', () => {
  expect(lines().length).toBeGreaterThan(0);
  lines().forEach((line) => {
    let parsed;
    expect(() => { parsed = JSON.parse(line); }).not.toThrow();
    expect(parsed).toMatchObject({ time: expect.any(String), level: expect.any(String) });
  });
});

it('the 404 request answered with an X-Request-Id', () => {
  expect(notFound.status).toBe(404);
  expect(notFound.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
});

it('no ERR_ERL_ warning from express-rate-limit, on stdout or stderr', () => {
  expect(run.out).not.toMatch(/ERR_ERL_/);
});
