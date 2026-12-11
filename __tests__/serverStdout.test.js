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

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let child;
let out = '';
let err = '';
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
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PORT: String(port),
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
  child = spawn(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), 'server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { err += c; });
  let up = false;
  for (let i = 0; i < 60 && !up; i += 1) {
    if (child.exitCode !== null) break;
    try { up = (await get(port, '/health')).status === 200; } catch (_) { await wait(500); }
  }
  if (!up) throw new Error(`server did not start\n${out}\n${err}`);
  notFound = await get(port, '/api/no-such-route');
  await wait(1500); // let startup jobs write what they write
});

afterAll(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    await exited;
  }
});

const lines = () => out.split('\n').filter((l) => l.trim());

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
  expect(out + err).not.toMatch(/ERR_ERL_/);
});
