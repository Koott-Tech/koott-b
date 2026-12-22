/**
 * Story 1.2, criterion 4, with koott-b's own two processes: `node server.js` and
 * `node worker.js` (fake settings, .env not read, a database that answers with no rows) exit 0
 * soon after SIGTERM. A housekeeping timer that is not unref()'d would hold each stop for the full
 * 25 seconds and fails here.
 */
jest.setTimeout(60000);

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const { REQUIRED_OK } = require('./support/envTestKit.cjs');

const ROOT = path.join(__dirname, '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let child;
let database;
beforeAll(async () => {
  database = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end('[]'); });
  await new Promise((r) => database.listen(0, '127.0.0.1', r));
});
afterEach(() => { if (child) child.kill('SIGKILL'); });
afterAll(() => { database.closeAllConnections(); database.close(); });

it.each([
  ['server.js', 'running on port'],
  ['worker.js', 'Worker started'],
])('node %s exits 0 within 5 seconds of SIGTERM', async (file, startedLine) => {
  let out = '';
  child = spawn(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), file], {
    cwd: ROOT,
    env: {
      ...REQUIRED_OK,
      PATH: process.env.PATH,
      PORT: String(20000 + Math.floor(Math.random() * 20000)),
      SUPABASE_URL: `http://127.0.0.1:${database.address().port}`,
      DATABASE_URL: 'postgresql://fake:fake@127.0.0.1:9/fake',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })));
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  while (!out.includes(startedLine) && child.exitCode === null) await wait(50);
  const at = Date.now();
  child.kill('SIGTERM');
  expect(await exit).toEqual({ code: 0, signal: null });
  expect(Date.now() - at).toBeLessThan(5000);
  expect(out).toContain('shutdown.done');
});
