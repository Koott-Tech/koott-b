/**
 * Story 1.2, criterion 4, with koott-b's own two processes: `node server.js` and
 * `node worker.js` (fake settings, .env not read, a database that answers with no rows) exit 0
 * soon after SIGTERM. A housekeeping timer that is not unref()'d would hold each stop for the full
 * 25 seconds and fails here.
 */
jest.setTimeout(60000);

const http = require('http');
const { REQUIRED_OK } = require('./support/envTestKit.cjs');
const { freePort, startProgram, startServer } = require('./support/ownServer.cjs');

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
  const env = { ...REQUIRED_OK, SUPABASE_URL: `http://127.0.0.1:${database.address().port}`, DATABASE_URL: 'postgresql://fake:fake@127.0.0.1:9/fake' };
  const run = file === 'server.js' ? await startServer({ env }) : startProgram(file, { env, port: await freePort() });
  child = run.child;
  while (!run.out.includes(startedLine) && child.exitCode === null) await wait(50);
  if (child.exitCode !== null) { await run.exit; throw new Error(`${file} ended with ${child.exitCode} before it was up. It said:\n${run.out}`); }
  const at = Date.now();
  child.kill('SIGTERM');
  const ended = await run.exit;
  const took = Date.now() - at;
  expect({ ...ended, said: ended.code === 0 ? '' : run.out }).toEqual({ code: 0, signal: null, said: '' });
  expect(took).toBeLessThan(5000);
  expect(run.out).toContain('shutdown.done');
});
